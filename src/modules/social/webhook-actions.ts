import { Logger } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  approvedDiscount, autonomyFor, handoffScenario, HandoffScenario, idemKey, isRaqimoSeller, PLAN_IDS, pickAssignee, trialLink,
} from '../ai/agent-actions.business';
import type { LiveTool } from './sales-mode';

/**
 * The ONLY business actions the Meta webhook (no signed-in person) may run — pinned. Anything else the
 * model asks for is ignored on this path. See CLAUDE.md admin() allowlist, "Meta webhook" bullet.
 */
export const WEBHOOK_LIVE_TOOLS: readonly LiveTool[] = Object.freeze(['hand_off_to_human', 'send_trial_link', 'request_discount_approval', 'send_payment_link'] as const);

type Notify = {
  ownerOf(b: string): Promise<string | null>;
  sendToUser(userId: string, msg: { titleEn: string; titleAr: string; bodyEn: string; bodyAr: string }, data?: Record<string, string>, b?: string | null): Promise<unknown>;
};
type Smart = { suggest(db: SupabaseClient, b: string, want: string | { role: string | null; jobTitle: string | null }): Promise<{ pick: string | null; reason: string; fallback?: boolean }> };
/** A3's token-less G4 entry point (AgentActionsService.queueLeadPayment): owner card only, creates/sends nothing. */
export type LeadPaymentQueue = { queueLeadPayment(b: string, lead: { customerId: string; dealId?: string | null; conversationId?: string | null; recommendedOffer?: string | null },
  ctx?: { channelAuto?: boolean }): Promise<Record<string, unknown>> };
type Audit = { record(e: { businessId: string | null; userId: string | null; action: string; entity: string; entityId?: string | null; details?: Record<string, unknown> | null }): void };

export type WebhookActionResult = { tool: LiveTool; executed: boolean; autonomy: string; result?: Record<string, unknown>; reason?: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (v: unknown): string | null => (typeof v === 'string' && UUID.test(v) ? v : null);
const str = (v: unknown, max: number): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

/**
 * S2/C4: the webhook path's narrow service-role port. There is no user JWT on a Meta webhook, and the
 * service key must NEVER be used as one (forUser() refuses it). So instead of A3's token-based
 * AgentActionsService, these three actions run here on admin() with EVERY query pinned to the
 * channel's business id (`b`, from OUR social_channels row — never from the payload or the model):
 *
 *   hand_off_to_human         reads business_members / deals / workload (SmartAssign, read-only), sets the
 *                             conversation's assignee + ai_paused, notifies the assignee and the owner.
 *   send_trial_link           pure: trialLink() on the business's own website origin; no DB write.
 *   request_discount_approval inserts ONE pending approve_discount card for the OWNER (only the owner's own
 *                             confirm runs it) + notifies the owner. The lead's words are stored as
 *                             `customer_request` (untrusted data), capped.
 *
 * Audit rows name the actor 'ai' (user_id null), never the owner.
 */
export class WebhookActions {
  private readonly log = new Logger('WebhookActions');

  constructor(
    private readonly admin: () => SupabaseClient,
    private readonly notifications: Notify,
    private readonly smart: () => Smart | null,
    private readonly audit: () => Audit | null,
    private readonly payments: () => Promise<LeadPaymentQueue | null> = async () => null,
  ) {}

  async run(b: string, tool: LiveTool, args: Record<string, unknown>, ctx: { channelAuto: boolean }): Promise<WebhookActionResult> {
    if (!WEBHOOK_LIVE_TOOLS.includes(tool)) return { tool, executed: false, autonomy: 'never', reason: 'not_allowed_on_webhook' };
    if (tool === 'send_payment_link') {
      // G4: A3 owns this action (pricing, invoice reuse, owner card, audit as 'ai'); the webhook only forwards ids.
      const q = await this.payments();
      if (!q || !id(args.customer_id)) return { tool, executed: false, autonomy: 'approve', reason: q ? 'no_lead' : 'unavailable' };
      const r = await q.queueLeadPayment(b, { customerId: id(args.customer_id)!, dealId: id(args.deal_id), conversationId: id(args.conversation_id),
        recommendedOffer: str(args.recommended_offer, 200) }, { channelAuto: ctx.channelAuto });
      return { tool, executed: false, autonomy: String((r as any)?.autonomy ?? 'approve'), result: r, reason: (r as any)?.queued ? 'owner_card' : String((r as any)?.reason ?? 'not_queued') };
    }
    const profile = await this.profile(b);
    const autonomy = autonomyFor(tool, profile.ai_autonomy, args, profile.sales_playbook, { channelAuto: ctx.channelAuto });
    let out: WebhookActionResult;
    switch (tool) {
      // The AI already paused the chat, so a person must always get it, whatever the autonomy level.
      case 'hand_off_to_human': out = { tool, executed: true, autonomy, result: await this.handOff(b, args) }; break;
      case 'send_trial_link': {
        if (!isRaqimoSeller({ website_url: profile.website_url }, profile.sales_playbook)) return { tool, executed: false, autonomy, reason: 'not_raqimo_seller' };
        // R3: at 'approve' the action is not dropped — the owner gets ONE pending card (24 h, deduped) to OK it.
        if (autonomy === 'approve') return { tool, executed: false, autonomy, reason: 'needs_approval', result: await this.ownerCard(b, tool, args, 'Send the free 7-day trial link to the lead') };
        if (autonomy !== 'auto') return { tool, executed: false, autonomy, reason: 'needs_approval' };
        const origin = (() => { try { return new URL(String(profile.website_url)).origin; } catch { return 'https://app.raqmio.com'; } })();
        const plan = (PLAN_IDS as readonly string[]).includes(String(args.plan)) ? String(args.plan) : 'pro';
        out = { tool, executed: true, autonomy, result: { url: trialLink(origin, plan, args.social_setup === true), plan, trialDays: 7 } };
        break;
      }
      // The card IS the approval request (only the owner's confirm acts on it), so it is created at any level.
      case 'request_discount_approval': out = { tool, executed: true, autonomy, result: await this.discountCard(b, args, profile.sales_playbook) }; break;
    }
    this.audit()?.record({
      businessId: b, userId: null, action: `ai.action.${tool}`, entity: tool === 'request_discount_approval' ? 'ai_tool_calls' : 'social_conversations',
      entityId: id(args.conversation_id), details: { actor: 'ai', path: 'meta_webhook', autonomy, channelAuto: ctx.channelAuto },
    });
    return out;
  }

  private async profile(b: string): Promise<{ ai_autonomy: unknown; sales_playbook: Record<string, unknown>; website_url: string | null }> {
    const { data } = await this.admin().from('business_profiles').select('ai_autonomy, sales_playbook, website_url').eq('business_id', b).maybeSingle()
      .then((r: any) => r, () => ({ data: null }));
    const p: any = data ?? {};
    return { ai_autonomy: p.ai_autonomy ?? 'approve', sales_playbook: p.sales_playbook && typeof p.sales_playbook === 'object' ? p.sales_playbook : {}, website_url: p.website_url ?? null };
  }

  /** Owner decision 4 (same rules as A3's routeHandoff): complaint → owner; buying → deal owner if sales/admin, else least-busy sales; technical → Onboarding, then Support. */
  private async handOff(b: string, args: Record<string, unknown>) {
    const db = this.admin();
    const scenario: HandoffScenario = handoffScenario(args.reason);
    const conversationId = id(args.conversation_id);
    const dealId = id(args.deal_id);
    const note = str(args.note, 300);
    const owner = await this.notifications.ownerOf(b);
    const { data: members } = await db.from('business_members').select('user_id, role, job_title').eq('business_id', b);
    const roleOf = new Map<string, string>(((members ?? []) as any[]).map((m) => [m.user_id, m.role]));
    let pick: string | null = null;
    let reason = '';
    if (scenario === 'complaint') { pick = owner; reason = 'complaint/refund/legal → owner'; }
    if (!pick && scenario === 'buying' && dealId) {
      const { data: d } = await db.from('deals').select('owner_user_id').eq('business_id', b).eq('id', dealId).maybeSingle();
      const dealOwner = id((d as any)?.owner_user_id);
      if (dealOwner && ['sales', 'admin', 'owner'].includes(roleOf.get(dealOwner) ?? '')) { pick = dealOwner; reason = 'owns the deal'; }
    }
    if (!pick) {
      // R5 (same as A3's routeHandoff): technical → job title Onboarding, then Support, and only then any staff
      // member — a title tier never falls through to "anyone" (SmartAssign reads a plain string as a title).
      const wants: { role: string | null; jobTitle: string | null; titleOnly?: boolean }[] = scenario === 'buying' ? [{ role: 'sales', jobTitle: null }]
        : scenario === 'technical'
          ? [{ role: null, jobTitle: 'Onboarding', titleOnly: true }, { role: null, jobTitle: 'Support', titleOnly: true }, { role: 'staff', jobTitle: null }]
          : [{ role: null, jobTitle: null }];
      const smart = this.smart();
      const team = ((members ?? []) as any[]).map((m) => ({ userId: m.user_id, role: m.role, jobTitle: m.job_title ?? null }));
      for (const [i, w] of wants.entries()) {
        const last = i === wants.length - 1;
        if (smart) {
          const s = await smart.suggest(db, b, w.titleOnly ? (w.jobTitle as string) : { role: w.role, jobTitle: w.jobTitle }).catch(() => null);
          if (s?.pick && (!s.fallback || last)) { pick = s.pick; reason = s.reason; break; }
        } else {
          const jt = (w.jobTitle ?? '').toLowerCase();
          const pool = w.titleOnly ? team.filter((m) => (m.jobTitle ?? '').toLowerCase().includes(jt)) : team;
          const p = pool.length ? pickAssignee(pool, w.titleOnly ? null : w.role, w.jobTitle) : null;
          if (p && (!p.fallback || last)) { pick = p.userId; reason = p.reason; break; }
        }
      }
    }
    // Only a member of THIS business can be assigned.
    if (pick && !roleOf.has(pick) && pick !== owner) pick = null;
    pick = pick ?? owner;
    if (conversationId) {
      await db.from('social_conversations').update({ ...(pick ? { assigned_user_id: pick } : {}), ai_paused: true })
        .eq('business_id', b).eq('id', conversationId);
    }
    const body = `${scenario}${note ? ` — ${note}` : ''}`.slice(0, 400);
    if (pick && pick !== owner) {
      await this.notifications.sendToUser(pick, { titleEn: 'A chat needs you', titleAr: 'محادثة تحتاجك', bodyEn: body, bodyAr: body },
        { type: 'conversation_assigned', kind: 'ai_handoff', href: '/app/social-inbox' }, b).catch(() => undefined);
    }
    if (owner) {
      await this.notifications.sendToUser(owner, { titleEn: 'AI handed a chat to your team', titleAr: 'الذكاء الاصطناعي حوّل محادثة لفريقك', bodyEn: body, bodyAr: body },
        { type: 'conversation_assigned', kind: 'ai_handoff', severity: scenario === 'complaint' ? 'urgent' : 'info', href: '/app/social-inbox' }, b).catch(() => undefined);
    }
    return { conversationId, assignedUserId: pick, scenario, reason, ownerNotified: !!owner };
  }

  /** A pending card for the OWNER (same shape as A3's AgentActionsService.ownerCard), deduped on _idem for 24 h. */
  private async ownerCard(b: string, tool: LiveTool, args: Record<string, unknown>, summary: string) {
    const owner = await this.notifications.ownerOf(b);
    if (!owner) return { pending: false, reason: 'no_owner' };
    const db = this.admin();
    const clean = { customer_id: id(args.customer_id), deal_id: id(args.deal_id), conversation_id: id(args.conversation_id),
      plan: (PLAN_IDS as readonly string[]).includes(String(args.plan)) ? String(args.plan) : 'pro', social_setup: args.social_setup === true };
    const key = idemKey(b, tool, clean);
    const { data: open } = await db.from('ai_tool_calls').select('id').eq('business_id', b).eq('tool_name', tool).eq('status', 'pending')
      .eq('arguments->>_idem', key).gt('expires_at', new Date().toISOString()).limit(1).then((r: any) => r, () => ({ data: null }));
    if (open?.length) return { pending: true, approvalId: (open[0] as any).id, deduped: true };
    const { data: card, error } = await db.from('ai_tool_calls').insert({
      business_id: b, user_id: owner, tool_name: tool, arguments: { ...clean, _idem: key, _from: 'lead_chat' },
      status: 'pending', expires_at: new Date(Date.now() + 24 * 3_600_000).toISOString(),
    }).select('id').single();
    if (error) { this.log.warn(`owner card failed: ${error.code}`); return { pending: false, reason: 'write_failed' }; }
    await this.notifications.sendToUser(owner, { titleEn: 'The AI needs your OK', titleAr: 'الذكاء الاصطناعي يحتاج موافقتك', bodyEn: summary, bodyAr: 'إرسال رابط التجربة المجانية 7 أيام للعميل' },
      { type: 'ai_needs_approval', kind: 'ai_approval', severity: 'warn', toolCallId: (card as any).id, href: '/app/ai' }, b).catch(() => undefined);
    return { pending: true, approvalId: (card as any).id };
  }

  private async discountCard(b: string, args: Record<string, unknown>, playbook: Record<string, unknown>) {
    const kind = ['percent', 'amount', 'annual', 'other'].includes(String(args.kind)) ? String(args.kind) : 'other';
    const value = typeof args.value === 'number' && Number.isFinite(args.value) && args.value > 0 ? args.value : undefined;
    const pre = approvedDiscount(playbook, kind, value);
    if (pre) return { approved: true, preapproved: pre };
    const owner = await this.notifications.ownerOf(b);
    if (!owner) return { approved: false, pending: false, reason: 'no_owner' };
    const db = this.admin();
    const conversationId = id(args.conversation_id);
    const customerRequest = str(args.requested, 300) ?? 'Discount request';
    const cardArgs = { customer_request: customerRequest, untrusted: true, kind, value: value ?? null,
      customer_id: id(args.customer_id), deal_id: id(args.deal_id), conversation_id: conversationId, requested_by: 'ai' };
    // One open card per chat per day (a lead repeating "discount?" must not flood the owner).
    if (conversationId) {
      const since = new Date(Date.now() - 86_400_000).toISOString();
      const { data: open } = await db.from('ai_tool_calls').select('id').eq('business_id', b).eq('tool_name', 'approve_discount').eq('status', 'pending')
        .eq('arguments->>conversation_id', conversationId).gte('created_at', since).limit(1);
      if (open?.length) return { approved: false, pending: true, approvalId: (open[0] as any).id, deduped: true };
    }
    const { data: card, error } = await db.from('ai_tool_calls').insert({
      business_id: b, user_id: owner, tool_name: 'approve_discount',
      // `requested` is what A3's approve_discount reads; it is the customer's own words, labelled as such.
      arguments: { ...cardArgs, requested: `Customer asked: ${customerRequest}`.slice(0, 300), _idem: idemKey(b, 'approve_discount', cardArgs) },
      status: 'pending', expires_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    }).select('id').single();
    if (error) { this.log.warn(`discount card failed: ${error.code}`); return { approved: false, pending: false, reason: 'write_failed' }; }
    await this.notifications.sendToUser(owner, {
      titleEn: 'Discount needs your approval', titleAr: 'خصم يحتاج موافقتك',
      bodyEn: `Customer asked: ${customerRequest}`.slice(0, 300), bodyAr: `طلب العميل: ${customerRequest}`.slice(0, 300),
    }, { type: 'ai_needs_approval', kind: 'discount_approval', severity: 'warn', toolCallId: (card as any).id, href: '/app/crm-deals' }, b).catch(() => undefined);
    return { approved: false, pending: true, approvalId: (card as any).id };
  }
}

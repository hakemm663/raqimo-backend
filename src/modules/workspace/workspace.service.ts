import { entitlementFor, lockedModules } from '../billing/plan-entitlements';
import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { TableRepo, toColumns } from '../../common/db/table-repo';
import { businessToday } from '../../common/time/business-date';
import { EMPLOYEE_ROLES, type BusinessRole } from '../../common/decorators/roles.decorator';
import { ListEventsDto, SaveCollectionDto, UpdateWorkspaceDto } from './workspace.dto';
import {
  BUSINESS_TYPES, BusinessType, MODULES, ModuleKey, ONBOARDING_STEPS, OnboardingStepConfig,
  ROLE_CAN_WRITE, ROLE_MODULES, StepKey, TYPE_PRESETS,
} from './workspace.presets';
import { canReadCollection, canWriteCollection } from './workspace-collections';
import { runInBackground } from '../../common/background';

@Injectable()
export class WorkspaceService {
  constructor(private readonly supabase: SupabaseService) {}

  presets() {
    return { businessTypes: BUSINESS_TYPES, modules: MODULES, typePresets: TYPE_PRESETS, roleModules: ROLE_MODULES, roleCanWrite: ROLE_CAN_WRITE };
  }

  private enabledFor(type: string | null, enabled: string[] | null): ModuleKey[] {
    if (enabled?.length) return enabled.filter((m): m is ModuleKey => (MODULES as readonly string[]).includes(m));
    return TYPE_PRESETS[(type as BusinessType) ?? 'other'] ?? TYPE_PRESETS.other;
  }

  /**
   * Everything a client needs to shape the UI for THIS person in THIS business:
   * their role, the modules switched on, and which of those they may open/edit.
   */
  async context(token: string, userId: string, b: string, role: BusinessRole) {
    const db = this.supabase.forUser(token);
    const [{ data: biz, error }, { data: me }, { data: canSwitch, error: switchError }, { data: receipt }, { data: plan }] = await Promise.all([
      db.from('businesses').select('id, name, business_name, business_type, enabled_modules, default_currency, default_vat_rate, geofence_lat, geofence_lng, geofence_radius_m, logo_url').eq('id', b).maybeSingle(),
      db.from('business_members').select('display_name, job_title').eq('business_id', b).eq('user_id', userId).maybeSingle(),
      db.rpc('can_switch_business_type', { p_business: b }),
      // Its own read, so a database without the column yet never breaks the context.
      db.from('businesses').select('receipt_footer').eq('id', b).maybeSingle(),
      // Best-effort: without it every module reads as included (nothing is locked by an error).
      Promise.resolve(db.rpc('effective_plan', { p_business_id: b })).catch(() => ({ data: null })),
    ]);
    if (error) throw dbError(error);
    runInBackground('workspace.lastActive', () => this.stampActive(userId, b));
    // A member with no work name yet shows as their account name (receipts, tracking).
    let displayName: string | null = me?.display_name ?? null;
    if (!displayName) {
      const { data: profile } = await db.from('profiles').select('full_name').eq('id', userId).maybeSingle();
      displayName = profile?.full_name?.trim() || null;
    }
    // Team & HR self-service (attendance, leave, own profile) is always on once a business has a team.
    const enabled = [...new Set<ModuleKey>([...this.enabledFor(biz?.business_type ?? null, biz?.enabled_modules ?? null), 'attendance'])];
    const allowed = ROLE_MODULES[role] ?? [];
    const writable = ROLE_CAN_WRITE[role] ?? [];
    const modules = enabled.filter((m) => allowed.includes(m));
    return {
      business: {
        id: b, name: biz?.business_name ?? biz?.name ?? null, type: biz?.business_type ?? null, currency: biz?.default_currency ?? 'EGP',
        vatRate: Number(biz?.default_vat_rate ?? 0),
        logoUrl: biz?.logo_url ?? null, onboarded: !!biz?.business_type,
        // The type is picked once at sign-up; after that only Raqimo's own accounts may change it.
        // (Until the lock is in the database — PGRST202, function not found — nothing is locked.)
        canSwitchType: switchError ? (switchError.code === 'PGRST202' || !biz?.business_type) : canSwitch === true,
        receiptFooter: (receipt as { receipt_footer?: string | null } | null)?.receipt_footer ?? null,
        geofence: biz?.geofence_lat != null ? { lat: biz.geofence_lat, lng: biz.geofence_lng, radiusM: biz.geofence_radius_m } : null,
      },
      me: { userId, role, displayName, jobTitle: me?.job_title ?? null, isEmployee: (EMPLOYEE_ROLES as readonly string[]).includes(role) },
      enabledModules: enabled,
      modules: modules.map((key) => ({ key, canWrite: writable.includes(key) })),
      // What the plan includes (plan-entitlements.ts, same source as /billing/access).
      // A locked module stays open — existing records are never hidden — and the UI
      // shows an upgrade prompt there instead.
      plan: plan ? entitlementFor(plan as string).plan : null,
      planModules: plan ? [...entitlementFor(plan as string).modules] : null,
      lockedModules: plan ? lockedModules(modules, plan as string) : [],
    };
  }

  /** Business type, currency and the modules this person can open: the small part of `context` other screens need. */
  async shape(token: string, b: string, role: BusinessRole): Promise<{ type: BusinessType; currency: string; modules: ModuleKey[] }> {
    const { data, error } = await this.supabase.forUser(token).from('businesses').select('business_type, enabled_modules, default_currency').eq('id', b).maybeSingle();
    if (error) throw dbError(error);
    const type = (BUSINESS_TYPES as readonly string[]).includes(data?.business_type) ? data!.business_type as BusinessType : 'other';
    const enabled = new Set<ModuleKey>([...this.enabledFor(type, data?.enabled_modules ?? null), 'attendance']);
    return { type, currency: data?.default_currency ?? 'EGP', modules: (ROLE_MODULES[role] ?? []).filter((m) => enabled.has(m)) };
  }

  /**
   * Remember when this member last opened Raqimo (at most every 15 minutes) —
   * the trial reminder emails skip owners who were here in the last day.
   * Best-effort: never slows down or fails the request.
   */
  private async stampActive(userId: string, b: string) {
    try {
      const cutoff = new Date(Date.now() - 15 * 60_000).toISOString();
      await this.supabase.admin().from('business_members').update({ last_active_at: new Date().toISOString() })
        .eq('business_id', b).eq('user_id', userId).or(`last_active_at.is.null,last_active_at.lt.${cutoff}`);
    } catch { /* ignore */ }
  }

  async update(token: string, b: string, dto: UpdateWorkspaceDto) {
    if (dto.businessType) {
      // Saving the type the business already has is not a change: drop it, so module
      // edits work after the type is locked and the modules aren't reset to the preset.
      const { data: cur } = await this.supabase.forUser(token).from('businesses').select('business_type').eq('id', b).maybeSingle();
      if (cur?.business_type === dto.businessType) dto = { ...dto, businessType: undefined };
    }
    const patch = toColumns(dto, {
      businessType: 'business_type', geofenceLat: 'geofence_lat', geofenceLng: 'geofence_lng', geofenceRadiusM: 'geofence_radius_m',
    });
    if (dto.enabledModules) patch.enabled_modules = [...new Set(dto.enabledModules)];
    else if (dto.businessType) patch.enabled_modules = TYPE_PRESETS[dto.businessType];
    if (dto.clearGeofence) { patch.geofence_lat = null; patch.geofence_lng = null; }
    const { error } = await this.supabase.forUser(token).from('businesses').update(patch).eq('id', b);
    if (error) throw dbError(error);
    return this.presetsFor(token, b);
  }

  private async presetsFor(token: string, b: string) {
    const { data } = await this.supabase.forUser(token).from('businesses')
      .select('business_type, enabled_modules, geofence_lat, geofence_lng, geofence_radius_m').eq('id', b).maybeSingle();
    return data;
  }

  /** Business activity feed (deal stages, orders, deliveries, tasks). Field roles see only their own. */
  events(token: string, b: string, q: ListEventsDto) {
    return new TableRepo(this.supabase.forUser(token), 'business_events', b).list({
      eq: { entity_type: q.entityType, entity_id: q.entityId },
      order: { column: 'created_at', ascending: false },
      limit: q.limit ?? 30, offset: q.offset,
    });
  }

  /**
   * "My day": the few numbers an employee or owner should act on now. Each
   * count runs under the caller's RLS, so a courier's numbers are a courier's.
   */
  async today(token: string, userId: string, b: string, role: BusinessRole) {
    const db = this.supabase.forUser(token);
    const today = businessToday();
    const count = async (q: any) => { const { count: n, error } = await q; if (error) throw dbError(error); return n ?? 0; };
    const head = (t: string) => db.from(t).select('id', { count: 'exact', head: true }).eq('business_id', b);
    const allowed = ROLE_MODULES[role] ?? [];
    const manager = role === 'owner' || role === 'admin';
    const mine = () => head('tasks').eq('assignee_user_id', userId).not('status', 'in', '(done,cancelled)');
    const lowStock = async () => {
      const { data, error } = await db.from('products').select('stock_qty, low_stock_threshold').eq('business_id', b).eq('track_stock', true).eq('is_active', true);
      if (error) throw dbError(error);
      return (data ?? []).filter((p: any) => Number(p.stock_qty) <= Number(p.low_stock_threshold ?? 5)).length;
    };
    // Side by side: this is on the first screen of the app, and ten counts in a row made it wait.
    const jobs: Array<[string, boolean, () => Promise<number>]> = [
      ['myOpenTasks', true, () => count(mine())],
      ['myOverdueTasks', true, () => count(mine().lt('due_date', today))],
      ['activeDeliveries', allowed.includes('deliveries'), () => count(head('deliveries').not('status', 'in', '(delivered,cancelled,failed)'))],
      ['openDeals', allowed.includes('crm'), () => count(head('deals').not('stage', 'in', '(won,lost)'))],
      ['followUpsDue', allowed.includes('crm'), () => count(head('activities').is('done_at', null).lte('due_at', new Date().toISOString()))],
      ['ordersToFulfil', allowed.includes('orders'), () => count(head('orders').in('status', ['confirmed', 'fulfilling', 'ready']))],
      ['lowStock', allowed.includes('inventory'), lowStock],
      ['pendingLeave', manager, () => count(head('leave_requests').eq('status', 'pending'))],
    ];
    const wanted = jobs.filter(([, on]) => on);
    const values = await Promise.all(wanted.map(([, , run]) => run()));
    const out: Record<string, number | null> = Object.fromEntries(wanted.map(([k], i) => [k, values[i]]));
    return out;
  }

  /**
   * The module collections this caller may read: { name: { data, version } }.
   * RLS (migration 20261222001200) is the gate; the role filter here is defence in depth for a DB that
   * has not got that migration yet (G2).
   */
  async state(token: string, b: string, role: BusinessRole | null = null) {
    const { data, error } = await this.supabase.forUser(token).from('workspace_collections')
      .select('collection, data, version, updated_at').eq('business_id', b);
    if (error) throw dbError(error);
    const collections: Record<string, { data: unknown; version: number; updatedAt: string }> = {};
    for (const r of data ?? []) {
      if (role && !canReadCollection(r.collection, role)) continue;
      collections[r.collection] = { data: r.data, version: Number(r.version), updatedAt: r.updated_at };
    }
    return { collections };
  }

  /** Optimistic save of one collection; 409 version_conflict when someone saved first; 403 collection_forbidden for a role that may not save it. */
  async saveCollection(token: string, b: string, collection: string, dto: SaveCollectionDto, role: BusinessRole | null = null) {
    if (!/^[a-zA-Z][a-zA-Z0-9]{1,48}$/.test(collection)) throw new BadRequestException('Unknown workspace module.');
    if (role && !canWriteCollection(collection, role)) {
      throw new ForbiddenException({ code: 'collection_forbidden', message: 'Your role cannot save this module.' });
    }
    const { data, error } = await this.supabase.forUser(token).rpc('workspace_save', {
      p_business_id: b, p_collection: collection, p_data: dto.data ?? [], p_expected: dto.expectedVersion,
    });
    if (error) throw dbError(error);
    return { collection, version: Number(data) };
  }

  // ── Onboarding ───────────────────────────────────────────────────────────────

  async onboardingSteps(token: string, businessId: string) {
    const db = this.supabase.forUser(token);
    const { data: biz, error } = await db
      .from('businesses')
      .select('name, phone, email, business_type, onboarding_skipped_steps')
      .eq('id', businessId)
      .single();
    if (error) throw dbError(error);

    const type = ((biz?.business_type as BusinessType) ?? 'other') as (BusinessType | 'other');
    const configs: OnboardingStepConfig[] = ONBOARDING_STEPS[type] ?? ONBOARDING_STEPS.other;
    const skipped = new Set<string>((biz?.onboarding_skipped_steps as string[]) ?? []);

    const checks = await this.runOnboardingChecks(db, businessId, biz, configs);

    const steps = configs.map((c) => ({
      key: c.key,
      labelEn: c.labelEn,
      labelAr: c.labelAr,
      required: c.required,
      module: c.module ?? null,
      status: skipped.has(c.key) ? 'skipped' : (checks[c.key] ? 'completed' : 'pending'),
    }));

    const totalSteps = steps.length;
    const completedCount = steps.filter((s) => s.status === 'completed').length;
    const requiredCompleted = steps.filter((s) => s.required && s.status === 'completed').length;
    const requiredTotal = steps.filter((s) => s.required).length;
    const completionPercentage = totalSteps ? Math.round((completedCount / totalSteps) * 100) : 0;
    const isFullyOnboarded = requiredCompleted === requiredTotal;
    const nextAction = steps.find((s) => s.status === 'pending');

    return {
      businessType: type,
      onboardingStatus: completedCount === 0 ? 'not_started' : isFullyOnboarded ? 'completed' : 'in_progress',
      completionPercentage,
      isFullyOnboarded,
      steps,
      nextAction: nextAction?.key ?? null,
    };
  }

  async skipStep(token: string, businessId: string, stepKey: string) {
    const db = this.supabase.forUser(token);
    const { data: biz } = await db
      .from('businesses')
      .select('business_type, onboarding_skipped_steps')
      .eq('id', businessId)
      .single();

    const type = ((biz?.business_type as BusinessType) ?? 'other') as (BusinessType | 'other');
    const configs = ONBOARDING_STEPS[type] ?? ONBOARDING_STEPS.other;
    if (!configs.some((c) => c.key === stepKey)) {
      throw new BadRequestException(`Step "${stepKey}" is not part of this business type's onboarding.`);
    }
    const skipped: string[] = (biz?.onboarding_skipped_steps as string[]) ?? [];
    if (!skipped.includes(stepKey)) skipped.push(stepKey);

    const { error } = await db.from('businesses').update({ onboarding_skipped_steps: skipped }).eq('id', businessId);
    if (error) throw dbError(error);
    return this.onboardingSteps(token, businessId);
  }

  async unskipStep(token: string, businessId: string, stepKey: string) {
    const db = this.supabase.forUser(token);
    const { data: biz } = await db
      .from('businesses').select('onboarding_skipped_steps').eq('id', businessId).single();
    const skipped = ((biz?.onboarding_skipped_steps as string[]) ?? []).filter((k) => k !== stepKey);
    const { error } = await db.from('businesses').update({ onboarding_skipped_steps: skipped }).eq('id', businessId);
    if (error) throw dbError(error);
    return this.onboardingSteps(token, businessId);
  }

  private async runOnboardingChecks(
    db: ReturnType<typeof this.supabase.forUser>,
    businessId: string,
    biz: any,
    configs: OnboardingStepConfig[],
  ): Promise<Record<string, boolean>> {
    const neededKeys = new Set(configs.map((c) => c.key));
    const countHead = (table: string) =>
      db.from(table).select('id', { count: 'exact', head: true }).eq('business_id', businessId);

    const results: Record<string, boolean> = {};

    // business_profile: has phone or email set
    if (neededKeys.has('business_profile')) {
      results['business_profile'] = !!(biz?.phone || biz?.email);
    }

    const checks: Array<[StepKey, () => Promise<number>]> = [];
    if (neededKeys.has('first_product'))   checks.push(['first_product',   async () => { const { count } = await countHead('products');   return count ?? 0; }]);
    if (neededKeys.has('first_customer'))  checks.push(['first_customer',  async () => { const { count } = await countHead('customers');  return count ?? 0; }]);
    if (neededKeys.has('first_invoice'))   checks.push(['first_invoice',   async () => { const { count } = await db.from('invoices').select('id', { count: 'exact', head: true }).eq('business_id', businessId).not('status', 'in', '(draft,void)'); return count ?? 0; }]);
    if (neededKeys.has('first_proposal'))  checks.push(['first_proposal',  async () => { const { count } = await countHead('proposals');  return count ?? 0; }]);
    if (neededKeys.has('first_project'))   checks.push(['first_project',   async () => { const { count } = await countHead('projects');   return count ?? 0; }]);
    if (neededKeys.has('first_order'))     checks.push(['first_order',     async () => { const { count } = await countHead('orders');     return count ?? 0; }]);
    if (neededKeys.has('first_payment'))   checks.push(['first_payment',   async () => { const { count } = await countHead('payments');   return count ?? 0; }]);
    if (neededKeys.has('first_delivery'))  checks.push(['first_delivery',  async () => { const { count } = await countHead('deliveries'); return count ?? 0; }]);
    if (neededKeys.has('configure_stock')) checks.push(['configure_stock', async () => { const { count } = await db.from('products').select('id', { count: 'exact', head: true }).eq('business_id', businessId).eq('track_stock', true); return count ?? 0; }]);
    if (neededKeys.has('invite_team'))     checks.push(['invite_team',     async () => { const { count } = await db.from('business_members').select('id', { count: 'exact', head: true }).eq('business_id', businessId); return count ?? 0; }]);
    if (neededKeys.has('connect_channel')) checks.push(['connect_channel', async () => { const { count } = await countHead('social_channels'); return count ?? 0; }]);

    await Promise.all(
      checks.map(async ([key, fn]) => {
        const n = await fn().catch(() => 0);
        results[key] = key === 'invite_team' ? n > 1 : n > 0;
      }),
    );

    return results;
  }
}

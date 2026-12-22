import { BadRequestException, Body, Controller, Injectable, NotFoundException, Post, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { replyLanguage } from '../../common/language';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { isMissingRelation } from '../businesses/sales-context';
import { metaConfig } from './meta';
import { SimulateLeadDto } from './social.dto';
import { SocialService } from './social.service';
import { catalogFrom, plannedActions, readSalesResult, recordQualification, ReplyTurn, salesBlock, serverQualification } from './sales-mode';
import { autonomyFor, cleanAnswers, guardLinkPromise } from '../ai/agent-actions.business';
import { boundedObject } from '../businesses/sales-context';

/**
 * POST /ai/simulate-lead — talk to the AI salesperson as if you were a lead, with the SAME request the
 * live inbox sends to the agent (/v1/reply, sales mode). Dry run by construction: this class has no
 * Meta token, no channel, no deliver() and no e-mail — it can only call the agent and, with
 * `apply: true` + customerId, write that lead's qualification (lead fields only). Everything is read
 * with the caller's JWT (RLS).
 */
@Injectable()
export class SalesSimulatorService {
  constructor(private readonly supabase: SupabaseService, private readonly social: SocialService) {}

  async simulate(token: string, userId: string, businessId: string, dto: SimulateLeadDto) {
    if (dto.apply && !dto.customerId) throw new BadRequestException('Pick the lead (customerId) to apply the result to.');
    const c = metaConfig();
    if (!c.agentUrl || !c.agentKey) throw new ServiceUnavailableException('Raqimo AI is not connected yet.');
    const db = this.supabase.forUser(token);

    if (dto.customerId) {
      const { data: cust, error } = await db.from('customers').select('id').eq('business_id', businessId).eq('id', dto.customerId).maybeSingle();
      if (error) throw dbError(error);
      if (!cust) throw new NotFoundException('Lead not found.');
    }
    const [{ data: biz }, { data: products, error: productsErr }] = await Promise.all([
      db.from('businesses').select('name, default_currency').eq('id', businessId).maybeSingle(),
      // select('*'): products has no `description` column today; catalogFrom() reads it only if present.
      db.from('products').select('*').eq('business_id', businessId).limit(60),
    ]);
    if (productsErr) throw dbError(productsErr);
    const history: ReplyTurn[] = [
      ...(dto.history ?? []).map((t) => ({ role: t.role === 'lead' ? 'customer' as const : 'business' as const, text: t.content.slice(0, 1000) })),
      { role: 'customer', text: dto.message.slice(0, 1000) },
    ];
    const sales = await salesBlock(db, businessId, history, dto.customerId ?? null);
    // Q3: a dry run with no stored lead carries the previous turn's answers (untrusted → cleanAnswers + 4000-char cap).
    const carried = !dto.customerId && dto.answers ? boundedObject(cleanAnswers(dto.answers), 4000) : null;
    if (sales && carried && Object.keys(carried).length) sales.qualification = { ...(sales.qualification ?? { fit: 'unknown', stage: 'qualifying', fit_score: null }), answers: carried } as any;
    const payload = {
      channel: dto.channel ?? 'whatsapp',
      business: { name: biz?.name ?? 'Business', currency: biz?.default_currency ?? 'EGP' },
      customer_name: dto.leadName ?? undefined,
      catalog: catalogFrom(products),
      messages: history.slice(-30),
      language: replyLanguage(dto.message),
      ...(sales ? { sales } : {}),
    };
    const res = await this.social.callAgent(`${c.agentUrl}/v1/reply`, c.agentKey, payload);
    if (!res.ok) throw new ServiceUnavailableException({ error: res.reason, message: 'Raqimo AI is busy right now. Try again in a moment.' });
    const a = res.data;
    const sr = readSalesResult(a);

    // Server verdict on what the lead said (stored answers + this turn), same rules as the live inbox.
    let applied = false;
    let verdict = null as ReturnType<typeof serverQualification> | null;
    if (sr.model) {
      if (dto.apply && dto.customerId) {
        const r = await recordQualification(db, { businessId, customerId: dto.customerId, conversationId: null, model: sr.model, sales, source: 'ai', userId });
        if (r.error) {
          if (isMissingRelation(r.error)) throw new ServiceUnavailableException('Lead qualification is not available yet on this server (database update pending).');
          throw dbError(r.error);
        }
        applied = true;
        verdict = r.verdict;
      } else {
        verdict = serverQualification(sales?.qualification?.answers, sr.model, sales);
      }
    }
    const q = verdict;
    // Report only: what the live inbox would run next (A3's runAuto), with the autonomy it would get on
    // this business's channel of that platform. Nothing here executes, records or sends.
    const wouldRun = await this.wouldRun(db, businessId, dto, a, q);
    return {
      dryRun: true, sent: false, applied,
      // F1: same backstop as the live inbox — a link is promised only when the SERVER's next step is a link.
      reply: guardLinkPromise(String(a.reply ?? ''), a.handoff ? { type: 'handoff' } : (q?.next_action ?? sr.nextAction)) ?? '', intent: a.intent ?? 'other', handoff: !!a.handoff, handoffReason: a.handoff_reason ?? null,
      confidence: typeof a.confidence === 'number' ? a.confidence : null, language: a.language ?? null,
      lead: a.lead ?? null,
      qualification: q ? {
        answers: q.answers, fit: q.fit, fit_score: q.fit_score, fitScore: q.fit_score, stage: q.stage,
        ready_to_buy: q.stage === 'ready_to_buy', recommended_offer: q.recommended_offer,
        next_action: q.next_action, nextAction: q.next_action, missing_questions: q.missing_questions,
      } : null,
      agentNextAction: sr.nextAction,
      salesMode: !!sales,
      knowledgeUsed: (sales?.knowledge ?? []).map((k) => ({ title: k.title, sourceUrl: k.source_url })),
      wouldRun,
    };
  }

  private async wouldRun(db: ReturnType<SupabaseService['forUser']>, businessId: string, dto: SimulateLeadDto, a: any, q: ReturnType<typeof serverQualification> | null) {
    const planned = plannedActions(a, q, dto.message, { customerId: dto.customerId ?? null, conversationId: null });
    if (!planned.length) return [];
    const platform = dto.channel ?? 'whatsapp';
    const [{ data: prof }, { data: chans }] = await Promise.all([
      db.from('business_profiles').select('ai_autonomy, sales_playbook').eq('business_id', businessId).maybeSingle().then((r: any) => r, () => ({ data: null })),
      db.from('social_channels').select('ai_mode').eq('business_id', businessId).eq('platform', platform).eq('status', 'active'),
    ]);
    const channelAuto = (Array.isArray(chans) ? chans : []).some((c: any) => c?.ai_mode === 'auto');
    return planned.map((p) => ({
      tool: p.tool, args: p.args,
      autonomy: autonomyFor(p.tool, (prof as any)?.ai_autonomy, p.args, (prof as any)?.sales_playbook ?? {}, { channelAuto }),
      channelAuto, executed: false,
    }));
  }
}

/** Agreed with A3: /ai/* route served from the social module (ai.controller.ts stays A3's). */
@ApiTags('ai')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('ai')
@UseGuards(BusinessScopeGuard)
export class SalesSimulatorController {
  constructor(private readonly sim: SalesSimulatorService) {}

  @ApiOperation({ summary: 'Dry-run the AI salesperson on a pretend lead message. Never sends anything.' })
  @Roles('admin', 'sales')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('simulate-lead') simulate(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: SimulateLeadDto) {
    return this.sim.simulate(u.accessToken, u.id, b, dto);
  }
}

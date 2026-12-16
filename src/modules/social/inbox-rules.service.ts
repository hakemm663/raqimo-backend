import { Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { AssignmentRuleDto } from './social.dto';

const RULE_COLS = 'id, channel_id, enabled, strategy, member_ids, prefer_customer_owner, skip_on_leave, sla_minutes, last_assigned_user_id, updated_at';

/**
 * Who receives new chats (per channel, or the business default) and how fast the
 * team should answer. Assignment and SLA alerts run in the database; this only
 * edits the rules (owner/admin, RLS) and reads the live inbox numbers.
 */
@Injectable()
export class InboxRulesService {
  constructor(private readonly supabase: SupabaseService) {}

  async list(token: string, b: string) {
    const { data, error } = await this.supabase.forUser(token).from('social_assignment_rules')
      .select(RULE_COLS).eq('business_id', b).order('channel_id', { ascending: true, nullsFirst: true });
    if (error) throw dbError(error);
    return data ?? [];
  }

  /** One rule per scope: `channelId` null = the business default. Creates or replaces it. */
  async upsert(token: string, b: string, dto: AssignmentRuleDto) {
    const db = this.supabase.forUser(token);
    const row = {
      enabled: dto.enabled ?? true,
      strategy: dto.strategy ?? 'round_robin',
      member_ids: [...new Set(dto.memberIds)],
      prefer_customer_owner: dto.preferCustomerOwner ?? true,
      skip_on_leave: dto.skipOnLeave ?? true,
      sla_minutes: dto.slaMinutes ?? null,
    };
    let find = db.from('social_assignment_rules').select('id').eq('business_id', b);
    find = dto.channelId ? find.eq('channel_id', dto.channelId) : find.is('channel_id', null);
    const { data: existing, error: e1 } = await find.maybeSingle();
    if (e1) throw dbError(e1);
    const q = existing
      ? db.from('social_assignment_rules').update(row).eq('business_id', b).eq('id', existing.id)
      : db.from('social_assignment_rules').insert({ ...row, business_id: b, channel_id: dto.channelId ?? null });
    const { data, error } = await q.select(RULE_COLS).single();
    if (error) throw dbError(error);
    return data;
  }

  async remove(token: string, b: string, id: string) {
    const { data, error } = await this.supabase.forUser(token).from('social_assignment_rules').delete()
      .eq('business_id', b).eq('id', id).select('id');
    if (error) throw dbError(error);
    if (!data?.length) throw new NotFoundException('Rule not found.');
    return { id, deleted: true };
  }

  async stats(token: string, b: string) {
    const { data, error } = await this.supabase.forUser(token).rpc('social_inbox_stats', { p_business: b });
    if (error) throw dbError(error);
    return data;
  }
}

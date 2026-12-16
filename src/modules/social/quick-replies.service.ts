import { Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { QuickReplyDto } from './social.dto';

/** Saved answers the team reuses in the Social Inbox ("/price", "/address"). RLS: read team, write owner/admin/sales. */
@Injectable()
export class QuickRepliesService {
  constructor(private readonly supabase: SupabaseService) {}

  async list(token: string, b: string) {
    const { data, error } = await this.supabase.forUser(token).from('social_quick_replies')
      .select('id, shortcut, body, updated_at').eq('business_id', b).order('shortcut');
    if (error) throw dbError(error);
    return data ?? [];
  }

  async create(token: string, b: string, dto: QuickReplyDto) {
    const { data, error } = await this.supabase.forUser(token).from('social_quick_replies')
      .insert({ business_id: b, shortcut: dto.shortcut, body: dto.body.trim() }).select('id, shortcut, body, updated_at').single();
    if (error) throw dbError(error);
    return data;
  }

  async update(token: string, b: string, id: string, dto: QuickReplyDto) {
    const { data, error } = await this.supabase.forUser(token).from('social_quick_replies')
      .update({ shortcut: dto.shortcut, body: dto.body.trim(), updated_at: new Date().toISOString() })
      .eq('business_id', b).eq('id', id).select('id, shortcut, body, updated_at').maybeSingle();
    if (error) throw dbError(error);
    if (!data) throw new NotFoundException('Quick reply not found.');
    return data;
  }

  async remove(token: string, b: string, id: string) {
    const { error } = await this.supabase.forUser(token).from('social_quick_replies').delete().eq('business_id', b).eq('id', id);
    if (error) throw dbError(error);
    return { ok: true };
  }
}

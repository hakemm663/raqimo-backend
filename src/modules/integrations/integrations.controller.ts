import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { SupabaseService } from '../../supabase/supabase.service';
import { dbError } from '../../common/db/db-error';
import { loadEnv } from '../../config/env';
import { metaConfig, webhookUrl } from '../social/meta';

type State = 'connected' | 'attention' | 'not_connected' | 'test_mode';

/**
 * Settings → Integrations: what this business is really connected to (no
 * secrets, only booleans/modes) and the webhook delivery log. Every value is
 * read live from env + the business's own rows (RLS).
 */
@ApiTags('integrations')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('integrations')
@UseGuards(BusinessScopeGuard)
@Roles('viewer')
export class IntegrationsController {
  constructor(private readonly supabase: SupabaseService) {}

  @ApiOperation({ summary: 'Live connection status of every integration' })
  @Get('overview')
  async overview(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    const env = loadEnv();
    const meta = metaConfig();
    const db = this.supabase.forUser(u.accessToken);
    const [{ data: channels, error }, { data: sub }] = await Promise.all([
      db.from('social_channels').select('platform, name, status').eq('business_id', b),
      db.from('subscriptions').select('plan, status').eq('business_id', b).maybeSingle(),
    ]);
    if (error) throw dbError(error);
    const chans = (channels ?? []) as { platform: string; name: string; status: string }[];
    const channel = (p: string) => {
      const list = chans.filter((c) => c.platform === p);
      const state: State = !list.length ? 'not_connected' : list.some((c) => c.status === 'error') ? 'attention' : 'connected';
      return { state, detail: list.map((c) => c.name).join(', ') || null };
    };
    const paymobReady = env.PAYMOB_ENABLED && !!env.PAYMOB_SECRET_KEY && !!env.PAYMOB_CARD_INTEGRATION_ID;
    const items: { id: string; category: string; state: State; detail: string | null; section: string }[] = [
      { id: 'messenger', category: 'social', ...channel('messenger'), section: 'social-channels' },
      { id: 'instagram', category: 'social', ...channel('instagram'), section: 'social-channels' },
      { id: 'whatsapp', category: 'social', ...channel('whatsapp'), section: 'social-channels' },
      { id: 'ai_agent', category: 'ai', state: env.AI_AGENT_URL && env.AI_AGENT_KEY ? 'connected' : 'not_connected', detail: null, section: 'ai' },
      {
        id: 'paymob', category: 'payments',
        state: !paymobReady ? 'not_connected' : /_test_/.test(env.PAYMOB_SECRET_KEY ?? '') ? 'test_mode' : 'connected',
        detail: sub ? `${(sub as any).plan} · ${(sub as any).status}` : null, section: 'settings-plan',
      },
      { id: 'eta', category: 'tax', state: env.ETA_ENABLED ? (env.ETA_ENVIRONMENT === 'production' ? 'connected' : 'test_mode') : 'not_connected', detail: null, section: 'settings-workspace' },
      { id: 'email', category: 'messaging', state: env.MAILJET_API_KEY ? 'connected' : 'not_connected', detail: env.MAIL_FROM_EMAIL, section: 'settings-workspace' },
      { id: 'push', category: 'messaging', state: env.FIREBASE_PROJECT_ID && env.FIREBASE_PRIVATE_KEY ? 'connected' : 'not_connected', detail: null, section: 'settings-workspace' },
    ];
    return { items, metaConfigured: !!(meta.appId && meta.appSecret && meta.verifyToken), apiBase: meta.apiBase || null };
  }

  @ApiOperation({ summary: 'Webhook endpoints and the latest deliveries Raqimo received for this business' })
  @Get('webhooks')
  async webhooks(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query('limit') limit?: string) {
    const env = loadEnv();
    const meta = metaConfig();
    const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const { data, error } = await this.supabase.forUser(u.accessToken).from('business_events')
      .select('id, kind, data, created_at').eq('business_id', b).eq('entity_type', 'webhook')
      .order('created_at', { ascending: false }).limit(n);
    if (error) throw dbError(error);
    const events = data ?? [];
    const last = (prefix: string) => events.find((e: any) => String(e.kind).startsWith(prefix))?.created_at ?? null;
    const base = meta.apiBase ? `${meta.apiBase}/${meta.prefix}` : null;
    return {
      endpoints: [
        { id: 'meta', url: meta.apiBase ? webhookUrl(meta) : null, configured: !!(meta.appSecret && meta.verifyToken), lastEventAt: last('meta.') },
        { id: 'paymob', url: env.PAYMOB_NOTIFICATION_URL ?? (base ? `${base}/billing/webhook/paymob` : null), configured: !!env.PAYMOB_HMAC_SECRET, lastEventAt: last('paymob.') },
      ],
      events,
    };
  }
}

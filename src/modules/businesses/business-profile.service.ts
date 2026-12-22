import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { SupabaseService } from '../../supabase/supabase.service';
import { AuditService } from '../../common/audit/audit.service';
import { dbError } from '../../common/db/db-error';
import { runInBackground } from '../../common/background';
import { BusinessRole } from '../../common/decorators/roles.decorator';
import { ListKnowledgeDto, ManualKnowledgeDto, UpdateBusinessProfileDto } from './profile.dto';
import { isMissingRelation, normaliseQuestions } from './sales-context';
import { crawlSite, CrawlOptions, KnowledgeChunk } from './knowledge/crawler';
import { assertSafeUrl, UnsafeUrlError } from './knowledge/safe-fetch';

/** A crawl stuck in 'learning' longer than this (process died mid-crawl) may be restarted. */
const STALE_LEARNING_MS = 10 * 60_000;
const NOT_READY = 'Business & AI knowledge is not available yet on this server (database update pending).';

/** Errors safe to show (generic on purpose: no blind-SSRF oracle about internal hosts / ports). */
const PUBLIC_CRAWL_ERROR: Record<string, string> = {
  invalid_url: 'That is not a valid web address.',
  https_only: 'Only https:// websites can be learned.',
  credentials: 'Web addresses with a username or password are not allowed.',
  port: 'Only websites on the standard https port can be learned.',
  redirect_off_origin: 'The website redirected to a different site; only the same site is learned.',
};
const GENERIC_CRAWL_ERROR = 'We could not read that website. Check the address is public and try again.';

type ProfileRow = {
  business_id: string; website_url: string | null; about: string | null; ideal_customer: string | null;
  qualifying_questions: unknown; sales_playbook: Record<string, unknown> | null; ai_autonomy: string;
  knowledge_status: string; knowledge_error: string | null; knowledge_pages: number | null;
  knowledge_updated_at: string | null; updated_at?: string | null;
};

/** camelCase API shape (web + agent tool get_business_profile). */
export function presentProfile(row: Partial<ProfileRow> | null) {
  return {
    websiteUrl: row?.website_url ?? null,
    about: row?.about ?? null,
    idealCustomer: row?.ideal_customer ?? null,
    qualifyingQuestions: normaliseQuestions(row?.qualifying_questions),
    salesPlaybook: row?.sales_playbook ?? {},
    aiAutonomy: (row?.ai_autonomy ?? 'approve') as 'suggest' | 'approve' | 'auto',
    knowledgeStatus: (row?.knowledge_status ?? 'idle') as 'idle' | 'learning' | 'ready' | 'failed',
    knowledgeError: row?.knowledge_error ?? null,
    knowledgePages: row?.knowledge_pages ?? 0,
    knowledgeUpdatedAt: row?.knowledge_updated_at ?? null,
    updatedAt: row?.updated_at ?? null,
  };
}

const PROFILE_COLS = 'business_id, website_url, about, ideal_customer, qualifying_questions, sales_playbook, ai_autonomy, knowledge_status, knowledge_error, knowledge_pages, knowledge_updated_at, updated_at';

/**
 * The business's AI brief (business_profiles) and what the AI learned (business_knowledge).
 * Every read and write goes through the caller's JWT (RLS: members read, owner/admin write,
 * owner-only ai_autonomy in the DB trigger). The website crawl runs after the response and
 * keeps using the caller's token — never the service role.
 */
@Injectable()
export class BusinessProfileService {
  private readonly log = new Logger('BusinessProfile');
  /** Test seam: crawler options (fetcher / resolver). */
  crawlOptions: CrawlOptions = {};

  constructor(private readonly supabase: SupabaseService, private readonly audit: AuditService) {}

  async get(token: string, businessId: string) {
    const { data, error } = await this.supabase.forUser(token).from('business_profiles').select(PROFILE_COLS).eq('business_id', businessId).maybeSingle();
    if (error) {
      if (isMissingRelation(error)) return { ...presentProfile(null), available: false };
      throw dbError(error);
    }
    return { ...presentProfile(data as ProfileRow | null), available: true };
  }

  async update(token: string, userId: string, businessId: string, role: BusinessRole, dto: UpdateBusinessProfileDto) {
    const db = this.supabase.forUser(token);
    const { data: cur, error: curErr } = await db.from('business_profiles').select('ai_autonomy, sales_playbook').eq('business_id', businessId).maybeSingle();
    if (curErr) {
      if (isMissingRelation(curErr)) throw new ServiceUnavailableException({ error: 'feature_unavailable', message: NOT_READY });
      throw dbError(curErr);
    }
    const ownerOnly = () => new ForbiddenException({ error: 'ai_autonomy_owner_only', message: 'Only the business owner can change how much the AI may do on its own.' });
    const isOwner = role === 'owner';
    const patch: Record<string, unknown> = {};
    if (dto.websiteUrl !== undefined) patch.website_url = dto.websiteUrl ? assertSafeUrl(dto.websiteUrl).toString().slice(0, 2048) : null;
    if (dto.about !== undefined) patch.about = dto.about || null;
    if (dto.idealCustomer !== undefined) patch.ideal_customer = dto.idealCustomer || null;
    if (dto.qualifyingQuestions !== undefined) {
      const keys = dto.qualifyingQuestions.map((q) => q.key);
      if (new Set(keys).size !== keys.length) throw new BadRequestException('Each qualifying question needs a different key.');
      patch.qualifying_questions = dto.qualifyingQuestions.map((q) => ({ key: q.key, question: q.question, ...(q.required ? { required: true } : {}) }));
    }
    if (dto.salesPlaybook !== undefined) {
      const playbook: Record<string, unknown> = { ...dto.salesPlaybook };
      // auto_send_payment_links is owner-only (DB trigger): a non-owner's save keeps the stored value.
      if (!isOwner) {
        const stored = (cur?.sales_playbook ?? {}) as Record<string, unknown>;
        if ('auto_send_payment_links' in playbook && playbook.auto_send_payment_links !== stored.auto_send_payment_links) throw ownerOnly();
        delete playbook.auto_send_payment_links;
        if ('auto_send_payment_links' in stored) playbook.auto_send_payment_links = stored.auto_send_payment_links;
      }
      patch.sales_playbook = playbook;
    }
    if (dto.aiAutonomy !== undefined) {
      const current = cur?.ai_autonomy ?? 'approve';
      if (!isOwner && dto.aiAutonomy !== current) throw ownerOnly();
      if (isOwner || !cur) patch.ai_autonomy = dto.aiAutonomy; // unchanged values are left out for non-owners
    }
    if (!isOwner && !cur && patch.ai_autonomy !== undefined && patch.ai_autonomy !== 'approve') throw ownerOnly();

    // UPDATE when the row exists (the trigger then only compares old vs new), INSERT the first time.
    const q = cur
      ? db.from('business_profiles').update(patch).eq('business_id', businessId)
      : db.from('business_profiles').insert({ business_id: businessId, ...patch });
    const { data, error } = await q.select(PROFILE_COLS).single();
    if (error) {
      if (isMissingRelation(error)) throw new ServiceUnavailableException({ error: 'feature_unavailable', message: NOT_READY });
      if (error.code === 'P0001' && error.hint === 'ai_autonomy_owner_only') throw ownerOnly();
      throw dbError(error);
    }
    this.audit.record({
      businessId, userId, action: 'business.profile_update', entity: 'business_profiles', entityId: businessId,
      details: { fields: Object.keys(patch), ...(dto.aiAutonomy !== undefined ? { aiAutonomy: dto.aiAutonomy } : {}) },
    });
    return presentProfile(data as ProfileRow);
  }

  // ── Website learning ──────────────────────────────────────────────────────

  /**
   * Starts learning a website (same origin, ≤ 15 pages, robots.txt honoured, SSRF-guarded).
   * Returns at once with status 'learning'; GET /businesses/profile shows progress.
   */
  async learn(token: string, userId: string, businessId: string, rawUrl?: string) {
    const db = this.supabase.forUser(token);
    const { data: cur, error } = await db.from('business_profiles').select('website_url, knowledge_status, updated_at').eq('business_id', businessId).maybeSingle();
    if (error) {
      if (isMissingRelation(error)) throw new ServiceUnavailableException({ error: 'feature_unavailable', message: NOT_READY });
      throw dbError(error);
    }
    const target = rawUrl ?? cur?.website_url;
    if (!target) throw new BadRequestException('Add your website address first.');
    let url: URL;
    try { url = assertSafeUrl(target); } catch (e) {
      throw new BadRequestException({ error: 'url_not_allowed', message: e instanceof UnsafeUrlError ? (PUBLIC_CRAWL_ERROR[e.code] ?? GENERIC_CRAWL_ERROR) : GENERIC_CRAWL_ERROR });
    }
    if (cur?.knowledge_status === 'learning' && Date.now() - Date.parse(cur.updated_at ?? '') < STALE_LEARNING_MS) {
      throw new ConflictException({ error: 'learning_in_progress', message: 'Raqimo is already learning your website. This takes up to two minutes.' });
    }

    const start: Record<string, unknown> = { business_id: businessId, knowledge_status: 'learning', knowledge_error: null };
    if (!cur?.website_url) start.website_url = url.toString();
    const { error: upErr } = await db.from('business_profiles').upsert(start, { onConflict: 'business_id' });
    if (upErr) throw dbError(upErr);
    this.audit.record({ businessId, userId, action: 'business.knowledge_learn', entity: 'business_knowledge', entityId: businessId, details: { origin: url.origin } });

    runInBackground(`learn website ${businessId}`, () => this.crawlAndStore(token, userId, businessId, url.toString()));
    return { status: 'learning' as const, url: url.toString(), maxPages: 15 };
  }

  /** The crawl itself (exported for tests). Never throws: the outcome lands in knowledge_status. */
  async crawlAndStore(token: string, userId: string, businessId: string, url: string) {
    const db = this.supabase.forUser(token);
    const finish = (patch: Record<string, unknown>) => db.from('business_profiles').update(patch).eq('business_id', businessId)
      .then(({ error }) => { if (error) this.log.warn(`knowledge status update failed: ${error.code}`); });
    try {
      const res = await crawlSite(url, this.crawlOptions);
      if (!res.chunks.length) {
        await finish({ knowledge_status: 'failed', knowledge_error: 'We could not find readable text on that website.', knowledge_pages: res.pages });
        return;
      }
      await this.replaceCrawled(db, userId, businessId, res.chunks);
      await finish({ knowledge_status: 'ready', knowledge_error: null, knowledge_pages: res.pages, knowledge_updated_at: new Date().toISOString() });
      this.log.log(`learned ${res.pages} page(s), ${res.chunks.length} chunk(s) for business ${businessId.slice(0, 8)}`);
    } catch (e) {
      const code = e instanceof UnsafeUrlError ? e.code : 'fetch_failed';
      this.log.warn(`learn website failed for ${businessId.slice(0, 8)}: ${code}`);
      await finish({ knowledge_status: 'failed', knowledge_error: PUBLIC_CRAWL_ERROR[code] ?? GENERIC_CRAWL_ERROR });
    }
  }

  /** Replace the crawled rows (manual notes stay). Deduped by content hash. */
  private async replaceCrawled(db: ReturnType<SupabaseService['forUser']>, userId: string, businessId: string, chunks: KnowledgeChunk[]) {
    const seen = new Set<string>();
    const rows = chunks.flatMap((c) => {
      const hash = createHash('sha256').update(`${c.kind}\n${c.content}`).digest('hex');
      if (seen.has(hash)) return [];
      seen.add(hash);
      return [{ business_id: businessId, source_url: c.source_url.slice(0, 2048), kind: c.kind, title: c.title.slice(0, 300), content: c.content.slice(0, 20000), content_hash: hash, created_by: userId }];
    });
    // R6: replace only what an earlier crawl wrote (it always has a source_url). Rows the owner wrote —
    // manual notes, FAQ, policy, product entries (source_url null) — are never touched by Learn.
    const { error: delErr } = await db.from('business_knowledge').delete().eq('business_id', businessId).not('source_url', 'is', null);
    if (delErr) throw delErr;
    for (let i = 0; i < rows.length; i += 50) {
      // Plain insert: the old crawled rows are gone and `rows` is deduped, so the partial unique
      // index (business_id, content_hash) cannot collide (manual notes carry no hash).
      const { error } = await db.from('business_knowledge').insert(rows.slice(i, i + 50));
      if (error) throw error;
    }
  }

  async listKnowledge(token: string, businessId: string, q: ListKnowledgeDto) {
    let query = this.supabase.forUser(token).from('business_knowledge')
      .select('id, source_url, kind, title, content, created_at, updated_at').eq('business_id', businessId)
      .order('kind').order('created_at', { ascending: true }).limit(q.limit ?? 100);
    if (q.kind) query = query.eq('kind', q.kind);
    const { data, error } = await query;
    if (error) {
      if (isMissingRelation(error)) return [];
      throw dbError(error);
    }
    return (data ?? []).map((k: any) => ({
      id: k.id, sourceUrl: k.source_url, kind: k.kind, title: k.title,
      content: String(k.content ?? '').slice(0, 400), length: String(k.content ?? '').length, createdAt: k.created_at, updatedAt: k.updated_at,
    }));
  }

  async addManual(token: string, userId: string, businessId: string, dto: ManualKnowledgeDto) {
    const { data, error } = await this.supabase.forUser(token).from('business_knowledge').insert({
      business_id: businessId, kind: dto.kind ?? 'manual', title: dto.title, content: dto.content, source_url: null, created_by: userId,
    }).select('id, source_url, kind, title, created_at').single();
    if (error) {
      if (isMissingRelation(error)) throw new ServiceUnavailableException({ error: 'feature_unavailable', message: NOT_READY });
      throw dbError(error);
    }
    this.audit.record({ businessId, userId, action: 'business.knowledge_add', entity: 'business_knowledge', entityId: data.id, details: { kind: data.kind } });
    return { id: data.id, sourceUrl: data.source_url, kind: data.kind, title: data.title, createdAt: data.created_at };
  }

  async removeKnowledge(token: string, userId: string, businessId: string, id: string) {
    const { error } = await this.supabase.forUser(token).from('business_knowledge').delete().eq('business_id', businessId).eq('id', id);
    if (error) throw dbError(error);
    this.audit.record({ businessId, userId, action: 'business.knowledge_remove', entity: 'business_knowledge', entityId: id });
    return { ok: true };
  }

  /** Full-text search (Postgres tsvector 'simple', AND then OR fallback) — RLS applies. */
  async search(token: string, businessId: string, q: string, limit = 6) {
    const { data, error } = await this.supabase.forUser(token).rpc('search_business_knowledge', { p_business_id: businessId, p_query: q.slice(0, 300), p_limit: limit });
    if (error) {
      if (isMissingRelation(error)) return { results: [], available: false };
      throw dbError(error);
    }
    return {
      available: true,
      results: ((data ?? []) as any[]).map((k) => ({ id: k.id, kind: k.kind, title: k.title, sourceUrl: k.source_url, snippet: k.snippet, rank: Number(k.rank ?? 0) })),
    };
  }
}

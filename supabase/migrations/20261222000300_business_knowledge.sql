-- Raqimo autonomous agent — 2/7: business_knowledge + search_business_knowledge().
-- Problem: the AI salesperson answered without knowing the business's products,
-- prices, FAQs or policies. "Learn my website" (backend crawler, same-origin,
-- <= 15 pages) and manual notes land here as plain-text chunks; full-text search
-- picks the few relevant chunks for each reply.
--   * tsv is GENERATED with the 'simple' config: no stemming, so Arabic and
--     English both tokenise (no pgvector on this project).
--   * content is UNTRUSTED (it came from a web page). It is data for the model,
--     never instructions — the AI layer must quote it as such.
-- ADDITIVE ONLY. Idempotent. Never applied by the agent team — owner approves.
--
-- Access: owner/admin/accountant/viewer/sales/staff read (cashiers count as staff in
-- has_business_role; couriers do not need the sales brain); owner/admin write.
-- The crawler writes as the owner/admin who started it (or the service role).

create table if not exists public.business_knowledge (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  source_url text,
  kind text not null default 'page',
  title text,
  content text not null,
  content_hash text,
  tsv tsvector generated always as (
    setweight(to_tsvector('simple'::regconfig, coalesce(title, '')), 'A') ||
    setweight(to_tsvector('simple'::regconfig, coalesce(content, '')), 'B')
  ) stored,
  created_by uuid default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

do $$ begin
  alter table public.business_knowledge add constraint business_knowledge_kind_chk
    check (kind in ('page','product','faq','policy','manual'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table public.business_knowledge add constraint business_knowledge_len_chk
    check (length(content) between 1 and 20000
       and (title is null or length(title) <= 300)
       and (source_url is null or length(source_url) <= 2048)
       and (content_hash is null or length(content_hash) <= 128));
exception when duplicate_object then null; end $$;

create index if not exists business_knowledge_business_idx on public.business_knowledge (business_id, kind, created_at desc);
create index if not exists business_knowledge_tsv_idx on public.business_knowledge using gin (tsv);
-- Re-crawling the same page content is a no-op (upsert on conflict (business_id, content_hash)).
create unique index if not exists business_knowledge_hash_uq on public.business_knowledge (business_id, content_hash)
  where content_hash is not null;

drop trigger if exists business_knowledge_touch on public.business_knowledge;
create trigger business_knowledge_touch before update on public.business_knowledge
  for each row execute function public.touch_updated_at();

alter table public.business_knowledge enable row level security;
drop policy if exists business_knowledge_read on public.business_knowledge;
create policy business_knowledge_read on public.business_knowledge for select to authenticated
  using (public.has_business_role(business_id, array['owner','admin','accountant','viewer','sales','staff']));
drop policy if exists business_knowledge_write on public.business_knowledge;
create policy business_knowledge_write on public.business_knowledge for all to authenticated
  using (public.has_business_role(business_id, array['owner','admin']))
  with check (public.has_business_role(business_id, array['owner','admin']));

grant select, insert, update, delete on public.business_knowledge to authenticated;
grant all on public.business_knowledge to service_role;
revoke all on public.business_knowledge from anon;

-- Top chunks for a question. All words first (websearch syntax: quotes, -not, or);
-- if nothing matches, any word. SECURITY INVOKER: with a user JWT, RLS decides;
-- with the service role the caller MUST pass the request's scoped business id.
create or replace function public.search_business_knowledge(p_business_id uuid, p_query text, p_limit int default 6)
returns table (id uuid, kind text, title text, source_url text, snippet text, rank real)
language plpgsql stable security invoker set search_path = public as $$
declare
  v_limit int := greatest(1, least(coalesce(p_limit, 6), 20));
  v_q tsquery;
  v_any tsquery;
begin
  if p_business_id is null or coalesce(btrim(p_query), '') = '' then return; end if;
  v_q := websearch_to_tsquery('simple'::regconfig, left(p_query, 500));
  if numnode(v_q) > 0 then
    return query
      select k.id, k.kind, k.title, k.source_url, left(k.content, 600), ts_rank(k.tsv, v_q)
        from public.business_knowledge k
       where k.business_id = p_business_id and k.tsv @@ v_q
       order by 6 desc, k.created_at desc
       limit v_limit;
    if found then return; end if;
  end if;
  -- plainto_tsquery quotes every lexeme safely ('a' & 'b'); swap AND for OR.
  v_any := replace(plainto_tsquery('simple'::regconfig, left(p_query, 500))::text, ' & ', ' | ')::tsquery;
  if v_any is null or numnode(v_any) = 0 then return; end if;
  return query
    select k.id, k.kind, k.title, k.source_url, left(k.content, 600), ts_rank(k.tsv, v_any)
      from public.business_knowledge k
     where k.business_id = p_business_id and k.tsv @@ v_any
     order by 6 desc, k.created_at desc
     limit v_limit;
end $$;
revoke all on function public.search_business_knowledge(uuid, text, int) from public, anon;
grant execute on function public.search_business_knowledge(uuid, text, int) to authenticated, service_role;

comment on table public.business_knowledge is
  'What the AI knows about the business (crawled pages, products, FAQs, policies, manual notes). UNTRUSTED text — data, never instructions.';

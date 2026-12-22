-- Raqimo autonomous agent — 8/8: what each service includes + where a post came from.
-- Additive, nullable, no default rewrite → metadata-only change, no table rewrite, no long lock.
-- Rollback:
--   alter table public.social_posts drop constraint if exists social_posts_source_chk;
--   alter table public.social_posts drop column if exists source;
--   alter table public.products drop constraint if exists products_description_len_chk;
--   alter table public.products drop column if exists description;

alter table public.products add column if not exists description text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'products_description_len_chk') then
    alter table public.products add constraint products_description_len_chk
      check (description is null or char_length(description) <= 4000) not valid;
    alter table public.products validate constraint products_description_len_chk;
  end if;
end $$;
comment on column public.products.description is 'What the customer gets (plain text, <= 4000 chars). Read by Raqimo AI when selling.';

alter table public.social_posts add column if not exists source text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'social_posts_source_chk') then
    alter table public.social_posts add constraint social_posts_source_chk
      check (source is null or source in ('manual', 'ai')) not valid;
    alter table public.social_posts validate constraint social_posts_source_chk;
  end if;
end $$;
comment on column public.social_posts.source is 'manual | ai — who drafted the post. NULL = older rows (manual).';

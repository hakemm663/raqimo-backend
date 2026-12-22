-- Re-assert the autonomous agent's notification types after every later rebuild.
-- 20261222000700 added them, but migrations dated after it (20261223000100,
-- 20270101000200 … 001100) rebuild notifications_type_check from fixed lists, so a
-- fresh replay (CI, new environments, recovery) silently loses the agent types.
-- Production already has them (applied in a different order): there this is a no-op.
-- The CHECK is rebuilt as (types already allowed) ∪ (agent types): never shrinks.
-- Idempotent.

do $$
declare
  v_def text;
  v_types text[];
  v_new text[] := array['lead_qualified','lead_ready_to_buy','payment_link_sent','payment_link_paid',
                        'project_created','ai_needs_approval','knowledge_ready','knowledge_failed','needs_attention'];
begin
  select pg_get_constraintdef(c.oid) into v_def
    from pg_constraint c
   where c.conrelid = 'public.notifications'::regclass and c.conname = 'notifications_type_check';
  select coalesce(array_agg(distinct m[1] order by m[1]), '{}')
    into v_types
    from regexp_matches(coalesce(v_def, ''), '''([a-z0-9_]+)''', 'g') as m;
  -- Every later migration lists ≥ 50 types; far fewer means the text changed shape.
  if cardinality(v_types) < 40 then
    raise exception 'notifications_type_check parsed to only % types; refusing to rebuild it', cardinality(v_types);
  end if;
  if v_new <@ v_types then
    return; -- already allowed (production): nothing to do
  end if;
  v_types := array(select distinct t from unnest(v_types || v_new) t order by t);
  alter table public.notifications drop constraint if exists notifications_type_check;
  execute format('alter table public.notifications add constraint notifications_type_check check (type = any (array[%s]::text[])) not valid',
                 (select string_agg(quote_literal(t), ',' order by t) from unnest(v_types) t));
  alter table public.notifications validate constraint notifications_type_check;
end $$;

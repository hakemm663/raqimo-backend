-- Raqimo autonomous agent — 6/7: notification types for the agent's event chain.
-- New types: a lead qualified / ready to buy, payment link sent / paid, project
-- created from a won deal, an AI action waiting for approval, website learning
-- finished / failed, and a generic owner "needs attention".
-- The CHECK is rebuilt as (types already allowed in the live constraint) ∪ (new
-- types), so a type another migration added in the meantime is never dropped.
-- Owner-facing types also go out as push notifications (claim_pending_pushes).
-- Idempotent. Never applied by the agent team — owner approves.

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
  -- Live had 53 types; a fresh replay has ~37 here (later-dated migrations add the rest).
  -- Far fewer means the constraint text changed shape — stop, never shrink the list.
  if cardinality(v_types) < 30 then
    raise exception 'notifications_type_check parsed to only % types; refusing to rebuild it', cardinality(v_types);
  end if;
  v_types := array(select distinct t from unnest(v_types || v_new) t order by t);
  alter table public.notifications drop constraint if exists notifications_type_check;
  -- ARRAY['a','b'] form (as earlier migrations) so the text stays parseable next time.
  execute format('alter table public.notifications add constraint notifications_type_check check (type = any (array[%s]::text[])) not valid',
                 (select string_agg(quote_literal(t), ',' order by t) from unnest(v_types) t));
end $$;
alter table public.notifications validate constraint notifications_type_check;

-- Same list as live (20261223000100_expense_budgets) + the agent's owner-facing types.
create or replace function public.claim_pending_pushes(p_limit int default 200)
returns setof public.notifications language sql security definer set search_path = public as $$
  update public.notifications n set pushed_at = now()
   where n.id in (select id from public.notifications
                   where pushed_at is null and created_at > now() - interval '12 hours'
                     and type in ('order_new','order_cancelled','delivery_assigned','delivery_delivered','delivery_failed',
                                  'deliveries_stuck','task_assigned','task_done','tasks_due','deal_won','followup_assigned',
                                  'followups_due','leave_requested','leave_approved','leave_rejected','leave_pending','stock_low',
                                  'task_mention','task_comment','conversation_assigned','inbox_sla_breached',
                                  'channel_error','channel_token_expiring','deals_stale','followups_overdue',
                                  'invoice_recurring_created','invoice_recurring_failed',
                                  'budget_warning','budget_exceeded','expense_unusual',
                                  'lead_ready_to_buy','payment_link_paid','project_created','ai_needs_approval','needs_attention')
                   order by created_at limit greatest(1, least(p_limit, 500))
                   for update skip locked)
  returning n.*;
$$;
revoke all on function public.claim_pending_pushes(int) from public, anon, authenticated;
grant execute on function public.claim_pending_pushes(int) to service_role;

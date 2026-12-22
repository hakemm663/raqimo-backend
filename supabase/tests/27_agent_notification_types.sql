-- The autonomous agent's notification types survive every later rebuild of
-- notifications_type_check (a fresh replay used to drop them), and no older type is lost.
\set ON_ERROR_STOP on
do $$
declare
  v_def text;
  t text;
begin
  select pg_get_constraintdef(c.oid) into v_def
    from pg_constraint c
   where c.conrelid = 'public.notifications'::regclass and c.conname = 'notifications_type_check';
  foreach t in array array['lead_qualified','lead_ready_to_buy','payment_link_sent','payment_link_paid',
                           'project_created','ai_needs_approval','knowledge_ready','knowledge_failed','needs_attention',
                           -- a sample of older types that must still be allowed
                           'invoice_viewed','deal_won','batch_expiring','till_discount','welcome'] loop
    if position(quote_literal(t) in v_def) = 0 then
      raise exception 'notification type % missing from notifications_type_check', t;
    end if;
  end loop;
end $$;

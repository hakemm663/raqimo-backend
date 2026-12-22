-- Raqimo autonomous agent — M9: at most ONE open AI-sales deal per lead.
-- Problem: AutomationService.onLeadQualified de-dupes concurrent calls only inside one
-- server instance. Two instances (serverless) qualifying the same lead at once could
-- each open a deal. This partial unique index makes the database the referee; the
-- service treats 23505 as "load the existing deal and move it forward".
-- ADDITIVE ONLY. Idempotent. NOT applied by the agent team — owner approves.
--
-- Safety: if duplicates already exist, the index is NOT created (a notice says so)
-- instead of failing the migration; the owner merges/loses the extra deals and re-runs.

do $$
declare dupes int;
begin
  select count(*) into dupes from (
    select business_id, customer_id from public.deals
     where source = 'ai_sales' and customer_id is not null and stage in ('new','qualified','proposal','negotiation')
     group by business_id, customer_id having count(*) > 1) d;
  if dupes > 0 then
    raise notice 'deals_ai_sales_open_uq not created: % lead(s) already have more than one open ai_sales deal. Close the extras and re-run.', dupes;
  else
    create unique index if not exists deals_ai_sales_open_uq on public.deals (business_id, customer_id)
      where source = 'ai_sales' and customer_id is not null and stage in ('new','qualified','proposal','negotiation');
    comment on index public.deals_ai_sales_open_uq is
      'One open AI-sales deal per lead (AutomationService.onLeadQualified treats 23505 as load-existing).';
  end if;
end $$;

-- Rollback: drop index if exists public.deals_ai_sales_open_uq;

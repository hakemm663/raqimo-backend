-- Corrective migration for the live DB (which already ran 20260918120000 with
-- the buggy body). log_invoice_paid_event used coalesce(old.status,''), which
-- forces the empty string to cast to the invoice_status enum and raises
-- "invalid input value for enum invoice_status: ''" on every fire — breaking
-- all invoice-item inserts and payments. Use `is distinct from` instead.
create or replace function public.log_invoice_paid_event() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'paid' and old.status is distinct from 'paid' then
    insert into public.invoice_events (business_id, invoice_id, type, channel)
    values (new.business_id, new.id, 'paid', 'system');
  end if;
  return new;
end; $$;
revoke all on function public.log_invoice_paid_event() from public, anon, authenticated;

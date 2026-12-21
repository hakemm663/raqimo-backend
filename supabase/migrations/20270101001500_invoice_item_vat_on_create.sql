-- Invoice lines may carry their own VAT rate on create / replace (invoice_items.vat_rate exists since
-- 20270101001200_line_vat; these two RPCs did not pass it through). Needed so a deal's invoice can total exactly
-- the deal value: a 0.01 "Rounding" line at 0% VAT when no VAT-exclusive base hits the value (crm/vat-inclusive.ts).
-- Additive: a line without vat_rate behaves exactly as before (NULL → the invoice's rate).

create or replace function public.api_create_invoice(p_business_id uuid, p_invoice jsonb, p_items jsonb)
returns uuid
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_id uuid;
  v_item jsonb;
  v_pos int := 0;
begin
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'An invoice needs at least one item.' using errcode = 'P0001', hint = 'invoice_status_not_allowed';
  end if;

  insert into public.invoices (business_id, customer_id, status, currency, issue_date, due_date,
                               discount_amount, vat_rate, notes, created_by, subtotal, total)
  values (p_business_id,
          nullif(p_invoice->>'customer_id', '')::uuid,
          coalesce(nullif(p_invoice->>'status', ''), 'sent')::public.invoice_status,
          coalesce(nullif(p_invoice->>'currency', '')::public.currency_code, public.business_currency(p_business_id)),
          coalesce(nullif(p_invoice->>'issue_date', '')::date, public.business_today()),
          nullif(p_invoice->>'due_date', '')::date,
          coalesce((p_invoice->>'discount_amount')::numeric, 0),
          coalesce((p_invoice->>'vat_rate')::numeric,
                   (select default_vat_rate from public.businesses where id = p_business_id), 14),
          nullif(p_invoice->>'notes', ''),
          auth.uid(), 0, 0)
  returning id into v_id;

  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into public.invoice_items (invoice_id, product_id, description, description_ar,
                                      quantity, unit_price, cost_price, position, vat_rate)
    values (v_id,
            nullif(v_item->>'product_id', '')::uuid,
            v_item->>'description',
            nullif(v_item->>'description_ar', ''),
            (v_item->>'quantity')::numeric,
            (v_item->>'unit_price')::numeric,
            nullif(v_item->>'cost_price', '')::numeric,
            v_pos,
            nullif(v_item->>'vat_rate', '')::numeric);
    v_pos := v_pos + 1;
  end loop;

  return v_id;
end $$;

create or replace function public.api_replace_invoice_items(p_invoice_id uuid, p_items jsonb)
returns void
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_item jsonb;
  v_pos int := 0;
begin
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'An invoice needs at least one item.' using errcode = 'P0001', hint = 'invoice_status_not_allowed';
  end if;
  delete from public.invoice_items where invoice_id = p_invoice_id;
  for v_item in select * from jsonb_array_elements(p_items) loop
    insert into public.invoice_items (invoice_id, product_id, description, description_ar,
                                      quantity, unit_price, cost_price, position, vat_rate)
    values (p_invoice_id,
            nullif(v_item->>'product_id', '')::uuid,
            v_item->>'description',
            nullif(v_item->>'description_ar', ''),
            (v_item->>'quantity')::numeric,
            (v_item->>'unit_price')::numeric,
            nullif(v_item->>'cost_price', '')::numeric,
            v_pos,
            nullif(v_item->>'vat_rate', '')::numeric);
    v_pos := v_pos + 1;
  end loop;
end $$;

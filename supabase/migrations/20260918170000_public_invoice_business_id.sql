-- Add business_id to the public_invoice payload. It was referenced by the PDF
-- route (pub.business_id) but the RPC never returned it, and the server needs it
-- to notify the owner when a customer views the invoice. business_id is an
-- opaque scoping key — anon can do nothing with it without RLS.
create or replace function public.public_invoice(p_token text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'business_id', i.business_id,
    'invoice_number', i.invoice_number, 'status', i.status, 'issue_date', i.issue_date, 'due_date', i.due_date,
    'currency', i.currency, 'subtotal', i.subtotal, 'discount', i.discount_amount, 'discount_amount', i.discount_amount,
    'vat_rate', i.vat_rate, 'vat_amount', i.vat_amount, 'total', i.total, 'amount_paid', i.amount_paid, 'notes', i.notes,
    'business', jsonb_build_object('name', b.name, 'name_ar', b.name_ar, 'phone', b.phone, 'email', b.email, 'address', b.address, 'logo_url', b.logo_url, 'tax_number', b.tax_number, 'bank_name', b.bank_name, 'bank_iban', b.bank_iban, 'instapay_handle', b.instapay_handle, 'wallet_number', b.wallet_number),
    'customer', jsonb_build_object('name', c.name, 'name_ar', c.name_ar, 'company', c.company, 'address', c.address),
    'items', coalesce((select jsonb_agg(jsonb_build_object('description', it.description, 'description_ar', it.description_ar, 'quantity', it.quantity, 'unit_price', it.unit_price, 'line_total', it.line_total) order by it.position) from public.invoice_items it where it.invoice_id = i.id), '[]'::jsonb))
  from public.invoices i join public.businesses b on b.id = i.business_id left join public.customers c on c.id = i.customer_id
  where i.public_share_token = p_token and i.status not in ('draft', 'void');
$$;
revoke all on function public.public_invoice(text) from public;
grant execute on function public.public_invoice(text) to anon, authenticated;

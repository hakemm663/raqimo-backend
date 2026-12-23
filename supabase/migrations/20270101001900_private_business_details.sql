-- Bank, registration and tax-authority details stop being readable by every member.
--
-- RLS filters rows, not columns, so any employee could read them straight from
-- PostgREST. The columns lose their SELECT grant; two functions hand them out by role.
-- Run AFTER the backend release that reads through these functions.
begin;

/** Every business I belong to. Private details only for owner, admin, accountant and viewer. */
create or replace function public.my_businesses()
returns setof jsonb language sql stable security definer set search_path = public as $$
  select case when b.owner_id = auth.uid() or public.has_business_role(b.id, array['owner','admin','accountant','viewer'])
    then to_jsonb(b)
    else to_jsonb(b) || '{"bank_name":null,"bank_account_number":null,"bank_iban":null,"bank_details":null,"iban":null,
      "commercial_register":null,"eta_taxpayer_id":null,"eta_branch_id":null,"eta_activity_code":null}'::jsonb end
  from public.businesses b
  where auth.uid() is not null and (b.owner_id = auth.uid() or public.is_business_member(b.id))
  order by b.created_at
$$;

/** What an invoice prints about its seller. Sales may read it: they send the invoices. */
create or replace function public.business_issuer(p_business_id uuid)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('name', b.name, 'name_ar', b.name_ar, 'logo_url', b.logo_url, 'tax_number', b.tax_number,
    'commercial_register', b.commercial_register, 'phone', b.phone, 'email', b.email, 'address', b.address,
    'bank_name', b.bank_name, 'bank_account_number', b.bank_account_number, 'bank_iban', b.bank_iban,
    'instapay_handle', b.instapay_handle, 'wallet_number', b.wallet_number)
  from public.businesses b
  where b.id = p_business_id and auth.uid() is not null
    and (b.owner_id = auth.uid() or public.has_business_role(b.id, array['owner','admin','accountant','viewer','sales']))
$$;

revoke all on function public.my_businesses(), public.business_issuer(uuid) from public, anon;
grant execute on function public.my_businesses(), public.business_issuer(uuid) to authenticated;

-- Tax readiness ran as the signed-in user straight on the table: same logic, private fields through the function.
CREATE OR REPLACE FUNCTION public.eta_readiness(p_business_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with
    biz as (
      select
        j->>'eta_taxpayer_id' as eta_taxpayer_id, j->>'eta_branch_id' as eta_branch_id, j->>'eta_activity_code' as eta_activity_code,
        j->>'tax_number' as tax_number, j->>'default_currency' as default_currency
      from public.my_businesses() j
      where (j->>'id')::uuid = p_business_id
    ),
    inv_stats as (
      select
        count(*)                                                              as total,
        count(*) filter (where vat_rate > 0)                                 as with_vat,
        count(*) filter (
          where customer_id in (
            select id from public.customers
            where tax_number is not null and tax_number <> ''
          )
        )                                                                      as with_buyer_tax,
        count(*) filter (where currency = 'EGP')                             as currency_egp
      from public.invoices
      where business_id = p_business_id
        and status not in ('draft', 'void')
        and issue_date >= current_date - interval '12 months'
    ),
    missing as (
      select coalesce(jsonb_agg(f), '[]'::jsonb) as arr
      from (
        select 'eta_taxpayer_id'  as field, 'ETA Taxpayer ID'                   as label
          from biz where eta_taxpayer_id  is null or eta_taxpayer_id  = ''
        union all
        select 'eta_branch_id',             'Branch ID'
          from biz where eta_branch_id    is null or eta_branch_id    = ''
        union all
        select 'eta_activity_code',         'Activity Code'
          from biz where eta_activity_code is null or eta_activity_code = ''
        union all
        select 'tax_number',                'Business Tax Registration Number'
          from biz where tax_number       is null or tax_number       = ''
        union all
        select 'default_currency',          'Default currency must be EGP'
          from biz where default_currency <> 'EGP' or default_currency is null
      ) f
    )
  select jsonb_build_object(
    'ready', (
      b.eta_taxpayer_id  is not null and b.eta_taxpayer_id  <> ''
      and b.eta_branch_id    is not null and b.eta_branch_id    <> ''
      and b.eta_activity_code is not null and b.eta_activity_code <> ''
      and b.tax_number       is not null and b.tax_number       <> ''
      and b.default_currency = 'EGP'
      and m.arr = '[]'::jsonb
    ),
    'missing_fields', m.arr,
    'invoice_stats', jsonb_build_object(
      'total',          s.total,
      'with_vat',       s.with_vat,
      'with_buyer_tax', s.with_buyer_tax,
      'currency_egp',   s.currency_egp
    )
  )
  from biz b, inv_stats s, missing m;
$function$;

-- A column added to businesses later is unreadable until a migration grants it: private by default.
do $$
declare v_cols text;
begin
  select string_agg(quote_ident(attname), ', ') into v_cols from pg_attribute
  where attrelid = 'public.businesses'::regclass and attnum > 0 and not attisdropped
    and attname not in ('bank_name','bank_account_number','bank_iban','bank_details','iban',
                        'commercial_register','eta_taxpayer_id','eta_branch_id','eta_activity_code');
  revoke select on public.businesses from anon, authenticated;
  execute format('grant select (%s) on public.businesses to anon, authenticated', v_cols);
end $$;

commit;
notify pgrst, 'reload schema';

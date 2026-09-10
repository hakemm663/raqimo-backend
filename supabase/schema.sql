-- Hasebha — starter schema (MVP, single-owner-per-business).
-- Draft only: financial formulas here (net profit, outstanding, %-change)
-- are first-pass definitions and must be confirmed against real Egyptian
-- accounting/VAT rules before this backs production numbers.

create table if not exists businesses (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users (id) on delete cascade,
  name text not null,
  currency_code text not null default 'EGP',
  -- Manual payment collection details, entered by the owner and shown
  -- on invoices for customers to pay into directly. No payment gateway
  -- integration — this is display-only, per product spec.
  instapay_handle text,
  wallet_number text,
  bank_details text,
  -- Shared by both the Flutter app and the web dashboard — whichever
  -- one adds real billing first should be the only one that ever moves
  -- a business OFF 'free'; until a payment gateway exists, treat this
  -- as manually/admin-set, not user-self-service.
  subscription_tier text not null default 'free' check (subscription_tier in ('free', 'pro', 'business')),
  created_at timestamptz not null default now()
);

create table if not exists customers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses (id) on delete cascade,
  name text not null,
  phone text,
  email text,
  created_at timestamptz not null default now()
);

create type invoice_status as enum ('draft', 'sent', 'partial', 'paid', 'overdue', 'cancelled');

create table if not exists invoices (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses (id) on delete cascade,
  customer_id uuid references customers (id) on delete set null,
  invoice_number text not null,
  currency_code text not null default 'EGP',
  subtotal numeric(14, 2) not null,
  discount numeric(14, 2) not null default 0,
  tax numeric(14, 2) not null default 0,
  total numeric(14, 2) not null,
  amount_paid numeric(14, 2) not null default 0,
  status invoice_status not null default 'draft',
  notes text,
  -- Unguessable token for the public "pay this invoice" page (web app),
  -- shareable by either client since both write to this same table.
  -- Never expose the invoice's own `id` publicly — only this token, via
  -- get_public_invoice() below, which returns just this one invoice's
  -- public-safe fields and nothing else in the business.
  share_token uuid not null default gen_random_uuid(),
  issued_at timestamptz not null default now(),
  due_at timestamptz,
  paid_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists invoice_items (
  id uuid primary key default gen_random_uuid(),
  invoice_id uuid not null references invoices (id) on delete cascade,
  description text not null,
  quantity numeric(12, 2) not null default 1,
  unit_price numeric(14, 2) not null,
  line_total numeric(14, 2) not null,
  sort_order int not null default 0
);

create table if not exists expenses (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses (id) on delete cascade,
  category text not null,
  amount numeric(14, 2) not null,
  incurred_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table if not exists chat_messages (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses (id) on delete cascade,
  role text not null check (role in ('user', 'assistant')),
  content text not null,
  action text,
  action_data jsonb,
  created_at timestamptz not null default now()
);

-- Row Level Security: every table is scoped to the caller's own business.
alter table businesses enable row level security;
alter table customers enable row level security;
alter table invoices enable row level security;
alter table invoice_items enable row level security;
alter table expenses enable row level security;
alter table chat_messages enable row level security;

create policy "owner reads own business" on businesses
  for select using (owner_id = auth.uid());
create policy "owner manages own business" on businesses
  for all using (owner_id = auth.uid()) with check (owner_id = auth.uid());

create policy "owner manages own customers" on customers
  for all using (
    business_id in (select id from businesses where owner_id = auth.uid())
  ) with check (
    business_id in (select id from businesses where owner_id = auth.uid())
  );

create policy "owner manages own invoices" on invoices
  for all using (
    business_id in (select id from businesses where owner_id = auth.uid())
  ) with check (
    business_id in (select id from businesses where owner_id = auth.uid())
  );

create policy "owner manages own invoice items" on invoice_items
  for all using (
    invoice_id in (
      select i.id from invoices i
      join businesses b on b.id = i.business_id
      where b.owner_id = auth.uid()
    )
  ) with check (
    invoice_id in (
      select i.id from invoices i
      join businesses b on b.id = i.business_id
      where b.owner_id = auth.uid()
    )
  );

create policy "owner manages own expenses" on expenses
  for all using (
    business_id in (select id from businesses where owner_id = auth.uid())
  ) with check (
    business_id in (select id from businesses where owner_id = auth.uid())
  );

create policy "owner manages own chat messages" on chat_messages
  for all using (
    business_id in (select id from businesses where owner_id = auth.uid())
  ) with check (
    business_id in (select id from businesses where owner_id = auth.uid())
  );

-- Business creation, take 3.
--
-- Take 1 (client-side insert right after signUp()) only worked if a
-- session existed immediately, which isn't guaranteed under email
-- confirmation. Take 2 was a trigger on auth.users, firing server-side
-- the instant the user is created — better, but still a single point of
-- failure: any account created before this trigger existed (or any
-- future edge case where it doesn't fire) was permanently stuck, because
-- dashboard_summary() and create_invoice() both just `raise exception`
-- when they found no business row, with no recovery path short of
-- someone manually running SQL.
--
-- Take 3 keeps the trigger (a nice fast-path — the row usually exists
-- before the app even asks) but routes every business_id lookup through
-- this idempotent, self-healing function instead: find the caller's
-- business, or create it on the spot. No dead ends, no manual backfill,
-- regardless of how or when the account was created.
create or replace function ensure_business()
returns businesses
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business businesses;
begin
  select * into v_business from businesses where owner_id = auth.uid() limit 1;
  if not found then
    insert into businesses (owner_id, name, currency_code)
    values (auth.uid(), 'My Business', 'EGP')
    returning * into v_business;
  end if;
  return v_business;
end;
$$;

grant execute on function ensure_business() to authenticated;

create or replace function handle_new_user_business()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into businesses (owner_id, name, currency_code)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'business_name', 'My Business'),
    'EGP'
  );
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_business on auth.users;
create trigger on_auth_user_created_business
  after insert on auth.users
  for each row execute function handle_new_user_business();

-- Dashboard summary RPC — matches DashboardSummaryModel.fromJson in Flutter.
-- Assumes the caller has exactly one business (MVP); extend with a
-- business_id param once multi-business/team support lands.
create or replace function dashboard_summary(period_start timestamptz, period_end timestamptz)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business_id uuid;
  v_prev_start timestamptz;
  v_prev_end timestamptz;
  v_revenue numeric := 0;
  v_collected numeric := 0;
  v_expenses numeric := 0;
  v_outstanding numeric := 0;
  v_outstanding_count int := 0;
  v_prev_revenue numeric := 0;
  v_prev_collected numeric := 0;
  v_prev_expenses numeric := 0;
  v_currency text := 'EGP';
begin
  select id, currency_code into v_business_id, v_currency from ensure_business();

  v_prev_start := period_start - (period_end - period_start) - interval '1 second';
  v_prev_end := period_start - interval '1 second';

  select coalesce(sum(total), 0) into v_revenue
    from invoices
    where business_id = v_business_id and status <> 'cancelled'
      and issued_at between period_start and period_end;

  select coalesce(sum(amount_paid), 0) into v_collected
    from invoices
    where business_id = v_business_id and status <> 'cancelled'
      and issued_at between period_start and period_end;

  select coalesce(sum(amount), 0) into v_expenses
    from expenses
    where business_id = v_business_id
      and incurred_at between period_start and period_end;

  select coalesce(sum(total - amount_paid), 0), count(*) into v_outstanding, v_outstanding_count
    from invoices
    where business_id = v_business_id and status in ('sent', 'partial', 'overdue');

  select coalesce(sum(total), 0) into v_prev_revenue
    from invoices
    where business_id = v_business_id and status <> 'cancelled'
      and issued_at between v_prev_start and v_prev_end;

  select coalesce(sum(amount_paid), 0) into v_prev_collected
    from invoices
    where business_id = v_business_id and status <> 'cancelled'
      and issued_at between v_prev_start and v_prev_end;

  select coalesce(sum(amount), 0) into v_prev_expenses
    from expenses
    where business_id = v_business_id
      and incurred_at between v_prev_start and v_prev_end;

  return json_build_object(
    'net_profit', v_collected - v_expenses,
    'net_profit_change_pct',
      case when (v_prev_collected - v_prev_expenses) = 0 then 0
        else round((((v_collected - v_expenses) - (v_prev_collected - v_prev_expenses))
              / abs(v_prev_collected - v_prev_expenses)) * 100, 1) end,
    'revenue', v_revenue,
    'revenue_change_pct',
      case when v_prev_revenue = 0 then 0
        else round(((v_revenue - v_prev_revenue) / v_prev_revenue) * 100, 1) end,
    'collected', v_collected,
    'collected_change_pct',
      case when v_prev_collected = 0 then 0
        else round(((v_collected - v_prev_collected) / v_prev_collected) * 100, 1) end,
    'expenses', v_expenses,
    'expenses_change_pct',
      case when v_prev_expenses = 0 then 0
        else round(((v_expenses - v_prev_expenses) / v_prev_expenses) * 100, 1) end,
    'outstanding', v_outstanding,
    'outstanding_invoice_count', v_outstanding_count,
    'currency_code', v_currency,
    'trend', (
      select coalesce(json_agg(day_row order by day_row->>'date'), '[]'::json)
      from (
        select json_build_object(
          'date', to_char(d::date, 'YYYY-MM-DD'),
          'income', coalesce((
            select sum(total) from invoices
            where business_id = v_business_id and status <> 'cancelled'
              and issued_at::date = d::date
          ), 0),
          'expenses', coalesce((
            select sum(amount) from expenses
            where business_id = v_business_id and incurred_at::date = d::date
          ), 0)
        ) as day_row
        from generate_series(period_start::date, period_end::date, interval '1 day') as d
      ) days
    )
  );
end;
$$;

grant execute on function dashboard_summary(timestamptz, timestamptz) to authenticated;

-- Creates an invoice + all its line items in one transaction (avoids the
-- partial-write risk of two separate client-side inserts), and assigns a
-- sequential per-business invoice number. `p_items` is a JSON array of
-- {description, quantity, unit_price}; line_total is computed here, not
-- trusted from the client. Returns the new invoice's id.
--
-- Known limitation: invoice numbering counts existing rows rather than
-- using a proper per-business sequence, so it isn't safe against two
-- concurrent invoice creations for the same business — fine for a
-- single-owner MVP, revisit before multi-user/team support.
create or replace function create_invoice(
  p_customer_id uuid,
  p_currency_code text,
  p_discount numeric,
  p_tax numeric,
  p_notes text,
  p_due_at timestamptz,
  p_items jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_business_id uuid;
  v_invoice_id uuid;
  v_subtotal numeric := 0;
  v_total numeric := 0;
  v_next_number int;
  v_invoice_number text;
  v_item jsonb;
  v_line_total numeric;
  v_sort int := 0;
begin
  select id into v_business_id from ensure_business();

  select count(*) + 1 into v_next_number from invoices where business_id = v_business_id;
  v_invoice_number := 'INV-' || to_char(now(), 'YYYY') || '-' || lpad(v_next_number::text, 4, '0');

  select coalesce(sum((item->>'quantity')::numeric * (item->>'unit_price')::numeric), 0)
    into v_subtotal
    from jsonb_array_elements(p_items) as item;

  v_total := v_subtotal - coalesce(p_discount, 0) + coalesce(p_tax, 0);

  insert into invoices (
    business_id, customer_id, invoice_number, currency_code,
    subtotal, discount, tax, total, status, notes, due_at
  ) values (
    v_business_id, p_customer_id, v_invoice_number, coalesce(p_currency_code, 'EGP'),
    v_subtotal, coalesce(p_discount, 0), coalesce(p_tax, 0), v_total, 'sent', p_notes, p_due_at
  ) returning id into v_invoice_id;

  for v_item in select * from jsonb_array_elements(p_items) loop
    v_line_total := (v_item->>'quantity')::numeric * (v_item->>'unit_price')::numeric;
    insert into invoice_items (invoice_id, description, quantity, unit_price, line_total, sort_order)
    values (
      v_invoice_id,
      v_item->>'description',
      (v_item->>'quantity')::numeric,
      (v_item->>'unit_price')::numeric,
      v_line_total,
      v_sort
    );
    v_sort := v_sort + 1;
  end loop;

  return v_invoice_id;
end;
$$;

grant execute on function create_invoice(uuid, text, numeric, numeric, text, timestamptz, jsonb) to authenticated;

-- Public invoice page (web app's "pay this invoice" link). Callable by
-- the unauthenticated `anon` role — that's the point, a customer
-- clicking a WhatsApp link isn't signed in — but returns ONLY the one
-- invoice matching the token, and only public-safe fields (no owner_id,
-- no other invoices, no other customers). Never query `invoices`
-- directly from the public page; always go through this.
create or replace function get_public_invoice(p_share_token uuid)
returns json
language plpgsql
security definer
set search_path = public
as $$
declare
  v_result json;
begin
  select json_build_object(
    'invoice_number', i.invoice_number,
    'currency_code', i.currency_code,
    'subtotal', i.subtotal,
    'discount', i.discount,
    'tax', i.tax,
    'total', i.total,
    'amount_paid', i.amount_paid,
    'status', i.status,
    'notes', i.notes,
    'issued_at', i.issued_at,
    'due_at', i.due_at,
    'business_name', b.name,
    'instapay_handle', b.instapay_handle,
    'wallet_number', b.wallet_number,
    'bank_details', b.bank_details,
    'customer_name', c.name,
    'items', (
      select coalesce(json_agg(json_build_object(
        'description', ii.description,
        'quantity', ii.quantity,
        'unit_price', ii.unit_price,
        'line_total', ii.line_total
      ) order by ii.sort_order), '[]'::json)
      from invoice_items ii where ii.invoice_id = i.id
    )
  ) into v_result
  from invoices i
  join businesses b on b.id = i.business_id
  left join customers c on c.id = i.customer_id
  where i.share_token = p_share_token;

  return v_result; -- null if the token doesn't match anything — the
                    -- public page should render "invoice not found",
                    -- not leak whether a given token almost matched.
end;
$$;

grant execute on function get_public_invoice(uuid) to anon, authenticated;

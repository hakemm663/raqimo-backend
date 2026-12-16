


SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;


CREATE SCHEMA IF NOT EXISTS "public";


ALTER SCHEMA "public" OWNER TO "pg_database_owner";


COMMENT ON SCHEMA "public" IS 'standard public schema';



CREATE TYPE "public"."currency_code" AS ENUM (
    'EGP',
    'USD',
    'SAR',
    'AED',
    'EUR'
);


ALTER TYPE "public"."currency_code" OWNER TO "postgres";


CREATE TYPE "public"."device_platform" AS ENUM (
    'android',
    'ios',
    'web'
);


ALTER TYPE "public"."device_platform" OWNER TO "postgres";


CREATE TYPE "public"."installment_status" AS ENUM (
    'pending',
    'paid',
    'overdue',
    'cancelled'
);


ALTER TYPE "public"."installment_status" OWNER TO "postgres";


CREATE TYPE "public"."invoice_event_channel" AS ENUM (
    'whatsapp',
    'email',
    'sms',
    'web',
    'manual',
    'system'
);


ALTER TYPE "public"."invoice_event_channel" OWNER TO "postgres";


CREATE TYPE "public"."invoice_event_type" AS ENUM (
    'sent',
    'delivered',
    'link_opened',
    'viewed',
    'pdf_downloaded',
    'paid'
);


ALTER TYPE "public"."invoice_event_type" OWNER TO "postgres";


CREATE TYPE "public"."invoice_status" AS ENUM (
    'draft',
    'sent',
    'partial',
    'paid',
    'overdue',
    'cancelled',
    'void'
);


ALTER TYPE "public"."invoice_status" OWNER TO "postgres";


CREATE TYPE "public"."member_role" AS ENUM (
    'owner',
    'admin',
    'accountant',
    'viewer'
);


ALTER TYPE "public"."member_role" OWNER TO "postgres";


CREATE TYPE "public"."payment_method" AS ENUM (
    'cash',
    'instapay',
    'mobile_wallet',
    'bank_transfer',
    'card',
    'cheque',
    'other'
);


ALTER TYPE "public"."payment_method" OWNER TO "postgres";


CREATE TYPE "public"."subscription_status" AS ENUM (
    'trialing',
    'active',
    'past_due',
    'canceled',
    'incomplete'
);


ALTER TYPE "public"."subscription_status" OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."api_create_invoice"("p_business_id" "uuid", "p_invoice" "jsonb", "p_items" "jsonb") RETURNS "uuid"
    LANGUAGE "plpgsql"
    SET "search_path" TO 'public'
    AS $$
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
                                      quantity, unit_price, cost_price, position)
    values (v_id,
            nullif(v_item->>'product_id', '')::uuid,
            v_item->>'description',
            nullif(v_item->>'description_ar', ''),
            (v_item->>'quantity')::numeric,
            (v_item->>'unit_price')::numeric,
            nullif(v_item->>'cost_price', '')::numeric,
            v_pos);
    v_pos := v_pos + 1;
  end loop;

  return v_id;
end $$;


ALTER FUNCTION "public"."api_create_invoice"("p_business_id" "uuid", "p_invoice" "jsonb", "p_items" "jsonb") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."api_replace_invoice_items"("p_invoice_id" "uuid", "p_items" "jsonb") RETURNS "void"
    LANGUAGE "plpgsql"
    SET "search_path" TO 'public'
    AS $$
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
                                      quantity, unit_price, cost_price, position)
    values (p_invoice_id,
            nullif(v_item->>'product_id', '')::uuid,
            v_item->>'description',
            nullif(v_item->>'description_ar', ''),
            (v_item->>'quantity')::numeric,
            (v_item->>'unit_price')::numeric,
            nullif(v_item->>'cost_price', '')::numeric,
            v_pos);
    v_pos := v_pos + 1;
  end loop;
end $$;


ALTER FUNCTION "public"."api_replace_invoice_items"("p_invoice_id" "uuid", "p_items" "jsonb") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."assign_invoice_number"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$ BEGIN IF NEW.invoice_number IS NULL OR NEW.invoice_number='' THEN NEW.invoice_number:=public.next_invoice_number(NEW.business_id); END IF; RETURN NEW; END $$;


ALTER FUNCTION "public"."assign_invoice_number"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."business_currency"("p_business_id" "uuid") RETURNS "public"."currency_code"
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$ select coalesce((select default_currency from public.businesses where id = p_business_id), 'EGP'::public.currency_code) $$;


ALTER FUNCTION "public"."business_currency"("p_business_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."business_today"() RETURNS "date"
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$ select (now() at time zone 'Africa/Cairo')::date $$;


ALTER FUNCTION "public"."business_today"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."business_summary"("p_business_id" "uuid", "p_from" "date" DEFAULT ("public"."business_today"() - 30), "p_to" "date" DEFAULT "public"."business_today"()) RETURNS "jsonb"
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  with k as (select public.home_kpis(p_business_id, p_from, p_to) as j),
  out as (
    select coalesce(sum(total - amount_paid), 0) as amt
      from public.invoices
     where business_id = p_business_id and status in ('sent', 'partial', 'overdue')
       and currency = public.business_currency(p_business_id)
       and issue_date <= p_to
  ),
  spd as (
    select avg((i.paid_at at time zone 'Africa/Cairo')::date - i.issue_date)::numeric as days
      from public.invoices i
     where i.business_id = p_business_id and i.status = 'paid' and i.paid_at is not null
       and i.currency = public.business_currency(p_business_id)
       and i.issue_date between p_from and p_to
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', p_from, 'to', p_to),
    'currency', public.business_currency(p_business_id),
    'invoiced', (k.j->>'invoiced')::numeric,
    'collected', (k.j->>'collected')::numeric,
    'expenses', (k.j->>'expenses')::numeric,
    'net_cash', (k.j->>'net_cash')::numeric,
    'outstanding', (select amt from out),
    'invoice_count', (k.j->>'invoice_count')::int,
    'collection_rate', (k.j->>'collection_rate')::numeric,
    'avg_days_to_paid', round(coalesce((select days from spd), 0), 1),
    -- transitional aliases (deprecated — read invoiced / net_cash instead)
    'revenue', (k.j->>'invoiced')::numeric,
    'net_profit', (k.j->>'net_cash')::numeric
  ) from k;
$$;


ALTER FUNCTION "public"."business_summary"("p_business_id" "uuid", "p_from" "date", "p_to" "date") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."can_access_receipt"("object_name" "text", "p_write" boolean) RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  select exists (
    select 1 from public.business_members m
     where m.business_id = public.safe_uuid((storage.foldername(object_name))[1])
       and m.user_id = auth.uid()
       and (not p_write or m.role in ('owner', 'admin', 'accountant'))
  );
$$;


ALTER FUNCTION "public"."can_access_receipt"("object_name" "text", "p_write" boolean) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."can_write_business_logo"("object_name" "text") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  select exists (
    select 1
    from public.business_members m
    where m.business_id = public.safe_uuid((storage.foldername(object_name))[1])
      and m.user_id = auth.uid()
      and m.role in ('owner','admin')
  );
$$;


ALTER FUNCTION "public"."can_write_business_logo"("object_name" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."cash_flow"("p_business_id" "uuid", "p_from" "date" DEFAULT ("date_trunc"('year'::"text", (CURRENT_DATE)::timestamp with time zone))::"date", "p_to" "date" DEFAULT CURRENT_DATE) RETURNS TABLE("month" "date", "money_in" numeric, "money_out" numeric, "running_balance" numeric)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  with mo as (select generate_series(date_trunc('month', p_from), date_trunc('month', p_to), interval '1 month')::date as m),
       in_ as (select date_trunc('month', paid_on)::date as m, sum(amount) as amt
                 from public.income_payments(p_business_id, p_from, p_to) group by 1),
       out as (select date_trunc('month', spent_at)::date as m, sum(amount) as amt
                 from public.expenses
                where business_id = p_business_id and spent_at between p_from and p_to
                  and currency = public.business_currency(p_business_id)
                group by 1)
  select mo.m, coalesce(in_.amt, 0), coalesce(out.amt, 0),
         sum(coalesce(in_.amt, 0) - coalesce(out.amt, 0)) over (order by mo.m)
    from mo left join in_ on in_.m = mo.m left join out on out.m = mo.m
   order by mo.m;
$$;


ALTER FUNCTION "public"."cash_flow"("p_business_id" "uuid", "p_from" "date", "p_to" "date") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."cashflow_forecast"("p_business_id" "uuid", "p_days" integer DEFAULT 90) RETURNS "jsonb"
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  with today as (select public.business_today() as d),
  insts as (
    select ii.due_date, ii.amount
      from public.invoice_installments ii
      join public.invoices i on i.id = ii.invoice_id
     where ii.business_id = p_business_id
       and ii.status in ('pending', 'overdue')
       and i.status in ('sent', 'partial', 'overdue')
       and i.currency = public.business_currency(p_business_id)
       and ii.due_date <= (select d from today) + p_days
  ),
  invs as (
    select i.due_date, (i.total - i.amount_paid) as amount
      from public.invoices i
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'overdue')
       and i.currency = public.business_currency(p_business_id)
       and (i.total - i.amount_paid) > 0
       and not exists (
         select 1 from public.invoice_installments x
          where x.invoice_id = i.id and x.status in ('pending', 'overdue'))
  )
  select jsonb_build_object(
    'currency', public.business_currency(p_business_id),
    'expected_total', coalesce((select sum(amount) from insts), 0) + coalesce((select sum(amount) from invs), 0),
    'from_installments', coalesce((select sum(amount) from insts), 0),
    'from_open_invoices', coalesce((select sum(amount) from invs), 0),
    'overdue_amount', coalesce((select sum(amount) from insts where due_date < (select d from today)), 0)
                    + coalesce((select sum(amount) from invs where due_date is not null and due_date < (select d from today)), 0)
  );
$$;


ALTER FUNCTION "public"."cashflow_forecast"("p_business_id" "uuid", "p_days" integer) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."collection_speed"("p_business_id" "uuid", "p_from" "date", "p_to" "date") RETURNS "jsonb"
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  with paid as (
    select i.id,
           i.issue_date,
           i.due_date,
           (i.paid_at at time zone 'Africa/Cairo')::date as paid_on
      from public.invoices i
     where i.business_id = p_business_id
       and i.status = 'paid'
       and i.paid_at is not null
       and i.currency = public.business_currency(p_business_id)
       and (i.paid_at at time zone 'Africa/Cairo')::date between p_from and p_to
  ), d as (
    select greatest(paid_on - issue_date, 0) as days,
           (due_date is null or paid_on <= due_date) as on_time
      from paid
  )
  select jsonb_build_object(
    'paid_invoice_count', (select count(*) from d),
    'avg_days', (select round(avg(days)::numeric, 1) from d),
    'median_days', (select percentile_cont(0.5) within group (order by days) from d),
    'on_time_count', (select count(*) from d where on_time)
  );
$$;


ALTER FUNCTION "public"."collection_speed"("p_business_id" "uuid", "p_from" "date", "p_to" "date") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."compute_line_total"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO 'public'
    AS $$ BEGIN NEW.line_total:=ROUND(NEW.quantity*NEW.unit_price,2); RETURN NEW; END $$;


ALTER FUNCTION "public"."compute_line_total"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."create_account_deletion_request"("p_email" "text", "p_otp_hash" "text", "p_ip" "text", "p_ua" "text") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  recent   integer;
  uid      uuid;
begin
  -- Rate limit: 5 requests per hour per email or IP.
  select count(*) into recent
  from public.account_deletion_requests
  where created_at > now() - interval '1 hour'
    and (lower(email) = lower(p_email) or ip = p_ip);
  if recent >= 5 then
    raise exception 'rate_limited';
  end if;

  select id into uid from auth.users where lower(email) = lower(p_email) limit 1;

  insert into public.account_deletion_requests (email, otp_hash, ip, user_agent, user_exists, expires_at)
  values (p_email, p_otp_hash, p_ip, p_ua, uid is not null, now() + interval '15 minutes');

  return jsonb_build_object('user_exists', uid is not null);
end;
$$;


ALTER FUNCTION "public"."create_account_deletion_request"("p_email" "text", "p_otp_hash" "text", "p_ip" "text", "p_ua" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."customer_balances"("p_business_id" "uuid") RETURNS TABLE("customer_id" "uuid", "invoiced" numeric, "paid" numeric, "outstanding" numeric, "open_invoices" integer, "overdue_invoices" integer, "last_invoice_date" "date")
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  select i.customer_id,
         coalesce(sum(i.total), 0),
         coalesce(sum(i.amount_paid), 0),
         coalesce(sum(i.total - i.amount_paid) filter (where i.status in ('sent', 'partial', 'overdue')), 0),
         (count(*) filter (where i.status in ('sent', 'partial', 'overdue')))::int,
         (count(*) filter (where i.status = 'overdue'))::int,
         max(i.issue_date)
    from public.invoices i
   where i.business_id = p_business_id
     and i.customer_id is not null
     and i.status in ('sent', 'partial', 'paid', 'overdue')   -- excludes draft & void
   group by i.customer_id;
$$;


ALTER FUNCTION "public"."customer_balances"("p_business_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."delete_own_account"() RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  uid uuid := auth.uid();
begin
  if uid is null then
    raise exception 'not authenticated';
  end if;

  -- Businesses the caller OWNS are removed first. owner_id is ON DELETE RESTRICT,
  -- so the auth.users delete below would fail while any owned business remains.
  -- Deleting a business cascades all its data (invoices, customers, expenses,
  -- payments, members, ...) via ON DELETE CASCADE.
  delete from public.businesses where owner_id = uid;

  -- Remove the auth user. Cascades: profiles (ON DELETE CASCADE) and any
  -- remaining business_members rows where the user was only a member; audit rows
  -- keep with created_by set to null.
  delete from auth.users where id = uid;
end;
$$;


ALTER FUNCTION "public"."delete_own_account"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."effective_plan"("p_business_id" "uuid") RETURNS "text"
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  select coalesce((
    select s.plan from public.subscriptions s
     where s.business_id = p_business_id
       and s.status in ('active', 'trialing')
       and (s.plan = 'free' or s.current_period_end is null or s.current_period_end > now())
     limit 1), 'free');
$$;


ALTER FUNCTION "public"."effective_plan"("p_business_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."enroll_business_owner"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
BEGIN INSERT INTO public.business_members(business_id,user_id,role) VALUES(NEW.id,NEW.owner_id,'owner') ON CONFLICT DO NOTHING; RETURN NEW; END $$;


ALTER FUNCTION "public"."enroll_business_owner"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."expenses_by_category"("p_business_id" "uuid", "p_from" "date" DEFAULT ("public"."business_today"() - 30), "p_to" "date" DEFAULT "public"."business_today"()) RETURNS TABLE("category" "text", "amount" numeric, "share" numeric)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  with t as (
    select coalesce(nullif(trim(e.category), ''), 'Other') as category, sum(e.amount) as amount
      from public.expenses e
     where e.business_id = p_business_id
       and e.currency = public.business_currency(p_business_id)
       and e.spent_at between p_from and p_to
     group by 1
  ), tot as (select coalesce(sum(amount), 0) as s from t)
  select t.category,
         t.amount,
         case when tot.s > 0 then round(t.amount / tot.s * 100, 1) else 0 end
    from t, tot
   order by 2 desc;
$$;


ALTER FUNCTION "public"."expenses_by_category"("p_business_id" "uuid", "p_from" "date", "p_to" "date") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."expire_ai_tool_calls"() RETURNS "void"
    LANGUAGE "sql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$ UPDATE public.ai_tool_calls SET status='expired' WHERE status='pending' AND expires_at<now(); $$;


ALTER FUNCTION "public"."expire_ai_tool_calls"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."find_or_create_product"("p_business_id" "uuid", "p_name" "text", "p_name_ar" "text", "p_unit_price" numeric, "p_cost_price" numeric) RETURNS "uuid"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_id  uuid;
  v_key text := lower(btrim(coalesce(p_name, '')));
begin
  if v_key = '' then return null; end if;
  select id into v_id from public.products
   where business_id = p_business_id and lower(btrim(name)) = v_key limit 1;
  if v_id is null then
    insert into public.products (business_id, name, name_ar, unit_price, cost_price)
    values (p_business_id, btrim(p_name), nullif(btrim(coalesce(p_name_ar, '')), ''),
            coalesce(p_unit_price, 0), p_cost_price)
    returning id into v_id;
  elsif p_cost_price is not null then
    update public.products set cost_price = coalesce(cost_price, p_cost_price), updated_at = now() where id = v_id;
  end if;
  return v_id;
end; $$;


ALTER FUNCTION "public"."find_or_create_product"("p_business_id" "uuid", "p_name" "text", "p_name_ar" "text", "p_unit_price" numeric, "p_cost_price" numeric) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."find_user_id_by_email"("p_email" "text") RETURNS "uuid"
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public', 'auth'
    AS $$ select id from auth.users where lower(email) = lower(btrim(p_email)) limit 1 $$;


ALTER FUNCTION "public"."find_user_id_by_email"("p_email" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."handle_new_user"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
BEGIN INSERT INTO public.profiles(id,full_name,phone) VALUES(NEW.id,COALESCE(NEW.raw_user_meta_data->>'full_name',''),COALESCE(NEW.raw_user_meta_data->>'phone',NEW.phone)) ON CONFLICT(id) DO NOTHING; RETURN NEW; END $$;


ALTER FUNCTION "public"."handle_new_user"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."home_analytics"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_prev_from" "date", "p_prev_to" "date", "p_granularity" "text" DEFAULT 'day'::"text") RETURNS "jsonb"
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  with cur as (select public.business_currency(p_business_id) as c),
  outstanding as (
    -- Unpaid balance of non-void invoices issued on or before period end that
    -- are still open — contract E "outstanding ... as of period end".
    select coalesce(sum(i.total - i.amount_paid), 0) as amt, count(*) as cnt
      from public.invoices i, cur
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'overdue')
       and i.currency = cur.c
       and i.issue_date <= p_to
  ),
  buckets as (
    select d::date as bucket_start,
           (case when p_granularity = 'month' then (d + interval '1 month')::date
                 else (d + interval '1 day')::date end) as bucket_end
      from generate_series(
             case when p_granularity = 'month' then date_trunc('month', p_from)::date else p_from end,
             p_to,
             case when p_granularity = 'month' then interval '1 month' else interval '1 day' end) d
  ),
  pays as (select * from public.income_payments(p_business_id, p_from, p_to)),
  trend_rows as (
    select case when p_granularity = 'month' then to_char(b.bucket_start, 'YYYY-MM-01')
                else to_char(b.bucket_start, 'YYYY-MM-DD') end as bucket,
           coalesce((select sum(p.amount) from pays p
                      where p.paid_on >= b.bucket_start and p.paid_on < b.bucket_end), 0) as income,
           coalesce((select sum(e.amount) from public.expenses e, cur
                      where e.business_id = p_business_id
                        and e.currency = cur.c
                        and e.spent_at >= b.bucket_start and e.spent_at < b.bucket_end), 0) as expense
      from buckets b
     order by b.bucket_start
  )
  select jsonb_build_object(
    'currency',                  (select c from cur),
    'current',                   public.home_kpis(p_business_id, p_from, p_to),
    'previous',                  public.home_kpis(p_business_id, p_prev_from, p_prev_to),
    'outstanding',               (select amt from outstanding),
    'outstanding_invoice_count', (select cnt from outstanding),
    'trend', coalesce((select jsonb_agg(jsonb_build_object('date', bucket, 'income', income, 'expense', expense))
                         from trend_rows), '[]'::jsonb)
  );
$$;


ALTER FUNCTION "public"."home_analytics"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_prev_from" "date", "p_prev_to" "date", "p_granularity" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."home_kpis"("p_business_id" "uuid", "p_from" "date", "p_to" "date") RETURNS "jsonb"
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  with cur as (select public.business_currency(p_business_id) as c),
  inv as (
    select i.total, i.amount_paid
      from public.invoices i, cur
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'paid', 'overdue')   -- excludes draft & void
       and i.currency = cur.c
       and i.issue_date between p_from and p_to
  ),
  agg as (
    select coalesce(sum(total), 0) as invoiced,
           coalesce(sum(least(amount_paid, total)), 0) as collectible_paid,
           count(*) as invoice_count
      from inv
  ),
  col as (select coalesce(sum(amount), 0) as collected from public.income_payments(p_business_id, p_from, p_to)),
  e as (
    select coalesce(sum(x.amount), 0) as expenses
      from public.expenses x, cur
     where x.business_id = p_business_id and x.currency = cur.c
       and x.spent_at between p_from and p_to
  ),
  other as (
    select count(*) as n from public.invoices i, cur
     where i.business_id = p_business_id
       and i.status in ('sent', 'partial', 'paid', 'overdue')
       and i.currency <> cur.c and i.issue_date between p_from and p_to
  )
  select jsonb_build_object(
    'invoiced',        agg.invoiced,
    'collected',       col.collected,
    'expenses',        e.expenses,
    'net_cash',        col.collected - e.expenses,
    'invoice_count',   agg.invoice_count,
    'collection_rate', case when agg.invoiced > 0
                            then least(100, greatest(0, round(agg.collectible_paid / agg.invoiced * 100)))
                            else null end,
    'other_currency_invoice_count', other.n,
    -- transitional aliases (deprecated — read invoiced / net_cash instead)
    'revenue',         agg.invoiced,
    'net_profit',      col.collected - e.expenses
  )
  from agg, col, e, other;
$$;


ALTER FUNCTION "public"."home_kpis"("p_business_id" "uuid", "p_from" "date", "p_to" "date") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."income_payments"("p_business_id" "uuid", "p_from" "date", "p_to" "date") RETURNS TABLE("paid_on" "date", "amount" numeric)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  select (p.paid_at at time zone 'Africa/Cairo')::date, p.amount
    from public.payments p
    left join public.invoices i on i.id = p.invoice_id
   where p.business_id = p_business_id
     and p.currency = public.business_currency(p_business_id)
     and (p.invoice_id is null or i.status <> 'void')
     and (p.paid_at at time zone 'Africa/Cairo')::date between p_from and p_to
$$;


ALTER FUNCTION "public"."income_payments"("p_business_id" "uuid", "p_from" "date", "p_to" "date") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."invoice_items_autocatalog"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare v_biz uuid;
begin
  if new.product_id is null and coalesce(btrim(new.description), '') <> '' then
    select business_id into v_biz from public.invoices where id = new.invoice_id;
    if v_biz is not null then
      new.product_id := public.find_or_create_product(v_biz, new.description, new.description_ar, new.unit_price, new.cost_price);
    end if;
  end if;
  return new;
end; $$;


ALTER FUNCTION "public"."invoice_items_autocatalog"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."invoice_items_guard"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_inv record;
  v_row public.invoice_items;
begin
  if not public.is_end_user_request() then
    return coalesce(new, old);
  end if;
  v_row := coalesce(new, old);
  select id, business_id, status, amount_paid into v_inv
    from public.invoices where id = v_row.invoice_id;
  if not found then
    return coalesce(new, old); -- parent being deleted in the same statement
  end if;
  if v_inv.status = 'void' then
    raise exception 'This invoice is void and can no longer be changed.'
      using errcode = 'P0001', hint = 'invoice_void';
  end if;
  if v_inv.amount_paid > 0 then
    raise exception 'This invoice already has payments, so its items are locked.'
      using errcode = 'P0001', hint = 'invoice_locked_paid';
  end if;
  if tg_op <> 'DELETE' and new.product_id is not null and not exists (
    select 1 from public.products p where p.id = new.product_id and p.business_id = v_inv.business_id
  ) then
    raise exception 'That product does not belong to this business.'
      using errcode = 'P0001', hint = 'product_not_in_business';
  end if;
  return coalesce(new, old);
end $$;


ALTER FUNCTION "public"."invoice_items_guard"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."invoice_items_product_stats"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  if tg_op = 'DELETE' then
    if old.product_id is not null then perform public.recompute_product_stats(old.product_id); end if;
    return old;
  end if;
  if new.product_id is not null then perform public.recompute_product_stats(new.product_id); end if;
  if tg_op = 'UPDATE' and old.product_id is not null and old.product_id is distinct from new.product_id then
    perform public.recompute_product_stats(old.product_id);
  end if;
  return new;
end; $$;


ALTER FUNCTION "public"."invoice_items_product_stats"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."invoice_items_recalc"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$ BEGIN PERFORM public.recalc_invoice(COALESCE(NEW.invoice_id,OLD.invoice_id)); RETURN COALESCE(NEW,OLD); END $$;


ALTER FUNCTION "public"."invoice_items_recalc"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."invoice_quota"("p_business_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_joined timestamptz;
  v_months int;
  v_start  timestamptz;
  v_plan   text;
  v_limit  int;
  v_used   int;
begin
  if public.is_end_user_request() and not public.is_business_member(p_business_id) then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  select created_at into v_joined from public.businesses where id = p_business_id;
  if v_joined is null then v_joined := now(); end if;

  v_months := (extract(year from now() at time zone 'UTC')::int - extract(year from v_joined at time zone 'UTC')::int) * 12
            + (extract(month from now() at time zone 'UTC')::int - extract(month from v_joined at time zone 'UTC')::int);
  v_start := v_joined + make_interval(months => v_months);
  if v_start > now() then
    v_months := v_months - 1;
    v_start := v_joined + make_interval(months => v_months);
  end if;

  v_plan  := public.effective_plan(p_business_id);
  v_limit := case when v_plan = 'free' then 10 else null end;

  select count(*) into v_used
    from public.invoices
   where business_id = p_business_id and status <> 'void' and created_at >= v_start;

  return jsonb_build_object(
    'plan', v_plan,
    'limit', v_limit,
    'used', v_used,
    'remaining', case when v_limit is null then null else greatest(v_limit - v_used, 0) end,
    'window_start', v_start,
    'resets_at', v_joined + make_interval(months => v_months + 1)
  );
end $$;


ALTER FUNCTION "public"."invoice_quota"("p_business_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."invoices_after_update_recalc"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  if public.raqimo_internal() then return new; end if;
  if new.discount_amount is distinct from old.discount_amount
     or new.vat_rate     is distinct from old.vat_rate
     or new.due_date     is distinct from old.due_date
     or (old.status = 'draft' and new.status = 'sent') then
    perform public.recalc_invoice(new.id);
  end if;
  -- Voiding an invoice must take its lines out of product sales stats.
  if new.status = 'void' and old.status <> 'void' then
    perform public.recompute_product_stats(ii.product_id)
       from (select distinct product_id from public.invoice_items
              where invoice_id = new.id and product_id is not null) ii;
  end if;
  return new;
end $$;


ALTER FUNCTION "public"."invoices_after_update_recalc"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."invoices_guard"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_quota jsonb;
begin
  -- Trusted maintenance paths and the DB's own recalculation skip the guard.
  if not public.is_end_user_request() or public.raqimo_internal() then
    return new;
  end if;

  if tg_op = 'INSERT' then
    -- Derived columns always start empty; the item triggers fill them.
    new.subtotal        := 0;
    new.vat_amount      := 0;
    new.total           := 0;
    new.amount_paid     := 0;
    new.paid_at         := null;
    new.invoice_number  := null;                        -- numbering trigger assigns
    new.public_share_token := encode(gen_random_bytes(18), 'hex'); -- never client-chosen
    if new.status not in ('draft', 'sent') then
      raise exception 'A new invoice can only be saved as a draft or sent.'
        using errcode = 'P0001', hint = 'invoice_status_not_allowed';
    end if;
    if new.customer_id is not null and not exists (
      select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id
    ) then
      raise exception 'That customer does not belong to this business.'
        using errcode = 'P0001', hint = 'customer_not_in_business';
    end if;

    -- Free-plan limit (the API checks first for a friendly message; this is
    -- the backstop for every other path).
    v_quota := public.invoice_quota(new.business_id);
    if (v_quota->>'limit') is not null and (v_quota->>'remaining')::int <= 0 then
      raise exception 'Free plan limit reached for this month.'
        using errcode = 'P0001', hint = 'free_plan_limit';
    end if;
    return new;
  end if;

  -- UPDATE ---------------------------------------------------------------
  -- Identity and derived columns are never client-writable.
  new.id                 := old.id;
  new.business_id        := old.business_id;
  new.invoice_number     := old.invoice_number;
  new.public_share_token := old.public_share_token;
  new.created_by         := old.created_by;
  new.created_at         := old.created_at;
  new.subtotal           := old.subtotal;
  new.vat_amount         := old.vat_amount;
  new.total              := old.total;
  new.amount_paid        := old.amount_paid;
  new.paid_at            := old.paid_at;

  if old.status = 'void' then
    raise exception 'This invoice is void and can no longer be changed.'
      using errcode = 'P0001', hint = 'invoice_void';
  end if;

  if new.status is distinct from old.status then
    if new.status = 'void' then
      if old.amount_paid > 0 then
        raise exception 'This invoice has recorded payments. Remove the payments before voiding it.'
          using errcode = 'P0001', hint = 'invoice_has_payments';
      end if;
    elsif old.status = 'draft' and new.status = 'sent' then
      null; -- sending a draft is the one manual transition
    else
      raise exception 'Invoice status is updated automatically from payments and due dates.'
        using errcode = 'P0001', hint = 'invoice_status_managed';
    end if;
  end if;

  -- Once money has been received, the commercial terms are locked.
  if old.amount_paid > 0 and (
       new.currency        is distinct from old.currency
    or new.discount_amount is distinct from old.discount_amount
    or new.vat_rate        is distinct from old.vat_rate
    or new.customer_id     is distinct from old.customer_id
    or new.issue_date      is distinct from old.issue_date) then
    raise exception 'This invoice already has payments, so its amounts, customer and currency are locked.'
      using errcode = 'P0001', hint = 'invoice_locked_paid';
  end if;

  if new.customer_id is distinct from old.customer_id and new.customer_id is not null and not exists (
    select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id
  ) then
    raise exception 'That customer does not belong to this business.'
      using errcode = 'P0001', hint = 'customer_not_in_business';
  end if;

  return new;
end $$;


ALTER FUNCTION "public"."invoices_guard"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."is_business_admin"("p_business_id" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  SELECT EXISTS (SELECT 1 FROM public.business_members WHERE business_id=p_business_id AND user_id=auth.uid() AND role IN ('owner','admin'));
$$;


ALTER FUNCTION "public"."is_business_admin"("p_business_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."is_business_member"("p_business_id" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  SELECT EXISTS (SELECT 1 FROM public.business_members WHERE business_id=p_business_id AND user_id=auth.uid());
$$;


ALTER FUNCTION "public"."is_business_member"("p_business_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."is_business_writer"("p_business_id" "uuid") RETURNS boolean
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  SELECT EXISTS (SELECT 1 FROM public.business_members WHERE business_id=p_business_id AND user_id=auth.uid() AND role IN ('owner','admin','accountant'));
$$;


ALTER FUNCTION "public"."is_business_writer"("p_business_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."is_end_user_request"() RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$ select auth.uid() is not null $$;


ALTER FUNCTION "public"."is_end_user_request"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."log_invoice_event"("p_token" "text", "p_type" "public"."invoice_event_type", "p_channel" "public"."invoice_event_channel" DEFAULT 'web'::"public"."invoice_event_channel", "p_meta" "jsonb" DEFAULT NULL::"jsonb", "p_ip" "inet" DEFAULT NULL::"inet", "p_ua" "text" DEFAULT NULL::"text", "p_viewer_id" "uuid" DEFAULT NULL::"uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_invoice_id  uuid;
  v_business_id uuid;
  v_notify      boolean := false;
  v_existing    public.invoice_events;
  v_count       int;
begin
  if p_type not in ('link_opened', 'viewed', 'pdf_downloaded') then
    raise exception 'event type not allowed from the public link';
  end if;

  select id, business_id into v_invoice_id, v_business_id
    from public.invoices
   where public_share_token = p_token and status not in ('draft', 'void');
  if v_invoice_id is null then
    return jsonb_build_object('logged', false);
  end if;

  -- Never log the owner (or any member) previewing their own invoice link.
  if p_viewer_id is not null and exists (
       select 1 from public.business_members m
        where m.business_id = v_business_id and m.user_id = p_viewer_id) then
    return jsonb_build_object('logged', false, 'owner_preview', true, 'invoice_id', v_invoice_id);
  end if;

  -- Same viewer (IP) within 30 minutes → bump view_count instead of a new row.
  select * into v_existing
    from public.invoice_events e
   where e.invoice_id = v_invoice_id and e.type = p_type
     and e.created_at > now() - interval '30 minutes'
     and e.ip is not distinct from p_ip
   order by e.created_at desc
   limit 1;

  if found then
    v_count := coalesce((v_existing.meta->>'view_count')::int, 1) + 1;
    update public.invoice_events
       set meta = coalesce(v_existing.meta, '{}'::jsonb)
                  || jsonb_build_object('view_count', v_count, 'last_view_at', now())
     where id = v_existing.id;
    return jsonb_build_object('logged', false, 'deduped', true,
                             'view_count', v_count, 'invoice_id', v_invoice_id);
  end if;

  if p_type = 'viewed' then
    v_notify := not exists (select 1 from public.invoice_events e
                             where e.invoice_id = v_invoice_id and e.type = 'viewed'
                               and e.created_at > now() - interval '6 hours');
  end if;

  insert into public.invoice_events (business_id, invoice_id, type, channel, meta, ip, user_agent)
  values (v_business_id, v_invoice_id, p_type, coalesce(p_channel, 'web'),
          coalesce(p_meta, '{}'::jsonb) || jsonb_build_object('view_count', 1),
          p_ip, left(p_ua, 300));

  return jsonb_build_object('logged', true, 'notify', v_notify, 'invoice_id', v_invoice_id, 'view_count', 1);
end $$;


ALTER FUNCTION "public"."log_invoice_event"("p_token" "text", "p_type" "public"."invoice_event_type", "p_channel" "public"."invoice_event_channel", "p_meta" "jsonb", "p_ip" "inet", "p_ua" "text", "p_viewer_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."log_invoice_paid_event"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  if new.status = 'paid' and old.status is distinct from 'paid' then
    insert into public.invoice_events (business_id, invoice_id, type, channel)
    values (new.business_id, new.id, 'paid', 'system');
  end if;
  return new;
end; $$;


ALTER FUNCTION "public"."log_invoice_paid_event"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."mark_overdue_installments"() RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare v_count int;
begin
  update public.invoice_installments
     set status = 'overdue', updated_at = now()
   where status = 'pending' and due_date < current_date;
  get diagnostics v_count = row_count;
  return v_count;
end; $$;


ALTER FUNCTION "public"."mark_overdue_installments"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."mark_overdue_invoices"() RETURNS TABLE("invoice_id" "uuid", "business_id" "uuid", "invoice_number" "text", "outstanding" numeric, "currency" "public"."currency_code", "customer_name" "text")
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  perform set_config('raqimo.internal', 'on', true);
  return query
  with flipped as (
    update public.invoices i
       set status = 'overdue', updated_at = now()
     where i.status in ('sent', 'partial')
       and i.due_date is not null
       and i.due_date < public.business_today()
       and i.total > i.amount_paid
    returning i.id, i.business_id, i.invoice_number, (i.total - i.amount_paid) as outstanding,
              i.currency, i.customer_id
  )
  select f.id, f.business_id, f.invoice_number, f.outstanding, f.currency, c.name
    from flipped f left join public.customers c on c.id = f.customer_id;
  perform set_config('raqimo.internal', 'off', true);
end $$;


ALTER FUNCTION "public"."mark_overdue_invoices"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."next_invoice_number"("p_business_id" "uuid") RETURNS "text"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$ DECLARE v_year int:=EXTRACT(year FROM current_date)::int; v_next int; BEGIN INSERT INTO public.invoice_counters(business_id,year,last_value) VALUES(p_business_id,v_year,1) ON CONFLICT(business_id,year) DO UPDATE SET last_value=invoice_counters.last_value+1 RETURNING last_value INTO v_next; RETURN 'INV-'||v_year||'-'||LPAD(v_next::text,4,'0'); END $$;


ALTER FUNCTION "public"."next_invoice_number"("p_business_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."payments_guard"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_inv record;
  v_other numeric(14,2);
begin
  if new.invoice_id is null then
    return new; -- an unlinked receipt (e.g. a deposit) is allowed
  end if;

  -- Lock the invoice row so two concurrent payments cannot both pass the
  -- overpayment check.
  select id, business_id, status, total, currency into v_inv
    from public.invoices where id = new.invoice_id for update;
  if not found or v_inv.business_id <> new.business_id then
    raise exception 'That invoice does not belong to this business.'
      using errcode = 'P0001', hint = 'invoice_not_in_business';
  end if;

  if tg_op = 'INSERT' or new.invoice_id is distinct from old.invoice_id or new.amount is distinct from old.amount then
    if v_inv.status = 'void' then
      raise exception 'You cannot record a payment on a void invoice.'
        using errcode = 'P0001', hint = 'invoice_void';
    end if;
    if v_inv.status = 'draft' then
      raise exception 'Send the invoice before recording a payment.'
        using errcode = 'P0001', hint = 'invoice_draft';
    end if;
    select coalesce(sum(amount), 0) into v_other
      from public.payments
     where invoice_id = new.invoice_id
       and (tg_op = 'INSERT' or id <> new.id);
    if v_other + new.amount > v_inv.total + 0.005 then
      raise exception 'That is more than the invoice still owes (% remaining).',
        to_char(greatest(v_inv.total - v_other, 0), 'FM999999999990.00')
        using errcode = 'P0001', hint = 'overpayment';
    end if;
  end if;

  -- A payment on an invoice is always in the invoice's currency.
  new.currency := v_inv.currency;
  return new;
end $$;


ALTER FUNCTION "public"."payments_guard"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."payments_recalc"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$ BEGIN IF COALESCE(NEW.invoice_id,OLD.invoice_id) IS NOT NULL THEN PERFORM public.recalc_invoice(COALESCE(NEW.invoice_id,OLD.invoice_id)); END IF; RETURN COALESCE(NEW,OLD); END $$;


ALTER FUNCTION "public"."payments_recalc"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."perform_account_deletion"("p_request_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  req      public.account_deletion_requests%rowtype;
  uid      uuid;
  biz_ids  uuid[];
begin
  select * into req from public.account_deletion_requests where id = p_request_id;
  if not found then
    raise exception 'request_not_found';
  end if;
  if req.status <> 'verified' then
    raise exception 'not_verified';
  end if;
  -- The verification must be fresh (defence in depth against a leaked request id).
  if req.verified_at is null or req.verified_at < now() - interval '15 minutes' then
    raise exception 'verification_expired';
  end if;

  select id into uid from auth.users where lower(email) = lower(req.email) limit 1;

  if uid is not null then
    select coalesce(array_agg(id), '{}') into biz_ids
      from public.businesses where owner_id = uid;

    -- Same deletion as delete_own_account(): owned businesses cascade all their
    -- data (invoices, customers, expenses, payments, members), then the auth
    -- user (profiles cascade). owner_id is ON DELETE RESTRICT so businesses go
    -- first. Completed-payment records live under businesses and are removed with
    -- them; anything the law requires to be retained is captured in the audit row.
    delete from public.businesses where owner_id = uid;
    delete from auth.users where id = uid;
  end if;

  insert into public.account_deletion_audit (request_id, email, user_id, deleted_business_ids, ip)
  values (req.id, req.email, uid, coalesce(biz_ids, '{}'), req.ip);

  update public.account_deletion_requests
    set status = 'completed', completed_at = now()
    where id = req.id;

  return jsonb_build_object('deleted', uid is not null, 'email', req.email,
                            'business_count', coalesce(array_length(biz_ids, 1), 0));
end;
$$;


ALTER FUNCTION "public"."perform_account_deletion"("p_request_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."public_invoice"("p_token" "text") RETURNS "jsonb"
    LANGUAGE "sql" STABLE SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
  select jsonb_build_object(
    'invoice_number', i.invoice_number, 'status', i.status, 'issue_date', i.issue_date, 'due_date', i.due_date,
    'currency', i.currency, 'subtotal', i.subtotal, 'discount', i.discount_amount, 'discount_amount', i.discount_amount,
    'vat_rate', i.vat_rate, 'vat_amount', i.vat_amount, 'total', i.total, 'amount_paid', i.amount_paid,
    'balance_due', greatest(i.total - i.amount_paid, 0), 'notes', i.notes,
    'business', jsonb_build_object('name', b.name, 'name_ar', b.name_ar, 'phone', b.phone, 'email', b.email,
                                   'address', b.address, 'logo_url', b.logo_url, 'tax_number', b.tax_number,
                                   'commercial_register', b.commercial_register,
                                   'bank_name', b.bank_name, 'bank_iban', b.bank_iban,
                                   'instapay_handle', b.instapay_handle, 'wallet_number', b.wallet_number),
    'customer', jsonb_build_object('name', c.name, 'name_ar', c.name_ar, 'company', c.company, 'address', c.address),
    'items', coalesce((select jsonb_agg(jsonb_build_object('description', it.description, 'description_ar', it.description_ar,
                                                           'quantity', it.quantity, 'unit_price', it.unit_price,
                                                           'line_total', it.line_total) order by it.position)
                         from public.invoice_items it where it.invoice_id = i.id), '[]'::jsonb))
  from public.invoices i
  join public.businesses b on b.id = i.business_id
  left join public.customers c on c.id = i.customer_id
  where i.public_share_token = p_token and i.status not in ('draft', 'void');
$$;


ALTER FUNCTION "public"."public_invoice"("p_token" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."purge_contact_messages"() RETURNS integer
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  deleted integer;
begin
  delete from public.contact_messages where created_at < now() - interval '24 months';
  get diagnostics deleted = row_count;
  return deleted;
end;
$$;


ALTER FUNCTION "public"."purge_contact_messages"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."raqimo_internal"() RETURNS boolean
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$ select coalesce(current_setting('raqimo.internal', true), '') = 'on' $$;


ALTER FUNCTION "public"."raqimo_internal"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."recalc_invoice"("p_invoice_id" "uuid") RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  v_subtotal numeric(14,2);
  v_discount numeric(14,2);
  v_rate     numeric(5,2);
  v_vat      numeric(14,2);
  v_total    numeric(14,2);
  v_paid     numeric(14,2);
  v_due      date;
  v_status   public.invoice_status;
  v_business uuid;
begin
  select discount_amount, vat_rate, due_date, status, business_id
    into v_discount, v_rate, v_due, v_status, v_business
    from public.invoices where id = p_invoice_id;
  if not found then return; end if;

  -- A signed-in user calling this directly may only recalculate invoices of a
  -- business they can write to. Calls from triggers (pg_trigger_depth() > 0)
  -- run inside a write that already passed row level security — including
  -- cascading deletes, where the membership rows may already be gone.
  if pg_trigger_depth() = 0 and public.is_end_user_request()
     and not public.is_business_writer(v_business) then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  select coalesce(sum(line_total), 0) into v_subtotal
    from public.invoice_items where invoice_id = p_invoice_id;
  v_vat   := round(greatest(v_subtotal - v_discount, 0) * v_rate / 100.0, 2);
  v_total := round(greatest(v_subtotal - v_discount, 0) + v_vat, 2);
  select coalesce(sum(amount), 0) into v_paid
    from public.payments where invoice_id = p_invoice_id;

  -- Canonical statuses: draft|sent|partial|paid|overdue|void (no 'cancelled').
  if v_status not in ('void', 'draft') then
    if v_paid >= v_total and v_total > 0 then v_status := 'paid';
    elsif v_paid > 0 and v_due is not null and v_due < public.business_today() then v_status := 'overdue';
    elsif v_paid > 0 then v_status := 'partial';
    elsif v_due is not null and v_due < public.business_today() then v_status := 'overdue';
    else v_status := 'sent';
    end if;
  end if;

  perform set_config('raqimo.internal', 'on', true);
  update public.invoices
     set subtotal = v_subtotal, vat_amount = v_vat, total = v_total,
         -- A void invoice carries no money: it never counts as collected and its
         -- derived balance is always zero, even if historic payment rows remain.
         amount_paid = case when v_status = 'void' then 0 else v_paid end,
         status = v_status, updated_at = now(),
         paid_at = case when v_status = 'paid' then coalesce(paid_at, now()) else null end
   where id = p_invoice_id;
  perform set_config('raqimo.internal', 'off', true);
end $$;


ALTER FUNCTION "public"."recalc_invoice"("p_invoice_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."receivables_aging"("p_business_id" "uuid") RETURNS TABLE("bucket" "text", "amount" numeric, "invoice_count" bigint)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  with t as (select public.business_today() as today)
  select case
           when i.due_date is null then 'no_due_date'
           when i.due_date >= t.today then 'not_due'
           when t.today - i.due_date <= 30 then '1_30'
           when t.today - i.due_date <= 60 then '31_60'
           when t.today - i.due_date <= 90 then '61_90'
           else '90_plus'
         end as bucket,
         sum(i.total - i.amount_paid) as amount,
         count(*) as invoice_count
    from public.invoices i, t
   where i.business_id = p_business_id
     and i.status in ('sent', 'partial', 'overdue')
     and i.currency = public.business_currency(p_business_id)
     and (i.total - i.amount_paid) > 0
   group by 1
   order by 1;
$$;


ALTER FUNCTION "public"."receivables_aging"("p_business_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."recompute_product_stats"("p_product_id" "uuid") RETURNS "void"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  update public.products p set
    times_sold    = coalesce(s.cnt, 0),
    total_qty     = coalesce(s.qty, 0),
    total_revenue = coalesce(s.rev, 0),
    last_sold_at  = s.last_at,
    updated_at    = now()
  from (
    select ii.product_id,
           count(*)                    as cnt,
           sum(ii.quantity)            as qty,
           sum(ii.line_total)          as rev,
           max(i.created_at)           as last_at
    from public.invoice_items ii
    join public.invoices i on i.id = ii.invoice_id and i.status <> 'void'
    where ii.product_id = p_product_id
    group by ii.product_id
  ) s
  where p.id = p_product_id;

  -- No sales left → zero it out.
  update public.products
     set times_sold = 0, total_qty = 0, total_revenue = 0, last_sold_at = null, updated_at = now()
   where id = p_product_id
     and not exists (select 1 from public.invoice_items where product_id = p_product_id);
end; $$;


ALTER FUNCTION "public"."recompute_product_stats"("p_product_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."request_subscription_cancel"("p_business_id" "uuid") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare v_row public.subscriptions;
begin
  if not public.is_business_admin(p_business_id) then
    raise exception 'Only the owner or an admin can manage the subscription.' using errcode = '42501';
  end if;
  update public.subscriptions set cancel_at_period_end = true, updated_at = now()
   where business_id = p_business_id and plan <> 'free'
  returning * into v_row;
  if not found then
    raise exception 'There is no paid subscription to cancel.' using errcode = 'P0002';
  end if;
  return jsonb_build_object('plan', v_row.plan, 'status', v_row.status,
    'current_period_end', v_row.current_period_end, 'cancel_at_period_end', v_row.cancel_at_period_end);
end $$;


ALTER FUNCTION "public"."request_subscription_cancel"("p_business_id" "uuid") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."revenue_series"("p_business_id" "uuid", "p_from" "date" DEFAULT ((CURRENT_DATE - '30 days'::interval))::"date", "p_to" "date" DEFAULT CURRENT_DATE) RETURNS TABLE("day" "date", "income" numeric, "expense" numeric)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  select d::date,
         coalesce((select sum(p.amount) from public.income_payments(p_business_id, p_from, p_to) p
                    where p.paid_on = d::date), 0),
         coalesce((select sum(e.amount) from public.expenses e
                    where e.business_id = p_business_id and e.spent_at = d::date
                      and e.currency = public.business_currency(p_business_id)), 0)
    from generate_series(p_from, p_to, interval '1 day') d
   order by d;
$$;


ALTER FUNCTION "public"."revenue_series"("p_business_id" "uuid", "p_from" "date", "p_to" "date") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."safe_uuid"("p" "text") RETURNS "uuid"
    LANGUAGE "plpgsql" IMMUTABLE
    SET "search_path" TO 'public'
    AS $$
begin
  return p::uuid;
exception when others then
  return null;
end;
$$;


ALTER FUNCTION "public"."safe_uuid"("p" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."same_business_invoice_guard"() RETURNS "trigger"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
begin
  if not exists (select 1 from public.invoices i
                  where i.id = new.invoice_id and i.business_id = new.business_id) then
    raise exception 'That invoice does not belong to this business.'
      using errcode = 'P0001', hint = 'invoice_not_in_business';
  end if;
  return new;
end $$;


ALTER FUNCTION "public"."same_business_invoice_guard"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."submit_contact_message"("p_name" "text", "p_email" "text", "p_topic" "text", "p_message" "text", "p_locale" "text", "p_ip" "text", "p_user_agent" "text") RETURNS "uuid"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  new_id   uuid;
  recent   integer;
begin
  if p_topic not in ('support','sales','privacy','account_deletion','other') then
    raise exception 'invalid_topic';
  end if;

  select count(*) into recent
  from public.contact_messages
  where created_at > now() - interval '1 hour'
    and (ip = p_ip or lower(email) = lower(p_email));
  if recent >= 5 then
    raise exception 'rate_limited';
  end if;

  insert into public.contact_messages (name, email, topic, message, locale, ip, user_agent)
  values (left(p_name, 120), p_email, p_topic, left(p_message, 4000), coalesce(p_locale, 'en'), p_ip, p_user_agent)
  returning id into new_id;

  return new_id;
end;
$$;


ALTER FUNCTION "public"."submit_contact_message"("p_name" "text", "p_email" "text", "p_topic" "text", "p_message" "text", "p_locale" "text", "p_ip" "text", "p_user_agent" "text") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."top_customers"("p_business_id" "uuid", "p_from" "date" DEFAULT ("public"."business_today"() - 90), "p_to" "date" DEFAULT "public"."business_today"(), "p_limit" integer DEFAULT 5) RETURNS TABLE("customer_id" "uuid", "name" "text", "invoiced" numeric, "outstanding" numeric, "oldest_overdue_days" integer)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  select c.id,
         c.name,
         coalesce(sum(i.total), 0) as invoiced,
         coalesce(sum(i.total - i.amount_paid), 0) as outstanding,
         coalesce(max(
           case when i.status in ('sent', 'partial', 'overdue')
                     and i.due_date is not null and i.due_date < public.business_today()
                then (public.business_today() - i.due_date) end
         ), 0)::int as oldest_overdue_days
    from public.customers c
    join public.invoices  i on i.customer_id = c.id
   where c.business_id = p_business_id
     and i.business_id = p_business_id
     and i.status not in ('draft', 'void')
     and i.currency = public.business_currency(p_business_id)
     and i.issue_date between p_from and p_to
   group by c.id, c.name
   order by invoiced desc
   limit greatest(least(p_limit, 50), 1);
$$;


ALTER FUNCTION "public"."top_customers"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_limit" integer) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."top_debtors"("p_business_id" "uuid", "p_limit" integer DEFAULT 5) RETURNS TABLE("customer_id" "uuid", "name" "text", "outstanding" numeric, "oldest_overdue_days" integer, "overdue_count" integer)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  select c.id,
         c.name,
         coalesce(sum(i.total - i.amount_paid), 0) as outstanding,
         coalesce(max(
           case when i.due_date is not null and i.due_date < public.business_today()
                then (public.business_today() - i.due_date) end
         ), 0)::int as oldest_overdue_days,
         count(*) filter (where i.status = 'overdue')::int as overdue_count
    from public.customers c
    join public.invoices  i on i.customer_id = c.id
   where c.business_id = p_business_id
     and i.business_id = p_business_id
     and i.status in ('sent', 'partial', 'overdue')
     and i.currency = public.business_currency(p_business_id)
     and (i.total - i.amount_paid) > 0
   group by c.id, c.name
  having coalesce(sum(i.total - i.amount_paid), 0) > 0
   order by outstanding desc
   limit greatest(least(p_limit, 50), 1);
$$;


ALTER FUNCTION "public"."top_debtors"("p_business_id" "uuid", "p_limit" integer) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."top_products"("p_business_id" "uuid", "p_from" "date" DEFAULT ((CURRENT_DATE - '90 days'::interval))::"date", "p_to" "date" DEFAULT CURRENT_DATE, "p_limit" integer DEFAULT 5) RETURNS TABLE("product_id" "uuid", "name" "text", "quantity" numeric, "revenue" numeric, "invoice_count" bigint)
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  select coalesce(ii.product_id, null) as product_id,
         coalesce(p.name, ii.description) as name,
         sum(ii.quantity) as quantity,
         sum(ii.line_total) as revenue,
         count(distinct i.id) as invoice_count
    from public.invoice_items ii
    join public.invoices i on i.id = ii.invoice_id
    left join public.products p on p.id = ii.product_id
   where i.business_id = p_business_id
     and i.status in ('sent', 'partial', 'paid', 'overdue')   -- excludes draft & void
     and i.currency = public.business_currency(p_business_id)
     and i.issue_date between p_from and p_to
   group by coalesce(ii.product_id, null), coalesce(p.name, ii.description)
   order by revenue desc
   limit p_limit;
$$;


ALTER FUNCTION "public"."top_products"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_limit" integer) OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."touch_updated_at"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    SET "search_path" TO 'public'
    AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;


ALTER FUNCTION "public"."touch_updated_at"() OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."vat_summary"("p_business_id" "uuid", "p_from" "date" DEFAULT ("date_trunc"('quarter'::"text", ("public"."business_today"())::timestamp with time zone))::"date", "p_to" "date" DEFAULT "public"."business_today"()) RETURNS "jsonb"
    LANGUAGE "sql" STABLE
    SET "search_path" TO 'public'
    AS $$
  select jsonb_build_object(
    'period', jsonb_build_object('from', p_from, 'to', p_to),
    'output_vat',   coalesce(sum(vat_amount), 0),
    'taxable_base', coalesce(sum(subtotal - discount_amount), 0),
    'invoice_count', count(*),
    'currency', public.business_currency(p_business_id))
  from public.invoices
  where business_id = p_business_id
    and status in ('sent', 'partial', 'paid', 'overdue')   -- excludes draft & void
    and currency = public.business_currency(p_business_id)
    and issue_date between p_from and p_to;
$$;


ALTER FUNCTION "public"."vat_summary"("p_business_id" "uuid", "p_from" "date", "p_to" "date") OWNER TO "postgres";


CREATE OR REPLACE FUNCTION "public"."verify_account_deletion_otp"("p_email" "text", "p_otp_hash" "text") RETURNS "jsonb"
    LANGUAGE "plpgsql" SECURITY DEFINER
    SET "search_path" TO 'public'
    AS $$
declare
  req public.account_deletion_requests%rowtype;
begin
  select * into req
  from public.account_deletion_requests
  where lower(email) = lower(p_email) and status = 'pending'
  order by created_at desc
  limit 1;

  if not found then
    return jsonb_build_object('verified', false, 'reason', 'not_found');
  end if;

  if req.expires_at < now() then
    update public.account_deletion_requests set status = 'expired' where id = req.id;
    return jsonb_build_object('verified', false, 'reason', 'expired');
  end if;

  if req.attempts >= 5 then
    update public.account_deletion_requests set status = 'expired' where id = req.id;
    return jsonb_build_object('verified', false, 'reason', 'too_many_attempts');
  end if;

  if req.otp_hash <> p_otp_hash then
    update public.account_deletion_requests set attempts = attempts + 1 where id = req.id;
    return jsonb_build_object('verified', false, 'reason', 'mismatch');
  end if;

  update public.account_deletion_requests
    set status = 'verified', verified_at = now()
    where id = req.id;

  return jsonb_build_object('verified', true, 'request_id', req.id);
end;
$$;


ALTER FUNCTION "public"."verify_account_deletion_otp"("p_email" "text", "p_otp_hash" "text") OWNER TO "postgres";

SET default_tablespace = '';

SET default_table_access_method = "heap";


CREATE TABLE IF NOT EXISTS "public"."account_deletion_audit" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "request_id" "uuid",
    "email" "text" NOT NULL,
    "user_id" "uuid",
    "deleted_business_ids" "uuid"[] DEFAULT '{}'::"uuid"[] NOT NULL,
    "ip" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."account_deletion_audit" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."account_deletion_requests" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "email" "text" NOT NULL,
    "otp_hash" "text" NOT NULL,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "attempts" integer DEFAULT 0 NOT NULL,
    "user_exists" boolean DEFAULT false NOT NULL,
    "ip" "text",
    "user_agent" "text",
    "expires_at" timestamp with time zone NOT NULL,
    "verified_at" timestamp with time zone,
    "completed_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "account_deletion_requests_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'verified'::"text", 'completed'::"text", 'expired'::"text"])))
);


ALTER TABLE "public"."account_deletion_requests" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."ai_conversations" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "title" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."ai_conversations" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."ai_messages" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "conversation_id" "uuid" NOT NULL,
    "business_id" "uuid" NOT NULL,
    "role" "text" NOT NULL,
    "content" "text",
    "tool_calls" "jsonb",
    "tool_call_id" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "ai_messages_role_check" CHECK (("role" = ANY (ARRAY['user'::"text", 'assistant'::"text", 'tool'::"text"])))
);


ALTER TABLE "public"."ai_messages" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."ai_tool_calls" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "tool_name" "text" NOT NULL,
    "arguments" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "result" "jsonb",
    "expires_at" timestamp with time zone DEFAULT ("now"() + '00:15:00'::interval) NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "executed_at" timestamp with time zone,
    CONSTRAINT "ai_tool_calls_status_check" CHECK (("status" = ANY (ARRAY['pending'::"text", 'executing'::"text", 'executed'::"text", 'failed'::"text", 'expired'::"text", 'rejected'::"text"])))
);


ALTER TABLE "public"."ai_tool_calls" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."audit_log" (
    "id" bigint NOT NULL,
    "business_id" "uuid",
    "user_id" "uuid",
    "action" "text" NOT NULL,
    "table_name" "text",
    "record_id" "uuid",
    "old_data" "jsonb",
    "new_data" "jsonb",
    "ip" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."audit_log" OWNER TO "postgres";


ALTER TABLE "public"."audit_log" ALTER COLUMN "id" ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME "public"."audit_log_id_seq"
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);



CREATE TABLE IF NOT EXISTS "public"."business_members" (
    "business_id" "uuid" NOT NULL,
    "user_id" "uuid" NOT NULL,
    "role" "public"."member_role" DEFAULT 'viewer'::"public"."member_role" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."business_members" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."businesses" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "owner_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "currency_code" "text" DEFAULT 'EGP'::"text",
    "instapay_handle" "text",
    "wallet_number" "text",
    "bank_details" "text",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "address" "text",
    "bank_account_number" "text",
    "bank_name" "text",
    "business_name" "text",
    "business_name_ar" "text",
    "commercial_register" character varying,
    "default_currency_code" character varying,
    "default_tax_rate" "text",
    "iban" "text",
    "owner_name" "text",
    "owner_name_ar" "text",
    "phone" "text",
    "tax_number" "text",
    "vodafone_cash_number" "text",
    "name_ar" "text",
    "email" "text",
    "logo_url" "text",
    "default_currency" "public"."currency_code" DEFAULT 'EGP'::"public"."currency_code" NOT NULL,
    "default_vat_rate" numeric(5,2) DEFAULT 14.00 NOT NULL,
    "bank_iban" "text",
    "eta_taxpayer_id" "text",
    "eta_branch_id" "text" DEFAULT '0'::"text",
    "eta_activity_code" "text",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "logo_path" "text"
);


ALTER TABLE "public"."businesses" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."chat_messages" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "role" "text",
    "content" "text",
    "action" "text",
    "action_data" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"(),
    CONSTRAINT "chat_messages_role_check" CHECK (("role" = ANY (ARRAY['user'::"text", 'assistant'::"text"])))
);


ALTER TABLE "public"."chat_messages" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."contact_messages" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "name" "text" NOT NULL,
    "email" "text" NOT NULL,
    "topic" "text" NOT NULL,
    "message" "text" NOT NULL,
    "locale" "text" DEFAULT 'en'::"text" NOT NULL,
    "ip" "text",
    "user_agent" "text",
    "status" "text" DEFAULT 'new'::"text" NOT NULL,
    "handled_by" "uuid",
    "handled_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "contact_messages_locale_check" CHECK (("locale" = ANY (ARRAY['en'::"text", 'ar'::"text"]))),
    CONSTRAINT "contact_messages_status_check" CHECK (("status" = ANY (ARRAY['new'::"text", 'in_progress'::"text", 'resolved'::"text"]))),
    CONSTRAINT "contact_messages_topic_check" CHECK (("topic" = ANY (ARRAY['support'::"text", 'sales'::"text", 'privacy'::"text", 'account_deletion'::"text", 'other'::"text"])))
);


ALTER TABLE "public"."contact_messages" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."customers" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "phone" "text",
    "email" "text",
    "created_at" timestamp with time zone DEFAULT "now"(),
    "code" "text" NOT NULL,
    "name_ar" "text",
    "company" "text",
    "address" "text",
    "tax_number" "text",
    "currency" "public"."currency_code" DEFAULT 'EGP'::"public"."currency_code" NOT NULL,
    "notes" "text",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."customers" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."device_tokens" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "user_id" "uuid" NOT NULL,
    "token" "text" NOT NULL,
    "platform" "public"."device_platform" DEFAULT 'android'::"public"."device_platform" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "last_seen_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."device_tokens" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."expenses" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "category" "text" NOT NULL,
    "amount" numeric,
    "incurred_at" timestamp with time zone DEFAULT "now"(),
    "created_at" timestamp with time zone DEFAULT "now"(),
    "description" "text",
    "currency" "public"."currency_code" DEFAULT 'EGP'::"public"."currency_code" NOT NULL,
    "spent_at" "date" DEFAULT CURRENT_DATE NOT NULL,
    "receipt_url" "text",
    "created_by" "uuid",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "receipt_path" "text",
    CONSTRAINT "expenses_amount_check" CHECK (("amount" > (0)::numeric))
);


ALTER TABLE "public"."expenses" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."fiscal_settings" (
    "business_id" "uuid" NOT NULL,
    "fiscal_year_start_month" integer DEFAULT 1 NOT NULL,
    "monthly_budget" numeric(14,2),
    "currency" "text" DEFAULT 'EGP'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "fiscal_settings_fiscal_year_start_month_check" CHECK ((("fiscal_year_start_month" >= 1) AND ("fiscal_year_start_month" <= 12)))
);


ALTER TABLE "public"."fiscal_settings" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."invoice_counters" (
    "business_id" "uuid" NOT NULL,
    "year" integer NOT NULL,
    "last_value" integer DEFAULT 0 NOT NULL
);


ALTER TABLE "public"."invoice_counters" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."invoice_events" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "invoice_id" "uuid" NOT NULL,
    "type" "public"."invoice_event_type" NOT NULL,
    "channel" "public"."invoice_event_channel" DEFAULT 'system'::"public"."invoice_event_channel" NOT NULL,
    "meta" "jsonb",
    "ip" "inet",
    "user_agent" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."invoice_events" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."invoice_installments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "invoice_id" "uuid" NOT NULL,
    "seq" integer DEFAULT 1 NOT NULL,
    "due_date" "date" NOT NULL,
    "amount" numeric(14,2) NOT NULL,
    "status" "public"."installment_status" DEFAULT 'pending'::"public"."installment_status" NOT NULL,
    "paid_payment_id" "uuid",
    "note" "text",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "invoice_installments_amount_check" CHECK (("amount" > (0)::numeric))
);


ALTER TABLE "public"."invoice_installments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."invoice_items" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "invoice_id" "uuid" NOT NULL,
    "description" "text" NOT NULL,
    "quantity" numeric DEFAULT 1,
    "unit_price" numeric,
    "line_total" numeric,
    "position" integer DEFAULT 0,
    "product_id" "uuid",
    "description_ar" "text",
    "cost_price" numeric(14,2),
    CONSTRAINT "invoice_items_line_total_check" CHECK (("line_total" >= (0)::numeric)),
    CONSTRAINT "invoice_items_quantity_check" CHECK (("quantity" > (0)::numeric)),
    CONSTRAINT "invoice_items_unit_price_check" CHECK (("unit_price" >= (0)::numeric))
);


ALTER TABLE "public"."invoice_items" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."invoices" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "customer_id" "uuid",
    "invoice_number" "text" NOT NULL,
    "currency_code" "text" DEFAULT 'EGP'::"text",
    "subtotal" numeric,
    "discount_amount" numeric DEFAULT 0,
    "vat_amount" numeric DEFAULT 0,
    "total" numeric,
    "amount_paid" numeric DEFAULT 0,
    "status" "public"."invoice_status" DEFAULT 'draft'::"public"."invoice_status",
    "notes" "text",
    "issued_at" timestamp with time zone DEFAULT "now"(),
    "due_at" timestamp with time zone,
    "paid_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"(),
    "currency" "public"."currency_code" DEFAULT 'EGP'::"public"."currency_code" NOT NULL,
    "issue_date" "date" DEFAULT CURRENT_DATE NOT NULL,
    "due_date" "date",
    "vat_rate" numeric(5,2) DEFAULT 14.00 NOT NULL,
    "public_share_token" "text" DEFAULT "encode"("extensions"."gen_random_bytes"(18), 'hex'::"text") NOT NULL,
    "created_by" "uuid",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "invoices_amount_paid_check" CHECK (("amount_paid" >= (0)::numeric)),
    CONSTRAINT "invoices_discount_check" CHECK (("discount_amount" >= (0)::numeric)),
    CONSTRAINT "invoices_subtotal_check" CHECK (("subtotal" >= (0)::numeric)),
    CONSTRAINT "invoices_tax_check" CHECK (("vat_amount" >= (0)::numeric)),
    CONSTRAINT "invoices_total_check" CHECK (("total" >= (0)::numeric)),
    CONSTRAINT "invoices_vat_rate_check" CHECK ((("vat_rate" >= (0)::numeric) AND ("vat_rate" <= (100)::numeric)))
);


ALTER TABLE "public"."invoices" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."notifications" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid",
    "user_id" "uuid" NOT NULL,
    "type" "text" NOT NULL,
    "title_en" "text" NOT NULL,
    "title_ar" "text" NOT NULL,
    "body_en" "text" NOT NULL,
    "body_ar" "text" NOT NULL,
    "data" "jsonb",
    "read_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "notifications_type_check" CHECK (("type" = ANY (ARRAY['invoice_viewed'::"text", 'payment_received'::"text", 'overdue_alert'::"text", 'installment_due'::"text", 'subscription_activated'::"text", 'account_health'::"text"])))
);


ALTER TABLE "public"."notifications" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."payment_transactions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "subscription_id" "uuid",
    "provider" "text" DEFAULT 'paymob'::"text" NOT NULL,
    "intention_id" "text",
    "order_id" "text",
    "transaction_id" "text",
    "amount_cents" integer NOT NULL,
    "currency" "text" DEFAULT 'EGP'::"text" NOT NULL,
    "status" "text" DEFAULT 'pending'::"text" NOT NULL,
    "is_refunded" boolean DEFAULT false NOT NULL,
    "raw" "jsonb",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."payment_transactions" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."payments" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "invoice_id" "uuid",
    "amount" numeric(14,2) NOT NULL,
    "currency" "public"."currency_code" DEFAULT 'EGP'::"public"."currency_code" NOT NULL,
    "method" "public"."payment_method" DEFAULT 'cash'::"public"."payment_method" NOT NULL,
    "reference" "text",
    "paid_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "created_by" "uuid",
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "payments_amount_check" CHECK (("amount" > (0)::numeric))
);


ALTER TABLE "public"."payments" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."products" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "name_ar" "text",
    "unit" "text" DEFAULT 'unit'::"text",
    "unit_price" numeric(14,2) DEFAULT 0 NOT NULL,
    "vat_rate" numeric(5,2),
    "is_active" boolean DEFAULT true NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "cost_price" numeric(14,2),
    "times_sold" integer DEFAULT 0 NOT NULL,
    "total_qty" numeric(14,3) DEFAULT 0 NOT NULL,
    "total_revenue" numeric(14,2) DEFAULT 0 NOT NULL,
    "last_sold_at" timestamp with time zone,
    CONSTRAINT "products_unit_price_check" CHECK (("unit_price" >= (0)::numeric))
);


ALTER TABLE "public"."products" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."profiles" (
    "id" "uuid" NOT NULL,
    "full_name" "text",
    "phone" "text",
    "locale" "text" DEFAULT 'ar'::"text" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "fcm_token" "text"
);


ALTER TABLE "public"."profiles" OWNER TO "postgres";


CREATE TABLE IF NOT EXISTS "public"."subscriptions" (
    "id" "uuid" DEFAULT "gen_random_uuid"() NOT NULL,
    "business_id" "uuid" NOT NULL,
    "plan" "text" DEFAULT 'free'::"text" NOT NULL,
    "status" "public"."subscription_status" DEFAULT 'trialing'::"public"."subscription_status" NOT NULL,
    "provider" "text" DEFAULT 'paymob'::"text" NOT NULL,
    "provider_customer_ref" "text",
    "card_token" "text",
    "card_last4" "text",
    "card_brand" "text",
    "current_period_start" timestamp with time zone,
    "current_period_end" timestamp with time zone,
    "cancel_at_period_end" boolean DEFAULT false NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);


ALTER TABLE "public"."subscriptions" OWNER TO "postgres";


ALTER TABLE ONLY "public"."account_deletion_audit"
    ADD CONSTRAINT "account_deletion_audit_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."account_deletion_requests"
    ADD CONSTRAINT "account_deletion_requests_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."ai_conversations"
    ADD CONSTRAINT "ai_conversations_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."ai_messages"
    ADD CONSTRAINT "ai_messages_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."ai_tool_calls"
    ADD CONSTRAINT "ai_tool_calls_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."audit_log"
    ADD CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."business_members"
    ADD CONSTRAINT "business_members_pkey" PRIMARY KEY ("business_id", "user_id");



ALTER TABLE ONLY "public"."businesses"
    ADD CONSTRAINT "businesses_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."chat_messages"
    ADD CONSTRAINT "chat_messages_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."contact_messages"
    ADD CONSTRAINT "contact_messages_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."customers"
    ADD CONSTRAINT "customers_business_code_uq" UNIQUE ("business_id", "code");



ALTER TABLE ONLY "public"."customers"
    ADD CONSTRAINT "customers_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."device_tokens"
    ADD CONSTRAINT "device_tokens_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."device_tokens"
    ADD CONSTRAINT "device_tokens_token_key" UNIQUE ("token");



ALTER TABLE ONLY "public"."expenses"
    ADD CONSTRAINT "expenses_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."fiscal_settings"
    ADD CONSTRAINT "fiscal_settings_pkey" PRIMARY KEY ("business_id");



ALTER TABLE ONLY "public"."invoice_counters"
    ADD CONSTRAINT "invoice_counters_pkey" PRIMARY KEY ("business_id", "year");



ALTER TABLE ONLY "public"."invoice_events"
    ADD CONSTRAINT "invoice_events_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."invoice_installments"
    ADD CONSTRAINT "invoice_installments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."invoice_items"
    ADD CONSTRAINT "invoice_items_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."invoices"
    ADD CONSTRAINT "invoices_business_number_uq" UNIQUE ("business_id", "invoice_number");



ALTER TABLE ONLY "public"."invoices"
    ADD CONSTRAINT "invoices_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."invoices"
    ADD CONSTRAINT "invoices_share_token_uq" UNIQUE ("public_share_token");



ALTER TABLE ONLY "public"."notifications"
    ADD CONSTRAINT "notifications_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."payment_transactions"
    ADD CONSTRAINT "payment_transactions_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."payment_transactions"
    ADD CONSTRAINT "payment_transactions_provider_transaction_id_key" UNIQUE ("provider", "transaction_id");



ALTER TABLE ONLY "public"."payments"
    ADD CONSTRAINT "payments_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."products"
    ADD CONSTRAINT "products_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_pkey" PRIMARY KEY ("id");



ALTER TABLE ONLY "public"."subscriptions"
    ADD CONSTRAINT "subscriptions_business_id_key" UNIQUE ("business_id");



ALTER TABLE ONLY "public"."subscriptions"
    ADD CONSTRAINT "subscriptions_pkey" PRIMARY KEY ("id");



CREATE INDEX "acct_del_email_idx" ON "public"."account_deletion_requests" USING "btree" ("lower"("email"), "created_at" DESC);



CREATE INDEX "ai_conversations_biz_idx" ON "public"."ai_conversations" USING "btree" ("business_id", "created_at" DESC);



CREATE INDEX "ai_conversations_user_idx" ON "public"."ai_conversations" USING "btree" ("user_id");



CREATE INDEX "ai_messages_business_idx" ON "public"."ai_messages" USING "btree" ("business_id");



CREATE INDEX "ai_messages_conv_idx" ON "public"."ai_messages" USING "btree" ("conversation_id", "created_at");



CREATE INDEX "ai_tool_calls_biz_idx" ON "public"."ai_tool_calls" USING "btree" ("business_id", "created_at" DESC);



CREATE INDEX "ai_tool_calls_status_idx" ON "public"."ai_tool_calls" USING "btree" ("status", "expires_at");



CREATE INDEX "ai_tool_calls_user_idx" ON "public"."ai_tool_calls" USING "btree" ("user_id");



CREATE INDEX "audit_log_biz_idx" ON "public"."audit_log" USING "btree" ("business_id", "created_at" DESC);



CREATE INDEX "business_members_user_idx" ON "public"."business_members" USING "btree" ("user_id");



CREATE INDEX "businesses_owner_idx" ON "public"."businesses" USING "btree" ("owner_id");



CREATE INDEX "chat_messages_business_idx" ON "public"."chat_messages" USING "btree" ("business_id");



CREATE INDEX "contact_messages_created_idx" ON "public"."contact_messages" USING "btree" ("created_at" DESC);



CREATE INDEX "contact_messages_email_idx" ON "public"."contact_messages" USING "btree" ("lower"("email"), "created_at" DESC);



CREATE INDEX "contact_messages_handled_by_idx" ON "public"."contact_messages" USING "btree" ("handled_by");



CREATE INDEX "contact_messages_topic_idx" ON "public"."contact_messages" USING "btree" ("topic", "status");



CREATE INDEX "customers_business_idx" ON "public"."customers" USING "btree" ("business_id");



CREATE INDEX "customers_name_idx" ON "public"."customers" USING "btree" ("business_id", "name");



CREATE INDEX "device_tokens_user_idx" ON "public"."device_tokens" USING "btree" ("user_id");



CREATE INDEX "expenses_business_cat_idx" ON "public"."expenses" USING "btree" ("business_id", "category", "spent_at");



CREATE INDEX "expenses_business_idx" ON "public"."expenses" USING "btree" ("business_id", "spent_at" DESC);



CREATE INDEX "expenses_created_by_idx" ON "public"."expenses" USING "btree" ("created_by");



CREATE INDEX "invoice_events_business_idx" ON "public"."invoice_events" USING "btree" ("business_id", "created_at" DESC);



CREATE INDEX "invoice_events_invoice_idx" ON "public"."invoice_events" USING "btree" ("invoice_id", "created_at" DESC);



CREATE INDEX "invoice_installments_due_idx" ON "public"."invoice_installments" USING "btree" ("business_id", "status", "due_date");



CREATE INDEX "invoice_installments_invoice_idx" ON "public"."invoice_installments" USING "btree" ("invoice_id", "due_date");



CREATE INDEX "invoice_installments_paid_pay_idx" ON "public"."invoice_installments" USING "btree" ("paid_payment_id");



CREATE INDEX "invoice_items_invoice_idx" ON "public"."invoice_items" USING "btree" ("invoice_id");



CREATE INDEX "invoice_items_product_idx" ON "public"."invoice_items" USING "btree" ("product_id");



CREATE INDEX "invoices_business_created_idx" ON "public"."invoices" USING "btree" ("business_id", "created_at");



CREATE INDEX "invoices_business_due_idx" ON "public"."invoices" USING "btree" ("business_id", "status", "due_date");



CREATE INDEX "invoices_business_idx" ON "public"."invoices" USING "btree" ("business_id", "issue_date" DESC);



CREATE INDEX "invoices_created_by_idx" ON "public"."invoices" USING "btree" ("created_by");



CREATE INDEX "invoices_customer_idx" ON "public"."invoices" USING "btree" ("customer_id");



CREATE INDEX "invoices_status_idx" ON "public"."invoices" USING "btree" ("business_id", "status");



CREATE INDEX "notifications_biz_type_idx" ON "public"."notifications" USING "btree" ("business_id", "type", "created_at" DESC);



CREATE INDEX "notifications_business_idx" ON "public"."notifications" USING "btree" ("business_id");



CREATE INDEX "notifications_user_idx" ON "public"."notifications" USING "btree" ("user_id", "created_at" DESC);



CREATE INDEX "payment_transactions_sub_idx" ON "public"."payment_transactions" USING "btree" ("subscription_id");



CREATE INDEX "payment_tx_business_idx" ON "public"."payment_transactions" USING "btree" ("business_id", "created_at" DESC);



CREATE INDEX "payments_business_idx" ON "public"."payments" USING "btree" ("business_id", "paid_at" DESC);



CREATE INDEX "payments_created_by_idx" ON "public"."payments" USING "btree" ("created_by");



CREATE INDEX "payments_invoice_idx" ON "public"."payments" USING "btree" ("invoice_id");



CREATE INDEX "products_business_idx" ON "public"."products" USING "btree" ("business_id");



CREATE OR REPLACE TRIGGER "a_invoice_items_guard_trg" BEFORE INSERT OR DELETE OR UPDATE ON "public"."invoice_items" FOR EACH ROW EXECUTE FUNCTION "public"."invoice_items_guard"();



CREATE OR REPLACE TRIGGER "a_invoices_guard_trg" BEFORE INSERT OR UPDATE ON "public"."invoices" FOR EACH ROW EXECUTE FUNCTION "public"."invoices_guard"();



CREATE OR REPLACE TRIGGER "ai_conversations_touch" BEFORE UPDATE ON "public"."ai_conversations" FOR EACH ROW EXECUTE FUNCTION "public"."touch_updated_at"();



CREATE OR REPLACE TRIGGER "businesses_enroll_owner" AFTER INSERT ON "public"."businesses" FOR EACH ROW EXECUTE FUNCTION "public"."enroll_business_owner"();



CREATE OR REPLACE TRIGGER "businesses_touch" BEFORE UPDATE ON "public"."businesses" FOR EACH ROW EXECUTE FUNCTION "public"."touch_updated_at"();



CREATE OR REPLACE TRIGGER "customers_touch" BEFORE UPDATE ON "public"."customers" FOR EACH ROW EXECUTE FUNCTION "public"."touch_updated_at"();



CREATE OR REPLACE TRIGGER "expenses_touch" BEFORE UPDATE ON "public"."expenses" FOR EACH ROW EXECUTE FUNCTION "public"."touch_updated_at"();



CREATE OR REPLACE TRIGGER "fiscal_settings_touch" BEFORE UPDATE ON "public"."fiscal_settings" FOR EACH ROW EXECUTE FUNCTION "public"."touch_updated_at"();



CREATE OR REPLACE TRIGGER "invoice_events_biz_guard" BEFORE INSERT ON "public"."invoice_events" FOR EACH ROW EXECUTE FUNCTION "public"."same_business_invoice_guard"();



CREATE OR REPLACE TRIGGER "invoice_installments_biz_guard" BEFORE INSERT OR UPDATE OF "invoice_id", "business_id" ON "public"."invoice_installments" FOR EACH ROW EXECUTE FUNCTION "public"."same_business_invoice_guard"();



CREATE OR REPLACE TRIGGER "invoice_installments_touch" BEFORE UPDATE ON "public"."invoice_installments" FOR EACH ROW EXECUTE FUNCTION "public"."touch_updated_at"();



CREATE OR REPLACE TRIGGER "invoice_items_autocatalog_trg" BEFORE INSERT OR UPDATE ON "public"."invoice_items" FOR EACH ROW EXECUTE FUNCTION "public"."invoice_items_autocatalog"();



CREATE OR REPLACE TRIGGER "invoice_items_compute" BEFORE INSERT OR UPDATE ON "public"."invoice_items" FOR EACH ROW EXECUTE FUNCTION "public"."compute_line_total"();



CREATE OR REPLACE TRIGGER "invoice_items_product_stats_trg" AFTER INSERT OR DELETE OR UPDATE ON "public"."invoice_items" FOR EACH ROW EXECUTE FUNCTION "public"."invoice_items_product_stats"();



CREATE OR REPLACE TRIGGER "invoice_items_recalc_trg" AFTER INSERT OR DELETE OR UPDATE ON "public"."invoice_items" FOR EACH ROW EXECUTE FUNCTION "public"."invoice_items_recalc"();



CREATE OR REPLACE TRIGGER "invoices_after_update_recalc_trg" AFTER UPDATE ON "public"."invoices" FOR EACH ROW EXECUTE FUNCTION "public"."invoices_after_update_recalc"();



CREATE OR REPLACE TRIGGER "invoices_assign_number" BEFORE INSERT ON "public"."invoices" FOR EACH ROW EXECUTE FUNCTION "public"."assign_invoice_number"();



CREATE OR REPLACE TRIGGER "invoices_log_paid" AFTER UPDATE OF "status" ON "public"."invoices" FOR EACH ROW EXECUTE FUNCTION "public"."log_invoice_paid_event"();



CREATE OR REPLACE TRIGGER "invoices_touch" BEFORE UPDATE ON "public"."invoices" FOR EACH ROW EXECUTE FUNCTION "public"."touch_updated_at"();



CREATE OR REPLACE TRIGGER "payments_guard_trg" BEFORE INSERT OR UPDATE ON "public"."payments" FOR EACH ROW EXECUTE FUNCTION "public"."payments_guard"();



CREATE OR REPLACE TRIGGER "payments_recalc_trg" AFTER INSERT OR DELETE OR UPDATE ON "public"."payments" FOR EACH ROW EXECUTE FUNCTION "public"."payments_recalc"();



CREATE OR REPLACE TRIGGER "products_touch" BEFORE UPDATE ON "public"."products" FOR EACH ROW EXECUTE FUNCTION "public"."touch_updated_at"();



CREATE OR REPLACE TRIGGER "profiles_touch" BEFORE UPDATE ON "public"."profiles" FOR EACH ROW EXECUTE FUNCTION "public"."touch_updated_at"();



CREATE OR REPLACE TRIGGER "subscriptions_touch" BEFORE UPDATE ON "public"."subscriptions" FOR EACH ROW EXECUTE FUNCTION "public"."touch_updated_at"();



ALTER TABLE ONLY "public"."ai_conversations"
    ADD CONSTRAINT "ai_conversations_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."ai_conversations"
    ADD CONSTRAINT "ai_conversations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."ai_messages"
    ADD CONSTRAINT "ai_messages_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."ai_messages"
    ADD CONSTRAINT "ai_messages_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "public"."ai_conversations"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."ai_tool_calls"
    ADD CONSTRAINT "ai_tool_calls_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."ai_tool_calls"
    ADD CONSTRAINT "ai_tool_calls_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."business_members"
    ADD CONSTRAINT "business_members_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."business_members"
    ADD CONSTRAINT "business_members_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."businesses"
    ADD CONSTRAINT "businesses_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "auth"."users"("id");



ALTER TABLE ONLY "public"."chat_messages"
    ADD CONSTRAINT "chat_messages_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."contact_messages"
    ADD CONSTRAINT "contact_messages_handled_by_fkey" FOREIGN KEY ("handled_by") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."customers"
    ADD CONSTRAINT "customers_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."device_tokens"
    ADD CONSTRAINT "device_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."expenses"
    ADD CONSTRAINT "expenses_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."expenses"
    ADD CONSTRAINT "expenses_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."fiscal_settings"
    ADD CONSTRAINT "fiscal_settings_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."invoice_counters"
    ADD CONSTRAINT "invoice_counters_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."invoice_events"
    ADD CONSTRAINT "invoice_events_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."invoice_events"
    ADD CONSTRAINT "invoice_events_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."invoice_installments"
    ADD CONSTRAINT "invoice_installments_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."invoice_installments"
    ADD CONSTRAINT "invoice_installments_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."invoice_installments"
    ADD CONSTRAINT "invoice_installments_paid_payment_id_fkey" FOREIGN KEY ("paid_payment_id") REFERENCES "public"."payments"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."invoice_items"
    ADD CONSTRAINT "invoice_items_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."invoice_items"
    ADD CONSTRAINT "invoice_items_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."invoices"
    ADD CONSTRAINT "invoices_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."invoices"
    ADD CONSTRAINT "invoices_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."invoices"
    ADD CONSTRAINT "invoices_customer_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id");



ALTER TABLE ONLY "public"."notifications"
    ADD CONSTRAINT "notifications_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."notifications"
    ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."payment_transactions"
    ADD CONSTRAINT "payment_transactions_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."payment_transactions"
    ADD CONSTRAINT "payment_transactions_subscription_id_fkey" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."payments"
    ADD CONSTRAINT "payments_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."payments"
    ADD CONSTRAINT "payments_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "auth"."users"("id") ON DELETE SET NULL;



ALTER TABLE ONLY "public"."payments"
    ADD CONSTRAINT "payments_invoice_id_fkey" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."products"
    ADD CONSTRAINT "products_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."profiles"
    ADD CONSTRAINT "profiles_id_fkey" FOREIGN KEY ("id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;



ALTER TABLE ONLY "public"."subscriptions"
    ADD CONSTRAINT "subscriptions_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "public"."businesses"("id") ON DELETE CASCADE;



ALTER TABLE "public"."account_deletion_audit" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "account_deletion_audit_no_direct_access" ON "public"."account_deletion_audit" AS RESTRICTIVE TO "authenticated", "anon" USING (false) WITH CHECK (false);



ALTER TABLE "public"."account_deletion_requests" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "account_deletion_requests_no_direct_access" ON "public"."account_deletion_requests" AS RESTRICTIVE TO "authenticated", "anon" USING (false) WITH CHECK (false);



ALTER TABLE "public"."ai_conversations" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "ai_conversations_read" ON "public"."ai_conversations" FOR SELECT USING ("public"."is_business_member"("business_id"));



CREATE POLICY "ai_conversations_write" ON "public"."ai_conversations" USING ("public"."is_business_writer"("business_id")) WITH CHECK ("public"."is_business_writer"("business_id"));



ALTER TABLE "public"."ai_messages" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "ai_messages_read" ON "public"."ai_messages" FOR SELECT USING ("public"."is_business_member"("business_id"));



CREATE POLICY "ai_messages_write" ON "public"."ai_messages" USING ("public"."is_business_writer"("business_id")) WITH CHECK ("public"."is_business_writer"("business_id"));



ALTER TABLE "public"."ai_tool_calls" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "ai_tool_calls_read" ON "public"."ai_tool_calls" FOR SELECT USING ("public"."is_business_member"("business_id"));



CREATE POLICY "ai_tool_calls_write" ON "public"."ai_tool_calls" USING ("public"."is_business_writer"("business_id")) WITH CHECK ("public"."is_business_writer"("business_id"));



CREATE POLICY "audit_insert" ON "public"."audit_log" FOR INSERT WITH CHECK (false);



ALTER TABLE "public"."audit_log" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "audit_read" ON "public"."audit_log" FOR SELECT USING ("public"."is_business_admin"("business_id"));



ALTER TABLE "public"."business_members" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."businesses" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "businesses_delete" ON "public"."businesses" FOR DELETE USING (("owner_id" = "auth"."uid"()));



CREATE POLICY "businesses_insert" ON "public"."businesses" FOR INSERT WITH CHECK (("owner_id" = "auth"."uid"()));



CREATE POLICY "businesses_read" ON "public"."businesses" FOR SELECT USING ("public"."is_business_member"("id"));



CREATE POLICY "businesses_update" ON "public"."businesses" FOR UPDATE USING ("public"."is_business_admin"("id")) WITH CHECK ("public"."is_business_admin"("id"));



ALTER TABLE "public"."chat_messages" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "chat_messages_no_direct_access" ON "public"."chat_messages" AS RESTRICTIVE TO "authenticated", "anon" USING (false) WITH CHECK (false);



ALTER TABLE "public"."contact_messages" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "contact_messages_no_direct_access" ON "public"."contact_messages" AS RESTRICTIVE TO "authenticated", "anon" USING (false) WITH CHECK (false);



CREATE POLICY "counters_read" ON "public"."invoice_counters" FOR SELECT USING ("public"."is_business_member"("business_id"));



ALTER TABLE "public"."customers" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "customers_read" ON "public"."customers" FOR SELECT USING ("public"."is_business_member"("business_id"));



CREATE POLICY "customers_write" ON "public"."customers" USING ("public"."is_business_writer"("business_id")) WITH CHECK ("public"."is_business_writer"("business_id"));



ALTER TABLE "public"."device_tokens" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "device_tokens_self" ON "public"."device_tokens" USING (("user_id" = "auth"."uid"())) WITH CHECK (("user_id" = "auth"."uid"()));



ALTER TABLE "public"."expenses" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "expenses_read" ON "public"."expenses" FOR SELECT USING ("public"."is_business_member"("business_id"));



CREATE POLICY "expenses_write" ON "public"."expenses" USING ("public"."is_business_writer"("business_id")) WITH CHECK ("public"."is_business_writer"("business_id"));



ALTER TABLE "public"."fiscal_settings" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "fiscal_settings_read" ON "public"."fiscal_settings" FOR SELECT USING ("public"."is_business_member"("business_id"));



CREATE POLICY "fiscal_settings_write" ON "public"."fiscal_settings" USING ("public"."is_business_writer"("business_id")) WITH CHECK ("public"."is_business_writer"("business_id"));



ALTER TABLE "public"."invoice_counters" ENABLE ROW LEVEL SECURITY;


ALTER TABLE "public"."invoice_events" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "invoice_events_insert" ON "public"."invoice_events" FOR INSERT WITH CHECK (("public"."is_business_writer"("business_id") AND ("type" = ANY (ARRAY['sent'::"public"."invoice_event_type", 'delivered'::"public"."invoice_event_type"]))));



CREATE POLICY "invoice_events_read" ON "public"."invoice_events" FOR SELECT USING ("public"."is_business_member"("business_id"));



ALTER TABLE "public"."invoice_installments" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "invoice_installments_read" ON "public"."invoice_installments" FOR SELECT USING ("public"."is_business_member"("business_id"));



CREATE POLICY "invoice_installments_write" ON "public"."invoice_installments" USING ("public"."is_business_writer"("business_id")) WITH CHECK ("public"."is_business_writer"("business_id"));



ALTER TABLE "public"."invoice_items" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "invoice_items_read" ON "public"."invoice_items" FOR SELECT USING ((EXISTS ( SELECT 1
   FROM "public"."invoices" "i"
  WHERE (("i"."id" = "invoice_items"."invoice_id") AND "public"."is_business_member"("i"."business_id")))));



CREATE POLICY "invoice_items_write" ON "public"."invoice_items" USING ((EXISTS ( SELECT 1
   FROM "public"."invoices" "i"
  WHERE (("i"."id" = "invoice_items"."invoice_id") AND "public"."is_business_writer"("i"."business_id"))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM "public"."invoices" "i"
  WHERE (("i"."id" = "invoice_items"."invoice_id") AND "public"."is_business_writer"("i"."business_id")))));



ALTER TABLE "public"."invoices" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "invoices_read" ON "public"."invoices" FOR SELECT USING ("public"."is_business_member"("business_id"));



CREATE POLICY "invoices_write" ON "public"."invoices" USING ("public"."is_business_writer"("business_id")) WITH CHECK ("public"."is_business_writer"("business_id"));



CREATE POLICY "members_read" ON "public"."business_members" FOR SELECT USING ((("user_id" = "auth"."uid"()) OR "public"."is_business_member"("business_id")));



CREATE POLICY "members_write" ON "public"."business_members" USING ("public"."is_business_admin"("business_id")) WITH CHECK ("public"."is_business_admin"("business_id"));



ALTER TABLE "public"."notifications" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "notifications_self_read" ON "public"."notifications" FOR SELECT USING (("user_id" = "auth"."uid"()));



CREATE POLICY "notifications_self_update" ON "public"."notifications" FOR UPDATE USING (("user_id" = "auth"."uid"())) WITH CHECK (("user_id" = "auth"."uid"()));



ALTER TABLE "public"."payment_transactions" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "payment_transactions_read" ON "public"."payment_transactions" FOR SELECT USING ("public"."is_business_member"("business_id"));



ALTER TABLE "public"."payments" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "payments_read" ON "public"."payments" FOR SELECT USING ("public"."is_business_member"("business_id"));



CREATE POLICY "payments_write" ON "public"."payments" USING ("public"."is_business_writer"("business_id")) WITH CHECK ("public"."is_business_writer"("business_id"));



ALTER TABLE "public"."products" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "products_read" ON "public"."products" FOR SELECT USING ("public"."is_business_member"("business_id"));



CREATE POLICY "products_write" ON "public"."products" USING ("public"."is_business_writer"("business_id")) WITH CHECK ("public"."is_business_writer"("business_id"));



ALTER TABLE "public"."profiles" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "profiles_self" ON "public"."profiles" USING (("id" = "auth"."uid"())) WITH CHECK (("id" = "auth"."uid"()));



ALTER TABLE "public"."subscriptions" ENABLE ROW LEVEL SECURITY;


CREATE POLICY "subscriptions_read" ON "public"."subscriptions" FOR SELECT USING ("public"."is_business_member"("business_id"));



GRANT USAGE ON SCHEMA "public" TO "postgres";
GRANT USAGE ON SCHEMA "public" TO "anon";
GRANT USAGE ON SCHEMA "public" TO "authenticated";
GRANT USAGE ON SCHEMA "public" TO "service_role";



REVOKE ALL ON FUNCTION "public"."api_create_invoice"("p_business_id" "uuid", "p_invoice" "jsonb", "p_items" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."api_create_invoice"("p_business_id" "uuid", "p_invoice" "jsonb", "p_items" "jsonb") TO "service_role";
GRANT ALL ON FUNCTION "public"."api_create_invoice"("p_business_id" "uuid", "p_invoice" "jsonb", "p_items" "jsonb") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."api_replace_invoice_items"("p_invoice_id" "uuid", "p_items" "jsonb") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."api_replace_invoice_items"("p_invoice_id" "uuid", "p_items" "jsonb") TO "service_role";
GRANT ALL ON FUNCTION "public"."api_replace_invoice_items"("p_invoice_id" "uuid", "p_items" "jsonb") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."assign_invoice_number"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."assign_invoice_number"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."business_currency"("p_business_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."business_currency"("p_business_id" "uuid") TO "service_role";
GRANT ALL ON FUNCTION "public"."business_currency"("p_business_id" "uuid") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."business_today"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."business_today"() TO "service_role";
GRANT ALL ON FUNCTION "public"."business_today"() TO "authenticated";



REVOKE ALL ON FUNCTION "public"."business_summary"("p_business_id" "uuid", "p_from" "date", "p_to" "date") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."business_summary"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "service_role";
GRANT ALL ON FUNCTION "public"."business_summary"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."can_access_receipt"("object_name" "text", "p_write" boolean) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."can_access_receipt"("object_name" "text", "p_write" boolean) TO "authenticated";
GRANT ALL ON FUNCTION "public"."can_access_receipt"("object_name" "text", "p_write" boolean) TO "service_role";



GRANT ALL ON FUNCTION "public"."can_write_business_logo"("object_name" "text") TO "anon";
GRANT ALL ON FUNCTION "public"."can_write_business_logo"("object_name" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."can_write_business_logo"("object_name" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."cash_flow"("p_business_id" "uuid", "p_from" "date", "p_to" "date") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."cash_flow"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "service_role";
GRANT ALL ON FUNCTION "public"."cash_flow"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."cashflow_forecast"("p_business_id" "uuid", "p_days" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."cashflow_forecast"("p_business_id" "uuid", "p_days" integer) TO "service_role";
GRANT ALL ON FUNCTION "public"."cashflow_forecast"("p_business_id" "uuid", "p_days" integer) TO "authenticated";



REVOKE ALL ON FUNCTION "public"."collection_speed"("p_business_id" "uuid", "p_from" "date", "p_to" "date") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."collection_speed"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "authenticated";
GRANT ALL ON FUNCTION "public"."collection_speed"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "service_role";



REVOKE ALL ON FUNCTION "public"."compute_line_total"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."compute_line_total"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."create_account_deletion_request"("p_email" "text", "p_otp_hash" "text", "p_ip" "text", "p_ua" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."create_account_deletion_request"("p_email" "text", "p_otp_hash" "text", "p_ip" "text", "p_ua" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."customer_balances"("p_business_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."customer_balances"("p_business_id" "uuid") TO "service_role";
GRANT ALL ON FUNCTION "public"."customer_balances"("p_business_id" "uuid") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."delete_own_account"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."delete_own_account"() TO "authenticated";
GRANT ALL ON FUNCTION "public"."delete_own_account"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."effective_plan"("p_business_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."effective_plan"("p_business_id" "uuid") TO "service_role";
GRANT ALL ON FUNCTION "public"."effective_plan"("p_business_id" "uuid") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."enroll_business_owner"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."enroll_business_owner"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."expenses_by_category"("p_business_id" "uuid", "p_from" "date", "p_to" "date") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."expenses_by_category"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "service_role";
GRANT ALL ON FUNCTION "public"."expenses_by_category"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."expire_ai_tool_calls"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."expire_ai_tool_calls"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."find_or_create_product"("p_business_id" "uuid", "p_name" "text", "p_name_ar" "text", "p_unit_price" numeric, "p_cost_price" numeric) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."find_or_create_product"("p_business_id" "uuid", "p_name" "text", "p_name_ar" "text", "p_unit_price" numeric, "p_cost_price" numeric) TO "service_role";



REVOKE ALL ON FUNCTION "public"."find_user_id_by_email"("p_email" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."find_user_id_by_email"("p_email" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."handle_new_user"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."handle_new_user"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."home_analytics"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_prev_from" "date", "p_prev_to" "date", "p_granularity" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."home_analytics"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_prev_from" "date", "p_prev_to" "date", "p_granularity" "text") TO "service_role";
GRANT ALL ON FUNCTION "public"."home_analytics"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_prev_from" "date", "p_prev_to" "date", "p_granularity" "text") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."home_kpis"("p_business_id" "uuid", "p_from" "date", "p_to" "date") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."home_kpis"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "service_role";
GRANT ALL ON FUNCTION "public"."home_kpis"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."income_payments"("p_business_id" "uuid", "p_from" "date", "p_to" "date") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."income_payments"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "service_role";
GRANT ALL ON FUNCTION "public"."income_payments"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."invoice_items_autocatalog"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."invoice_items_autocatalog"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."invoice_items_guard"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."invoice_items_guard"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."invoice_items_product_stats"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."invoice_items_product_stats"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."invoice_items_recalc"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."invoice_items_recalc"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."invoice_quota"("p_business_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."invoice_quota"("p_business_id" "uuid") TO "service_role";
GRANT ALL ON FUNCTION "public"."invoice_quota"("p_business_id" "uuid") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."invoices_after_update_recalc"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."invoices_after_update_recalc"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."invoices_guard"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."invoices_guard"() TO "service_role";



GRANT ALL ON FUNCTION "public"."is_business_admin"("p_business_id" "uuid") TO "anon";
GRANT ALL ON FUNCTION "public"."is_business_admin"("p_business_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."is_business_admin"("p_business_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."is_business_member"("p_business_id" "uuid") FROM "PUBLIC";
GRANT EXECUTE ON FUNCTION "public"."is_business_member"("p_business_id" "uuid") TO "anon";
GRANT EXECUTE ON FUNCTION "public"."is_business_member"("p_business_id" "uuid") TO "authenticated";



GRANT ALL ON FUNCTION "public"."is_business_writer"("p_business_id" "uuid") TO "anon";
GRANT ALL ON FUNCTION "public"."is_business_writer"("p_business_id" "uuid") TO "authenticated";
GRANT ALL ON FUNCTION "public"."is_business_writer"("p_business_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."is_end_user_request"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."is_end_user_request"() TO "service_role";
GRANT ALL ON FUNCTION "public"."is_end_user_request"() TO "authenticated";



REVOKE ALL ON FUNCTION "public"."log_invoice_event"("p_token" "text", "p_type" "public"."invoice_event_type", "p_channel" "public"."invoice_event_channel", "p_meta" "jsonb", "p_ip" "inet", "p_ua" "text", "p_viewer_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."log_invoice_event"("p_token" "text", "p_type" "public"."invoice_event_type", "p_channel" "public"."invoice_event_channel", "p_meta" "jsonb", "p_ip" "inet", "p_ua" "text", "p_viewer_id" "uuid") TO "service_role";
GRANT ALL ON FUNCTION "public"."log_invoice_event"("p_token" "text", "p_type" "public"."invoice_event_type", "p_channel" "public"."invoice_event_channel", "p_meta" "jsonb", "p_ip" "inet", "p_ua" "text", "p_viewer_id" "uuid") TO "anon";
GRANT ALL ON FUNCTION "public"."log_invoice_event"("p_token" "text", "p_type" "public"."invoice_event_type", "p_channel" "public"."invoice_event_channel", "p_meta" "jsonb", "p_ip" "inet", "p_ua" "text", "p_viewer_id" "uuid") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."log_invoice_paid_event"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."log_invoice_paid_event"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."mark_overdue_installments"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mark_overdue_installments"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."mark_overdue_invoices"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."mark_overdue_invoices"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."next_invoice_number"("p_business_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."next_invoice_number"("p_business_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."payments_guard"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."payments_guard"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."payments_recalc"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."payments_recalc"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."perform_account_deletion"("p_request_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."perform_account_deletion"("p_request_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."public_invoice"("p_token" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."public_invoice"("p_token" "text") TO "service_role";
GRANT ALL ON FUNCTION "public"."public_invoice"("p_token" "text") TO "anon";
GRANT ALL ON FUNCTION "public"."public_invoice"("p_token" "text") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."purge_contact_messages"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."purge_contact_messages"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."raqimo_internal"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."raqimo_internal"() TO "service_role";
GRANT ALL ON FUNCTION "public"."raqimo_internal"() TO "authenticated";



REVOKE ALL ON FUNCTION "public"."recalc_invoice"("p_invoice_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."recalc_invoice"("p_invoice_id" "uuid") TO "service_role";
GRANT ALL ON FUNCTION "public"."recalc_invoice"("p_invoice_id" "uuid") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."receivables_aging"("p_business_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."receivables_aging"("p_business_id" "uuid") TO "service_role";
GRANT ALL ON FUNCTION "public"."receivables_aging"("p_business_id" "uuid") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."recompute_product_stats"("p_product_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."recompute_product_stats"("p_product_id" "uuid") TO "service_role";



REVOKE ALL ON FUNCTION "public"."request_subscription_cancel"("p_business_id" "uuid") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."request_subscription_cancel"("p_business_id" "uuid") TO "service_role";
GRANT ALL ON FUNCTION "public"."request_subscription_cancel"("p_business_id" "uuid") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."revenue_series"("p_business_id" "uuid", "p_from" "date", "p_to" "date") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."revenue_series"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "service_role";
GRANT ALL ON FUNCTION "public"."revenue_series"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "authenticated";



GRANT ALL ON FUNCTION "public"."safe_uuid"("p" "text") TO "anon";
GRANT ALL ON FUNCTION "public"."safe_uuid"("p" "text") TO "authenticated";
GRANT ALL ON FUNCTION "public"."safe_uuid"("p" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."same_business_invoice_guard"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."same_business_invoice_guard"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."submit_contact_message"("p_name" "text", "p_email" "text", "p_topic" "text", "p_message" "text", "p_locale" "text", "p_ip" "text", "p_user_agent" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."submit_contact_message"("p_name" "text", "p_email" "text", "p_topic" "text", "p_message" "text", "p_locale" "text", "p_ip" "text", "p_user_agent" "text") TO "service_role";



REVOKE ALL ON FUNCTION "public"."top_customers"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."top_customers"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_limit" integer) TO "service_role";
GRANT ALL ON FUNCTION "public"."top_customers"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_limit" integer) TO "authenticated";



REVOKE ALL ON FUNCTION "public"."top_debtors"("p_business_id" "uuid", "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."top_debtors"("p_business_id" "uuid", "p_limit" integer) TO "service_role";
GRANT ALL ON FUNCTION "public"."top_debtors"("p_business_id" "uuid", "p_limit" integer) TO "authenticated";



REVOKE ALL ON FUNCTION "public"."top_products"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_limit" integer) FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."top_products"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_limit" integer) TO "service_role";
GRANT ALL ON FUNCTION "public"."top_products"("p_business_id" "uuid", "p_from" "date", "p_to" "date", "p_limit" integer) TO "authenticated";



REVOKE ALL ON FUNCTION "public"."touch_updated_at"() FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."touch_updated_at"() TO "service_role";



REVOKE ALL ON FUNCTION "public"."vat_summary"("p_business_id" "uuid", "p_from" "date", "p_to" "date") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."vat_summary"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "service_role";
GRANT ALL ON FUNCTION "public"."vat_summary"("p_business_id" "uuid", "p_from" "date", "p_to" "date") TO "authenticated";



REVOKE ALL ON FUNCTION "public"."verify_account_deletion_otp"("p_email" "text", "p_otp_hash" "text") FROM PUBLIC;
GRANT ALL ON FUNCTION "public"."verify_account_deletion_otp"("p_email" "text", "p_otp_hash" "text") TO "service_role";



GRANT ALL ON TABLE "public"."account_deletion_audit" TO "anon";
GRANT ALL ON TABLE "public"."account_deletion_audit" TO "authenticated";
GRANT ALL ON TABLE "public"."account_deletion_audit" TO "service_role";



GRANT ALL ON TABLE "public"."account_deletion_requests" TO "anon";
GRANT ALL ON TABLE "public"."account_deletion_requests" TO "authenticated";
GRANT ALL ON TABLE "public"."account_deletion_requests" TO "service_role";



GRANT ALL ON TABLE "public"."ai_conversations" TO "anon";
GRANT ALL ON TABLE "public"."ai_conversations" TO "authenticated";
GRANT ALL ON TABLE "public"."ai_conversations" TO "service_role";



GRANT ALL ON TABLE "public"."ai_messages" TO "anon";
GRANT ALL ON TABLE "public"."ai_messages" TO "authenticated";
GRANT ALL ON TABLE "public"."ai_messages" TO "service_role";



GRANT ALL ON TABLE "public"."ai_tool_calls" TO "anon";
GRANT ALL ON TABLE "public"."ai_tool_calls" TO "authenticated";
GRANT ALL ON TABLE "public"."ai_tool_calls" TO "service_role";



GRANT ALL ON TABLE "public"."audit_log" TO "anon";
GRANT ALL ON TABLE "public"."audit_log" TO "authenticated";
GRANT ALL ON TABLE "public"."audit_log" TO "service_role";



GRANT ALL ON SEQUENCE "public"."audit_log_id_seq" TO "anon";
GRANT ALL ON SEQUENCE "public"."audit_log_id_seq" TO "authenticated";
GRANT ALL ON SEQUENCE "public"."audit_log_id_seq" TO "service_role";



GRANT ALL ON TABLE "public"."business_members" TO "anon";
GRANT ALL ON TABLE "public"."business_members" TO "authenticated";
GRANT ALL ON TABLE "public"."business_members" TO "service_role";



GRANT ALL ON TABLE "public"."businesses" TO "anon";
GRANT ALL ON TABLE "public"."businesses" TO "authenticated";
GRANT ALL ON TABLE "public"."businesses" TO "service_role";



GRANT ALL ON TABLE "public"."chat_messages" TO "anon";
GRANT ALL ON TABLE "public"."chat_messages" TO "authenticated";
GRANT ALL ON TABLE "public"."chat_messages" TO "service_role";



GRANT ALL ON TABLE "public"."contact_messages" TO "anon";
GRANT ALL ON TABLE "public"."contact_messages" TO "authenticated";
GRANT ALL ON TABLE "public"."contact_messages" TO "service_role";



GRANT ALL ON TABLE "public"."customers" TO "anon";
GRANT ALL ON TABLE "public"."customers" TO "authenticated";
GRANT ALL ON TABLE "public"."customers" TO "service_role";



GRANT ALL ON TABLE "public"."device_tokens" TO "anon";
GRANT ALL ON TABLE "public"."device_tokens" TO "authenticated";
GRANT ALL ON TABLE "public"."device_tokens" TO "service_role";



GRANT ALL ON TABLE "public"."expenses" TO "anon";
GRANT ALL ON TABLE "public"."expenses" TO "authenticated";
GRANT ALL ON TABLE "public"."expenses" TO "service_role";



GRANT ALL ON TABLE "public"."fiscal_settings" TO "anon";
GRANT ALL ON TABLE "public"."fiscal_settings" TO "authenticated";
GRANT ALL ON TABLE "public"."fiscal_settings" TO "service_role";



GRANT ALL ON TABLE "public"."invoice_counters" TO "anon";
GRANT ALL ON TABLE "public"."invoice_counters" TO "authenticated";
GRANT ALL ON TABLE "public"."invoice_counters" TO "service_role";



GRANT ALL ON TABLE "public"."invoice_events" TO "anon";
GRANT ALL ON TABLE "public"."invoice_events" TO "authenticated";
GRANT ALL ON TABLE "public"."invoice_events" TO "service_role";



GRANT ALL ON TABLE "public"."invoice_installments" TO "anon";
GRANT ALL ON TABLE "public"."invoice_installments" TO "authenticated";
GRANT ALL ON TABLE "public"."invoice_installments" TO "service_role";



GRANT ALL ON TABLE "public"."invoice_items" TO "anon";
GRANT ALL ON TABLE "public"."invoice_items" TO "authenticated";
GRANT ALL ON TABLE "public"."invoice_items" TO "service_role";



GRANT ALL ON TABLE "public"."invoices" TO "anon";
GRANT ALL ON TABLE "public"."invoices" TO "authenticated";
GRANT ALL ON TABLE "public"."invoices" TO "service_role";



GRANT ALL ON TABLE "public"."notifications" TO "anon";
GRANT ALL ON TABLE "public"."notifications" TO "authenticated";
GRANT ALL ON TABLE "public"."notifications" TO "service_role";



GRANT ALL ON TABLE "public"."payment_transactions" TO "anon";
GRANT ALL ON TABLE "public"."payment_transactions" TO "authenticated";
GRANT ALL ON TABLE "public"."payment_transactions" TO "service_role";



GRANT ALL ON TABLE "public"."payments" TO "anon";
GRANT ALL ON TABLE "public"."payments" TO "authenticated";
GRANT ALL ON TABLE "public"."payments" TO "service_role";



GRANT ALL ON TABLE "public"."products" TO "anon";
GRANT ALL ON TABLE "public"."products" TO "authenticated";
GRANT ALL ON TABLE "public"."products" TO "service_role";



GRANT ALL ON TABLE "public"."profiles" TO "anon";
GRANT ALL ON TABLE "public"."profiles" TO "authenticated";
GRANT ALL ON TABLE "public"."profiles" TO "service_role";



GRANT ALL ON TABLE "public"."subscriptions" TO "anon";
GRANT ALL ON TABLE "public"."subscriptions" TO "authenticated";
GRANT ALL ON TABLE "public"."subscriptions" TO "service_role";



ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON SEQUENCES TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON FUNCTIONS TO "service_role";






ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "postgres";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "anon";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "authenticated";
ALTER DEFAULT PRIVILEGES FOR ROLE "postgres" IN SCHEMA "public" GRANT ALL ON TABLES TO "service_role";








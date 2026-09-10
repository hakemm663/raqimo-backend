-- =====================================================================
-- FORWARD MIGRATION: align live database with engineering schema
-- Applied: 2026-09-09 via MCP in 12 chunks, all verified.
--
-- What this migration does (idempotent, non-destructive):
--   1. Adds enums: member_role, currency_code, subscription_status,
--      adds 'void' to invoice_status
--   2. Creates pgcrypto extension + touch_updated_at helper
--   3. Creates business_members (tenancy boundary) + backfills owner
--   4. Creates RLS helper functions (is_business_member/writer/admin)
--   5. Creates profiles table + on_auth_user_created trigger
--   6. Alters businesses: adds name_ar, email, logo_url, default_currency
--      (enum), default_vat_rate, bank_iban, ETA fields, updated_at;
--      copies iban→bank_iban, business_name_ar→name_ar
--   7. Creates products table
--   8. Alters customers: adds code (auto-generated), name_ar, company,
--      address, tax_number, currency, notes, updated_at
--   9. Alters invoices: renames discount→discount_amount, tax→vat_amount;
--      adds currency (enum), issue_date, due_date, vat_rate,
--      public_share_token, created_by, updated_at
--  10. Alters invoice_items: renames sort_order→position; adds product_id,
--      description_ar
--  11. Creates invoice_counters + gap-free numbering functions/trigger
--  12. Creates compute_line_total trigger (DB owns arithmetic)
--  13. Creates payments table + recalc_invoice + payments_recalc trigger
--  14. Alters expenses: adds description, currency, spent_at, receipt_url,
--      created_by, updated_at
--  15. Creates subscriptions + payment_transactions (Paymob)
--  16. Creates ai_conversations, ai_messages, ai_tool_calls, audit_log
--  17. Creates all analytics SQL functions (SECURITY INVOKER, RLS applies)
--  18. Enables RLS + policies on every table
--
-- ROLLBACK: see bottom of file.
-- =====================================================================

-- ── 1. ENUMS ──────────────────────────────────────────────────────────
DO $$ BEGIN CREATE TYPE public.member_role       AS ENUM ('owner','admin','accountant','viewer');       EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.currency_code     AS ENUM ('EGP','USD','SAR','AED','EUR');               EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE public.subscription_status AS ENUM ('trialing','active','past_due','canceled','incomplete'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TYPE public.invoice_status ADD VALUE 'void'; EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ── 2. TOUCH HELPER ───────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.touch_updated_at()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

-- ── 3. BUSINESS_MEMBERS (must precede helper functions) ───────────────
CREATE TABLE IF NOT EXISTS public.business_members (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role        public.member_role NOT NULL DEFAULT 'viewer',
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, user_id)
);
CREATE INDEX IF NOT EXISTS business_members_user_idx ON public.business_members(user_id);

INSERT INTO public.business_members (business_id, user_id, role)
SELECT id, owner_id, 'owner' FROM public.businesses ON CONFLICT DO NOTHING;

-- ── 4. RLS HELPER FUNCTIONS ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.is_business_member(p_business_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.business_members WHERE business_id=p_business_id AND user_id=auth.uid());
$$;
CREATE OR REPLACE FUNCTION public.is_business_writer(p_business_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.business_members WHERE business_id=p_business_id AND user_id=auth.uid() AND role IN ('owner','admin','accountant'));
$$;
CREATE OR REPLACE FUNCTION public.is_business_admin(p_business_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM public.business_members WHERE business_id=p_business_id AND user_id=auth.uid() AND role IN ('owner','admin'));
$$;
CREATE OR REPLACE FUNCTION public.enroll_business_owner()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN INSERT INTO public.business_members(business_id,user_id,role) VALUES(NEW.id,NEW.owner_id,'owner') ON CONFLICT DO NOTHING; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS businesses_enroll_owner ON public.businesses;
CREATE TRIGGER businesses_enroll_owner AFTER INSERT ON public.businesses FOR EACH ROW EXECUTE FUNCTION public.enroll_business_owner();

-- ── 5. PROFILES ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name text, phone text, locale text NOT NULL DEFAULT 'ar',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS profiles_self ON public.profiles;
CREATE POLICY profiles_self ON public.profiles FOR ALL USING (id=auth.uid()) WITH CHECK (id=auth.uid());
DROP TRIGGER IF EXISTS profiles_touch ON public.profiles;
CREATE TRIGGER profiles_touch BEFORE UPDATE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
INSERT INTO public.profiles(id,full_name,phone) SELECT id,COALESCE(raw_user_meta_data->>'full_name',''),raw_user_meta_data->>'phone' FROM auth.users ON CONFLICT(id) DO NOTHING;
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN INSERT INTO public.profiles(id,full_name,phone) VALUES(NEW.id,COALESCE(NEW.raw_user_meta_data->>'full_name',''),COALESCE(NEW.raw_user_meta_data->>'phone',NEW.phone)) ON CONFLICT(id) DO NOTHING; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();

-- ── 6. BUSINESSES ─────────────────────────────────────────────────────
ALTER TABLE public.businesses
  ADD COLUMN IF NOT EXISTS name_ar           text,
  ADD COLUMN IF NOT EXISTS email             text,
  ADD COLUMN IF NOT EXISTS logo_url          text,
  ADD COLUMN IF NOT EXISTS default_currency  public.currency_code NOT NULL DEFAULT 'EGP',
  ADD COLUMN IF NOT EXISTS default_vat_rate  numeric(5,2) NOT NULL DEFAULT 14.00,
  ADD COLUMN IF NOT EXISTS bank_iban         text,
  ADD COLUMN IF NOT EXISTS eta_taxpayer_id   text,
  ADD COLUMN IF NOT EXISTS eta_branch_id     text DEFAULT '0',
  ADD COLUMN IF NOT EXISTS eta_activity_code text,
  ADD COLUMN IF NOT EXISTS updated_at        timestamptz NOT NULL DEFAULT now();

UPDATE public.businesses SET default_currency=default_currency_code::public.currency_code WHERE default_currency_code IN ('EGP','USD','SAR','AED','EUR') AND default_currency_code IS NOT NULL;
UPDATE public.businesses SET default_vat_rate=CASE WHEN default_tax_rate~'^[0-9]+(\.[0-9]+)?$' THEN default_tax_rate::numeric(5,2) ELSE 14.00 END WHERE default_tax_rate IS NOT NULL;
UPDATE public.businesses SET bank_iban=iban WHERE iban IS NOT NULL AND bank_iban IS NULL;
UPDATE public.businesses SET name_ar=business_name_ar WHERE business_name_ar IS NOT NULL AND name_ar IS NULL;

DROP TRIGGER IF EXISTS businesses_touch ON public.businesses;
CREATE TRIGGER businesses_touch BEFORE UPDATE ON public.businesses FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
CREATE INDEX IF NOT EXISTS businesses_owner_idx ON public.businesses(owner_id);

ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS businesses_read ON public.businesses;   CREATE POLICY businesses_read   ON public.businesses FOR SELECT USING (public.is_business_member(id));
DROP POLICY IF EXISTS businesses_insert ON public.businesses; CREATE POLICY businesses_insert ON public.businesses FOR INSERT WITH CHECK (owner_id=auth.uid());
DROP POLICY IF EXISTS businesses_update ON public.businesses; CREATE POLICY businesses_update ON public.businesses FOR UPDATE USING (public.is_business_admin(id)) WITH CHECK (public.is_business_admin(id));
DROP POLICY IF EXISTS businesses_delete ON public.businesses; CREATE POLICY businesses_delete ON public.businesses FOR DELETE USING (owner_id=auth.uid());

ALTER TABLE public.business_members ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS members_read  ON public.business_members; CREATE POLICY members_read  ON public.business_members FOR SELECT USING (user_id=auth.uid() OR public.is_business_member(business_id));
DROP POLICY IF EXISTS members_write ON public.business_members; CREATE POLICY members_write ON public.business_members FOR ALL    USING (public.is_business_admin(business_id)) WITH CHECK (public.is_business_admin(business_id));

-- ── 7. PRODUCTS ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  name text NOT NULL, name_ar text, unit text DEFAULT 'unit',
  unit_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (unit_price>=0), vat_rate numeric(5,2),
  is_active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS products_business_idx ON public.products(business_id);
ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS products_touch ON public.products; CREATE TRIGGER products_touch BEFORE UPDATE ON public.products FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
DROP POLICY IF EXISTS products_read  ON public.products; CREATE POLICY products_read  ON public.products FOR SELECT USING (public.is_business_member(business_id));
DROP POLICY IF EXISTS products_write ON public.products; CREATE POLICY products_write ON public.products FOR ALL    USING (public.is_business_writer(business_id)) WITH CHECK (public.is_business_writer(business_id));

-- ── 8. CUSTOMERS ──────────────────────────────────────────────────────
ALTER TABLE public.customers ADD COLUMN IF NOT EXISTS code text, ADD COLUMN IF NOT EXISTS name_ar text, ADD COLUMN IF NOT EXISTS company text, ADD COLUMN IF NOT EXISTS address text, ADD COLUMN IF NOT EXISTS tax_number text, ADD COLUMN IF NOT EXISTS currency public.currency_code NOT NULL DEFAULT 'EGP', ADD COLUMN IF NOT EXISTS notes text, ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
UPDATE public.customers SET code='C-'||UPPER(SUBSTRING(MD5(id::text) FOR 6)) WHERE code IS NULL;
ALTER TABLE public.customers ALTER COLUMN code SET NOT NULL;
DO $$ BEGIN ALTER TABLE public.customers ADD CONSTRAINT customers_business_code_uq UNIQUE(business_id,code); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS customers_business_idx ON public.customers(business_id);
CREATE INDEX IF NOT EXISTS customers_name_idx ON public.customers(business_id,name);
DROP TRIGGER IF EXISTS customers_touch ON public.customers; CREATE TRIGGER customers_touch BEFORE UPDATE ON public.customers FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS customers_read  ON public.customers; CREATE POLICY customers_read  ON public.customers FOR SELECT USING (public.is_business_member(business_id));
DROP POLICY IF EXISTS customers_write ON public.customers; CREATE POLICY customers_write ON public.customers FOR ALL    USING (public.is_business_writer(business_id)) WITH CHECK (public.is_business_writer(business_id));

-- ── 9. INVOICES ───────────────────────────────────────────────────────
DO $$ BEGIN ALTER TABLE public.invoices RENAME COLUMN discount TO discount_amount; EXCEPTION WHEN undefined_column THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.invoices RENAME COLUMN tax TO vat_amount;           EXCEPTION WHEN undefined_column THEN NULL; END $$;
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS currency          public.currency_code NOT NULL DEFAULT 'EGP',
  ADD COLUMN IF NOT EXISTS issue_date        date NOT NULL DEFAULT current_date,
  ADD COLUMN IF NOT EXISTS due_date          date,
  ADD COLUMN IF NOT EXISTS vat_rate          numeric(5,2) NOT NULL DEFAULT 14.00 CHECK(vat_rate>=0 AND vat_rate<=100),
  ADD COLUMN IF NOT EXISTS public_share_token text NOT NULL DEFAULT encode(gen_random_bytes(18),'hex'),
  ADD COLUMN IF NOT EXISTS created_by        uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS updated_at        timestamptz NOT NULL DEFAULT now();
UPDATE public.invoices SET currency=currency_code::public.currency_code WHERE currency_code IN ('EGP','USD','SAR','AED','EUR');
UPDATE public.invoices SET issue_date=issued_at::date WHERE issued_at IS NOT NULL;
UPDATE public.invoices SET due_date=due_at::date WHERE due_at IS NOT NULL;
UPDATE public.invoices SET vat_rate=ROUND(vat_amount/NULLIF(subtotal,0)*100,2) WHERE subtotal>0 AND vat_amount>0 AND vat_rate=14.00;
DO $$ BEGIN ALTER TABLE public.invoices ADD CONSTRAINT invoices_share_token_uq    UNIQUE(public_share_token); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN ALTER TABLE public.invoices ADD CONSTRAINT invoices_business_number_uq UNIQUE(business_id,invoice_number); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS invoices_business_idx ON public.invoices(business_id,issue_date DESC);
CREATE INDEX IF NOT EXISTS invoices_customer_idx ON public.invoices(customer_id);
CREATE INDEX IF NOT EXISTS invoices_status_idx   ON public.invoices(business_id,status);
DROP TRIGGER IF EXISTS invoices_touch ON public.invoices; CREATE TRIGGER invoices_touch BEFORE UPDATE ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS invoices_read  ON public.invoices; CREATE POLICY invoices_read  ON public.invoices FOR SELECT USING (public.is_business_member(business_id));
DROP POLICY IF EXISTS invoices_write ON public.invoices; CREATE POLICY invoices_write ON public.invoices FOR ALL    USING (public.is_business_writer(business_id)) WITH CHECK (public.is_business_writer(business_id));

-- ── 10. INVOICE_ITEMS ─────────────────────────────────────────────────
DO $$ BEGIN ALTER TABLE public.invoice_items RENAME COLUMN sort_order TO position; EXCEPTION WHEN undefined_column THEN NULL; END $$;
ALTER TABLE public.invoice_items ADD COLUMN IF NOT EXISTS product_id uuid REFERENCES public.products(id) ON DELETE SET NULL, ADD COLUMN IF NOT EXISTS description_ar text;
CREATE INDEX IF NOT EXISTS invoice_items_invoice_idx ON public.invoice_items(invoice_id);
ALTER TABLE public.invoice_items ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS invoice_items_read  ON public.invoice_items; CREATE POLICY invoice_items_read  ON public.invoice_items FOR SELECT USING (EXISTS(SELECT 1 FROM public.invoices i WHERE i.id=invoice_items.invoice_id AND public.is_business_member(i.business_id)));
DROP POLICY IF EXISTS invoice_items_write ON public.invoice_items; CREATE POLICY invoice_items_write ON public.invoice_items FOR ALL    USING (EXISTS(SELECT 1 FROM public.invoices i WHERE i.id=invoice_items.invoice_id AND public.is_business_writer(i.business_id))) WITH CHECK (EXISTS(SELECT 1 FROM public.invoices i WHERE i.id=invoice_items.invoice_id AND public.is_business_writer(i.business_id)));

-- ── 11. INVOICE COUNTERS ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.invoice_counters (
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  year integer NOT NULL, last_value integer NOT NULL DEFAULT 0, PRIMARY KEY(business_id,year)
);
ALTER TABLE public.invoice_counters ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS counters_read ON public.invoice_counters; CREATE POLICY counters_read ON public.invoice_counters FOR SELECT USING(public.is_business_member(business_id));
INSERT INTO public.invoice_counters(business_id,year,last_value) SELECT business_id,EXTRACT(year FROM issue_date)::int,COUNT(*) FROM public.invoices GROUP BY business_id,EXTRACT(year FROM issue_date)::int ON CONFLICT(business_id,year) DO UPDATE SET last_value=GREATEST(invoice_counters.last_value,EXCLUDED.last_value);
CREATE OR REPLACE FUNCTION public.next_invoice_number(p_business_id uuid) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ DECLARE v_year int:=EXTRACT(year FROM current_date)::int; v_next int; BEGIN INSERT INTO public.invoice_counters(business_id,year,last_value) VALUES(p_business_id,v_year,1) ON CONFLICT(business_id,year) DO UPDATE SET last_value=invoice_counters.last_value+1 RETURNING last_value INTO v_next; RETURN 'INV-'||v_year||'-'||LPAD(v_next::text,4,'0'); END $$;
CREATE OR REPLACE FUNCTION public.assign_invoice_number() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ BEGIN IF NEW.invoice_number IS NULL OR NEW.invoice_number='' THEN NEW.invoice_number:=public.next_invoice_number(NEW.business_id); END IF; RETURN NEW; END $$;
DROP TRIGGER IF EXISTS invoices_assign_number ON public.invoices; CREATE TRIGGER invoices_assign_number BEFORE INSERT ON public.invoices FOR EACH ROW EXECUTE FUNCTION public.assign_invoice_number();

-- ── 12-13. PAYMENTS + FINANCIAL TRIGGERS ─────────────────────────────
CREATE TABLE IF NOT EXISTS public.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  invoice_id uuid REFERENCES public.invoices(id) ON DELETE CASCADE, amount numeric(14,2) NOT NULL CHECK(amount>0),
  currency public.currency_code NOT NULL DEFAULT 'EGP', method text NOT NULL DEFAULT 'cash', reference text,
  paid_at timestamptz NOT NULL DEFAULT now(), created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS payments_business_idx ON public.payments(business_id,paid_at DESC);
CREATE INDEX IF NOT EXISTS payments_invoice_idx  ON public.payments(invoice_id);
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS payments_read  ON public.payments; CREATE POLICY payments_read  ON public.payments FOR SELECT USING(public.is_business_member(business_id));
DROP POLICY IF EXISTS payments_write ON public.payments; CREATE POLICY payments_write ON public.payments FOR ALL    USING(public.is_business_writer(business_id)) WITH CHECK(public.is_business_writer(business_id));

CREATE OR REPLACE FUNCTION public.compute_line_total() RETURNS TRIGGER LANGUAGE plpgsql AS $$ BEGIN NEW.line_total:=ROUND(NEW.quantity*NEW.unit_price,2); RETURN NEW; END $$;
DROP TRIGGER IF EXISTS invoice_items_compute ON public.invoice_items; CREATE TRIGGER invoice_items_compute BEFORE INSERT OR UPDATE ON public.invoice_items FOR EACH ROW EXECUTE FUNCTION public.compute_line_total();

CREATE OR REPLACE FUNCTION public.recalc_invoice(p_invoice_id uuid) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE v_subtotal numeric(14,2); v_discount numeric(14,2); v_rate numeric(5,2); v_vat numeric(14,2); v_total numeric(14,2); v_paid numeric(14,2); v_due date; v_status public.invoice_status;
BEGIN
  SELECT COALESCE(SUM(line_total),0) INTO v_subtotal FROM public.invoice_items WHERE invoice_id=p_invoice_id;
  SELECT discount_amount,vat_rate,due_date,status INTO v_discount,v_rate,v_due,v_status FROM public.invoices WHERE id=p_invoice_id;
  v_vat:=ROUND(GREATEST(v_subtotal-v_discount,0)*v_rate/100.0,2); v_total:=ROUND(GREATEST(v_subtotal-v_discount,0)+v_vat,2);
  SELECT COALESCE(SUM(amount),0) INTO v_paid FROM public.payments WHERE invoice_id=p_invoice_id;
  IF v_status NOT IN ('void','draft','cancelled') THEN
    IF v_paid>=v_total AND v_total>0 THEN v_status:='paid'; ELSIF v_paid>0 THEN v_status:='partial';
    ELSIF v_due IS NOT NULL AND v_due<current_date THEN v_status:='overdue'; ELSE v_status:='sent'; END IF;
  END IF;
  UPDATE public.invoices SET subtotal=v_subtotal,vat_amount=v_vat,total=v_total,amount_paid=v_paid,status=v_status,updated_at=now() WHERE id=p_invoice_id;
END $$;

CREATE OR REPLACE FUNCTION public.invoice_items_recalc() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ BEGIN PERFORM public.recalc_invoice(COALESCE(NEW.invoice_id,OLD.invoice_id)); RETURN COALESCE(NEW,OLD); END $$;
DROP TRIGGER IF EXISTS invoice_items_recalc_trg ON public.invoice_items; CREATE TRIGGER invoice_items_recalc_trg AFTER INSERT OR UPDATE OR DELETE ON public.invoice_items FOR EACH ROW EXECUTE FUNCTION public.invoice_items_recalc();

CREATE OR REPLACE FUNCTION public.payments_recalc() RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$ BEGIN IF COALESCE(NEW.invoice_id,OLD.invoice_id) IS NOT NULL THEN PERFORM public.recalc_invoice(COALESCE(NEW.invoice_id,OLD.invoice_id)); END IF; RETURN COALESCE(NEW,OLD); END $$;
DROP TRIGGER IF EXISTS payments_recalc_trg ON public.payments; CREATE TRIGGER payments_recalc_trg AFTER INSERT OR UPDATE OR DELETE ON public.payments FOR EACH ROW EXECUTE FUNCTION public.payments_recalc();

-- ── 14. EXPENSES ──────────────────────────────────────────────────────
ALTER TABLE public.expenses ADD COLUMN IF NOT EXISTS description text, ADD COLUMN IF NOT EXISTS currency public.currency_code NOT NULL DEFAULT 'EGP', ADD COLUMN IF NOT EXISTS spent_at date NOT NULL DEFAULT current_date, ADD COLUMN IF NOT EXISTS receipt_url text, ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES auth.users(id) ON DELETE SET NULL, ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
UPDATE public.expenses SET spent_at=incurred_at::date WHERE incurred_at IS NOT NULL AND spent_at=current_date;
CREATE INDEX IF NOT EXISTS expenses_business_idx ON public.expenses(business_id,spent_at DESC);
DROP TRIGGER IF EXISTS expenses_touch ON public.expenses; CREATE TRIGGER expenses_touch BEFORE UPDATE ON public.expenses FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
ALTER TABLE public.expenses ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS expenses_read  ON public.expenses; CREATE POLICY expenses_read  ON public.expenses FOR SELECT USING(public.is_business_member(business_id));
DROP POLICY IF EXISTS expenses_write ON public.expenses; CREATE POLICY expenses_write ON public.expenses FOR ALL    USING(public.is_business_writer(business_id)) WITH CHECK(public.is_business_writer(business_id));

-- ── 15. SUBSCRIPTIONS + PAYMENT_TRANSACTIONS ─────────────────────────
CREATE TABLE IF NOT EXISTS public.subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE UNIQUE,
  plan text NOT NULL DEFAULT 'free', status public.subscription_status NOT NULL DEFAULT 'trialing',
  provider text NOT NULL DEFAULT 'paymob', provider_customer_ref text, card_token text, card_last4 text, card_brand text,
  current_period_start timestamptz, current_period_end timestamptz, cancel_at_period_end boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS subscriptions_touch ON public.subscriptions; CREATE TRIGGER subscriptions_touch BEFORE UPDATE ON public.subscriptions FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS subscriptions_read  ON public.subscriptions; CREATE POLICY subscriptions_read  ON public.subscriptions FOR SELECT USING(public.is_business_member(business_id));
DROP POLICY IF EXISTS subscriptions_write ON public.subscriptions; CREATE POLICY subscriptions_write ON public.subscriptions FOR ALL    USING(public.is_business_admin(business_id)) WITH CHECK(public.is_business_admin(business_id));

CREATE TABLE IF NOT EXISTS public.payment_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  subscription_id uuid REFERENCES public.subscriptions(id) ON DELETE SET NULL,
  provider text NOT NULL DEFAULT 'paymob', intention_id text, order_id text, transaction_id text,
  amount_cents integer NOT NULL, currency text NOT NULL DEFAULT 'EGP', status text NOT NULL DEFAULT 'pending',
  is_refunded boolean NOT NULL DEFAULT false, raw jsonb, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(provider,transaction_id)
);
CREATE INDEX IF NOT EXISTS payment_tx_business_idx ON public.payment_transactions(business_id,created_at DESC);
ALTER TABLE public.payment_transactions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS payment_transactions_read  ON public.payment_transactions; CREATE POLICY payment_transactions_read  ON public.payment_transactions FOR SELECT USING(public.is_business_member(business_id));
DROP POLICY IF EXISTS payment_transactions_write ON public.payment_transactions; CREATE POLICY payment_transactions_write ON public.payment_transactions FOR ALL    USING(public.is_business_admin(business_id)) WITH CHECK(public.is_business_admin(business_id));

-- ── 16. AI TABLES + AUDIT LOG ─────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.ai_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, title text,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_conversations_biz_idx ON public.ai_conversations(business_id,created_at DESC);
ALTER TABLE public.ai_conversations ENABLE ROW LEVEL SECURITY;
DROP TRIGGER IF EXISTS ai_conversations_touch ON public.ai_conversations; CREATE TRIGGER ai_conversations_touch BEFORE UPDATE ON public.ai_conversations FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
DROP POLICY IF EXISTS ai_conversations_read  ON public.ai_conversations; CREATE POLICY ai_conversations_read  ON public.ai_conversations FOR SELECT USING(public.is_business_member(business_id));
DROP POLICY IF EXISTS ai_conversations_write ON public.ai_conversations; CREATE POLICY ai_conversations_write ON public.ai_conversations FOR ALL    USING(public.is_business_writer(business_id)) WITH CHECK(public.is_business_writer(business_id));

CREATE TABLE IF NOT EXISTS public.ai_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), conversation_id uuid NOT NULL REFERENCES public.ai_conversations(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  role text NOT NULL CHECK(role IN ('user','assistant','tool')), content text, tool_calls jsonb, tool_call_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_messages_conv_idx ON public.ai_messages(conversation_id,created_at);
ALTER TABLE public.ai_messages ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_messages_read  ON public.ai_messages; CREATE POLICY ai_messages_read  ON public.ai_messages FOR SELECT USING(public.is_business_member(business_id));
DROP POLICY IF EXISTS ai_messages_write ON public.ai_messages; CREATE POLICY ai_messages_write ON public.ai_messages FOR ALL    USING(public.is_business_writer(business_id)) WITH CHECK(public.is_business_writer(business_id));

CREATE TABLE IF NOT EXISTS public.ai_tool_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE, tool_name text NOT NULL, arguments jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','executed','expired','rejected')),
  result jsonb, expires_at timestamptz NOT NULL DEFAULT(now()+interval '15 minutes'),
  created_at timestamptz NOT NULL DEFAULT now(), executed_at timestamptz
);
CREATE INDEX IF NOT EXISTS ai_tool_calls_biz_idx    ON public.ai_tool_calls(business_id,created_at DESC);
CREATE INDEX IF NOT EXISTS ai_tool_calls_status_idx ON public.ai_tool_calls(status,expires_at);
ALTER TABLE public.ai_tool_calls ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ai_tool_calls_read  ON public.ai_tool_calls; CREATE POLICY ai_tool_calls_read  ON public.ai_tool_calls FOR SELECT USING(public.is_business_member(business_id));
DROP POLICY IF EXISTS ai_tool_calls_write ON public.ai_tool_calls; CREATE POLICY ai_tool_calls_write ON public.ai_tool_calls FOR ALL    USING(public.is_business_writer(business_id)) WITH CHECK(public.is_business_writer(business_id));

CREATE OR REPLACE FUNCTION public.expire_ai_tool_calls() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public AS $$ UPDATE public.ai_tool_calls SET status='expired' WHERE status='pending' AND expires_at<now(); $$;

CREATE TABLE IF NOT EXISTS public.audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, business_id uuid, user_id uuid, action text NOT NULL,
  table_name text, record_id uuid, old_data jsonb, new_data jsonb, ip text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_log_biz_idx ON public.audit_log(business_id,created_at DESC);
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_read   ON public.audit_log; CREATE POLICY audit_read   ON public.audit_log FOR SELECT USING(public.is_business_admin(business_id));
DROP POLICY IF EXISTS audit_insert ON public.audit_log; CREATE POLICY audit_insert ON public.audit_log FOR INSERT WITH CHECK(false);

-- ── 17. ANALYTICS FUNCTIONS (SECURITY INVOKER — RLS always applies) ───
CREATE OR REPLACE FUNCTION public.business_summary(p_business_id uuid, p_from date DEFAULT(current_date-interval '30 days')::date, p_to date DEFAULT current_date)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  WITH inv AS(SELECT * FROM public.invoices WHERE business_id=p_business_id AND status<>'void' AND issue_date BETWEEN p_from AND p_to),
       pay AS(SELECT * FROM public.payments WHERE business_id=p_business_id AND paid_at::date BETWEEN p_from AND p_to),
       exp AS(SELECT * FROM public.expenses  WHERE business_id=p_business_id AND spent_at BETWEEN p_from AND p_to),
       out AS(SELECT COALESCE(SUM(total-amount_paid),0) AS amt FROM public.invoices WHERE business_id=p_business_id AND status IN('sent','partial','overdue')),
       spd AS(SELECT AVG((p.paid_at::date-i.issue_date)::numeric) AS days FROM public.invoices i JOIN public.payments p ON p.invoice_id=i.id WHERE i.business_id=p_business_id AND i.status='paid' AND i.issue_date BETWEEN p_from AND p_to)
  SELECT jsonb_build_object('period',jsonb_build_object('from',p_from,'to',p_to),'currency',(SELECT default_currency FROM public.businesses WHERE id=p_business_id),
    'revenue',(SELECT COALESCE(SUM(total),0) FROM inv),'collected',(SELECT COALESCE(SUM(amount),0) FROM pay),
    'expenses',(SELECT COALESCE(SUM(amount),0) FROM exp),'net_profit',(SELECT COALESCE(SUM(amount),0) FROM pay)-(SELECT COALESCE(SUM(amount),0) FROM exp),
    'outstanding',(SELECT amt FROM out),'invoice_count',(SELECT COUNT(*) FROM inv),
    'collection_rate',CASE WHEN(SELECT COALESCE(SUM(total),0) FROM inv)>0 THEN ROUND((SELECT COALESCE(SUM(amount),0) FROM pay)/(SELECT SUM(total) FROM inv)*100,1) ELSE 0 END,
    'avg_days_to_paid',ROUND(COALESCE((SELECT days FROM spd),0)::numeric,1));
$$;

CREATE OR REPLACE FUNCTION public.revenue_series(p_business_id uuid, p_from date DEFAULT(current_date-interval '30 days')::date, p_to date DEFAULT current_date)
RETURNS TABLE(day date,income numeric,expense numeric) LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  SELECT d::date, COALESCE((SELECT SUM(p.amount) FROM public.payments p WHERE p.business_id=p_business_id AND p.paid_at::date=d::date),0),
    COALESCE((SELECT SUM(e.amount) FROM public.expenses e WHERE e.business_id=p_business_id AND e.spent_at=d::date),0)
  FROM generate_series(p_from,p_to,interval '1 day') d ORDER BY d;
$$;

CREATE OR REPLACE FUNCTION public.top_customers(p_business_id uuid, p_from date DEFAULT(current_date-interval '90 days')::date, p_to date DEFAULT current_date, p_limit int DEFAULT 5)
RETURNS TABLE(customer_id uuid,name text,invoiced numeric,outstanding numeric) LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  SELECT c.id,c.name,COALESCE(SUM(i.total),0),COALESCE(SUM(i.total-i.amount_paid),0)
  FROM public.customers c JOIN public.invoices i ON i.customer_id=c.id AND i.status<>'void'
  WHERE c.business_id=p_business_id AND i.issue_date BETWEEN p_from AND p_to
  GROUP BY c.id,c.name ORDER BY 3 DESC LIMIT p_limit;
$$;

CREATE OR REPLACE FUNCTION public.expenses_by_category(p_business_id uuid, p_from date DEFAULT(current_date-interval '30 days')::date, p_to date DEFAULT current_date)
RETURNS TABLE(category text,amount numeric,share numeric) LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  WITH t AS(SELECT category,SUM(amount) AS amount FROM public.expenses WHERE business_id=p_business_id AND spent_at BETWEEN p_from AND p_to GROUP BY category),
       tot AS(SELECT COALESCE(SUM(amount),0) AS s FROM t)
  SELECT t.category,t.amount,CASE WHEN(SELECT s FROM tot)>0 THEN ROUND(t.amount/(SELECT s FROM tot)*100,1) ELSE 0 END FROM t ORDER BY 2 DESC;
$$;

CREATE OR REPLACE FUNCTION public.receivables_aging(p_business_id uuid)
RETURNS TABLE(bucket text,amount numeric,invoice_count bigint) LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  SELECT CASE WHEN due_date IS NULL THEN 'no_due_date' WHEN due_date>=current_date THEN 'not_due'
    WHEN current_date-due_date<=30 THEN '1_30' WHEN current_date-due_date<=60 THEN '31_60'
    WHEN current_date-due_date<=90 THEN '61_90' ELSE '90_plus' END,
    SUM(total-amount_paid),COUNT(*)
  FROM public.invoices WHERE business_id=p_business_id AND status IN('sent','partial','overdue') GROUP BY 1 ORDER BY 1;
$$;

CREATE OR REPLACE FUNCTION public.cash_flow(p_business_id uuid, p_from date DEFAULT(date_trunc('year',current_date))::date, p_to date DEFAULT current_date)
RETURNS TABLE(month date,money_in numeric,money_out numeric,running_balance numeric) LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  WITH mo AS(SELECT generate_series(date_trunc('month',p_from),date_trunc('month',p_to),interval '1 month')::date AS m),
       in_ AS(SELECT date_trunc('month',paid_at)::date AS m,SUM(amount) AS amt FROM public.payments WHERE business_id=p_business_id AND paid_at::date BETWEEN p_from AND p_to GROUP BY 1),
       out AS(SELECT date_trunc('month',spent_at)::date AS m,SUM(amount) AS amt FROM public.expenses WHERE business_id=p_business_id AND spent_at BETWEEN p_from AND p_to GROUP BY 1)
  SELECT mo.m,COALESCE(in_.amt,0),COALESCE(out.amt,0),SUM(COALESCE(in_.amt,0)-COALESCE(out.amt,0)) OVER(ORDER BY mo.m)
  FROM mo LEFT JOIN in_ ON in_.m=mo.m LEFT JOIN out ON out.m=mo.m ORDER BY mo.m;
$$;

CREATE OR REPLACE FUNCTION public.vat_summary(p_business_id uuid, p_from date DEFAULT(date_trunc('quarter',current_date))::date, p_to date DEFAULT current_date)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path=public AS $$
  SELECT jsonb_build_object('period',jsonb_build_object('from',p_from,'to',p_to),
    'output_vat',COALESCE(SUM(vat_amount),0),'taxable_base',COALESCE(SUM(subtotal-discount_amount),0),
    'invoice_count',COUNT(*),'currency',(SELECT default_currency FROM public.businesses WHERE id=p_business_id))
  FROM public.invoices WHERE business_id=p_business_id AND status NOT IN('void','draft','cancelled') AND issue_date BETWEEN p_from AND p_to;
$$;

CREATE OR REPLACE FUNCTION public.public_invoice(p_token text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $$
  SELECT jsonb_build_object(
    'invoice_number',i.invoice_number,'status',i.status,'issue_date',i.issue_date,'due_date',i.due_date,
    'currency',i.currency,'subtotal',i.subtotal,'discount',i.discount_amount,'vat_rate',i.vat_rate,
    'vat_amount',i.vat_amount,'total',i.total,'amount_paid',i.amount_paid,'notes',i.notes,
    'business',jsonb_build_object('name',b.name,'name_ar',b.name_ar,'phone',b.phone,'email',b.email,'address',b.address,'logo_url',b.logo_url,'tax_number',b.tax_number,'bank_name',b.bank_name,'bank_iban',b.bank_iban,'instapay_handle',b.instapay_handle,'wallet_number',b.wallet_number),
    'customer',jsonb_build_object('name',c.name,'name_ar',c.name_ar,'company',c.company,'address',c.address),
    'items',COALESCE((SELECT jsonb_agg(jsonb_build_object('description',it.description,'description_ar',it.description_ar,'quantity',it.quantity,'unit_price',it.unit_price,'line_total',it.line_total) ORDER BY it.position) FROM public.invoice_items it WHERE it.invoice_id=i.id),'[]'::jsonb))
  FROM public.invoices i JOIN public.businesses b ON b.id=i.business_id LEFT JOIN public.customers c ON c.id=i.customer_id
  WHERE i.public_share_token=p_token AND i.status NOT IN('draft','void');
$$;
REVOKE ALL ON FUNCTION public.public_invoice(text) FROM public;
GRANT EXECUTE ON FUNCTION public.public_invoice(text) TO anon, authenticated;

-- ═════════════════════════════════════════════════════════════════════
-- ROLLBACK (reverse the dangerous parts; run in psql against a backup)
-- ═════════════════════════════════════════════════════════════════════
-- DROP TABLE IF EXISTS public.audit_log, public.ai_tool_calls, public.ai_messages, public.ai_conversations CASCADE;
-- DROP TABLE IF EXISTS public.payment_transactions, public.subscriptions CASCADE;
-- DROP TABLE IF EXISTS public.payments CASCADE;
-- DROP TABLE IF EXISTS public.invoice_counters CASCADE;
-- DROP TABLE IF EXISTS public.products CASCADE;
-- DROP TABLE IF EXISTS public.profiles CASCADE;
-- DROP TABLE IF EXISTS public.business_members CASCADE;
-- -- Column renames (reverse):
-- ALTER TABLE public.invoices RENAME COLUMN discount_amount TO discount;
-- ALTER TABLE public.invoices RENAME COLUMN tax TO vat_amount;  -- leave as-is; old name was 'tax'
-- ALTER TABLE public.invoice_items RENAME COLUMN position TO sort_order;

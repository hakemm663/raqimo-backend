-- ═════════════════════════════════════════════════════════════════════
-- Data repair — void invoices must carry a zero balance.
--
-- Production holds a small number of invoices that were voided by an older
-- service-role path before the guard triggers existed, so they still carry
-- amount_paid > 0 / paid_at from their original payments (audit: 2 invoices,
-- 7,752 EGP). The canonical analytics already exclude payments on void invoices,
-- but any consumer reading the raw invoice row would see a paid balance on a
-- void invoice.
--
-- This reconciles the DERIVED columns only: amount_paid → 0 and paid_at → NULL
-- on void invoices. The payment rows themselves are KEPT for the audit trail
-- (they are already excluded from income by income_payments / home_kpis).
--
-- Idempotent and non-destructive: a second run updates zero rows; no payment,
-- invoice or any other row is deleted. recalc_invoice() now also forces
-- amount_paid = 0 for void invoices (20261001000100), so this stays repaired.
-- ═════════════════════════════════════════════════════════════════════
do $$
declare v_fixed int;
begin
  -- raqimo.internal = 'on' so the guard trigger (derived columns are not
  -- client-writable) and the after-update recalc (which would recompute
  -- amount_paid back from the surviving payment rows) both stand aside.
  perform set_config('raqimo.internal', 'on', true);

  update public.invoices
     set amount_paid = 0, paid_at = null, updated_at = now()
   where status = 'void'
     and (amount_paid <> 0 or paid_at is not null);
  get diagnostics v_fixed = row_count;

  perform set_config('raqimo.internal', 'off', true);
  raise notice 'void_invoice_repair: reconciled % void invoice(s) to a zero balance (payment rows kept)', v_fixed;
end $$;

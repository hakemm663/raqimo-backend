-- A cashier can add a customer at the till (name and phone for the receipt
-- and loyalty), but cannot edit or delete customers. Other staff are unchanged.
drop policy if exists customers_cashier_insert on public.customers;
create policy customers_cashier_insert on public.customers for insert to authenticated
  with check (public.has_business_role(business_id, array['cashier']));

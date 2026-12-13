-- Owners/admins can record leave on an employee's behalf (e.g. a sick day phoned
-- in). Balance and overlap rules still apply through the leave triggers.
drop policy if exists leave_manager_insert on public.leave_requests;
create policy leave_manager_insert on public.leave_requests for insert
  with check (
    public.has_business_role(business_id, array['owner','admin'])
    and exists (select 1 from public.business_members m where m.business_id = leave_requests.business_id and m.user_id = leave_requests.user_id)
  );

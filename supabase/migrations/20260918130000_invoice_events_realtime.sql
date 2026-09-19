-- Enable Supabase Realtime on invoice_events so the web "live customer preview"
-- updates the moment a customer opens or views an invoice. RLS still applies to
-- realtime, so an owner only receives their own business's events.
do $$ begin
  alter publication supabase_realtime add table public.invoice_events;
exception when duplicate_object then null; end $$;

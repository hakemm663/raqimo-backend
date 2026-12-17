-- Social Inbox, native chat: reactions (ours and the customer's), "delete for
-- me", attachments, contact photos, and live updates without refreshing.
-- Additive only.

alter table public.social_messages
  add column if not exists reaction text check (reaction is null or length(reaction) <= 16),
  add column if not exists customer_reaction text check (customer_reaction is null or length(customer_reaction) <= 16),
  add column if not exists hidden_at timestamptz;

alter table public.social_conversations
  add column if not exists avatar_url text check (avatar_url is null or length(avatar_url) <= 2048),
  add column if not exists avatar_checked_at timestamptz;

-- Files agents send. Public so Meta can fetch the link; uploads only through a
-- signed URL the API issues after checking the agent's role.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('social-media', 'social-media', true, 8388608,
        array['image/png','image/jpeg','image/webp','image/gif','application/pdf','video/mp4','audio/mpeg','audio/ogg'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- Live inbox (RLS still applies to every subscriber).
do $$
begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'social_messages') then
    alter publication supabase_realtime add table public.social_messages;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'social_conversations') then
    alter publication supabase_realtime add table public.social_conversations;
  end if;
end $$;

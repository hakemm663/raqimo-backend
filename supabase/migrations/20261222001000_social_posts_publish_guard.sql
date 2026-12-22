-- Review S1: only an owner or admin may schedule / publish a social post.
-- The API already enforces it (meta-connect.service createPost / updatePost); this is the database
-- backstop for any signed-in caller going straight to PostgREST (e.g. a sales JWT editing an
-- admin-scheduled post, or inserting one as 'scheduled').
-- Service-role writes (auth.uid() is null: the scheduled publisher, Meta callbacks) are not affected.
-- Additive + idempotent. NOT applied by the agent team — the lead applies it after the owner approves.

create or replace function public.os_social_posts_publish_guard()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then
    return new;
  end if;
  if (new.status in ('scheduled', 'publishing', 'published')
        and (tg_op = 'INSERT' or new.status is distinct from old.status
             or new.scheduled_at is distinct from old.scheduled_at
             or new.caption is distinct from old.caption
             or new.media_url is distinct from old.media_url
             or new.link_url is distinct from old.link_url
             or new.channel_ids is distinct from old.channel_ids))
     or (tg_op = 'UPDATE' and new.scheduled_at is distinct from old.scheduled_at and new.scheduled_at is not null) then
    if not public.has_business_role(new.business_id, array['owner', 'admin']) then
      raise exception 'Only the owner or an admin can schedule or publish a post.'
        using errcode = 'P0001', hint = 'publish_requires_admin';
    end if;
  end if;
  return new;
end $$;

revoke all on function public.os_social_posts_publish_guard() from public, anon, authenticated;

drop trigger if exists social_posts_publish_guard on public.social_posts;
create trigger social_posts_publish_guard before insert or update on public.social_posts
  for each row execute function public.os_social_posts_publish_guard();

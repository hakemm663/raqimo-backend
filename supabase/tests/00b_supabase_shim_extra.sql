-- Local-only: storage schema, auth.jwt()/auth.role(), realtime publication —
-- the remaining Supabase pieces the migrations reference.
create schema if not exists storage;
create table if not exists storage.buckets (id text primary key, name text, public boolean default false, file_size_limit bigint, allowed_mime_types text[], created_at timestamptz default now());
create table if not exists storage.objects (id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets(id), name text, owner uuid, metadata jsonb, created_at timestamptz default now());
alter table storage.objects enable row level security;
create or replace function storage.foldername(name text) returns text[] language sql immutable as $$ select (string_to_array(name,'/'))[1:array_length(string_to_array(name,'/'),1)-1] $$;
create or replace function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true),'')::jsonb,'{}'::jsonb) $$;
create or replace function auth.role() returns text language sql stable as $$ select coalesce(current_setting('request.jwt.claim.role', true),'anon') $$;
do $$ begin create publication supabase_realtime; exception when duplicate_object then null; end $$;
create extension if not exists pgcrypto;
create schema if not exists extensions;
-- Supabase lets the API roles call auth.uid()/auth.jwt() (RLS depends on it).
grant usage on schema auth to anon, authenticated, service_role;
grant execute on all functions in schema auth to anon, authenticated, service_role;
-- Columns real Supabase auth.users has (used by public_client_count).
alter table auth.users add column if not exists deleted_at timestamptz;
alter table auth.users add column if not exists is_anonymous boolean default false;
alter table auth.users add column if not exists email_confirmed_at timestamptz;

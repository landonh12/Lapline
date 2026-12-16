-- Lapline cloud storage: tables, row-level security and storage buckets.
-- Run once in the Supabase dashboard: SQL Editor -> New query -> paste this file -> Run.
-- Safe to run again: it only creates what is missing (policies are dropped and recreated).

-- ---------- tables ----------

-- One saved log: the original file(s), gzipped in the "logs" bucket under <owner>/<file id>/<part>.gz.
-- parts lists them in load order, e.g. a .drk and then its .gpk: [{ "name": "...", "path": "...", "bytes": 123 }].
create table if not exists public.files (
  id         uuid primary key default gen_random_uuid(),
  owner      uuid not null default auth.uid() references auth.users on delete cascade,
  name       text not null,
  format     text not null check (format in ('drk', 'dat', 'xrk', 'vbo', 'rcz')),
  sha256     text not null,
  bytes      bigint not null,
  parts      jsonb not null,
  created_at timestamptz not null default now(),
  unique (owner, sha256)
);

-- One logger session (run) inside a saved file, with the metadata shared laps are searched by.
create table if not exists public.sessions (
  id           uuid primary key default gen_random_uuid(),
  owner        uuid not null default auth.uid() references auth.users on delete cascade,
  file_id      uuid not null references public.files on delete cascade,
  session_no   int not null,
  started_at   timestamptz,
  track        text,
  track_config text,
  car_year     int check (car_year between 1900 and 2100),
  car_make     text,
  car_model    text,
  lat          double precision,
  lon          double precision,
  air_temp_c   real,                 -- outside air temperature from historical weather data (Open-Meteo)
  lap_count    int not null default 0,
  best_lap_ms  int,
  created_at   timestamptz not null default now(),
  unique (file_id, session_no)
);

-- One lap of a session. Marking it shared makes it (and its session's metadata) readable by everyone signed in;
-- data_path then points at a compact copy of just this lap in the "shared-laps" bucket.
create table if not exists public.laps (
  id         uuid primary key default gen_random_uuid(),
  owner      uuid not null default auth.uid() references auth.users on delete cascade,
  session_id uuid not null references public.sessions on delete cascade,
  lap_index  int not null,           -- position in the session, from 0
  lap_no     int not null,           -- the number the logger gave it
  kind       text not null check (kind in ('out', 'lap', 'in')),
  lap_ms     int not null,
  started_at timestamptz,
  shared     boolean not null default false,
  shared_at  timestamptz,
  data_path  text,
  unique (session_id, lap_index)
);

-- The name other drivers see on your shared laps (never your email). Created when you first share a lap.
create table if not exists public.profiles (
  id           uuid primary key default auth.uid() references auth.users on delete cascade,
  display_name text not null check (char_length(btrim(display_name)) between 1 and 40),
  updated_at   timestamptz not null default now()
);

create index if not exists files_owner_idx on public.files (owner, created_at desc);
create index if not exists sessions_file_idx on public.sessions (file_id);
create index if not exists sessions_owner_idx on public.sessions (owner, started_at desc);
create index if not exists sessions_track_idx on public.sessions (track, track_config);
create index if not exists laps_session_idx on public.laps (session_id);
create index if not exists laps_shared_idx on public.laps (lap_ms) where shared;
create index if not exists laps_data_path_idx on public.laps (data_path) where shared;

-- ---------- row-level security: your own rows, plus shared laps and their sessions ----------

alter table public.files enable row level security;
alter table public.sessions enable row level security;
alter table public.laps enable row level security;
alter table public.profiles enable row level security;

drop policy if exists "own files" on public.files;
create policy "own files" on public.files for all to authenticated
  using (owner = auth.uid()) with check (owner = auth.uid());

drop policy if exists "read own or shared sessions" on public.sessions;
create policy "read own or shared sessions" on public.sessions for select to authenticated
  using (owner = auth.uid() or exists (select 1 from public.laps l where l.session_id = sessions.id and l.shared));
drop policy if exists "add sessions to own files" on public.sessions;
create policy "add sessions to own files" on public.sessions for insert to authenticated
  with check (owner = auth.uid() and exists (select 1 from public.files f where f.id = file_id and f.owner = auth.uid()));
drop policy if exists "change own sessions" on public.sessions;
create policy "change own sessions" on public.sessions for update to authenticated
  using (owner = auth.uid()) with check (owner = auth.uid());
drop policy if exists "delete own sessions" on public.sessions;
create policy "delete own sessions" on public.sessions for delete to authenticated
  using (owner = auth.uid());

drop policy if exists "read own or shared laps" on public.laps;
create policy "read own or shared laps" on public.laps for select to authenticated
  using (owner = auth.uid() or shared);
drop policy if exists "add laps to own sessions" on public.laps;
create policy "add laps to own sessions" on public.laps for insert to authenticated
  with check (owner = auth.uid() and exists (select 1 from public.sessions s where s.id = session_id and s.owner = auth.uid()));
drop policy if exists "change own laps" on public.laps;
create policy "change own laps" on public.laps for update to authenticated
  using (owner = auth.uid())
  with check (owner = auth.uid() and (data_path is null or data_path like auth.uid()::text || '/%'));
drop policy if exists "delete own laps" on public.laps;
create policy "delete own laps" on public.laps for delete to authenticated
  using (owner = auth.uid());

drop policy if exists "read profiles" on public.profiles;
create policy "read profiles" on public.profiles for select to authenticated using (true);
drop policy if exists "own profile" on public.profiles;
create policy "own profile" on public.profiles for insert to authenticated with check (id = auth.uid());
drop policy if exists "change own profile" on public.profiles;
create policy "change own profile" on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());
drop policy if exists "delete own profile" on public.profiles;
create policy "delete own profile" on public.profiles for delete to authenticated using (id = auth.uid());

-- ---------- access ----------
-- Newer Supabase projects don't expose tables to the API by default. Signed-in users may use the tables (the
-- policies above still limit them to their own rows and shared laps); signed-out visitors get nothing.
revoke all on public.files, public.sessions, public.laps, public.profiles from anon;
grant select, insert, update, delete on public.files, public.sessions, public.laps, public.profiles to authenticated;

-- For the keep-alive GitHub Action: a request that reaches the database without being signed in.
create or replace function public.ping() returns boolean language sql stable set search_path = '' as $$ select true $$;
revoke all on function public.ping() from public;
grant execute on function public.ping() to anon, authenticated;

-- ---------- storage ----------

insert into storage.buckets (id, name, public, file_size_limit)
values ('logs', 'logs', false, 52428800), ('shared-laps', 'shared-laps', false, 5242880)
on conflict (id) do nothing;

-- Storage each user may fill, across both buckets. The free plan has 1 GB for everyone together.
create or replace function public.storage_quota_left() returns bigint
language sql stable security definer set search_path = '' as $$
  select 104857600 - coalesce(sum((o.metadata ->> 'size')::bigint), 0)
  from storage.objects o
  where o.bucket_id in ('logs', 'shared-laps') and (storage.foldername(o.name))[1] = auth.uid()::text
$$;
revoke all on function public.storage_quota_left() from public, anon;
grant execute on function public.storage_quota_left() to authenticated;

drop policy if exists "read own logs" on storage.objects;
create policy "read own logs" on storage.objects for select to authenticated
  using (bucket_id = 'logs' and (storage.foldername(name))[1] = auth.uid()::text);
drop policy if exists "upload own logs" on storage.objects;
create policy "upload own logs" on storage.objects for insert to authenticated
  with check (bucket_id = 'logs' and (storage.foldername(name))[1] = auth.uid()::text and public.storage_quota_left() > 0);
drop policy if exists "delete own logs" on storage.objects;
create policy "delete own logs" on storage.objects for delete to authenticated
  using (bucket_id = 'logs' and (storage.foldername(name))[1] = auth.uid()::text);

-- A lap's copy is readable by everyone signed in only while the lap is marked shared.
drop policy if exists "read shared laps" on storage.objects;
create policy "read shared laps" on storage.objects for select to authenticated
  using (bucket_id = 'shared-laps' and ((storage.foldername(name))[1] = auth.uid()::text
    or exists (select 1 from public.laps l where l.data_path = objects.name and l.shared)));
drop policy if exists "upload own shared laps" on storage.objects;
create policy "upload own shared laps" on storage.objects for insert to authenticated
  with check (bucket_id = 'shared-laps' and (storage.foldername(name))[1] = auth.uid()::text and public.storage_quota_left() > 0);
drop policy if exists "delete own shared laps" on storage.objects;
create policy "delete own shared laps" on storage.objects for delete to authenticated
  using (bucket_id = 'shared-laps' and (storage.foldername(name))[1] = auth.uid()::text);

-- Make the API see the changes above right away.
notify pgrst, 'reload schema';

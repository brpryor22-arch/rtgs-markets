-- RTGS Markets: shared storage on the existing ScratchPath Supabase project.
-- Run this once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Safe to re-run.

-- 1. One table holds every document the app keeps (markets, players, positions, trades, config).
create table if not exists public.rtgs_docs (
  col        text not null,
  id         text not null,
  data       jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (col, id)
);

-- 2. Who gets the Admin tab (create, resolve, cancel markets; edit teams; reset season).
--    Only editable from this dashboard, never from the app.
create table if not exists public.rtgs_admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);

-- 3. Row security. Anyone can read the board (so the Discord link shows live odds).
--    Only signed-in accounts can write. Play money, honor system among friends.
alter table public.rtgs_docs   enable row level security;
alter table public.rtgs_admins enable row level security;

drop policy if exists "rtgs_docs read"   on public.rtgs_docs;
drop policy if exists "rtgs_docs insert" on public.rtgs_docs;
drop policy if exists "rtgs_docs update" on public.rtgs_docs;
drop policy if exists "rtgs_docs delete" on public.rtgs_docs;
drop policy if exists "rtgs_admins read" on public.rtgs_admins;

create policy "rtgs_docs read"   on public.rtgs_docs for select using (true);
create policy "rtgs_docs insert" on public.rtgs_docs for insert to authenticated with check (true);
create policy "rtgs_docs update" on public.rtgs_docs for update to authenticated using (true) with check (true);
create policy "rtgs_docs delete" on public.rtgs_docs for delete to authenticated using (true);
create policy "rtgs_admins read" on public.rtgs_admins for select to authenticated using (true);

-- 4. Partial update helper: merges a JSON patch into a document in one statement.
create or replace function public.rtgs_merge(p_col text, p_id text, p_patch jsonb)
returns void
language sql
security invoker
as $$
  update public.rtgs_docs
     set data = data || p_patch,
         updated_at = now()
   where col = p_col and id = p_id;
$$;
grant execute on function public.rtgs_merge(text, text, jsonb) to authenticated;

-- 5. Live updates: every open browser sees trades as they land.
do $$
begin
  alter publication supabase_realtime add table public.rtgs_docs;
exception when duplicate_object then null;
end $$;

-- 6. Make yourself commissioner. Replace the email with the one you sign in with.
--    (The account must already exist: sign up in the app first, then run this line.)
insert into public.rtgs_admins (user_id)
select id from auth.users where lower(email) = lower('YOUR_EMAIL_HERE')
on conflict do nothing;

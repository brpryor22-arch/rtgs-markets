-- RTGS Markets: shared storage on the existing ScratchPath Supabase project.
-- Run this once in the Supabase dashboard: SQL Editor -> New query -> paste -> Run.
-- Safe to re-run (idempotent).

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

-- 3. Strict Row-Level Security.
--    - Anyone with the link can read the board (live odds, leaderboard, activity).
--    - Direct table writes (insert/update/delete) are restricted to commissioners in rtgs_admins.
--    - Regular bettors mutate state ONLY through validated atomic RPCs (rtgs_register_player, rtgs_trade).
--    - Authenticated users can only read their own row in rtgs_admins.
alter table public.rtgs_docs   enable row level security;
alter table public.rtgs_admins enable row level security;

drop policy if exists "rtgs_docs read"   on public.rtgs_docs;
drop policy if exists "rtgs_docs insert" on public.rtgs_docs;
drop policy if exists "rtgs_docs update" on public.rtgs_docs;
drop policy if exists "rtgs_docs delete" on public.rtgs_docs;
drop policy if exists "rtgs_admins read" on public.rtgs_admins;

create policy "rtgs_docs read" on public.rtgs_docs
  for select using (true);

create policy "rtgs_docs insert" on public.rtgs_docs
  for insert to authenticated
  with check (exists (select 1 from public.rtgs_admins a where a.user_id = auth.uid()));

create policy "rtgs_docs update" on public.rtgs_docs
  for update to authenticated
  using (exists (select 1 from public.rtgs_admins a where a.user_id = auth.uid()))
  with check (exists (select 1 from public.rtgs_admins a where a.user_id = auth.uid()));

create policy "rtgs_docs delete" on public.rtgs_docs
  for delete to authenticated
  using (exists (select 1 from public.rtgs_admins a where a.user_id = auth.uid()));

create policy "rtgs_admins read" on public.rtgs_admins
  for select to authenticated
  using (user_id = auth.uid());

-- 4. Partial update helper (admin-only via security invoker + strict RLS above).
create or replace function public.rtgs_merge(p_col text, p_id text, p_patch jsonb)
returns void
language sql
security invoker
set search_path = public
as $$
  update public.rtgs_docs
     set data = data || p_patch,
         updated_at = now()
   where col = p_col and id = p_id;
$$;
revoke all on function public.rtgs_merge(text, text, jsonb) from public;
grant execute on function public.rtgs_merge(text, text, jsonb) to authenticated;

-- 5. Internal LMSR helpers.
create or replace function public._rtgs_lse(p_q double precision[], p_b double precision)
returns double precision
language plpgsql
immutable
as $$
declare
  v_max double precision;
  v_sum double precision := 0;
  v_x   double precision;
begin
  select max(x) into v_max from unnest(p_q) as x;
  foreach v_x in array p_q loop
    v_sum := v_sum + exp((v_x - v_max) / p_b);
  end loop;
  return v_max + p_b * ln(v_sum);
end;
$$;

create or replace function public._rtgs_prices(p_q double precision[], p_b double precision)
returns double precision[]
language plpgsql
immutable
as $$
declare
  v_max double precision;
  v_sum double precision := 0;
  v_e   double precision[] := '{}';
  v_p   double precision[] := '{}';
  v_x   double precision;
  v_v   double precision;
begin
  select max(x) into v_max from unnest(p_q) as x;
  foreach v_x in array p_q loop
    v_v := exp((v_x - v_max) / p_b);
    v_e := array_append(v_e, v_v);
    v_sum := v_sum + v_v;
  end loop;
  foreach v_v in array v_e loop
    v_p := array_append(v_p, v_v / v_sum);
  end loop;
  return v_p;
end;
$$;

-- 6. Atomic player onboarding (server-assigned $1,000 starting bankroll + unique handle).
create or replace function public.rtgs_register_player(p_handle text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid    text := auth.uid()::text;
  v_handle text := btrim(coalesce(p_handle, ''));
  v_now_ms bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_existing jsonb;
  v_doc    jsonb;
begin
  if v_uid is null then
    raise exception 'Sign in to pick a handle.';
  end if;
  if char_length(v_handle) < 2 or char_length(v_handle) > 24 then
    raise exception 'Handle must be between 2 and 24 characters.';
  end if;

  -- Serialize handle claims case-insensitively.
  perform pg_advisory_xact_lock(hashtext('rtgs_handle_' || lower(v_handle)));

  select data into v_existing
    from public.rtgs_docs
   where col = 'players' and id = v_uid
     for update;
  if v_existing is not null then
    return v_existing;
  end if;

  if exists (
    select 1 from public.rtgs_docs
     where col = 'players'
       and lower(coalesce(data->>'handle', '')) = lower(v_handle)
  ) then
    raise exception 'That handle is taken.';
  end if;

  v_doc := jsonb_build_object(
    'uid', v_uid,
    'handle', v_handle,
    'cash', 1000,
    'granted', 0,
    'joinedAt', v_now_ms
  );

  insert into public.rtgs_docs (col, id, data, updated_at)
  values ('players', v_uid, v_doc, now());

  return v_doc;
end;
$$;
revoke all on function public.rtgs_register_player(text) from public;
grant execute on function public.rtgs_register_player(text) to authenticated;

-- 7. Atomic LMSR trade execution (locks market -> player -> position in deterministic order).
create or replace function public.rtgs_trade(
  p_market_id   text,
  p_outcome_idx integer,
  p_side        text,
  p_amount      double precision
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_uid        text := auth.uid()::text;
  v_now_ms     bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_pos_id     text;
  v_m          jsonb;
  v_pl         jsonb;
  v_pos        jsonb;
  v_q          double precision[];
  v_q_after    double precision[];
  v_b          double precision;
  v_p          double precision[];
  v_new_p      double precision[];
  v_idx        integer := p_outcome_idx + 1; -- 1-based PG array index
  v_key        text := p_outcome_idx::text;
  v_amt        double precision;
  v_cash       double precision;
  v_shares     double precision;
  v_price      double precision;
  v_cash_delta double precision;
  v_trade_amt  double precision;
  v_pi         double precision;
  v_ratio      double precision;
  v_held       double precision;
  v_old_cost   double precision;
  v_new_shares double precision;
  v_new_cost   double precision;
  v_frac       double precision;
  v_lse_before double precision;
  v_lse_after  double precision;
  v_hist       jsonb;
  v_hist_len   integer;
  v_trade_id   text;
  v_trade      jsonb;
  v_new_cash   double precision;
begin
  if v_uid is null then
    raise exception 'Sign in to trade.';
  end if;
  if p_side not in ('buy', 'sell') then
    raise exception 'Invalid trade side.';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > 1e9 then
    raise exception 'Enter a valid amount.';
  end if;

  v_pos_id := v_uid || '__' || p_market_id;

  -- Deterministic row locking order: market -> player -> position.
  select data into v_m
    from public.rtgs_docs
   where col = 'markets' and id = p_market_id
     for update;
  if v_m is null then
    raise exception 'Market not found.';
  end if;
  if coalesce(v_m->>'status', '') <> 'open' then
    raise exception 'Market is not open for trading.';
  end if;
  if v_m->>'closesAt' is not null and (v_m->>'closesAt')::bigint < v_now_ms then
    raise exception 'Market is closed for trading.';
  end if;
  if p_outcome_idx < 0 or p_outcome_idx >= jsonb_array_length(v_m->'outcomes') then
    raise exception 'Invalid outcome.';
  end if;

  select data into v_pl
    from public.rtgs_docs
   where col = 'players' and id = v_uid
     for update;
  if v_pl is null then
    raise exception 'Pick a handle before trading.';
  end if;

  select data into v_pos
    from public.rtgs_docs
   where col = 'positions' and id = v_pos_id
     for update;
  if v_pos is null then
    v_pos := jsonb_build_object(
      'uid', v_uid,
      'marketId', p_market_id,
      'shares', '{}'::jsonb,
      'cost', '{}'::jsonb
    );
  end if;
  if v_pos->'shares' is null then
    v_pos := jsonb_set(v_pos, '{shares}', '{}'::jsonb, true);
  end if;
  if v_pos->'cost' is null then
    v_pos := jsonb_set(v_pos, '{cost}', '{}'::jsonb, true);
  end if;

  select array_agg(val::double precision order by ord)
    into v_q
    from jsonb_array_elements_text(v_m->'q') with ordinality as t(val, ord);
  v_b := (v_m->>'b')::double precision;
  v_p := public._rtgs_prices(v_q, v_b);
  v_cash := (v_pl->>'cash')::double precision;

  if p_side = 'buy' then
    v_amt := round(p_amount::numeric, 2)::double precision;
    if v_amt > v_cash and v_amt <= v_cash + 0.01 then
      v_amt := floor((v_cash + 1e-9) * 100.0) / 100.0;
    end if;
    if v_amt < 0.01 then
      raise exception 'Minimum bet is $0.01.';
    end if;
    if v_amt > v_cash + 1e-9 then
      raise exception 'Not enough cash. You have $%.', to_char(v_cash, 'FM999999990.00');
    end if;

    v_pi := greatest(v_p[v_idx], 1e-12);
    v_ratio := -((1.0 - v_pi) / v_pi) * (exp(-v_amt / v_b) - 1.0);
    v_shares := v_amt + v_b * ln(1.0 + v_ratio);
    if v_shares <= 0 then
      raise exception 'Could not price trade.';
    end if;

    v_price := v_amt / v_shares;
    v_q_after := v_q;
    v_q_after[v_idx] := v_q_after[v_idx] + v_shares;
    v_cash_delta := -v_amt;
    v_trade_amt := v_amt;

    v_new_shares := coalesce((v_pos->'shares'->>v_key)::double precision, 0) + v_shares;
    v_new_cost := coalesce((v_pos->'cost'->>v_key)::double precision, 0) + v_amt;
  else
    v_held := coalesce((v_pos->'shares'->>v_key)::double precision, 0);
    if v_held < 0.005 then
      raise exception 'You do not hold shares in this outcome.';
    end if;
    if p_amount >= v_held - 0.005 and p_amount <= v_held + 0.01 then
      v_shares := v_held;
    elsif p_amount > v_held + 1e-6 then
      raise exception 'You only hold % shares.', to_char(v_held, 'FM999999990.00');
    else
      v_shares := p_amount;
    end if;

    v_q_after := v_q;
    v_q_after[v_idx] := v_q_after[v_idx] - v_shares;
    v_lse_before := public._rtgs_lse(v_q, v_b);
    v_lse_after := public._rtgs_lse(v_q_after, v_b);
    v_trade_amt := greatest(0, round((-(v_lse_after - v_lse_before))::numeric, 2)::double precision);
    v_price := case when v_shares > 0 then v_trade_amt / v_shares else 0 end;
    v_cash_delta := v_trade_amt;

    v_frac := least(1.0, v_shares / v_held);
    v_old_cost := coalesce((v_pos->'cost'->>v_key)::double precision, 0);
    v_new_shares := v_held - v_shares;
    v_new_cost := v_old_cost * (1.0 - v_frac);
    if v_new_shares < 0.005 then
      v_new_shares := 0;
      v_new_cost := 0;
    end if;
  end if;

  v_new_p := public._rtgs_prices(v_q_after, v_b);

  -- Append price point and cap history at 300 entries.
  v_hist := coalesce(v_m->'history', '[]'::jsonb);
  v_hist_len := jsonb_array_length(v_hist);
  if v_hist_len >= 300 then
    select coalesce(jsonb_agg(elem order by ord), '[]'::jsonb)
      into v_hist
      from jsonb_array_elements(v_hist) with ordinality as h(elem, ord)
     where ord > v_hist_len - 299;
  end if;
  v_hist := v_hist || jsonb_build_array(jsonb_build_object('t', v_now_ms, 'p', to_jsonb(v_new_p)));

  v_m := v_m || jsonb_build_object(
    'q', to_jsonb(v_q_after),
    'history', v_hist,
    'volume', round((coalesce((v_m->>'volume')::double precision, 0) + abs(v_trade_amt))::numeric, 2)::double precision,
    'trades', coalesce((v_m->>'trades')::integer, 0) + 1
  );

  v_pos := jsonb_set(v_pos, array['shares', v_key], to_jsonb(v_new_shares), true);
  v_pos := jsonb_set(v_pos, array['cost', v_key], to_jsonb(v_new_cost), true);

  v_new_cash := greatest(0, round((v_cash + v_cash_delta)::numeric, 2)::double precision);
  v_pl := v_pl || jsonb_build_object('cash', v_new_cash);

  v_trade_id := substr(md5(random()::text || clock_timestamp()::text || v_uid), 1, 12);
  v_trade := jsonb_build_object(
    'id', v_trade_id,
    't', v_now_ms,
    'uid', v_uid,
    'handle', coalesce(v_pl->>'handle', ''),
    'marketId', p_market_id,
    'title', v_m->>'title',
    'outcome', v_m->'outcomes'->>p_outcome_idx,
    'outIdx', p_outcome_idx,
    'side', p_side,
    'shares', round(v_shares::numeric, 2)::double precision,
    'amount', abs(v_trade_amt),
    'price', round(v_price::numeric, 4)::double precision
  );

  update public.rtgs_docs set data = v_m, updated_at = now()
   where col = 'markets' and id = p_market_id;

  insert into public.rtgs_docs (col, id, data, updated_at)
  values ('positions', v_pos_id, v_pos, now())
  on conflict (col, id) do update set data = excluded.data, updated_at = now();

  update public.rtgs_docs set data = v_pl, updated_at = now()
   where col = 'players' and id = v_uid;

  insert into public.rtgs_docs (col, id, data, updated_at)
  values ('trades', v_trade_id, v_trade, now());

  return jsonb_build_object(
    'market', v_m,
    'position', v_pos,
    'player', v_pl,
    'trade', v_trade,
    'shares', v_shares,
    'amount', v_trade_amt,
    'price', v_price
  );
end;
$$;
revoke all on function public.rtgs_trade(text, integer, text, double precision) from public;
grant execute on function public.rtgs_trade(text, integer, text, double precision) to authenticated;

-- 8. Atomic commissioner RPCs (all enforce rtgs_admins membership).
create or replace function public.rtgs_resolve_market(p_market_id text, p_winner integer)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now_ms bigint := floor(extract(epoch from clock_timestamp()) * 1000)::bigint;
  v_m      jsonb;
  v_pos    record;
  v_win    double precision;
  v_pl     jsonb;
  v_paid   integer := 0;
begin
  if not exists (select 1 from public.rtgs_admins where user_id = auth.uid()) then
    raise exception 'Commissioner access required.';
  end if;

  select data into v_m
    from public.rtgs_docs
   where col = 'markets' and id = p_market_id
     for update;
  if v_m is null then
    raise exception 'Market not found.';
  end if;
  if coalesce(v_m->>'status', '') = 'resolved' then
    raise exception 'Market is already resolved.';
  end if;
  if p_winner < 0 or p_winner >= jsonb_array_length(v_m->'outcomes') then
    raise exception 'Invalid winning outcome.';
  end if;

  v_m := v_m || jsonb_build_object(
    'status', 'resolved',
    'winner', p_winner,
    'resolvedAt', v_now_ms
  );
  update public.rtgs_docs set data = v_m, updated_at = now()
   where col = 'markets' and id = p_market_id;

  -- Lock players in deterministic id order before updating positions.
  for v_pos in
    select id, data
      from public.rtgs_docs
     where col = 'positions'
       and data->>'marketId' = p_market_id
       and coalesce((data->>'settled')::boolean, false) = false
     order by data->>'uid'
       for update
  loop
    v_win := coalesce((v_pos.data->'shares'->>p_winner::text)::double precision, 0);
    if v_win >= 0.005 then
      select data into v_pl
        from public.rtgs_docs
       where col = 'players' and id = v_pos.data->>'uid'
         for update;
      if v_pl is not null then
        update public.rtgs_docs
           set data = v_pl || jsonb_build_object(
                 'cash', round(((v_pl->>'cash')::double precision + v_win)::numeric, 2)::double precision
               ),
               updated_at = now()
         where col = 'players' and id = v_pos.data->>'uid';
        v_paid := v_paid + 1;
      end if;
    end if;

    update public.rtgs_docs
       set data = v_pos.data || jsonb_build_object('settled', true),
           updated_at = now()
     where col = 'positions' and id = v_pos.id;
  end loop;

  return jsonb_build_object('market', v_m, 'winnersPaid', v_paid);
end;
$$;
revoke all on function public.rtgs_resolve_market(text, integer) from public;
grant execute on function public.rtgs_resolve_market(text, integer) to authenticated;

create or replace function public.rtgs_cancel_market(p_market_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_m        jsonb;
  v_pos      record;
  v_refund   double precision;
  v_pl       jsonb;
  v_refunded integer := 0;
begin
  if not exists (select 1 from public.rtgs_admins where user_id = auth.uid()) then
    raise exception 'Commissioner access required.';
  end if;

  select data into v_m
    from public.rtgs_docs
   where col = 'markets' and id = p_market_id
     for update;
  if v_m is null then
    raise exception 'Market not found.';
  end if;
  if coalesce(v_m->>'status', '') = 'resolved' then
    raise exception 'Resolved markets cannot be cancelled.';
  end if;

  for v_pos in
    select id, data
      from public.rtgs_docs
     where col = 'positions'
       and data->>'marketId' = p_market_id
     order by data->>'uid'
       for update
  loop
    if coalesce((v_pos.data->>'settled')::boolean, false) = false then
      select coalesce(sum(val::double precision), 0)
        into v_refund
        from jsonb_each_text(coalesce(v_pos.data->'cost', '{}'::jsonb)) as c(k, val);
      if v_refund > 0 then
        select data into v_pl
          from public.rtgs_docs
         where col = 'players' and id = v_pos.data->>'uid'
           for update;
        if v_pl is not null then
          update public.rtgs_docs
             set data = v_pl || jsonb_build_object(
                   'cash', round(((v_pl->>'cash')::double precision + v_refund)::numeric, 2)::double precision
                 ),
                 updated_at = now()
           where col = 'players' and id = v_pos.data->>'uid';
          v_refunded := v_refunded + 1;
        end if;
      end if;
    end if;

    delete from public.rtgs_docs where col = 'positions' and id = v_pos.id;
  end loop;

  delete from public.rtgs_docs where col = 'markets' and id = p_market_id;

  return jsonb_build_object('refunded', v_refunded);
end;
$$;
revoke all on function public.rtgs_cancel_market(text) from public;
grant execute on function public.rtgs_cancel_market(text) to authenticated;

create or replace function public.rtgs_grant_cash(p_player_id text, p_amount double precision)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pl jsonb;
begin
  if not exists (select 1 from public.rtgs_admins where user_id = auth.uid()) then
    raise exception 'Commissioner access required.';
  end if;
  if p_amount is null or p_amount <= 0 or p_amount > 100000 then
    raise exception 'Invalid grant amount.';
  end if;

  select data into v_pl
    from public.rtgs_docs
   where col = 'players' and id = p_player_id
     for update;
  if v_pl is null then
    raise exception 'Player not found.';
  end if;

  v_pl := v_pl || jsonb_build_object(
    'cash', round(((v_pl->>'cash')::double precision + p_amount)::numeric, 2)::double precision,
    'granted', round((coalesce((v_pl->>'granted')::double precision, 0) + p_amount)::numeric, 2)::double precision
  );

  update public.rtgs_docs set data = v_pl, updated_at = now()
   where col = 'players' and id = p_player_id;

  return v_pl;
end;
$$;
revoke all on function public.rtgs_grant_cash(text, double precision) from public;
grant execute on function public.rtgs_grant_cash(text, double precision) to authenticated;

create or replace function public.rtgs_reset_season(p_markets jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_elem jsonb;
begin
  if not exists (select 1 from public.rtgs_admins where user_id = auth.uid()) then
    raise exception 'Commissioner access required.';
  end if;

  delete from public.rtgs_docs where col in ('positions', 'trades', 'markets');

  update public.rtgs_docs
     set data = data || jsonb_build_object('cash', 1000, 'granted', 0),
         updated_at = now()
   where col = 'players';

  if p_markets is not null and jsonb_typeof(p_markets) = 'array' then
    for v_elem in select * from jsonb_array_elements(p_markets) loop
      insert into public.rtgs_docs (col, id, data, updated_at)
      values ('markets', v_elem->>'id', v_elem, now());
    end loop;
  end if;
end;
$$;
revoke all on function public.rtgs_reset_season(jsonb) from public;
grant execute on function public.rtgs_reset_season(jsonb) to authenticated;

-- 9. Live updates: every open browser sees trades as they land.
do $$
begin
  alter publication supabase_realtime add table public.rtgs_docs;
exception when duplicate_object then null;
end $$;

-- 10. Make yourself commissioner. Replace the email with the one you sign in with.
--     (The account must already exist: sign up in the app first, then run this line.)
insert into public.rtgs_admins (user_id)
select id from auth.users where lower(email) = lower('YOUR_EMAIL_HERE')
on conflict do nothing;

-- 10. Sign-up helper: pick a ScratchPath username that does not collide.
--     RTGS sign-ups share auth.users with ScratchPath, whose handle_new_user trigger
--     inserts into public.profiles(username UNIQUE). A colliding username makes the
--     whole sign-up fail with "Database error saving new user". The client calls this
--     before auth.signUp and passes the result as user metadata.
create or replace function public.rtgs_unique_username(p_handle text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_base text := regexp_replace(lower(coalesce(p_handle, '')), '[^a-z0-9_]', '', 'g');
  v_try  text;
  v_n    int := 1;
begin
  if char_length(v_base) < 2 then
    v_base := 'golfer';
  end if;
  v_base := left(v_base, 24);
  v_try := v_base;
  while exists (select 1 from public.profiles where lower(username) = v_try) loop
    v_n := v_n + 1;
    v_try := v_base || v_n::text;
    if v_n > 500 then
      v_try := v_base || '_' || substr(md5(random()::text), 1, 6);
      exit;
    end if;
  end loop;
  return v_try;
end;
$$;
revoke all on function public.rtgs_unique_username(text) from public;
grant execute on function public.rtgs_unique_username(text) to anon, authenticated;

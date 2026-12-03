-- Genius2Play integration, work packages 1, 2 and 4 (Dejan's go 2026-12-03):
-- one account, one XP ledger, Ask BETina. Used by the functions `g2p`
-- (server key) and `ask` (browser).
--
--   partner_xp_values    what an action on a partner site is worth. The one
--                        place to change a value or switch an event off.
--   partner_xp_events    the ledger: one row per rewarded action. XP lands on
--                        profiles.xp_points like every other XP in the app.
--   partner_accounts     which central accounts a partner site knows, with
--                        the id it had there before the merge
--   partner_deletions    central accounts that were deleted, so the partner
--                        can remove its own rows (feed: g2p /accounts/deleted)
--   ask_usage            daily counters for Ask BETina (visitors by hashed
--                        address, signed-in people by user id)
--
-- Everything is for the service role only.

-- ── XP values ────────────────────────────────────────────────────────────────

create table if not exists public.partner_xp_values (
  partner    text not null,
  event      text not null,
  xp         integer not null check (xp between 0 and 200),
  -- once: one time per person · daily: one time per person and day ·
  -- ref: one time per person and reference (the team followed, the lesson done)
  scope      text not null check (scope in ('once', 'daily', 'ref')),
  daily_cap  integer,               -- for scope ref: rewarded times per day
  active     boolean not null default true,
  note       text,
  primary key (partner, event)
);
alter table public.partner_xp_values enable row level security;

-- BETina's scale: a daily check-in is 5 XP, a correct prediction 10.
insert into public.partner_xp_values (partner, event, xp, scope, daily_cap, note) values
  ('g2p', 'email_verified',     10, 'once',  null, 'verified the email address'),
  ('g2p', 'phone_verified',     10, 'once',  null, 'verified the phone number'),
  ('g2p', 'telegram_linked',    20, 'once',  null, 'connected BETina on Telegram'),
  ('g2p', 'interests_finished', 20, 'once',  null, 'finished the sport and team setup'),
  ('g2p', 'bettor_activated',   50, 'once',  null, 'declared age and terms as a bettor (stays, Dejan 2026-11-26)'),
  ('g2p', 'daily_visit',         2, 'daily', null, 'first visit of the day; the app check-in is 5'),
  ('g2p', 'team_followed',       3, 'ref',   5,    'ref = team id'),
  ('g2p', 'player_followed',     3, 'ref',   5,    'ref = player id'),
  ('g2p', 'league_followed',     2, 'ref',   5,    'ref = league id'),
  ('g2p', 'sport_followed',      2, 'ref',   5,    'ref = sport id'),
  ('g2p', 'lesson_finished',     5, 'ref',   6,    'ref = lesson id'),
  ('g2p', 'community_post',      1, 'ref',   10,   'ref = post id'),
  ('g2p', 'community_vote',      1, 'ref',   10,   'ref = vote id')
on conflict (partner, event) do nothing;

-- ── XP ledger ────────────────────────────────────────────────────────────────

create table if not exists public.partner_xp_events (
  id          bigint generated always as identity primary key,
  partner     text not null,
  user_id     uuid not null references auth.users(id) on delete cascade,
  event       text not null,
  ref         text not null,
  xp          integer not null,
  created_at  timestamptz not null default now(),
  unique (partner, user_id, event, ref)
);
create index if not exists partner_xp_events_day on public.partner_xp_events (partner, user_id, created_at);
alter table public.partner_xp_events enable row level security;

-- Books one action. A repeat of the same person, event and reference is
-- answered, not counted. XP decides the cashback tier, so besides the cap per
-- event there is a ceiling on what follows, lessons and posts earn per day.
create or replace function public.partner_award_xp(p_partner text, p_user uuid, p_event text, p_ref text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  c_day_ceiling constant integer := 60;  -- XP per person and day from 'daily' and 'ref' events
  v        public.partner_xp_values%rowtype;
  v_ref    text;
  v_xp     integer;
  v_today  integer;
  v_count  integer;
  v_id     bigint;
begin
  select * into v from public.partner_xp_values where partner = p_partner and event = p_event and active;
  if not found then
    return jsonb_build_object('status', 'unknown_event');
  end if;

  select coalesce(xp_points, 0) into v_xp from public.profiles where id = p_user for update;
  if not found then
    return jsonb_build_object('status', 'unknown_user');
  end if;

  v_ref := case v.scope when 'once' then 'once' when 'daily' then current_date::text else nullif(btrim(coalesce(p_ref, '')), '') end;
  if v_ref is null then
    return jsonb_build_object('status', 'ref_required');
  end if;
  if exists (select 1 from public.partner_xp_events where partner = p_partner and user_id = p_user and event = p_event and ref = v_ref) then
    return jsonb_build_object('status', 'duplicate', 'awarded', 0, 'xp', v_xp);
  end if;

  if v.scope <> 'once' then
    select coalesce(sum(xp), 0), count(*) filter (where event = p_event) into v_today, v_count
      from public.partner_xp_events e
      join public.partner_xp_values x on x.partner = e.partner and x.event = e.event and x.scope <> 'once'
     where e.partner = p_partner and e.user_id = p_user and e.created_at >= current_date;
    if (v.daily_cap is not null and v_count >= v.daily_cap) or v_today + v.xp > c_day_ceiling then
      return jsonb_build_object('status', 'capped', 'awarded', 0, 'xp', v_xp);
    end if;
  end if;

  insert into public.partner_xp_events (partner, user_id, event, ref, xp)
  values (p_partner, p_user, p_event, v_ref, v.xp)
  on conflict (partner, user_id, event, ref) do nothing
  returning id into v_id;
  if v_id is null then
    return jsonb_build_object('status', 'duplicate', 'awarded', 0, 'xp', v_xp);
  end if;

  update public.profiles set xp_points = coalesce(xp_points, 0) + v.xp, updated_at = now()
   where id = p_user returning xp_points into v_xp;
  return jsonb_build_object('status', 'awarded', 'awarded', v.xp, 'xp', v_xp);
end;
$$;
revoke execute on function public.partner_award_xp(text, uuid, text, text) from public, anon, authenticated;
grant  execute on function public.partner_award_xp(text, uuid, text, text) to service_role;

-- ── Accounts ─────────────────────────────────────────────────────────────────

create table if not exists public.partner_accounts (
  partner      text not null,
  user_id      uuid not null references auth.users(id) on delete cascade,
  external_id  text,                    -- the id on the partner site before the merge
  imported     boolean not null default false,
  created_at   timestamptz not null default now(),
  primary key (partner, user_id)
);
alter table public.partner_accounts enable row level security;

create table if not exists public.partner_deletions (
  id           bigint generated always as identity primary key,
  partner      text not null,
  user_id      uuid not null,
  external_id  text,
  deleted_at   timestamptz not null default now()
);
create index if not exists partner_deletions_feed on public.partner_deletions (partner, id);
alter table public.partner_deletions enable row level security;

-- An account deleted anywhere (the app, Genius2Play, an admin) removes its
-- partner_accounts row through the cascade; that leaves the note for the partner.
create or replace function public.partner_account_deleted()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.partner_deletions (partner, user_id, external_id) values (OLD.partner, OLD.user_id, OLD.external_id);
  return OLD;
end;
$$;
drop trigger if exists partner_account_deleted on public.partner_accounts;
create trigger partner_account_deleted
  after delete on public.partner_accounts
  for each row execute function public.partner_account_deleted();

-- The central account with this verified email address, if there is one.
-- has_unverified: the address is taken by an account that never confirmed it.
create or replace function public.partner_find_user(p_email text)
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'user_id', (select id from auth.users where lower(email) = lower(btrim(p_email)) and email_confirmed_at is not null limit 1),
    'has_unverified', exists (select 1 from auth.users where lower(email) = lower(btrim(p_email)) and email_confirmed_at is null)
  );
$$;
revoke execute on function public.partner_find_user(text) from public, anon, authenticated;
grant  execute on function public.partner_find_user(text) to service_role;

-- ── Ask BETina: daily counters ───────────────────────────────────────────────

create table if not exists public.ask_usage (
  kind   text not null,                 -- 'visitor' | 'user' | 'all'
  key    text not null,                 -- hashed address, user id, or 'visitors'
  day    date not null default current_date,
  count  integer not null default 0,
  primary key (kind, key, day)
);
alter table public.ask_usage enable row level security;

-- Counts one answer if the limit allows it. Atomic: the conflict branch only
-- fires below the limit.
create or replace function public.ask_claim(p_kind text, p_key text, p_limit integer)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_count integer;
begin
  if p_limit <= 0 then
    return false;
  end if;
  insert into public.ask_usage as u (kind, key, day, count) values (p_kind, p_key, current_date, 1)
  on conflict (kind, key, day) do update set count = u.count + 1 where u.count < p_limit
  returning u.count into v_count;
  if v_count = 1 and random() < 0.02 then
    delete from public.ask_usage where day < current_date - 7;
  end if;
  return v_count is not null;
end;
$$;
revoke execute on function public.ask_claim(text, text, integer) from public, anon, authenticated;
grant  execute on function public.ask_claim(text, text, integer) to service_role;

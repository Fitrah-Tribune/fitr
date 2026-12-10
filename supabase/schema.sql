-- =====================================================================
--  FITRAH TRIBUNE — SUPABASE SCHEMA
-- =====================================================================
--  Run this once in the Supabase SQL editor (Dashboard → SQL Editor →
--  New query → paste → Run). It is safe to run again: every statement
--  replaces what it creates.
--
--  How it works
--  ------------
--  The site's engine stores everything as "collections" of JSON records
--  (articles, threads, cases, …). They all live in ONE table, `fitr_records`.
--
--  Nobody can read or write that table directly. Row Level Security is on
--  and there are no policies, so the anon and authenticated roles see
--  nothing. The only way in is through four functions:
--
--      fitr_list(coll)          every record in a collection the caller may see
--      fitr_get(coll, id)       one record, or null
--      fitr_save(coll, item)    insert or update; returns the saved record
--      fitr_remove(coll, id)    delete
--
--  Each function checks the caller's email (from their Supabase sign-in)
--  against the permission rules in CLAUDE.md. Those checks are the real
--  rules: the buttons on the site are only a convenience. If a rule in
--  CLAUDE.md changes, change it here too.
--
--  Emails never travel to someone who shouldn't see them. Each record's
--  email (a writer's, a Tribunee's, a note sender's) is kept in the
--  `owner` column, not inside the JSON, and is only added back to the
--  record for the people allowed to see it.
-- =====================================================================

create table if not exists public.fitr_records (
  coll        text        not null,
  id          text        not null,
  owner       text,                         -- lowercase email this record belongs to
  data        jsonb       not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  primary key (coll, id)
);
create index if not exists fitr_records_owner on public.fitr_records (coll, owner);
create index if not exists fitr_records_case on public.fitr_records ((data ->> 'caseId')) where coll = 'casemsgs';

alter table public.fitr_records enable row level security;
revoke all on public.fitr_records from anon, authenticated;

-- ── Who is calling ────────────────────────────────────────────────────

-- The signed-in user's email, lowercase; '' for guests.
create or replace function public.fitr_email() returns text
language sql stable as $$
  select lower(coalesce(auth.jwt() ->> 'email', ''))
$$;

create or replace function public.fitr_is_fiwa() returns boolean
language sql stable as $$
  select public.fitr_email() like '%@fiwa.sch.id'
$$;

-- A Tribunee: a FIWA account on the allowlist (supervisors aside).
create or replace function public.fitr_is_tribunee() returns boolean
language sql stable security definer set search_path = public as $$
  select public.fitr_is_fiwa() and exists (
    select 1 from public.fitr_records
    where coll = 'allowlist' and owner = public.fitr_email()
      and not coalesce((data ->> 'supervisor')::boolean, false))
$$;

-- A supervisor (Nov 2026): the Mudir, the CAE and the Tribune's
-- advisor. An allowlist entry with "supervisor": true and a "title" (their
-- named role, e.g. "Mudir"). They read everything the team reads (the
-- forum, the editors' inbox, the Newsroom chat, every change-log entry)
-- and can remove chat messages; they don't publish or run the site.
create or replace function public.fitr_is_supervisor() returns boolean
language sql stable security definer set search_path = public as $$
  select public.fitr_is_fiwa() and exists (
    select 1 from public.fitr_records
    where coll = 'allowlist' and owner = public.fitr_email()
      and coalesce((data ->> 'supervisor')::boolean, false))
$$;

-- The caller's named role: a supervisor's title, else "Admin" or "".
create or replace function public.fitr_title() returns text
language sql stable security definer set search_path = public as $$
  select coalesce((
    select case when coalesce((data ->> 'supervisor')::boolean, false) then coalesce(nullif(data ->> 'title', ''), 'Supervisor')
                when coalesce((data ->> 'admin')::boolean, false) then 'Admin' else '' end
    from public.fitr_records
    where coll = 'allowlist' and owner = public.fitr_email() and public.fitr_is_fiwa()
    limit 1), '')
$$;

-- The three checks a story passes before it goes live (Ammar, Dec 2026):
-- the Editors (admins, and anyone with "editor": true on the allowlist),
-- the CAE ("review": "cae") and the Advisor ("review": "advisor").
create or replace function public.fitr_can_review(stage text) returns boolean
language sql stable security definer set search_path = public as $$
  select public.fitr_is_fiwa() and exists (
    select 1 from public.fitr_records
    where coll = 'allowlist' and owner = public.fitr_email()
      and case stage
            when 'editors' then (coalesce((data ->> 'admin')::boolean, false)
                                 and not coalesce((data ->> 'supervisor')::boolean, false))
                                or coalesce((data ->> 'editor')::boolean, false)
            when 'cae'     then data ->> 'review' = 'cae'
            when 'advisor' then data ->> 'review' = 'advisor'
            else false
          end)
$$;

-- An admin: an allowlist entry with "admin": true (never a supervisor).
create or replace function public.fitr_is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select public.fitr_is_fiwa() and exists (
    select 1 from public.fitr_records
    where coll = 'allowlist' and owner = public.fitr_email()
      and coalesce((data ->> 'admin')::boolean, false)
      and not coalesce((data ->> 'supervisor')::boolean, false))
$$;

-- ── Helpers ───────────────────────────────────────────────────────────

-- Statuses that close a feedback note (NOTE_STATUSES in the engine).
create or replace function public.fitr_final_status(s text) returns boolean
language sql immutable as $$
  select coalesce(s, '') in ('corrected', 'checked', 'passed', 'answered')
$$;

-- Which field in each collection holds the record's email.
create or replace function public.fitr_email_field(coll text) returns text
language sql immutable as $$
  select case coll
    when 'articles'  then 'authorEmail'
    when 'threads'   then 'authorEmail'
    when 'casemsgs'  then 'authorEmail'
    when 'cases'     then 'submitterEmail'
    when 'drafts'    then 'email'
    when 'tribunees' then 'email'
    when 'allowlist' then 'email'
    when 'typing'    then 'email'
    when 'chat'      then 'authorEmail'
    when 'readers'   then 'email'
    when 'blocks'    then 'email'
    when 'reviews'   then 'writerEmail'
  end
$$;

create or replace function public.fitr_known(coll text) returns boolean
language sql immutable as $$
  select coll in ('articles', 'editions', 'corrections', 'featured', 'newsTabs', 'threads',
                  'tribunees', 'allowlist', 'cases', 'casemsgs', 'drafts', 'typing',
                  'chat', 'changes', 'readers', 'blocks', 'settings', 'reviews')
$$;

-- An article anyone may read: External News that an editor set to Public.
-- Internal News is always FIWA-only (Nov 2026).
create or replace function public.fitr_article_public(d jsonb) returns boolean
language sql immutable as $$
  select coalesce(d ->> 'section', '') = 'external' and coalesce(d ->> 'visibility', '') = 'public'
$$;

-- "All FIWA" stories (Ammar, Dec 2026): the site is for the ikhwan sector,
-- but an editor can share a Literature or External News story with all of
-- FIWA. The akhwat accounts (readers with sector 'akhwat') then read those
-- stories and nothing else, and only once an admin turns on allFiwa in
-- settings/site (it waits for the Mudir's and the Advisor's OK).
-- Internal News is never shared.
create or replace function public.fitr_article_allfiwa(d jsonb) returns boolean
language sql immutable as $$
  select coalesce(d ->> 'section', '') in ('external', 'literature') and coalesce(d ->> 'audience', '') = 'all'
$$;

-- ── Who may open the site, and when ─────────────────────────────────
-- The site's switches live in one record, settings/site:
--   gate:  'readers' (alpha, Dec 2026: only Tribunees, supervisors, admins
--          and the people on the admin-managed `readers` list get in) or
--          'open' (any account, under the usual rules).
--   hours: false (default) or true = the site opens only in FIWA's device
--          hours, Asia/Jakarta: 09:30–10:00, 12:30–14:10, 15:30–17:50,
--          20:00–21:00. Admins and supervisors are never shut out. Off
--          (Ammar, 7 Dec 2026): the school controls device times itself;
--          the switch stays in case it is wanted later.
--   phase: 'alpha' (default) or 'release': only changes what the closed
--          screen says to someone not on the list.
-- The readers list (Dec 2026) holds the ikhwan accounts that get in, and
-- the akhwat accounts (data.sector = 'akhwat'), who don't yet: they see
-- "Support for the other sector is still being built" (Ammar, 10 Dec).
-- With no record, the gate is 'readers' and the hours are off.
create or replace function public.fitr_settings() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce((select data from public.fitr_records where coll = 'settings' and id = 'site'), '{}'::jsonb)
$$;

-- The time in Jakarta. Rule tests set fitr.test_now to try other times.
create or replace function public.fitr_now_wib() returns timestamp
language sql stable as $$
  -- Only the database owner (the rule tests) can move the clock.
  select coalesce(case when session_user = 'postgres' then nullif(current_setting('fitr.test_now', true), '')::timestamp end,
                  now() at time zone 'Asia/Jakarta')
$$;

create or replace function public.fitr_open_now() returns boolean
language sql stable as $$
  select t >= '09:30' and t < '10:00' or t >= '12:30' and t < '14:10'
      or t >= '15:30' and t < '17:50' or t >= '20:00' and t < '21:00'
  from (select public.fitr_now_wib()::time as t) x
$$;

-- '' when the caller may use the site now; else why not: 'alpha' (not on
-- the list), 'sector' (on the akhwat list) or 'hours' (outside opening
-- hours).
create or replace function public.fitr_gate() returns text
language plpgsql stable security definer set search_path = public as $$
declare
  s  jsonb := public.fitr_settings();
  me text  := public.fitr_email();
begin
  if public.fitr_is_admin() or public.fitr_is_supervisor() then return ''; end if;
  if coalesce(s ->> 'gate', 'readers') = 'readers' and not public.fitr_is_tribunee() then
    if not public.fitr_is_fiwa() then return 'alpha'; end if;
    if exists (select 1 from public.fitr_records
               where coll = 'readers' and owner = me and data ->> 'sector' = 'akhwat') then
      return 'sector';
    end if;
    if not exists (select 1 from public.fitr_records where coll = 'readers' and owner = me) then
      return 'alpha';
    end if;
  end if;
  if coalesce((s ->> 'hours')::boolean, false) and not public.fitr_open_now() then return 'hours'; end if;
  return '';
end $$;

-- An akhwat account, while "All FIWA" stories are switched on: it may read
-- those stories (and their corrections, front-page picks and categories).
create or replace function public.fitr_sector_reader() returns boolean
language sql stable security definer set search_path = public as $$
  select public.fitr_gate() = 'sector' and coalesce((public.fitr_settings() ->> 'allFiwa')::boolean, false)
$$;

-- Feedback & Corrections spam (Ammar, Dec 2026): more than 3 notes (or
-- additions to notes) within a minute shuts the sender out of Feedback &
-- Corrections for a day. Returns when the block ends, or null.
create or replace function public.fitr_notes_blocked_until() returns timestamptz
language sql stable security definer set search_path = public as $$
  select (to_timestamp((data ->> 'until')::bigint / 1000.0))
  from public.fitr_records
  where coll = 'blocks' and owner = public.fitr_email()
    and (data ->> 'until')::bigint > (extract(epoch from now()) * 1000)::bigint
  limit 1
$$;

-- What the site shows before anything else: may this person come in now?
create or replace function public.fitr_access() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'gate', public.fitr_gate(),
    'signedIn', public.fitr_email() <> '',
    'hoursOn', coalesce((public.fitr_settings() ->> 'hours')::boolean, false),
    'phase', case when public.fitr_settings() ->> 'phase' = 'release' then 'release' else 'alpha' end,
    'allFiwa', public.fitr_sector_reader(),
    'now', to_char(public.fitr_now_wib(), 'YYYY-MM-DD"T"HH24:MI:SS'),
    'notesBlockedUntil', (extract(epoch from public.fitr_notes_blocked_until()) * 1000)::bigint)
$$;

-- Student Challenge: a typing record's checked best ({wpm, acc, raw}, or
-- null) and its score waiting for an admin's check (or null). A best over
-- 150 wpm that was never approved (saved before the check existed) counts
-- as waiting, not as a best.
-- Could a person have typed this? ks = {n: keys pressed, bad: keys not
-- from a real keyboard, span: ms from first to last key, cv: how uneven the
-- gaps between keys were (people are uneven; scripts are not), fast: gaps
-- under 15 ms}. raw wpm × 2.5 is how many characters 30 seconds needs.
create or replace function public.fitr_typing_keys_ok(ks jsonb, raw numeric) returns boolean
language plpgsql immutable as $$
declare n numeric; bad numeric; span numeric; cv numeric; fast numeric;
begin
  if ks is null or jsonb_typeof(ks) <> 'object' then return false; end if;
  begin
    n := (ks ->> 'n')::numeric; bad := (ks ->> 'bad')::numeric; span := (ks ->> 'span')::numeric;
    cv := (ks ->> 'cv')::numeric; fast := coalesce((ks ->> 'fast')::numeric, 0);
  exception when others then return false;
  end;
  if n is null or bad is null or span is null or cv is null then return false; end if;
  if bad > 0 then return false; end if;
  if raw > 0 and (span < 20000 or span > 40000) then return false; end if;
  if n < raw * 2.5 * 0.85 or n > raw * 2.5 * 1.8 + 40 then return false; end if;
  if n >= 30 and cv < 0.15 then return false; end if;
  if n > 0 and fast / n > 0.25 then return false; end if;
  return true;
end $$;

create or replace function public.fitr_typing_best(d jsonb) returns jsonb
language sql immutable as $$
  select case
    when d ->> 'wpm' is null then null
    when (d ->> 'wpm')::numeric > 150 and not coalesce((d ->> 'verified')::boolean, false) then null
    else jsonb_strip_nulls(jsonb_build_object('wpm', d -> 'wpm', 'acc', d -> 'acc', 'raw', d -> 'raw',
                                              'verified', d -> 'verified'))
  end
$$;

create or replace function public.fitr_typing_pending(d jsonb) returns jsonb
language sql immutable as $$
  select case
    when d ? 'pending' and (d ->> 'wpm' is null or (d -> 'pending' ->> 'wpm')::numeric
         > coalesce((public.fitr_typing_best(d) ->> 'wpm')::numeric, -1)) then d -> 'pending'
    when d ->> 'wpm' is not null and public.fitr_typing_best(d) is null
      then jsonb_build_object('wpm', d -> 'wpm', 'acc', d -> 'acc', 'raw', d -> 'raw')
    else null
  end
$$;

-- A stored row as the caller is allowed to see it: the JSON plus id and
-- timestamps (in milliseconds, like Date.now()), plus the email only for
-- those allowed. Returns null if the caller may not see the row at all.
create or replace function public.fitr_view(r public.fitr_records) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  me       text    := public.fitr_email();
  trib     boolean := public.fitr_is_tribunee();
  admin    boolean := public.fitr_is_admin();
  sup      boolean := public.fitr_is_supervisor();
  mine     boolean := r.owner is not null and r.owner = me;
  out      jsonb   := r.data;
  c        public.fitr_records;
  field    text    := public.fitr_email_field(r.coll);
begin
  -- An akhwat account sees only what is shared with all of FIWA.
  if public.fitr_gate() = 'sector' then
    if not public.fitr_sector_reader() then return null; end if;
    case r.coll
      when 'articles' then
        if not public.fitr_article_allfiwa(r.data) then return null; end if;
      when 'corrections', 'featured' then
        select * into c from public.fitr_records where coll = 'articles' and id = r.data ->> 'articleId';
        if not found or not public.fitr_article_allfiwa(c.data) then return null; end if;
      when 'newsTabs' then null;
      when 'settings' then if r.id is distinct from 'sections' then return null; end if;
      else return null;
    end case;
  end if;

  -- Who may see the row at all.
  case r.coll
    -- FIWA-only (Ammar, Nov 2026, after the Mudir's concern about the
    -- public seeing FIWA's internal matters). Guests and non-FIWA accounts
    -- see only External News stories an editor made Public, the corrections
    -- to those stories, the About page (tribunees) and the categories.
    when 'articles' then
      if not public.fitr_article_public(r.data) and not public.fitr_is_fiwa() then return null; end if;
    when 'threads', 'editions' then
      -- The forum feed (announcements too) and the printed editions.
      if not public.fitr_is_fiwa() then return null; end if;
    when 'corrections' then
      -- Public only when the story it fixes is public.
      if not public.fitr_is_fiwa() then
        select * into c from public.fitr_records where coll = 'articles' and id = r.data ->> 'articleId';
        if not found or not public.fitr_article_public(c.data) then return null; end if;
      end if;
    when 'featured' then
      -- Front-page picks: only the ones a guest can open.
      if not public.fitr_is_fiwa() then
        select * into c from public.fitr_records where coll = 'articles' and id = r.data ->> 'articleId';
        if not found or not public.fitr_article_public(c.data) then return null; end if;
      end if;
    when 'drafts' then
      if not mine then return null; end if;
    when 'typing' then
      -- The Student Challenge leaderboard is for FIWA accounts.
      if not public.fitr_is_fiwa() then return null; end if;
      -- Fast scores waiting for a check: only their owner and the admins
      -- see them; everyone else sees the checked best, or no row at all.
      out := jsonb_build_object('name', r.data -> 'name', 'seconds', r.data -> 'seconds')
             || coalesce(public.fitr_typing_best(r.data), '{}'::jsonb);
      if (mine or admin) and public.fitr_typing_pending(r.data) is not null then
        out := out || jsonb_build_object('pending', public.fitr_typing_pending(r.data));
      end if;
      if out ->> 'wpm' is null and not (out ? 'pending') then return null; end if;
      -- Tribunees take part but don't count towards the final ranking
      -- (Ammar, Nov 2026): the board shows them in grey. Worked out from the
      -- allowlist on every read, never stored or sent by the browser.
      out := out || jsonb_build_object('tribunee', exists (
        select 1 from public.fitr_records a
        where a.coll = 'allowlist' and a.owner = r.owner
          and not coalesce((a.data ->> 'supervisor')::boolean, false)));
    when 'allowlist' then
      if not (mine or admin) then return null; end if;
    when 'reviews' then
      -- Stories being checked: the team and the supervisors.
      if not (trib or sup) then return null; end if;
    when 'readers' then
      -- Who may open the site during alpha: admins only.
      if not admin then return null; end if;
    when 'blocks' then
      if not (mine or admin) then return null; end if;
    when 'settings' then
      null;
    when 'cases' then
      -- Supervisors read the editors' inbox like the team does.
      if not (mine or trib or sup) then return null; end if;
    when 'casemsgs' then
      select * into c from public.fitr_records where coll = 'cases' and id = r.data ->> 'caseId';
      if not found then return null; end if;
      if not ((c.owner is not null and c.owner = me) or trib or sup) then return null; end if;
      -- Editors' replies show as "Fitrah Tribune Editors" to the reader;
      -- only the team sees which admin wrote one.
      if r.data ->> 'side' = 'tribune' and not (trib or sup) then out := out - 'author'; end if;
    when 'chat' then
      -- The Newsroom chat: Tribunees and supervisors only. A removed
      -- message stays on record: supervisors and admins still see what it
      -- said; everyone else sees only that it was removed.
      if not (trib or sup) then return null; end if;
      if coalesce((r.data ->> 'removed')::boolean, false) and not (sup or admin) then
        out := out - 'body';
      end if;
    when 'changes' then
      -- The change log: each entry is for one audience, and each rank sees
      -- its own entries and the ones below it.
      case coalesce(r.data ->> 'audience', 'everyone')
        when 'everyone'  then null;
        when 'fiwa'      then if not public.fitr_is_fiwa() then return null; end if;
        when 'tribunees' then if not (trib or sup) then return null; end if;
        when 'staff'     then if not (admin or sup) then return null; end if;
        else return null;
      end case;
    else
      if not public.fitr_known(r.coll) then return null; end if;
  end case;

  -- Who may see the email.
  if field is not null and r.owner is not null and (
       mine
       or (admin and r.coll in ('articles', 'threads', 'tribunees', 'allowlist', 'drafts', 'typing', 'chat', 'readers', 'blocks', 'reviews'))
       or (admin and r.coll = 'casemsgs' and r.data ->> 'side' = 'tribune')
     ) then
    out := out || jsonb_build_object(field, r.owner);
  end if;

  return out || jsonb_build_object(
    'id', r.id,
    'createdAt', (extract(epoch from r.created_at) * 1000)::bigint,
    'updatedAt', (extract(epoch from r.updated_at) * 1000)::bigint);
end $$;

-- ── Read ──────────────────────────────────────────────────────────────

-- Nothing at all for someone the gate keeps out (alpha list, opening hours).
create or replace function public.fitr_list(coll text) returns setof jsonb
language sql stable security definer set search_path = public as $$
  select v from (
    select public.fitr_view(r) as v from public.fitr_records r
    where r.coll = fitr_list.coll and (public.fitr_gate() = ''
      or (public.fitr_sector_reader() and r.coll in ('articles', 'corrections', 'featured', 'newsTabs', 'settings')))
  ) s where v is not null
$$;

create or replace function public.fitr_get(coll text, id text) returns jsonb
language sql stable security definer set search_path = public as $$
  select public.fitr_view(r) from public.fitr_records r
  where r.coll = fitr_get.coll and r.id = fitr_get.id and (public.fitr_gate() = ''
    or (public.fitr_sector_reader() and r.coll in ('articles', 'corrections', 'featured', 'newsTabs', 'settings')))
$$;

-- ── Write ─────────────────────────────────────────────────────────────

create or replace function public.fitr_save(coll text, item jsonb) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare
  me     text    := public.fitr_email();
  trib   boolean := public.fitr_is_tribunee();
  admin  boolean := public.fitr_is_admin();
  sup    boolean := public.fitr_is_supervisor();
  field  text    := public.fitr_email_field(coll);
  rid    text    := nullif(item ->> 'id', '');
  old    public.fitr_records;
  exists_ boolean := false;
  owner_ text;
  data_  jsonb;
  c      public.fitr_records;
  frozen_keys text[] := array['bio', 'photo', 'showPhoto', 'photoAspect', 'photoFit'];
  wpm_   numeric;
  acc_   numeric;
  raw_   numeric;
  best_  jsonb;
  pend_  jsonb;
  stage_ text;
  next_  text;
  who_   text;
  aid_   text;
  f_     jsonb;
  now_   bigint := (extract(epoch from now()) * 1000)::bigint;
begin
  if not public.fitr_known(coll) then raise exception 'Unknown collection %', coll; end if;
  if me = '' then raise exception 'Please sign in first'; end if;
  if public.fitr_gate() in ('alpha', 'sector') then raise exception 'Fitrah Tribune isn''t open to this account yet'; end if;
  if public.fitr_gate() = 'hours' then raise exception 'Fitrah Tribune is closed right now'; end if;

  -- Typing scores: one record per person, named after their account.
  if coll = 'typing' then
    if not public.fitr_is_fiwa() then raise exception 'The Student Challenge is for FIWA accounts'; end if;
    if item ? 'review' then
      -- An admin approving or turning down someone's fast score.
      if not admin then raise exception 'Only admins can check scores'; end if;
      if rid is null then raise exception 'Which score?'; end if;
    else
      rid := 'typ-' || substr(md5(me), 1, 16);
    end if;
  end if;

  -- Notes and their messages always get an id made here, unless a sender
  -- is touching a note that already exists (a new one can't pick its id).
  if not admin and coll = 'casemsgs' then rid := null; end if;
  if not admin and coll = 'cases' and rid is not null
     and not exists (select 1 from public.fitr_records r where r.coll = 'cases' and r.id = rid) then
    rid := null;
  end if;

  if rid is not null then
    select * into old from public.fitr_records r where r.coll = fitr_save.coll and r.id = rid for update;
    exists_ := found;
  else
    rid := left(coll, 3) || '-' || (extract(epoch from clock_timestamp()) * 1000)::bigint
           || '-' || substr(md5(random()::text), 1, 5);
  end if;

  -- Feedback spam: a fourth note or addition within a minute blocks the
  -- sender from Feedback & Corrections for a day. Admins are exempt.
  -- "New" is decided after the id lookup (security review, Dec 2026: a
  -- made-up id used to skip this), and notes and additions both count.
  if not admin and (coll = 'cases' and not exists_ or coll = 'casemsgs' and item ->> 'side' = 'reader') then
    if public.fitr_notes_blocked_until() is not null then
      raise exception 'You sent too many notes too quickly. You can write to the editors again after %',
        to_char(public.fitr_notes_blocked_until() at time zone 'Asia/Jakarta', 'DD Mon, HH24:MI');
    end if;
    -- One at a time per sender, so notes fired all at once are counted too.
    perform pg_advisory_xact_lock(hashtext('notes:' || me));
    -- New notes are counted against notes, additions against additions
    -- (a note's first message is saved right after the note itself).
    if (select count(*) from public.fitr_records m
        where m.coll = fitr_save.coll and m.owner = me and m.created_at > now() - interval '1 minute'
          and (fitr_save.coll = 'cases' or m.data ->> 'side' = 'reader')) >= 3 then
      insert into public.fitr_records (coll, id, owner, data)
      values ('blocks', 'blk-' || substr(md5(me), 1, 16), me,
              jsonb_build_object('until', (extract(epoch from now() + interval '1 day') * 1000)::bigint,
                                 'reason', 'More than 3 notes in a minute'))
      on conflict on constraint fitr_records_pkey do update set data = excluded.data, updated_at = now();
      -- The block must outlive this refused save, so it is kept and the
      -- note is refused without an exception (which would undo the block).
      return jsonb_build_object('blocked', true);
    end if;
  end if;

  -- Security (Dec 2026): ids are written into the site's HTML, so only
  -- plain ids are accepted (no quotes or brackets that could break out
  -- into script).
  if rid !~ '^[A-Za-z0-9][A-Za-z0-9_.@-]{0,120}$' then raise exception 'That id can''t be used'; end if;

  -- What gets stored: the JSON without id/timestamps (they are columns)
  -- and without the email (it goes in `owner`).
  data_ := item - 'id' - 'createdAt' - 'updatedAt';
  if field is not null then data_ := data_ - field; end if;

  -- Size limits: stories and drafts can be long; nothing else needs to be.
  -- An edition number is a number (it is written into the editors' forms).
  if coalesce(data_ ->> 'edition', '') !~ '^([0-9]{1,4})?$' then raise exception 'The edition must be a number'; end if;
  if octet_length(data_::text) > (case when coll in ('articles', 'drafts', 'editions', 'reviews') then 300000 else 20000 end) then
    raise exception 'That is too long to save';
  end if;
  if coll in ('cases', 'casemsgs') and length(coalesce(data_ ->> 'body', '')) > 3000 then
    raise exception 'Keep notes under 3000 characters';
  end if;
  -- Picture links go into src="…" and url('…'): only plain links to our
  -- storage, site paths or inline images (safeUrl() in the engine).
  if exists (
    select 1 from jsonb_path_query(data_, 'strict $.**') v
    where jsonb_typeof(v) = 'object' and exists (
      select 1 from jsonb_each(v) kv
      where kv.key in ('photo', 'coverImage', 'image', 'img', 'src', 'thumb', 'frontPage', 'cover')
        and jsonb_typeof(kv.value) = 'string' and kv.value #>> '{}' <> ''
        and kv.value #>> '{}' !~ '^(https?://[A-Za-z0-9.-]+(:[0-9]+)?/[A-Za-z0-9/._%~+=&?#,-]*|/([A-Za-z0-9._%~+=&?#,-][A-Za-z0-9/._%~+=&?#,-]*)?|private:[A-Za-z0-9/._-]+|data:image/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+)$'))
  then
    raise exception 'That picture link can''t be used';
  end if;

  -- Whose record it is. For Tribunees and the allowlist, an admin sets
  -- the email; for everything else it is whoever first saved it.
  if coll in ('tribunees', 'allowlist', 'readers', 'blocks') then
    owner_ := nullif(lower(trim(coalesce(item ->> field, ''))), '');
    if exists_ and not admin then owner_ := old.owner; end if;
  elsif exists_ then
    owner_ := old.owner;
  else
    owner_ := me;
  end if;

  case coll
    when 'articles', 'featured', 'newsTabs' then
      if not trib then raise exception 'Only Tribunees can do that'; end if;
      -- Every story goes live through the three checks (Ammar, Dec 2026):
      -- a new one only by the Advisor's approval (in 'reviews' below).
      -- Editors still fix a published story directly (corrections); other
      -- Tribunees send their changes in to be checked.
      if coll = 'articles' and not exists_ then
        raise exception 'New stories go live after the Editors, the CAE and the Advisor check them. Send it in from the Writer''s desk.';
      end if;
      if coll = 'articles' and not public.fitr_can_review('editors') then
        raise exception 'Only Editors change a published story. Send your changes in to be checked.';
      end if;
      -- Internal News is always FIWA-only: no editor can make it public.
      if coll = 'articles' and coalesce(data_ ->> 'section', '') <> 'external' then
        data_ := data_ || '{"visibility": "fiwa"}'::jsonb;
      end if;
      -- Internal News is never shared with all of FIWA either.
      if coll = 'articles' and coalesce(data_ ->> 'section', '') not in ('external', 'literature') then
        data_ := data_ - 'audience';
      end if;

    when 'editions' then
      if not admin then raise exception 'Only admins can manage editions'; end if;

    when 'corrections' then
      -- Tribunees log one when they edit a story; only admins change the log.
      if not (admin or (trib and not exists_)) then raise exception 'Only admins can change the corrections log'; end if;

    when 'threads' then
      if exists_ then
        if not admin then raise exception 'Only admins can change posts'; end if;
      else
        if not trib then raise exception 'Only Tribunees can post to the forum'; end if;
        -- Posts are up to 2,000 characters of text (the HTML around it aside).
        if length(regexp_replace(regexp_replace(coalesce(data_ ->> 'body', ''), '<[^>]*>', '', 'g'), '&[a-z0-9#]+;', 'x', 'gi')) > 2000 then
          raise exception 'Posts are up to 2,000 characters';
        end if;
        if data_ ->> 'category' = 'announcement' and not admin then raise exception 'Only admins can post announcements'; end if;
        if coalesce((data_ ->> 'pinned')::boolean, false) and not admin then raise exception 'Only admins can pin posts'; end if;
      end if;
      -- The name on a post comes from the account, never the browser.
      data_ := data_ || jsonb_build_object('author', case when exists_ then old.data -> 'author' else to_jsonb(coalesce(
        (select t.data ->> 'name' from public.fitr_records t where t.coll = 'tribunees' and t.owner = me limit 1),
        nullif(auth.jwt() -> 'user_metadata' ->> 'full_name', ''),
        split_part(me, '@', 1))) end);

    when 'tribunees' then
      if not exists_ then
        if not admin then raise exception 'Only admins can add Tribunees'; end if;
      elsif not admin then
        -- A Tribunee edits only their own photo and bio.
        if not (trib and old.owner = me) then raise exception 'You can only edit your own profile'; end if;
        if (data_ - frozen_keys) is distinct from (old.data - frozen_keys) then
          raise exception 'Only admins can change names, roles, grades and credits';
        end if;
      end if;

    when 'allowlist' then
      if not admin then raise exception 'Only admins can change the allowlist'; end if;
      if owner_ is null then raise exception 'An allowlist entry needs an email'; end if;

    when 'settings' then
      if rid = 'sections' then
        -- Section names the Editors can change (Ammar, Dec 2026): only
        -- Literature's; Internal and External News stay fixed.
        if not public.fitr_can_review('editors') then raise exception 'Only Editors can rename a section'; end if;
        data_ := jsonb_build_object('literature', left(btrim(coalesce(data_ ->> 'literature', '')), 40));
        if data_ ->> 'literature' = '' then raise exception 'The section needs a name'; end if;
        if data_ ->> 'literature' ~ '[<>]' then raise exception 'That name can''t be used'; end if;
      else
        if not admin then raise exception 'Only admins can change who opens the site'; end if;
        if rid is distinct from 'site' then raise exception 'Unknown setting'; end if;
      end if;

    when 'readers', 'blocks' then
      if not admin then raise exception 'Only admins can change who opens the site'; end if;
      if coll = 'readers' then
        owner_ := nullif(lower(trim(coalesce(item ->> 'email', ''))), '');
        if owner_ is null or owner_ not like '%@fiwa.sch.id' then raise exception 'A reader needs a FIWA email'; end if;
      end if;

    when 'reviews' then
      -- A story on its way to the site (Ammar, Dec 2026): the writer sends
      -- it in, then the Editors, the CAE and the Advisor each approve it or
      -- send it back with a note. Whoever holds the story can fix it. The
      -- stage and the record of who did what are kept here, never sent by
      -- the browser; the Advisor's approval publishes it.
      who_ := coalesce(
        (select t.data ->> 'name' from public.fitr_records t where t.coll = 'tribunees' and t.owner = me limit 1),
        (select a.data ->> 'name' from public.fitr_records a where a.coll = 'allowlist' and a.owner = me limit 1),
        nullif(auth.jwt() -> 'user_metadata' ->> 'full_name', ''),
        split_part(me, '@', 1));
      if data_ ? 'fields' and jsonb_typeof(data_ -> 'fields') is distinct from 'object' then
        raise exception 'That story can''t be saved';
      end if;
      if coalesce(data_ #>> '{fields,edition}', '') !~ '^([0-9]{1,4})?$' then raise exception 'The edition must be a number'; end if;
      if not exists_ then
        if not trib then raise exception 'Only Tribunees send stories in'; end if;
        -- At most five stories in the checks per writer at once, so the
        -- Editors' list can't be flooded (security review, Dec 2026).
        if (select count(*) from public.fitr_records r where r.coll = 'reviews' and r.owner = me
            and coalesce(r.data ->> 'stage', '') <> 'published') >= 5 then
          raise exception 'You already have five stories in the checks. Wait for one to finish, or take one back.';
        end if;
        if coalesce(trim(data_ #>> '{fields,title}'), '') = '' then raise exception 'Title is required'; end if;
        aid_ := nullif(data_ ->> 'articleId', '');
        if aid_ is not null and not exists (select 1 from public.fitr_records r where r.coll = 'articles' and r.id = aid_) then
          raise exception 'That story is no longer on the site';
        end if;
        data_ := jsonb_build_object('fields', data_ -> 'fields', 'articleId', aid_, 'stage', 'editors',
          'writer', who_, 'log', jsonb_build_array(jsonb_build_object('act', 'sent', 'by', who_, 'at', now_)));
      else
        stage_ := old.data ->> 'stage';
        if stage_ = 'published' then raise exception 'This story is already on the site'; end if;
        f_ := coalesce(data_ -> 'fields', old.data -> 'fields');
        case coalesce(item ->> 'act', '')
          when 'edit' then
            -- Fixes by whoever holds the story now.
            if not ((stage_ = 'returned' and old.owner = me) or public.fitr_can_review(stage_)) then
              raise exception 'You can''t change this story now';
            end if;
            data_ := old.data || jsonb_build_object('fields', f_);
          when 'send' then
            -- The writer sends it in again after fixing what was asked.
            if not (stage_ = 'returned' and old.owner = me) then raise exception 'You can''t send this story in now'; end if;
            data_ := old.data || jsonb_build_object('fields', f_, 'stage', 'editors',
              'log', (old.data -> 'log') || jsonb_build_object('act', 'sent', 'by', who_, 'at', now_));
          when 'return', 'approve' then
            if not public.fitr_can_review(stage_) then raise exception 'This check isn''t yours'; end if;
            if item ->> 'act' = 'return' then
              if coalesce(trim(item ->> 'note'), '') = '' then raise exception 'Say what needs fixing'; end if;
              if length(item ->> 'note') > 2000 then raise exception 'Keep the note under 2000 characters'; end if;
              next_ := 'returned';
            else
              if stage_ = 'editors' and old.owner = me then raise exception 'Another Editor checks your own story'; end if;
              next_ := case stage_ when 'editors' then 'cae' when 'cae' then 'advisor' else 'published' end;
            end if;
            data_ := old.data || jsonb_build_object('fields', f_, 'stage', next_,
              'log', (old.data -> 'log') || jsonb_strip_nulls(jsonb_build_object(
                'act', case when next_ = 'returned' then 'returned' else 'approved' end,
                'stage', stage_, 'by', who_, 'title', nullif(public.fitr_title(), ''),
                'note', nullif(trim(coalesce(item ->> 'note', '')), ''), 'at', now_)));
            if next_ = 'published' then
              -- The Advisor's approval puts the story on the site.
              f_ := f_ - 'id' - 'createdAt' - 'updatedAt' - 'authorEmail';
              if coalesce(f_ ->> 'section', '') <> 'external' then f_ := f_ || '{"visibility": "fiwa"}'::jsonb; end if;
              if coalesce(f_ ->> 'section', '') not in ('external', 'literature') then f_ := f_ - 'audience'; end if;
              aid_ := nullif(old.data ->> 'articleId', '');
              if aid_ is not null and exists (select 1 from public.fitr_records r where r.coll = 'articles' and r.id = aid_) then
                update public.fitr_records r set data = f_, updated_at = now() where r.coll = 'articles' and r.id = aid_;
              else
                aid_ := 'art-' || now_ || '-' || substr(md5(random()::text), 1, 5);
                insert into public.fitr_records (coll, id, owner, data) values ('articles', aid_, old.owner, f_);
              end if;
              data_ := data_ || jsonb_build_object('articleId', aid_, 'publishedAt', now_);
            end if;
          else
            raise exception 'Approve, send back or fix?';
        end case;
      end if;

    when 'drafts' then
      if not trib then raise exception 'Only Tribunees have a Writer''s desk'; end if;
      if exists_ and old.owner is distinct from me then raise exception 'Not your draft'; end if;

    when 'cases' then
      if not exists_ then
        -- A new note always starts as Received.
        data_ := (data_ - 'closedAt' - 'closedBy') || '{"status": "received"}'::jsonb;
        -- The reference (FTR-7KQ2) is made here, never by the browser.
        data_ := data_ || jsonb_build_object('ref', 'FTR-' || (
          select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '')
          from generate_series(1, 4)));
      elsif admin then
        -- A closed note is frozen; the only change allowed is reopening it.
        if public.fitr_final_status(old.data ->> 'status') and public.fitr_final_status(data_ ->> 'status') then
          raise exception 'This note is closed. Reopen it first.';
        end if;
        -- Admins act on the note; they don't rewrite who sent it.
        data_ := data_ || jsonb_build_object('submitterName', old.data -> 'submitterName');
      else
        -- The sender only "touches" their open note when adding to it.
        if old.owner is distinct from me then raise exception 'This is not your note'; end if;
        if public.fitr_final_status(old.data ->> 'status') then raise exception 'This note is closed'; end if;
        data_ := old.data;
      end if;
      -- No anonymous notes (Ammar, Nov 2026: they invite spam). The editors
      -- always see who wrote in; the name comes from the account, never the
      -- browser. It is still never published.
      if not exists_ then
        data_ := (data_ - 'showName') || jsonb_build_object('submitterName', coalesce(
          (select t.data ->> 'name' from public.fitr_records t where t.coll = 'tribunees' and t.owner = me limit 1),
          (select a.data ->> 'name' from public.fitr_records a where a.coll = 'allowlist' and a.owner = me limit 1),
          nullif(auth.jwt() -> 'user_metadata' ->> 'full_name', ''),
          split_part(me, '@', 1)));
      end if;

    when 'casemsgs' then
      if exists_ then raise exception 'Messages can''t be edited'; end if;
      select * into c from public.fitr_records r where r.coll = 'cases' and r.id = data_ ->> 'caseId';
      if not found then raise exception 'Note not found'; end if;
      if public.fitr_final_status(c.data ->> 'status') then raise exception 'This note is closed'; end if;
      if data_ ->> 'side' = 'tribune' then
        if not admin then raise exception 'Only admins can reply to notes'; end if;
      elsif data_ ->> 'side' = 'reader' then
        if c.owner is distinct from me then raise exception 'This is not your note'; end if;
        data_ := data_ || jsonb_build_object('author', c.data ->> 'submitterName');
      else
        raise exception 'Unknown message side';
      end if;

    when 'chat' then
      if not exists_ then
        -- Tribunees and supervisors write; the name and role come from the
        -- account, never the browser. Messages can't be edited.
        if not (trib or sup) then raise exception 'The Newsroom chat is for Tribunees'; end if;
        if length(trim(coalesce(data_ ->> 'body', ''))) = 0 then raise exception 'Write a message first'; end if;
        if length(data_ ->> 'body') > 1000 then raise exception 'Keep messages under 1000 characters'; end if;
        data_ := jsonb_build_object(
          'body', data_ ->> 'body',
          'author', coalesce(
            (select t.data ->> 'name' from public.fitr_records t where t.coll = 'tribunees' and t.owner = me limit 1),
            (select a.data ->> 'name' from public.fitr_records a where a.coll = 'allowlist' and a.owner = me limit 1),
            nullif(auth.jwt() -> 'user_metadata' ->> 'full_name', ''),
            split_part(me, '@', 1)),
          'title', public.fitr_title(),
          'supervisor', sup);
      else
        -- The only change is removing a message: supervisors and admins
        -- remove any, a Tribunee only their own. It stays on record.
        if not coalesce((data_ ->> 'removed')::boolean, false) then raise exception 'Messages can''t be edited'; end if;
        if not (sup or admin or (trib and old.owner = me)) then raise exception 'You can only remove your own messages'; end if;
        if coalesce((old.data ->> 'removed')::boolean, false) then return public.fitr_get(coll, rid); end if;
        data_ := old.data || jsonb_build_object(
          'removed', true,
          'removedAt', (extract(epoch from now()) * 1000)::bigint,
          'removedBy', coalesce(
            (select t.data ->> 'name' from public.fitr_records t where t.coll = 'tribunees' and t.owner = me limit 1),
            (select a.data ->> 'name' from public.fitr_records a where a.coll = 'allowlist' and a.owner = me limit 1),
            split_part(me, '@', 1)),
          'removedTitle', public.fitr_title());
      end if;

    when 'changes' then
      if not admin then raise exception 'Only admins can write the change log'; end if;
      if coalesce(data_ ->> 'audience', 'everyone') not in ('everyone', 'fiwa', 'tribunees', 'staff') then
        raise exception 'Unknown audience';
      end if;

    when 'typing' then
      -- Only plausible 30-second results, and only a person's best is kept.
      -- Anything over 150 wpm waits for an admin's check (Ammar, Dec 2026,
      -- after fake 250s on the alpha board): the browser reports the score,
      -- so a fast one could be typed into the console. It is kept as
      -- `pending` and shown only to its owner and the admins; the board
      -- keeps the person's last checked best. See fitr_typing_best().
      best_ := case when exists_ then public.fitr_typing_best(old.data) end;
      pend_ := case when exists_ then public.fitr_typing_pending(old.data) end;

      if item ? 'review' then
        if not exists_ then raise exception 'That score is no longer there'; end if;
        if pend_ is null then raise exception 'There is no score to check'; end if;
        owner_ := old.owner;
        if item ->> 'review' = 'approve'
           and (best_ is null or (pend_ ->> 'wpm')::numeric > (best_ ->> 'wpm')::numeric) then
          best_ := (pend_ - 'at') || jsonb_build_object('verified', true);
        elsif item ->> 'review' not in ('approve', 'reject') then
          raise exception 'Approve or reject?';
        end if;
        data_ := jsonb_build_object('name', old.data -> 'name', 'seconds', 30) || coalesce(best_, '{}'::jsonb);
      else
        begin
          wpm_ := round((data_ ->> 'wpm')::numeric);
          acc_ := round((data_ ->> 'acc')::numeric, 1);
          raw_ := round((data_ ->> 'raw')::numeric);
        exception when others then raise exception 'That score could not be saved';
        end;
        if wpm_ is null or acc_ is null or raw_ is null
           or wpm_ < 0 or wpm_ > 250 or acc_ < 0 or acc_ > 100 or raw_ < wpm_ or raw_ > 300 then
          raise exception 'That score could not be saved';
        end if;
        -- One result per test: a 30-second test can't end twice in 25 seconds.
        if exists_ and coalesce((old.data ->> 'lastAt')::bigint, 0) > (extract(epoch from now()) * 1000)::bigint - 25000 then
          raise exception 'That score could not be saved';
        end if;
        -- The keys behind the result (Dec 2026, after fake scores). The
        -- test counts every key pressed (fitr-skin.js) and the database
        -- checks they could have typed this score, by a person's hands.
        if not public.fitr_typing_keys_ok(item -> 'ks', raw_) then
          raise exception 'That score could not be saved';
        end if;
        -- Not a new best (counting a fast score already waiting): nothing changes.
        if (wpm_ <= 150 and coalesce((best_ ->> 'wpm')::numeric, -1) >= wpm_)
           or (wpm_ > 150 and greatest(coalesce((best_ ->> 'wpm')::numeric, -1),
                                       coalesce((pend_ ->> 'wpm')::numeric, -1)) >= wpm_) then
          update public.fitr_records r set data = r.data || jsonb_build_object('lastAt', (extract(epoch from now()) * 1000)::bigint)
          where r.coll = fitr_save.coll and r.id = rid;
          return public.fitr_get(coll, rid);
        end if;
        owner_ := me;
        if wpm_ > 150 then
          pend_ := jsonb_build_object('wpm', wpm_, 'acc', acc_, 'raw', raw_,
                                      'at', (extract(epoch from now()) * 1000)::bigint);
        else
          best_ := jsonb_build_object('wpm', wpm_, 'acc', acc_, 'raw', raw_);
        end if;
        data_ := jsonb_build_object(
          'seconds', 30,
          -- The name comes from the roster or the Google account, never the browser.
          'name', coalesce(
            (select t.data ->> 'name' from public.fitr_records t where t.coll = 'tribunees' and t.owner = me limit 1),
            nullif(auth.jwt() -> 'user_metadata' ->> 'full_name', ''),
            nullif(auth.jwt() -> 'user_metadata' ->> 'name', ''),
            split_part(me, '@', 1)))
          || coalesce(best_, '{}'::jsonb)
          || case when pend_ is not null then jsonb_build_object('pending', pend_) else '{}'::jsonb end
          || jsonb_build_object('lastAt', (extract(epoch from now()) * 1000)::bigint);
      end if;
  end case;

  if exists_ then
    update public.fitr_records r set owner = owner_, data = data_, updated_at = now()
    where r.coll = fitr_save.coll and r.id = rid;
  else
    insert into public.fitr_records (coll, id, owner, data) values (coll, rid, owner_, data_);
  end if;

  return public.fitr_get(coll, rid);
end $$;

create or replace function public.fitr_remove(coll text, id text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare
  me     text    := public.fitr_email();
  trib   boolean := public.fitr_is_tribunee();
  admin  boolean := public.fitr_is_admin();
  old    public.fitr_records;
begin
  if public.fitr_gate() <> '' then raise exception 'Fitrah Tribune is closed right now'; end if;
  select * into old from public.fitr_records r where r.coll = fitr_remove.coll and r.id = fitr_remove.id;
  if not found then return; end if;

  case coll
    when 'articles' then
      -- Taking a story off the site is an Editor's call, like changing it
      -- (security review, Dec 2026).
      if not public.fitr_can_review('editors') then raise exception 'Only Editors can take a story off the site'; end if;
    when 'featured', 'newsTabs' then
      if not trib then raise exception 'Only Tribunees can do that'; end if;
    when 'editions', 'corrections', 'tribunees', 'allowlist', 'changes' then
      if not admin then raise exception 'Only admins can do that'; end if;
    when 'threads' then
      -- Admins delete anything; a Tribunee deletes only their own posts.
      if not (admin or (trib and old.owner = me)) then raise exception 'You can only delete your own posts'; end if;
    when 'drafts' then
      if old.owner is distinct from me then raise exception 'Not your draft'; end if;
    when 'reviews' then
      -- The writer takes back a story that isn't live yet; admins tidy up.
      if not (admin or (old.owner = me and old.data ->> 'stage' <> 'published')) then
        raise exception 'Only the writer can take this story back';
      end if;
    when 'typing' then
      if not admin then raise exception 'Only admins can remove scores'; end if;
    when 'readers', 'blocks' then
      -- Taking someone off the alpha list, or lifting a notes block.
      if not admin then raise exception 'Only admins can do that'; end if;
    else
      -- Feedback notes, their messages and chat messages are never deleted.
      raise exception 'That can''t be deleted';
  end case;

  delete from public.fitr_records r where r.coll = fitr_remove.coll and r.id = fitr_remove.id;
end $$;

-- Only the four doors (and the two role checks) are callable from the site.
revoke all on function public.fitr_view(public.fitr_records) from public, anon, authenticated;
grant execute on function public.fitr_list(text), public.fitr_get(text, text),
  public.fitr_save(text, jsonb), public.fitr_remove(text, text),
  public.fitr_is_tribunee(), public.fitr_is_admin(), public.fitr_is_supervisor(),
  public.fitr_access()
  to anon, authenticated;

-- =====================================================================
--  STORAGE — photos and PDFs
-- =====================================================================
--  Images pasted into articles, forum posts and profiles are uploaded to
--  the "media" bucket, videos to "video"; the record keeps only the link,
--  /m/<bucket>/<file>. Both buckets are private (Dec 2026): the site's
--  /m/ function (fitr/functions/m) fetches a file as the person viewing
--  it, and fitr_media_readable() below decides. Only Tribunees and
--  supervisors upload.
-- =====================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('media', 'media', false, 15728640,
        array['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

--  Videos in stories (Dec 2026) have a bucket of their own, so the type
--  the storage server enforces and the daily video limit agree (security
--  review: a video renamed .png used to count as a picture).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('video', 'video', false, 52428800, array['video/mp4', 'video/webm', 'video/quicktime'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

--  The printed editions (PDFs and front pages) are in the private
--  "editions" bucket (Nov 2026): only FIWA accounts can read them, through
--  short-lived links; only admins upload or replace them. Records keep
--  "private:<file name>".
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('editions', 'editions', false, 52428800, array['application/pdf', 'image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "fitr editions: FIWA reads" on storage.objects;
create policy "fitr editions: FIWA reads" on storage.objects
  for select to authenticated
  using (bucket_id = 'editions' and public.fitr_is_fiwa() and public.fitr_gate() = '');
drop policy if exists "fitr editions: admins upload" on storage.objects;
create policy "fitr editions: admins upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'editions' and public.fitr_is_admin());
drop policy if exists "fitr editions: admins replace" on storage.objects;
create policy "fitr editions: admins replace" on storage.objects
  for update to authenticated
  using (bucket_id = 'editions' and public.fitr_is_admin());
drop policy if exists "fitr editions: admins remove" on storage.objects;
create policy "fitr editions: admins remove" on storage.objects
  for delete to authenticated
  using (bucket_id = 'editions' and public.fitr_is_admin());

-- Uploads per person per day (security review, Dec 2026: both buckets are
-- public, and videos are big): 60 pictures or PDFs, and 5 videos.
drop function if exists public.fitr_upload_ok(text) cascade;
create or replace function public.fitr_upload_ok(bucket text) returns boolean
language sql stable security definer set search_path = public, storage as $$
  select auth.uid() is not null
    and (public.fitr_is_tribunee() or public.fitr_is_supervisor()) and public.fitr_gate() = ''
    and (select count(*) from storage.objects o
         where o.owner = auth.uid() and o.bucket_id = fitr_upload_ok.bucket
           and o.created_at > now() - interval '1 day') < case fitr_upload_ok.bucket when 'video' then 5 else 60 end
$$;
grant execute on function public.fitr_upload_ok(text) to authenticated;

drop policy if exists "fitr media: Tribunees upload" on storage.objects;
create policy "fitr media: Tribunees upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'media' and public.fitr_upload_ok('media'));
drop policy if exists "fitr video: Tribunees upload" on storage.objects;
create policy "fitr video: Tribunees upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'video' and public.fitr_upload_ok('video'));
-- Admins can really take a photo down (consent requests, the images ruling).
drop policy if exists "fitr media: admins remove" on storage.objects;
create policy "fitr media: admins remove" on storage.objects
  for delete to authenticated
  using (bucket_id in ('media', 'video') and public.fitr_is_admin());
-- Supabase needs to read an object before deleting it, so admins can.
drop policy if exists "fitr media: admins read" on storage.objects;
create policy "fitr media: admins read" on storage.objects
  for select to authenticated
  using (bucket_id in ('media', 'video') and public.fitr_is_admin());

-- Who may open a picture or video (Dec 2026, when the buckets went
-- private): anyone the site is open to, if it is FIWA's (a FIWA account)
-- or shown to everyone: in a public External News story, or a Tribunee's
-- photo on the About page. Everything else (Internal News, the forum,
-- FIWA-only stories) needs a FIWA account.
create or replace function public.fitr_media_readable(bucket text, name text) returns boolean
language sql stable security definer set search_path = public as $$
  select (public.fitr_gate() = '' and (
    public.fitr_is_fiwa()
    or exists (
      select 1 from public.fitr_records r
      where ((r.coll = 'articles' and public.fitr_article_public(r.data)) or r.coll = 'tribunees')
        and strpos(r.data::text, '/m/' || bucket || '/' || name) > 0)))
    -- An akhwat account: only the pictures in stories shared with all of FIWA.
    or (public.fitr_sector_reader() and exists (
      select 1 from public.fitr_records r
      where r.coll = 'articles' and public.fitr_article_allfiwa(r.data)
        and strpos(r.data::text, '/m/' || bucket || '/' || name) > 0))
$$;
grant execute on function public.fitr_media_readable(text, text) to anon, authenticated;
drop policy if exists "fitr media: readers" on storage.objects;
create policy "fitr media: readers" on storage.objects
  for select to anon, authenticated
  using (bucket_id in ('media', 'video') and public.fitr_media_readable(bucket_id, name));

-- =====================================================================
--  ONE-OFF DATA FIX (Nov 2026, FIWA-only): safe to re-run.
--  Internal News stories become FIWA-only, and the five editions point at
--  their files in the private "editions" bucket (upload edition-1.pdf …
--  edition-5.jpg there first; see README).
-- =====================================================================
update public.fitr_records set data = data || '{"visibility": "fiwa"}'::jsonb
where coll = 'articles' and coalesce(data ->> 'section', '') <> 'external'
  and coalesce(data ->> 'visibility', '') <> 'fiwa';

update public.fitr_records
set data = data
  || case when data ->> 'pdf' ~ '^/editions/edition-[0-9]+[.]pdf$'
          then jsonb_build_object('pdf', 'private:' || substring(data ->> 'pdf' from '^/editions/(.*)$')) else '{}'::jsonb end
  || case when data ->> 'cover' ~ '^/editions/edition-[0-9]+[.]jpg$'
          then jsonb_build_object('cover', 'private:' || substring(data ->> 'cover' from '^/editions/(.*)$')) else '{}'::jsonb end
where coll = 'editions';

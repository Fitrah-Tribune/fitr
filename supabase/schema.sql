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
  end
$$;

create or replace function public.fitr_known(coll text) returns boolean
language sql immutable as $$
  select coll in ('articles', 'editions', 'corrections', 'featured', 'newsTabs', 'threads',
                  'tribunees', 'allowlist', 'cases', 'casemsgs', 'drafts', 'typing',
                  'chat', 'changes')
$$;

-- An article anyone may read: External News that an editor set to Public.
-- Internal News is always FIWA-only (Nov 2026).
create or replace function public.fitr_article_public(d jsonb) returns boolean
language sql immutable as $$
  select coalesce(d ->> 'section', '') = 'external' and coalesce(d ->> 'visibility', '') = 'public'
$$;

-- Student Challenge: a typing record's checked best ({wpm, acc, raw}, or
-- null) and its score waiting for an admin's check (or null). A best over
-- 150 wpm that was never approved (saved before the check existed) counts
-- as waiting, not as a best.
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
       or (admin and r.coll in ('articles', 'threads', 'tribunees', 'allowlist', 'drafts', 'typing', 'chat'))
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

create or replace function public.fitr_list(coll text) returns setof jsonb
language sql stable security definer set search_path = public as $$
  select v from (
    select public.fitr_view(r) as v from public.fitr_records r where r.coll = fitr_list.coll
  ) s where v is not null
$$;

create or replace function public.fitr_get(coll text, id text) returns jsonb
language sql stable security definer set search_path = public as $$
  select public.fitr_view(r) from public.fitr_records r
  where r.coll = fitr_get.coll and r.id = fitr_get.id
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
begin
  if not public.fitr_known(coll) then raise exception 'Unknown collection %', coll; end if;
  if me = '' then raise exception 'Please sign in first'; end if;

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

  if rid is not null then
    select * into old from public.fitr_records r where r.coll = fitr_save.coll and r.id = rid for update;
    exists_ := found;
  else
    rid := left(coll, 3) || '-' || (extract(epoch from clock_timestamp()) * 1000)::bigint
           || '-' || substr(md5(random()::text), 1, 5);
  end if;

  -- What gets stored: the JSON without id/timestamps (they are columns)
  -- and without the email (it goes in `owner`).
  data_ := item - 'id' - 'createdAt' - 'updatedAt';
  if field is not null then data_ := data_ - field; end if;

  -- Whose record it is. For Tribunees and the allowlist, an admin sets
  -- the email; for everything else it is whoever first saved it.
  if coll in ('tribunees', 'allowlist') then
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
      -- Internal News is always FIWA-only: no editor can make it public.
      if coll = 'articles' and coalesce(data_ ->> 'section', '') <> 'external' then
        data_ := data_ || '{"visibility": "fiwa"}'::jsonb;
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
        if data_ ->> 'category' = 'announcement' and not admin then raise exception 'Only admins can post announcements'; end if;
        if coalesce((data_ ->> 'pinned')::boolean, false) and not admin then raise exception 'Only admins can pin posts'; end if;
      end if;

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

    when 'drafts' then
      if not trib then raise exception 'Only Tribunees have a Writer''s desk'; end if;
      if exists_ and old.owner is distinct from me then raise exception 'Not your draft'; end if;

    when 'cases' then
      if not exists_ then
        -- A new note always starts as Received.
        data_ := (data_ - 'closedAt' - 'closedBy') || '{"status": "received"}'::jsonb;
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
        -- Not a new best (counting a fast score already waiting): nothing changes.
        if (wpm_ <= 150 and coalesce((best_ ->> 'wpm')::numeric, -1) >= wpm_)
           or (wpm_ > 150 and greatest(coalesce((best_ ->> 'wpm')::numeric, -1),
                                       coalesce((pend_ ->> 'wpm')::numeric, -1)) >= wpm_) then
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
          || case when pend_ is not null then jsonb_build_object('pending', pend_) else '{}'::jsonb end;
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
  select * into old from public.fitr_records r where r.coll = fitr_remove.coll and r.id = fitr_remove.id;
  if not found then return; end if;

  case coll
    when 'articles', 'featured', 'newsTabs' then
      if not trib then raise exception 'Only Tribunees can do that'; end if;
    when 'editions', 'corrections', 'tribunees', 'allowlist', 'changes' then
      if not admin then raise exception 'Only admins can do that'; end if;
    when 'threads' then
      -- Admins delete anything; a Tribunee deletes only their own posts.
      if not (admin or (trib and old.owner = me)) then raise exception 'You can only delete your own posts'; end if;
    when 'drafts' then
      if old.owner is distinct from me then raise exception 'Not your draft'; end if;
    when 'typing' then
      if not admin then raise exception 'Only admins can remove scores'; end if;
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
  public.fitr_is_tribunee(), public.fitr_is_admin(), public.fitr_is_supervisor()
  to anon, authenticated;

-- =====================================================================
--  STORAGE — photos and PDFs
-- =====================================================================
--  Images pasted into articles, forum posts and profiles are uploaded to
--  the public "media" bucket; the record keeps only the link. Anyone can
--  view them; only Tribunees can upload.
-- =====================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('media', 'media', true, 15728640,
        array['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'])
on conflict (id) do update set public = true, file_size_limit = excluded.file_size_limit,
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
  using (bucket_id = 'editions' and public.fitr_is_fiwa());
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

drop policy if exists "fitr media: Tribunees upload" on storage.objects;
create policy "fitr media: Tribunees upload" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'media' and public.fitr_is_tribunee());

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

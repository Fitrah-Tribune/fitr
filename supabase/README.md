# Supabase setup

The site runs on Supabase once two environment variables are set. Without
them it falls back to the in-browser demo, where any password works.

| File | What it is |
|---|---|
| `schema.sql` | The table, the permission rules, the photo bucket and the private editions bucket. |
| `seed-content.sql` | What the site shows today: 5 editions, the news categories, the Edition 5 articles, the front-page picks and the Tribunee roster. No emails. |
| `alpha-testers.sql` | **Not in this repo.** The alpha testers' emails (the `readers` list) and the site switches (alpha list, opening hours). In the project files (`website/supabase/alpha-testers.sql`). Never commit it. |
| `people.sql` | **Not in this repo.** The allowlist and each profile's email. It's in the project files (`website/supabase/people.sql`). Never commit it. |

## How it works

Every collection the engine uses (articles, threads, cases, …) is stored in
one table, `fitr_records`, as JSON. Nobody can touch that table directly.
The site goes through four database functions (`fitr_list`, `fitr_get`,
`fitr_save`, `fitr_remove`), and those check every rule in CLAUDE.md
against the signed-in user's email. So a reader who opens the browser
console still can't read someone else's feedback note, post to the forum,
or see a Tribunee's email.

Emails live in the `owner` column and are only sent to the people allowed
to see them: your own email to you, and the team's emails to admins. A
feedback sender's email is shown to nobody, and their name is not even
stored unless they ticked "show my name".

Photos picked in the editors are uploaded to the public `media` bucket. The
record keeps only the link.

The printed editions (PDFs and front pages) are in the **private**
`editions` bucket. Only FIWA accounts can open them, through links that
work for an hour. An edition record keeps `private:<file name>`, e.g.
`private:edition-5.pdf`. They are not in the repo or on the public site.

**Who sees what** (Nov 2026): guests and non-FIWA accounts see only the
About page, External News stories an editor made Public, and the
corrections to those stories. Internal News (always), the forum feed
(announcements too) and the editions are for FIWA accounts only.

## One-time setup

1. **Create the project.** Go to supabase.com, then New project. Pick the
   Southeast Asia (Singapore) region and save the database password
   somewhere safe.

2. **Create the tables.** In the dashboard, open SQL Editor, then New query.
   Paste in all of `schema.sql` and click Run. Then do the same for
   `seed-content.sql`, and then for `people.sql` from the project files.

   Then upload the editions: open Storage, then the `editions` bucket
   (`schema.sql` made it), and upload the ten files from the project files
   folder `website/editions-private/` (`edition-1.pdf`, `edition-1.jpg`, …
   `edition-5.jpg`) at the top of the bucket, with those exact names.

3. **Turn on Google sign-in.**
   - In Google Cloud Console, go to APIs & Services, then Credentials, then
     Create credentials, then OAuth client ID.
     - Choose the Web application type.
     - Under "Authorized redirect URIs", add
       `https://<your-project-ref>.supabase.co/auth/v1/callback`. The exact
       URL is shown on the Supabase Google provider page.
     - If Google asks for a consent screen first, choose External. Set the
       app name to Fitrah Tribune.
   - In Supabase, go to Authentication, then Sign In / Providers, then
     Google. Turn it on and paste in the Client ID and Client secret.
   - In the same Providers list, **turn Email off.** With email sign-up on,
     anyone could register `someone@fiwa.sch.id` without owning it. Google
     only signs in people who really own the address.

4. **Allow the site's addresses.** Go to Authentication, then URL
   Configuration.
   - Set the Site URL to `https://fitr.fiwa.sch.id` (the school address,
     Dec 2026). Supabase sends people here when it doesn't recognise
     where they came from, and students' Chromebooks block pages.dev.
   - Under Redirect URLs, add these four:
     - `https://fitr.fiwa.sch.id/**`
     - `https://fitrahtribune.pages.dev/**`
     - `https://*.fitrahtribune.pages.dev/**` (branch previews)
     - `http://localhost:5173/**` (`npm run dev`)

5. **Connect the site.**
   - In Supabase, go to Project Settings, then API Keys. Copy the Project
     URL and the public key: the `publishable` key on newer projects, or
     the `anon` key on older ones. Either one works.
   - In Cloudflare, go to the fitrahtribune project, then Settings, then
     Variables and Secrets. Add both variables for Production and for
     Preview:
     - `VITE_SUPABASE_URL` = the Project URL
     - `VITE_SUPABASE_ANON_KEY` = the publishable (or anon) key
   - Redeploy. The variables are read at build time.
   - For local work, put the same two lines in `fitr/.env.local`. That file
     is git-ignored.
   - The publishable or anon key is meant to be public. The **secret** or
     **service_role** key is not:
     never put it in the site, Cloudflare, or the repo.

6. **Check it.** Test as each tier:
   - A guest sees the About page, public External News and the corrections
     log, but no Internal News, forum posts or editions.
   - A Gmail account can send a feedback note, and sees what a guest sees.
   - Khalifah's school account can post to the forum but not reply to notes.
   - An admin can reply to and close notes.

   Test a school account first. If FIWA's Google Workspace blocks
   third-party sign-ins, the school's admin has to allow the app.

## Day to day

- **Adding a Tribunee:** an admin adds the profile on the About page, with
  the person's email. Then, so they get Tribunee access, run this in the SQL
  editor:

  ```sql
  insert into public.fitr_records (coll, id, owner, data)
  values ('allowlist', 'al-firstname', 'firstname.lastname@fiwa.sch.id', '{"admin": false}');
  ```

  To make someone an admin, set `{"admin": true}`. To remove someone's
  access, delete their `allowlist` row in the Table Editor.

- **Adding a supervisor** (the Mudir, the CAE, the advisor): they get
  an allowlist row with `"supervisor": true`, their named role as `title`,
  and their name (they have no Tribunee profile):

  ```sql
  insert into public.fitr_records (coll, id, owner, data)
  values ('allowlist', 'al-mudir', 'their.email@fiwa.sch.id',
          '{"supervisor": true, "title": "Mudir", "name": "Their full name"}');
  ```

  A supervisor reads the forum, the editors' inbox, the Newsroom chat and
  every change-log entry, and can remove chat messages. They can't publish,
  post, reply to notes or change the site, even if `admin` is set too.

- **The change log** (What's new, `/whats-new`): admins add entries on the
  page and pick who sees each one. New entries that come with an update are
  in `seed-content.sql`; re-running it adds them and keeps everything else.

- **Changing a rule:** edit the function in `schema.sql`, update CLAUDE.md
  to match, and run the whole file again. Every statement in it can be
  re-run safely.

- **Previews share the database.** With the variables set for Preview, a
  branch preview reads and writes the real content, so test with care. A
  second Supabase project for previews is the fix if that becomes a problem.

- **One-off fixes to existing content** go in `updates/`, one dated file
  each, because `seed-content.sql` never overwrites rows that are already
  there. Run each new file once in the SQL Editor; they are written so a
  second run changes nothing.

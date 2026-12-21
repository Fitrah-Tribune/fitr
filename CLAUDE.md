# CLAUDE.md — Fitrah Tribune website

Fitrah Tribune (FITR) is a student newspaper at Fitrah Islamic World Academy
(FIWA). This repo is its website. Motto: **"Documenting FIWA And Beyond."**

Read this whole file before changing anything.

---

## Repo layout

| Path | What it is |
|---|---|
| `fitr/` | **The live website.** React + Vite. All work happens here. |
| `supabase/` | Database schema, permission rules, starting content and setup steps. |
| `fitr-template.html` | The old single-file version. **Frozen backup. Never edit it.** |
| `LICENSE`, `README.md` | MIT for code; README states content/brand terms. |

Run it: `cd fitr && npm install && npm run dev`. Check before committing:
`npm run build` must pass.

---

## Architecture — read this before touching any page

The site is a **React shell around an older engine**. This is deliberate and
temporary. Pages are moved into real React one at a time.

**React owns:** URLs (React Router), the layout (band, masthead, nav, footer),
and the brand assets.

**The engine owns:** storage, sign-in, permissions, and the content *inside*
each page.

```
fitr/
├── index.html              loads fonts, pdf.js, then the engine, then React
├── public/fitr-engine.js   THE ENGINE — plain script, not a module
└── src/
    ├── App.jsx             all routes
    ├── fitr.css            all styles
    ├── assets/             masthead.svg, mark.svg (import them, never inline)
    ├── components/         Layout.jsx, Masthead.jsx, Mark.jsx
    ├── lib/
    │   ├── LegacyPage.jsx     renders a page's HTML for the engine to fill
    │   └── useLegacyPage.js   hands a mounted page to the engine
    └── pages/              one .jsx per page
```

### How the two halves talk

- `public/fitr-engine.js` is loaded as a **classic script before React**, on
  purpose. The engine builds HTML strings with `onclick="Pages.forum…"`
  handlers, and those need its functions to be global. Don't turn it into an
  ES module without fixing every inline handler first.
- The engine exposes one object to React:
  `window.FITR = { ready, mountChrome, renderTabs, renderUserArea, Router, Pages, Auth, Store, Editor, Modal, SignIn, toast, Weather, WeatherIcons }`.
  React code uses `window.FITR.x`, never bare globals.
- `FITR.ready` is a promise: data migrated, seeded, current user known.
- `Layout.jsx` calls `FITR.mountChrome()` once. The engine fills
  `#tabs-list` and `#tabs-user`. Keep those divs empty in JSX.
- Each page `.jsx` calls `useLegacyPage('<key>')` and renders
  `<LegacyPage html={…} />`. The hook sets `Router.current`/`Router.params`,
  calls `Pages[key].render()`, then deep-links.
- **Why `dangerouslySetInnerHTML`:** the engine rewrites the inside of these
  pages directly. If React also owned those elements, they would undo each
  other's changes. Don't "fix" this by converting the HTML strings to JSX
  unless you are converting that whole page (see below).
- `Router.go('page')` / `Router.go('page/id')` still works everywhere. It is a
  bridge to React Router's `navigate`, registered in `App.jsx`.
- Every `Pages[key].render` is wrapped: it does nothing if `#page-<key>` isn't
  on screen. So the forum calling `Pages.home.render()` is safe.

### Routes

| URL | Engine key | Component |
|---|---|---|
| `/` | `home` | `Home.jsx` |
| `/news` | `news` | `News.jsx` |
| `/archive`, `/archive/:number` | `archive` | `Archive.jsx` (Editions: the shelf, and one edition's reader) |
| `/forum`, `/forum/:postId` | `forum` | `Forum.jsx` |
| `/feedback`, `/feedback/submit` | `corrections` | `Feedback.jsx` (readers: Feedback & Corrections; Tribunees and supervisors: the Newsroom tab, with the team chat (`components/ChatRoom.jsx`, real React) above the editors' inbox, their own note form folded away, and the public record) |
| `/about`, `/about/standards`, `/about/tribunees` | `about` | `About.jsx` |
| `/article/:id` | `article` | `Article.jsx` |
| `/tribunee/:id` | `tribunee` | `Tribunee.jsx` |
| `/write`, `/write/:id` | `write` | `Write.jsx` (the Writer's desk; Tribunees only. `/write/rev-…` opens a story being checked for whoever holds it, supervisors included) |
| `/review`, `/review/:id` | `review` | `Review.jsx` (Checks: every story on its way through the Editors, the CAE and the Advisor; Tribunees and supervisors) |
| `/more` | `more` | `More.jsx` (extras: the Student Challenge leads with its top 5, the weather sits in the side column; real React) |
| `/chat` | — | redirects to `/feedback` (the Newsroom) |
| `/whats-new` | `changes` | `Changes.jsx` (the change log, by rank; linked in the footer; real React) |
| `/more/typing`, `/more/typing?view=leaderboard` | `more` | `TypingTest.jsx` (the Student Challenge: Monkeytype in a frame; its leaderboard (crown) button opens the full FIWA leaderboard, top 50 then "Show more"; real React) |

Note the one mismatch: URL `/feedback` → engine key `corrections`. The tab's label depends on who is signed in (`NEWSROOM_TAB` in the engine); `renderUserArea()` redraws the tabs and fires a `fitr:user` event so `Feedback.jsx` swaps versions on sign-in or out.

`More.jsx`, `TypingTest.jsx` and `Changes.jsx` were written in React from the start: they
use `src/lib/useReactPage.js` instead of `useLegacyPage`, and the engine
has no `Pages.more` code (the hook registers a small stand-in so signing
in or out redraws them).

The typing test itself is Monkeytype's offline build,
`public/typing/monkeytype.html` (GPL-3.0; `LICENSE-monkeytype.txt` beside
it must stay). The Tribune's changes, all marked in its `<head>`:
- a Content-Security-Policy that stops it contacting outside services
  (analytics, error reports, Monkeytype's servers); only Google Fonts is
  allowed, for the Tribune's fonts;
- `fitr-skin.js`: before Monkeytype starts, fixes the test to time 30,
  English and sets the Tribune colours as Monkeytype's custom theme (so the
  result chart matches too); posts each result to the page; turns
  Monkeytype's leaderboard button into a request for the Tribune's board;
- `fitr-skin.css`: the Tribune colours and fonts, and hides what the
  Student Challenge doesn't use: the logo, account/alerts/about links, the
  mode bar, Monkeytype's footer links, the result's sign-in tip, the theme
  group, and settings that change the test or the look (language, funbox,
  layoutfluid, polyglot, repeat quotes, British English, lazy mode, font).
  Everything else in Settings stays.
Keep all three if the file is ever replaced.

### Weather

The home page's weather box and the More page's side column use BMKG data
through the site's own Cloudflare functions: `functions/api/weather.js`
(the forecast for Karihkil, Ciseeng) and `functions/api/weather-alerts.js`
(BMKG's live warnings, or nowcasts, that cover FIWA). A warning shows as a
banner coloured by its CAP severity: Extreme red, Severe orange, Moderate
yellow, Minor grey. BMKG must be credited wherever its data is shown.

### Internal / External News

Every article belongs to one of two **permanent sections**: Internal News
(inside FIWA) or External News (everything outside FIWA). They sit above
categories, are fixed in code (`NEWS_SECTIONS` in the engine), and are
required. There are only two tiers: section, then category. Each category
belongs to exactly one section, and an article's category is optional.
There are no sub-categories (removed Oct 2026). Defaults: Internal News →
Construction, Sports; External News → Science & Technology, World, Indonesia,
Sports. Editors add more in "Manage categories". The website is the Tribune's main outlet, not a mirror of
the printed editions, so don't describe articles as "from the latest
edition" (decided by Ammar, Oct 2026).

---

## Rules for changing code

1. **Convert one page at a time. Never rewrite the engine wholesale.** A
   previous AI tool tried to rewrite the whole thing at once, silently skipped
   half the file, and produced a site that looked right and did nothing.
2. **To convert a page to real React:** rewrite its component in JSX with its
   own state, move its logic out of `Pages.<key>` in the engine, keep every
   permission check (below), then delete the old `Pages.<key>` code. Leave the
   other pages alone.
3. **Keep changes small** and explain what changed. One feature per commit.
4. **No base64 images.** Assets are files in `src/assets/`, imported.
5. **Work on the `development` branch.** Only push to `main` when asked.
6. If `npm run lint` complains about `public/fitr-engine.js`, add `'public'` to
   `globalIgnores` in `eslint.config.js`. Don't "fix" the engine to please
   the linter.

---

## Typography

The site uses the same three fonts as the printed paper (since Edition 3.5).
Each has one job. Use the CSS variables in `fitr.css`, never a font name.

| Variable | Font | Job |
|---|---|---|
| `--headline` | Libre Baskerville | **Bold:** the masthead, page titles, section heads, box headers (e.g. "From the Forum"), and article headlines (including headlines on article cards). **Italic:** pull quotes inside an article. |
| `--article` | Times New Roman | Text people actually read: the body of an article (and the article editor), decks/summaries (italic, regular weight) on cards and article pages, forum posts, bios, intro and explainer paragraphs, empty-state messages, the footer blurb. Reading on the site should feel like reading the paper. |
| `--ui` | Work Sans | The site's machinery: nav, buttons, menus, tabs, dates, categories, bylines, captions, small labels and kicker lines, forms, editor dialogs, footer links. |

The rule is the print rule: headline, article, everything around the
article. On the web, anything a reader settles in to read counts as
"article" text, so the serifs carry most of the words and Work Sans is
kept for navigation, labels and controls. (Changed Oct 2026: Work Sans
felt too dominant.)

- Inside an article body, the writer decides the look. Choosing a text
  style (Heading, Subheading, Quote) sets its size and spacing and gives
  the text a starting format (Heading: Libre Baskerville bold; Subheading:
  Times bold; Quote: Libre Baskerville italic), which the writer can then
  change like any other formatting. Nothing is forced by the page itself:
  a drop cap appears only on a paragraph the writer gives the "Drop cap"
  style (decided by Ammar, Oct 2026).
- Libre Baskerville has **no bold italic**. Never make a headline italic;
  a highlighted word inside a headline stays upright (colour only).
  One exception: the About page headline, "Documenting FIWA *& Beyond*",
  sets "& Beyond" in gold Libre Baskerville italic at regular weight
  (decided by Ammar, Oct 2026).
- **No small caps** (Ammar, Dec 2026). Work Sans has no real small
  capitals, so `font-variant: small-caps` makes the browser shrink normal
  capitals: thin, uneven letters (a common sign of an AI-made page). Use
  sentence case in semibold Work Sans, or the existing uppercase labels.
- New element? Decide which of the three jobs it does and use that variable.
  If people read it as sentences, it's `--article`; if it's a label or
  control, it's Work Sans.
- Times New Roman isn't on every device; `--article` falls back to Tinos,
  its free metric twin, which `index.html` loads.

---

## Changing site text

Ammar edits page text on the design canvas ("FITR Website Redesign",
https://claude.ai/artifact/9DDahFcnC2E5GsHKnBYS3K) and says what changed.
Apply what the canvas shows. The old Google copy sheet ("FITR | Website
Text Lists") is no longer used, so PRs don't need copy-sheet rows
(decided by Ammar, Oct 2026).

---

## Permission rules — must never break

These are promises the Tribune has made to readers. Any change touching the
forum, feedback, corrections, or profiles must keep all of them. Enforce them
**inside the functions**, not only by hiding buttons.

**Tiers:** guest → public (any signed-in email) → fiwa (`@fiwa.sch.id`).
Tribunee and admin come from the `allowlist` collection
(`Auth.isTribunee()`, `Auth.isAdmin()`). Admins: Ammar, Aldebaraan, Fathan.

**Supervisors (decided by Ammar, Nov 2026):** the Mudir, the Principal,
the CAE and the Advisor. An allowlist entry with `supervisor: true`, a `title` (their
named role, shown beside their name) and a `name`. They read everything
the team reads (the forum, the editors' inbox, the Newsroom chat, every
change-log entry) and can remove chat messages. They are not Tribunees or
admins: they don't post, reply to notes or change the site
(`Auth.isSupervisor()`, `Auth.title()`). The CAE and the Advisor do
check stories (below).

**The three checks (Ammar, Dec 2026)**
- No story goes straight onto the site. The writer sends it in from the
  Writer's desk (a `reviews` record); then the **Editors** (admins, and
  allowlist entries with `editor: true`), the **CAE** (`review: 'cae'`) and
  the **Advisor** (`review: 'advisor'`) each approve it or send it back
  with a note. The Advisor's approval publishes it. Checks page: `/review`.
- Whoever holds the story can fix its text: the checker of the current
  stage, or the writer once it's sent back. A story sent back starts again
  with the Editors. The writer can't pass the Editors stage on their own
  story.
- Changes to a live story go through the same checks; only an Editor may
  change a live story directly (corrections) or take it off the site. A
  writer has at most five stories in the checks at once.
- The stage and the history (who sent, approved or sent back, with notes)
  are set by the database (`fitr_save` 'reviews', `fitr_can_review`),
  never the browser. Only the team and supervisors see stories in checks.

**FIWA-only (decided by Ammar, Nov 2026, after the Mudir's concern about
the public seeing FIWA's internal matters):** the site is for the FIWA
community. Guests and non-FIWA accounts see only the About page, External
News stories an editor made Public, and the corrections to those stories.
- **Internal News is always FIWA-only.** The database saves every Internal
  story as FIWA-only, so no editor can make one public. A story with no
  section counts as Internal.
- External News defaults to **FIWA only**; an editor makes a story Public
  on purpose (`isPublicArticle(a)` in the engine).
- The **forum** (announcements too) and the **printed editions** are
  FIWA-only. The edition PDFs and front pages are in the private
  `editions` bucket, never in `public/` or the repo.
- A correction is public only when the story it fixes is public; front-page
  picks likewise.
- Feedback stays open to any signed-in account (notes are private anyway).
- Photos and videos are private too (Dec 2026): the `media` and `video`
  buckets are not public. Links are `/m/<bucket>/<path>` and go through
  the site's own function (`functions/m/[[path]].js`), which asks Supabase
  as the signed-in reader (the `fitr_at` cookie, set in
  `src/lib/backend.js`). The database (`fitr_media_readable`) hands a
  file to FIWA accounts, or to anyone when a public story or a Tribunee
  profile uses it, and only while the site's gate is open.

**Alpha list (Ammar, Dec 2026)**
- During alpha only Tribunees, supervisors, admins and the accounts on the
  admin-only `readers` list can use the site; everyone else (guests too)
  sees the "being tested" screen. The list's emails live only in the
  database (`alpha-testers.sql` in the project files), never in the repo.
- Opening hours are OFF (Ammar, 7 Dec 2026: the school controls device
  times). The switch stays: with `hours: true` the site opens only
  09:30–10:00, 12:30–14:10, 15:30–17:50 and 20:00–21:00 Jakarta time, and
  everyone but supervisors and admins sees the closed screen outside them
  (`components/Closed.jsx`).
- After alpha (Ammar, Dec 2026) the site is for FIWA's **ikhwan** sector:
  the `readers` list holds the ikhwan accounts (from the student.ikhwan
  group export, `ikhwan-readers.sql` in the project files). Accounts on
  the list with `sector: 'akhwat'` are kept out with a "Support for the
  Akhwat sector is still being built" screen (gate `sector`); anyone on
  neither list sees "This account isn't on our list yet". An unknown
  account stays out until it is added.
- `phase` (alpha|release) in `settings/site` only changes what the closed
  screen says.
- Both are switches in `settings/site` (`gate`: readers|open, `hours`),
  enforced in the database (`fitr_gate()`, checked by every read, write
  and the editions files). No record = alpha list, hours off.

**Security (Dec 2026 review)**
- Record ids must be plain (`[A-Za-z0-9_.@-]`), picture links must be plain
  links to our storage, site paths or inline images (`safeUrl()` in the
  engine, checked again in `fitr_save`), and records have size limits.
  Never write a stored value into HTML without `escapeHtml`/`safeUrl`.
- Names on forum posts and note references (FTR-7KQ2) are set by the
  database, never the browser.
- Story, post and bio HTML goes through `cleanRichHTML()`: only listed
  style properties (nothing that positions an element), no backslashes in
  styles, only the editor's classes (`rte-*`, `drop-cap`), pictures only
  from the site or its own `media` storage, and `rel="noopener noreferrer"`
  on outside links.
- **Spacing (Ammar, 21 Dec 2026):** paragraphs have no gap of their own.
  Writers separate them with a typed blank line (an empty `<p><br></p>`),
  like any normal text box; the automatic gap was confusing. Line height
  and the gaps around headings, quotes and lists come from the page's
  styles (one set for every writing box, end of `fitr.css`).
  `tidyBlankLines` keeps at most one blank line in a row and none at the
  start or end; Enter on a blank line after another blank line does
  nothing. `cleanRichHTML` (and the editor's paste handler) drop inline
  margins, line heights, pt sizes and fonts other than the paper's three,
  turn loose `<br>`s between paragraphs into blank lines, and put bare
  lines in `<p>`. Pasted Docs/Word paragraphs (spaced by margins there)
  get one blank line between them. Kept: sizes from the size box
  (`--rte-base`), indents (`margin-left` in em), picture margins.
  Plain-text notes and chat keep at most one blank line. Content written
  before this was converted once (`supabase/updates/2026-12-21-blank-line-spacing.sql`).
  Pasted blocks are reshaped into the editor's own (`normaliseBlocks`):
  h1 → h2, h5/h6 → h4, a paragraph inside a list item is unwrapped, a
  table becomes one paragraph per row (cells joined by " · "), a wrapper
  div around blocks is let go, and pictures from other sites are removed
  on paste (with a toast), so the editor shows what will be published.
- The Edition 5 demo stories (`src/lib/demo-articles.js`) are only built
  into a demo build (no Supabase keys); on the real site they come from the
  database, behind its rules.
- New feedback notes and messages always get their id from the database.
- Forum posts are at most 2,000 characters of text, checked by the
  database too.
- `public/_headers` sends the security headers: no framing by other
  sites, and a Content-Security-Policy that only allows our own scripts,
  Supabase, BMKG and Google Fonts. It still allows inline scripts because
  the engine's HTML uses `onclick="…"` handlers; moving them to
  `data-act` listeners (a page at a time) would let us drop
  `'unsafe-inline'`. Add any new outside service to the policy, or it
  will be blocked. The typing test keeps its own policy. The build
  (`vite.config.js`) narrows `*.supabase.co` in `dist/_headers` to the
  site's own project.

**Forum (a feed, not a discussion board)**
- Only Tribunees can post. Only FIWA accounts read it.
- **Announcement** posts: admins only. **General** posts: any Tribunee.
- Delete: admins delete anything; a Tribunee deletes only their own.
- Pin: admins only, one announcement at a time.
- No comments. Readers respond through Feedback.

**Feedback & Corrections (private tickets)**
- Any signed-in user can send a note (a mistake, a news tip, a question,
  or other feedback) and gets a ref like `FTR-7KQ2`.
- More than three notes (or additions) within a minute pauses Feedback &
  Corrections for that account for a day (a `blocks` record; admins are
  exempt and can lift it).
- Each note is a small chat between its sender and the editors. A sender
  sees only their own notes and can add to them while they are open.
- All Tribunees can **read** the editors' inbox. Only **admins** can reply,
  set a status, or reopen. Replies show to the reader as "Fitrah Tribune
  Editors"; the inbox shows the team which admin wrote them.
- Each note has a status: Received, In progress, or a final one
  (Corrected, Checked no change needed, Thanks passed to a writer,
  Answered). A
  final status closes the note, and a closed note is **frozen**: nobody can
  add to it, admins included. Only an admin can reopen it.
- No anonymous notes (Ammar, Nov 2026: they invite spam). The editors
  always see the sender's name, set from the account by the database.
- **Note content is never public.** Not the name, not the words, not the
  fact that someone wrote in.
- "Log a public correction" from a note copies **nothing** from the note.
  The admin writes the public note from scratch. Keep it that way.

**Student Challenge (typing test)**
- Only FIWA accounts can take the test or see the leaderboard.
- Tribunees can take part but don't count towards the final ranking
  (Ammar, Nov 2026): they appear in grey where their WPM puts them, with no
  place number, and students' places skip them. The database marks their
  scores (`tribunee`, from the allowlist), never the browser.
- One score per person: their best 30-second result. The name shown comes
  from the roster or the Google account, never from the browser.
- Impossible scores (over 250 WPM) are refused. Only admins remove scores.
- Scores over 150 WPM wait for an admin's check before they go on the
  board (Ammar, Dec 2026, after fake 250s: the browser reports the score,
  so it can be faked). The record keeps the checked best plus a `pending`
  score that only its owner and the admins see; an admin approves or turns
  it down from the leaderboard. Old unchecked scores over 150 count as
  waiting. The database decides this (`fitr_typing_best`/`_pending`).
- Each result carries the keys behind it (`fitr-skin.js` counts them):
  the database refuses results with keys not from a real keyboard, too
  few keys for the score, a test under 20 seconds, robot-even key gaps, or
  two results within 25 seconds (`fitr_typing_keys_ok`).
- Only Monkeytype's "time 30, English" results count; other modes are
  shown but not saved.
- The speed unit is fixed to wpm (`fitr-skin.js`) and its setting hidden; a
  result in another unit (cpm showed 50 wpm as 250) is not saved.

**Newsroom chat** (`chat`)
- Only Tribunees and supervisors read or write it. The name and named role
  on a message come from the account, never the browser.
- Messages can't be edited or deleted. A Tribunee can *remove* their own;
  supervisors and admins can remove any. A removed message stays on
  record: supervisors and admins still see what it said, everyone else
  sees only "Message removed by …".
- No opening hours of its own (the school controls device times).

**Change log** (`changes`): admins write entries, each for one audience:
everyone, FIWA accounts, Tribunees, or supervisors & admins. Each rank
sees its own entries and the ones below it. Every website update gets
entries here (and in `seed-content.sql`).

**Corrections log:** permanent; public for public stories (above). Admins can edit/delete entries, in
editing mode only.

**Profiles:** admins edit anyone, and only admins set name, role, grade and
the print credits (articles, photos, editions worked on). A Tribunee edits
only their own photo and writes their own bio; if a bio needs changing, the
admins sort it out in person (decided by Ammar, Oct 2026).

**Tribunee photos are opt-in** (decided by Ammar, Nov 2026, following the
Tribune's guideline on images: keep it modest, no self-display). Without a
photo a Tribunee is shown by their initials. Adding a photo is the opt-in
(`showPhoto: true`); removing it opts out. Every photo is the same plain,
small headshot: a square crop shown as a small circle, the same size for
everyone, with no big solo portraits, posed or edited shots. Use
`tribuneePhoto(t)` in the engine wherever a person is drawn; it returns
nothing unless they opted in. No drawn or AI-generated people or animals
anywhere on the site (objects and scenery, like the weather icons, are fine).

After changing any of these areas, test each rule by signing in as a guest, a
public user, a non-admin Tribunee, and an admin.

---

## Storage and the backend (Supabase)

- `Store` in the engine has two drivers with the same methods (`list`,
  `get`, `save`, `remove`, `signIn`, `signOut`, `getCurrentUser`):
  `supabaseDriver` (real) when the build has `VITE_SUPABASE_URL` and
  `VITE_SUPABASE_ANON_KEY`, else `localStorageDriver` (demo, any password
  works). `src/lib/backend.js` hands the client to the engine through
  `window.FITR_BACKEND`. Setup steps: `supabase/README.md`. (Supabase chosen
  over Firebase by Alde, Oct 2026.)
- Collections: `articles`, `editions`, `corrections`, `threads` (forum posts),
  `tribunees`, `allowlist`, `cases` (feedback notes), `casemsgs` (their
  messages), `drafts` (the Writer's desk's unpublished work, one per writer
  per article), `featured` (front-page picks), `newsTabs` (categories),
  `typing` (Student Challenge scores, one per person), `chat` (Newsroom
  chat messages), `changes` (the change log), `reviews` (stories going
  through the three checks).
  (`comments` is legacy and wiped.) On Supabase they all live in one table,
  `fitr_records`, reached only through `fitr_list/get/save/remove`.
- **The permission rules above are enforced in `supabase/schema.sql`.**
  Those functions are what make the privacy promises true; the checks in
  the engine are only for the buttons. Change a rule in both places, and
  re-run the rule tests.
- Emails are kept in the `owner` column and sent only to people allowed to
  see them. A feedback sender's name isn't stored unless they chose to show
  it.
- Photos and PDFs picked in the editors are uploaded to the private `media` bucket
  (links are `/m/media/…`, see FIWA-only above);
  records keep only the link. No base64 in the database. Videos in stories
  (MP4, WebM, MOV, up to 50 MB; in their own private `video` bucket; each person uploads at most 5 videos and 60 pictures or PDFs a day) are uploaded the moment they're added
  (`Store.uploadFile`); `cleanRichHTML` keeps a `<video>` only when it
  comes from that storage, always with controls and never autoplaying.
- A story's cover photo is stored whole; `coverAspect` only frames it
  (`coverOriginal: true` = the photo's own shape, the default).
- Demo-only schema changes: bump `SCHEMA_VERSION` and add a guarded step in
  `migrateLegacyData()` (`if (current < N)`). On Supabase, migrations and
  seeding don't run in the browser; change data with SQL in `supabase/`.

**Security:**
- Turn the Email provider off in Supabase Auth (Google only), or anyone
  could register a `@fiwa.sch.id` address they don't own.
- The Supabase URL and publishable/anon key are safe to commit. The secret
  or service_role key must never be committed, nor `people.sql`
  (the allowlist and emails; it lives in the project files).
- No real school emails in the code: this repo and the engine are public.
  The demo roster (`ROSTER`) gives each member a made-up demo login,
  `demo.<name>@fiwa.sch.id` (e.g. `demo.ammar` is an admin, `demo.arza` a
  Tribunee); any password works in the demo. The real allowlist lives only
  in `people.sql` (Nov 2026).

---

## Who decides

- **Ammar** (founder) makes the final call on anything that changes how the
  Tribune operates, not just how the site works.
- **Alde** (Aldebaraan) leads the platform and technical decisions.
- When a request is unclear or would change how the Tribune works, **ask
  before building.**

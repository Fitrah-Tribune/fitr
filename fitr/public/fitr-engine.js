/* =====================================================================
   FITRAH TRIBUNE — APPLICATION SCRIPT
   ===================================================================== */

/* =====================================================================
   ★★★  STORAGE LAYER — SINGLE SWAP POINT  ★★★
   =====================================================================
   This is the only place in the entire codebase that talks to a backend.
   Every page, every modal, every form goes through `Store` below.

   Two drivers share the same methods (list, get, save, remove, signIn,
   signOut, getCurrentUser):

     supabaseDriver      the real backend. Used when the site is built with
                         VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY set
                         (src/lib/backend.js hands the client over through
                         window.FITR_BACKEND).
     localStorageDriver  the demo: everything lives in this browser and
                         any password works. Used when those aren't set,
                         e.g. `npm run dev` on a laptop.

   The permission rules are enforced by the database (supabase/schema.sql),
   not just here. See supabase/README.md for the setup.
   ===================================================================== */

/* ── localStorage driver (demo) ─────────────────────────────────────── */
const localStorageDriver = {
  _key(coll) { return `fitrah:${coll}`; },
  _read(coll) {
    try { return JSON.parse(localStorage.getItem(this._key(coll))) || []; }
    catch { return []; }
  },
  _write(coll, items) {
    localStorage.setItem(this._key(coll), JSON.stringify(items));
  },

  async list(coll, filterFn) {
    const items = this._read(coll);
    return filterFn ? items.filter(filterFn) : items.slice();
  },
  async get(coll, id) {
    return this._read(coll).find(i => i.id === id) || null;
  },
  async save(coll, item) {
    const items = this._read(coll);
    if (!item.id) item.id = `${coll.slice(0, 3)}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    if (!item.createdAt) item.createdAt = Date.now();
    item.updatedAt = Date.now();
    const idx = items.findIndex(i => i.id === item.id);
    if (idx >= 0) items[idx] = item; else items.push(item);
    this._write(coll, items);
    return item;
  },
  async remove(coll, id) {
    const items = this._read(coll).filter(i => i.id !== id);
    this._write(coll, items);
  },
  // The demo has no file storage: small files are kept inline.
  async uploadFile(coll, file) {
    if (file.size > 4 * 1024 * 1024) throw new Error('the demo only keeps files under 4 MB');
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(r.result);
      r.onerror = () => rej(new Error('File read failed'));
      r.readAsDataURL(file);
    });
  },

  async signIn(email, password) {
    if (!email || !password) throw new Error('Email and password required');
    const tier = email.toLowerCase().endsWith('@fiwa.sch.id') ? 'fiwa' : 'public';
    // Fallback name from the address ("akio.hideaka1" → "Akio Hideaka").
    // Auth swaps in the roster name when the email belongs to a Tribunee.
    const name = email.split('@')[0]
      .split(/[._-]/).map(p => p.replace(/\d+$/, '')).filter(Boolean)
      .map(p => p.charAt(0).toUpperCase() + p.slice(1)).join(' ');
    const user = { email: email.toLowerCase(), tier, name };
    localStorage.setItem('fitrah:currentUser', JSON.stringify(user));
    return user;
  },
  async signOut() {
    localStorage.removeItem('fitrah:currentUser');
  },
  async getCurrentUser() {
    try { return JSON.parse(localStorage.getItem('fitrah:currentUser')) || null; }
    catch { return null; }
  }
};

/* ── Supabase driver (production) ───────────────────────────────────── */
/* Records go through four database functions (fitr_list, fitr_get,
   fitr_save, fitr_remove) that check every permission rule; see
   supabase/schema.sql. Sign-in is Google, through Supabase Auth. */
const supabaseDriver = {
  client: null,
  _cache: new Map(),          // coll → { at, promise } (lists, kept briefly)
  CACHE_MS: 30000,
  _uploads: new Map(),        // data: URL → its uploaded link, this session
  // Uploads per person per day (fitr_upload_ok in schema.sql).
  UPLOAD_LIMIT: 'You’ve reached today’s upload limit (60 pictures and 5 videos a day). Try again tomorrow.',

  async _rpc(fn, args) {
    const { data, error } = await this.client.rpc(fn, args);
    if (error) throw new Error(error.message);
    return data;
  },
  _fresh(coll) {
    const hit = this._cache.get(coll);
    return hit && Date.now() - hit.at < this.CACHE_MS ? hit : null;
  },
  _forget(coll) { this._cache.delete(coll); },

  async list(coll, filterFn) {
    let hit = this._fresh(coll);
    if (!hit) {
      hit = { at: Date.now(), promise: this._rpc('fitr_list', { coll }).then(r => r || []) };
      hit.promise.catch(() => this._forget(coll));
      this._cache.set(coll, hit);
    }
    // Copies, so a page changing a record doesn't change the cached list.
    const items = (await hit.promise).map(i => structuredClone(i));
    return filterFn ? items.filter(filterFn) : items;
  },
  async get(coll, id) {
    const hit = this._fresh(coll);
    if (hit) return (await this.list(coll)).find(i => i.id === id) || null;
    return (await this._rpc('fitr_get', { coll, id })) || null;
  },
  async save(coll, item) {
    const body = await this._uploadInline(coll, item);
    const saved = await this._rpc('fitr_save', { coll, item: body });
    this._forget(coll);
    if (coll === 'cases') this._forget('casemsgs');
    Object.assign(item, saved);   // callers read item.id after saving, like the demo
    return saved;
  },
  async remove(coll, id) {
    await this._rpc('fitr_remove', { coll, id });
    this._forget(coll);
  },

  /* Photos and PDFs picked in the editors arrive as data: URLs. Upload each
     one to the "media" bucket and keep only its link in the record. The
     file is named by its content, so the same photo is stored once. */
  async _uploadInline(coll, item) {
    const re = /data:(image\/(?:png|jpe?g|gif|webp)|application\/pdf);base64,[A-Za-z0-9+/=]+/g;
    const found = new Set();
    const walk = (v) => {
      if (typeof v === 'string') { for (const m of v.matchAll(re)) found.add(m[0]); }
      else if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') Object.values(v).forEach(walk);
    };
    walk(item);
    if (!found.size) return item;
    for (const url of found) {
      if (!this._uploads.has(url)) this._uploads.set(url, this._upload(coll, url));
      try { await this._uploads.get(url); } catch (e) { this._uploads.delete(url); throw e; }
    }
    const links = new Map();
    for (const url of found) links.set(url, await this._uploads.get(url));
    const swap = (v) => {
      if (typeof v === 'string') return v.replace(re, m => links.get(m) || m);
      if (Array.isArray(v)) return v.map(swap);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)]));
      return v;
    };
    return swap(item);
  },
  async _upload(coll, dataUrl) {
    const [, type, b64] = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
      .map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
    const ext = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'application/pdf': 'pdf' }[type] || type.split('/')[1];
    // Edition PDFs and covers go to the private "editions" bucket, which
    // only FIWA accounts can read (Nov 2026); the record keeps
    // "private:<file>" and fileUrl() turns it into a short-lived link.
    const priv = coll === 'editions';
    const path = priv ? `${hash}.${ext}` : `${coll}/${hash}.${ext}`;
    const bucket = this.client.storage.from(priv ? 'editions' : 'media');
    const { error } = await bucket.upload(path, new Blob([bytes], { type }), { contentType: type, upsert: false });
    // Already uploaded (same content) is fine: the link is the same.
    if (error && /row-level security|policy/i.test(error.message)) throw new Error(supabaseDriver.UPLOAD_LIMIT);
    if (error && !/exists|duplicate/i.test(error.message)) throw new Error('Upload failed: ' + error.message);
    // Pictures are private too (Dec 2026): the site serves them at /m/…
    // to whoever may see them (functions/m).
    return priv ? `private:${path}` : `/m/media/${path}`;
  },

  // A file uploaded as it is (videos, Dec 2026), named by its content.
  async uploadFile(coll, file) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
      .map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
    const ext = { 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' }[file.type] || 'bin';
    const path = `${coll}/${hash}.${ext}`;
    // Videos have a bucket of their own (50 MB, 5 a day per person).
    const bucket = this.client.storage.from('video');
    const { error } = await bucket.upload(path, file, { contentType: file.type, upsert: false });
    if (error && /row-level security|policy/i.test(error.message)) throw new Error(this.UPLOAD_LIMIT);
    if (error && !/exists|duplicate/i.test(error.message)) throw new Error(error.message);
    return `/m/video/${path}`;
  },

  /* A link for a stored file. "private:<file>" is in the private editions
     bucket: the database hands out a link that works for an hour, and only
     to FIWA accounts. Anything else is already a link. */
  _signed: new Map(),
  async fileUrl(path) {
    if (!path || !path.startsWith('private:')) return path || null;
    const file = path.slice('private:'.length);
    const hit = this._signed.get(file);
    if (hit && hit.until > Date.now()) return hit.url;
    const { data, error } = await this.client.storage.from('editions').createSignedUrl(file, 3600);
    if (error || !data) return null;
    this._signed.set(file, { url: data.signedUrl, until: Date.now() + 50 * 60 * 1000 });
    return data.signedUrl;
  },

  /* Google sign-in leaves the site and comes back signed in, so this
     never resolves; the page reloads instead. */
  async signIn() {
    const { error } = await this.client.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: location.origin + location.pathname, queryParams: { prompt: 'select_account' } }
    });
    if (error) throw new Error(error.message);
    return new Promise(() => {});
  },
  async signOut() {
    await this.client.auth.signOut();
    this._cache.clear();
    this._signed.clear();
  },
  async getCurrentUser() {
    const { data } = await this.client.auth.getSession();
    const u = data.session?.user;
    if (!u || !u.email) return null;
    const email = u.email.toLowerCase();
    const tier = email.endsWith('@fiwa.sch.id') ? 'fiwa' : 'public';
    const meta = u.user_metadata || {};
    const name = meta.full_name || meta.name || email.split('@')[0];
    return { email, tier, name };
  }
};

/* ── The single Store the rest of the app uses ───────────────────────── */
/* Which driver is known only once src/lib/backend.js has run, so every
   method waits for it. Store.remote says which one won (after FITR.ready). */
const pickDriver = (window.FITR_BACKEND || Promise.resolve(null)).then(client => {
  if (!client) return localStorageDriver;
  supabaseDriver.client = client;
  return supabaseDriver;
});
/* Opening hours (Ammar, Dec 2026), Jakarta time. The database has the
   same list (fitr_open_now in schema.sql); this one is for the screens. */
const OPEN_HOURS = [['09:30', '10:00'], ['12:30', '14:10'], ['15:30', '17:50'], ['20:00', '21:00']];
const jakartaNow = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 19);
const openAt = (hhmm) => OPEN_HOURS.some(([a, b]) => hhmm >= a && hhmm < b);

async function demoAccess() {
  const d = localStorageDriver;
  const settings = d._read('settings').find(x => x.id === 'site') || { gate: 'open', hours: false };
  const u = await d.getCurrentUser();
  const email = (u && u.email || '').toLowerCase();
  const allow = d._read('allowlist').find(a => (a.email || '').toLowerCase() === email);
  const staff = allow && (allow.admin || allow.supervisor);
  const now = jakartaNow();
  let gate = '';
  if (!staff) {
    const reader = email.endsWith('@fiwa.sch.id') && d._read('readers').find(r => (r.email || '').toLowerCase() === email);
    if (settings.gate !== 'open' && !allow && reader && reader.sector === 'akhwat') gate = 'sector';
    else if (settings.gate !== 'open' && !allow && !reader) gate = 'alpha';
    else if (settings.hours !== false && !openAt(now.slice(11, 16))) gate = 'hours';
  }
  const block = d._read('blocks').find(b => (b.email || '').toLowerCase() === email && b.until > Date.now());
  const phase = settings.phase === 'release' ? 'release' : 'alpha';
  return { gate, signedIn: !!email, hoursOn: settings.hours !== false, phase, now, notesBlockedUntil: block ? block.until : null };
}

const Store = {
  remote: false,
  async list(coll, filterFn) { return (await pickDriver).list(coll, filterFn); },
  async get(coll, id)        { return (await pickDriver).get(coll, id); },
  async save(coll, item)     { return (await pickDriver).save(coll, item); },
  async remove(coll, id)     { return (await pickDriver).remove(coll, id); },
  async uploadFile(coll, f)  { return (await pickDriver).uploadFile(coll, f); },
  async signIn(email, pw)    { return (await pickDriver).signIn(email, pw); },
  async signOut()            { return (await pickDriver).signOut(); },
  async getCurrentUser()     { return (await pickDriver).getCurrentUser(); },
  // A list read straight from the database, skipping the short cache
  // (the Newsroom chat polls with this).
  async fresh(coll) {
    const d = await pickDriver;
    if (d._forget) d._forget(coll);
    return d.list(coll);
  },
  async isRemote()           { return (this.remote = (await pickDriver) === supabaseDriver); },
  // May this person use the site right now? { gate: '' | 'alpha' | 'sector' |
  // 'hours', signedIn, hoursOn, phase, now (Jakarta time), notesBlockedUntil }. On Supabase
  // the database decides (fitr_access); the demo works it out the same way
  // but starts open to everyone at any hour.
  async access() {
    const d = await pickDriver;
    if (d === supabaseDriver) return await d._rpc('fitr_access', {});
    return demoAccess();
  },
  // The demo has no private files, so a "private:" path gives nothing there.
  async fileUrl(path) {
    const d = await pickDriver;
    if (d.fileUrl) return d.fileUrl(path);
    return path && !path.startsWith('private:') ? path : null;
  }
};

/* =====================================================================
   AUTH HELPER — wraps Store with tier/permission logic
   ===================================================================== */

const Auth = {
  _user: null,

  async refresh() {
    this._user = await this._withRosterName(await Store.getCurrentUser());
    await this._syncBodyClasses();
    return this.current();
  },

  current() {
    return this._user || { email: null, tier: 'guest', name: 'Guest' };
  },

  async signIn(email, password) {
    const user = await this._withRosterName(await Store.signIn(email, password));
    this._user = user;
    await this._syncBodyClasses();
    return user;
  },

  async signOut() {
    await Store.signOut();
    this._user = null;
    await this._syncBodyClasses();
  },

  /* A Tribunee signs in with their school email; show their roster name
     (e.g. "Akio Hideaka Takijoeddin"), not one built from the address. */
  async _withRosterName(user) {
    if (!user || !user.email) return user;
    const email = user.email.toLowerCase();
    const t = (await Store.list('tribunees')).find(x => (x.email || '').toLowerCase() === email);
    if (t && t.name) return { ...user, name: t.name };
    // A supervisor has no roster card; their name is on the allowlist.
    const a = email.endsWith('@fiwa.sch.id')
      ? (await Store.list('allowlist')).find(x => (x.email || '').toLowerCase() === email) : null;
    return a && a.name ? { ...user, name: a.name } : user;
  },

  isGuest()    { return this.current().tier === 'guest'; },
  isPublic()   { return this.current().tier === 'public'; },
  isFiwa()     { return this.current().tier === 'fiwa'; },
  canPost()    { return !this.isGuest(); },

  // The caller's allowlist entry, or null. Supervisors (the Mudir,
  // the CAE, the advisor) are on the allowlist with supervisor: true and a
  // title; they are not Tribunees or admins (Nov 2026).
  async _entry() {
    if (!this.isFiwa()) return null;
    const list = await Store.list('allowlist');
    const email = (this.current().email || '').toLowerCase();
    return list.find(a => (a.email || '').toLowerCase() === email) || null;
  },

  async isTribunee() {
    const a = await this._entry();
    return !!a && !a.supervisor;
  },

  async isAdmin() {
    const a = await this._entry();
    return !!a && !a.supervisor && !!a.admin;
  },

  // Reads everything the team reads and can remove chat messages.
  async isSupervisor() {
    const a = await this._entry();
    return !!a && !!a.supervisor;
  },

  /* The three checks before a story goes live (Ammar, Dec 2026). Editors:
     the admins and anyone with editor: true on the allowlist. The CAE and
     the Advisor: review: 'cae' / 'advisor'. The database decides the same
     (fitr_can_review in supabase/schema.sql). */
  async canReview(stage) {
    const a = await this._entry();
    if (!a) return false;
    if (stage === 'editors') return (!!a.admin && !a.supervisor) || !!a.editor;
    if (stage === 'cae') return a.review === 'cae';
    if (stage === 'advisor') return a.review === 'advisor';
    return false;
  },
  async isEditor() { return this.canReview('editors'); },

  // A supervisor or a Tribunee: who may use the Newsroom chat.
  async isNewsroom() {
    const a = await this._entry();
    return !!a;
  },

  // The named role shown beside a name: a supervisor's title, else "Admin" or "".
  async title() {
    const a = await this._entry();
    if (!a) return '';
    if (a.supervisor) return a.title || 'Supervisor';
    return a.admin ? 'Admin' : '';
  },

  /* Returns true if the current user can edit the given tribunee record:
     admins can edit anyone; regular tribunees can edit only their own profile. */
  async canEditTribunee(t) {
    if (!t) return false;
    if (await this.isAdmin()) return true;
    if (!(await this.isTribunee())) return false;
    const email = (this.current().email || '').toLowerCase();
    return !!t.email && t.email.toLowerCase() === email;
  },

  /* Keep body classes in sync with current auth state so CSS can gate
     admin-only affordances. Also sets a data-attr on body for any future
     selectors that need to key off the current user's email. */
  async _syncBodyClasses() {
    const body = document.body;
    if (!body) return;
    const isTrib  = await this.isTribunee();
    const isAdm   = await this.isAdmin();
    const isSup   = await this.isSupervisor();
    body.classList.toggle('is-tribunee', isTrib);
    body.classList.toggle('is-admin',    isAdm);
    body.classList.toggle('is-supervisor', isSup);
    body.dataset.userEmail = (this.current().email || '').toLowerCase();
  }
};

/* =====================================================================
   UTILITIES
   ===================================================================== */

const $  = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => Array.from(el.querySelectorAll(sel));

/* A Tribunee's photo, only if they chose to show one (opt-in, Ammar,
   Nov 2026). Everyone else is shown by their initials. Photos are plain,
   small headshots, all drawn the same size and shape. */
const tribuneePhoto = (t) => (t && t.photo && t.showPhoto === true) ? t.photo : '';

const escapeHtml = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/* A picture link safe to put in src="…" or url('…'): our storage, a path on
   this site, or an inline image. Anything else (quotes, brackets, script)
   comes back empty. The database refuses unsafe links too (schema.sql). */
const SAFE_URL = /^(https?:\/\/[A-Za-z0-9.-]+(:[0-9]+)?\/[A-Za-z0-9\/._%~+=&?#,-]*|\/([A-Za-z0-9._%~+=&?#,-][A-Za-z0-9\/._%~+=&?#,-]*)?|data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+\/=]+)$/;
const safeUrl = (u) => (typeof u === 'string' && SAFE_URL.test(u)) ? escapeHtml(u) : '';

const initials = (name) => name.split(/\s+/).slice(0, 2).map(p => p[0] || '').join('').toUpperCase();

const formatDate = (ts) => {
  const d = new Date(ts);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
};
const formatDateShort = (ts) => {
  const d = new Date(ts);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString('en-GB', sameYear
    ? { day: 'numeric', month: 'short' }
    : { day: 'numeric', month: 'short', year: 'numeric' });
};
const relativeTime = (ts) => {
  const sec = Math.floor((Date.now() - ts) / 1000);
  if (sec < 60) return 'just now';
  if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
  if (sec < 604800) return `${Math.floor(sec / 86400)}d ago`;
  return formatDateShort(ts);
};

const toast = (msg, kind = '') => {
  const el = document.createElement('div');
  el.className = 'toast' + (kind ? ' ' + kind : '');
  el.textContent = msg;
  $('#toast-container').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity 0.3s'; }, 2700);
  setTimeout(() => el.remove(), 3000);
};

/* =====================================================================
   MODAL SYSTEM
   ===================================================================== */

const Modal = {
  open({ title, body, foot = '', wide = false, fixed = false }) {
    const titleEl = $('#modal-title');
    titleEl.textContent = title;
    titleEl.style.display = title ? '' : 'none';
    $('#modal-body').innerHTML = body;
    $('#modal-foot').innerHTML = foot;
    $('#modal-shell').classList.toggle('wide', !!wide);
    // fixed: the window keeps one size; only the list inside it scrolls.
    $('#modal-shell').classList.toggle('fixed-size', !!fixed);
    $('#modal-backdrop').classList.add('open');
  },
  close() {
    // Tear down any active rich editor BEFORE removing modal DOM, otherwise
    // the document-level click listeners pile up across modal opens.
    if (Editor._tribuneeState && Editor._tribuneeState.bioEditor && Editor._tribuneeState.bioEditor.destroy) {
      try { Editor._tribuneeState.bioEditor.destroy(); } catch (e) {}
      Editor._tribuneeState.bioEditor = null;
    }
    $('#modal-shell').classList.remove('fullscreen', 'fixed-size');
    $('#modal-backdrop').classList.remove('open');
  }
};

/* =====================================================================
   ARTICLE PICKER
   A "which story?" field: a button that opens a fixed-size panel with a
   search box and every story, newest first. The chosen id sits in a
   hidden input with the given id, so forms read it with $('#id').value.
   ===================================================================== */
const ArticlePicker = {
  html({ id, articles, selected = '', noneLabel = 'No particular story' }) {
    const list = [...articles].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const cur = list.find(a => a.id === selected);
    return `
      <div class="apick" data-apick="${id}" data-none="${escapeHtml(noneLabel)}">
        <input type="hidden" id="${id}" value="${cur ? cur.id : ''}" />
        <button type="button" class="apick-trigger" aria-haspopup="listbox" aria-expanded="false" onclick="ArticlePicker.toggle('${id}')">
          <span class="apick-current${cur ? '' : ' is-none'}">${escapeHtml(cur ? cur.title : noneLabel)}</span>
          <span class="apick-caret" aria-hidden="true">▾</span>
        </button>
        <div class="apick-panel" hidden>
          <input type="search" class="apick-search" placeholder="Search by title or writer" aria-label="Search stories"
            oninput="ArticlePicker.filter('${id}', this.value)" onkeydown="ArticlePicker.key(event, '${id}')" />
          <div class="apick-list" role="listbox">
            <button type="button" class="apick-opt apick-none" role="option" data-id="" onclick="ArticlePicker.choose('${id}', '')">${escapeHtml(noneLabel)}</button>
            ${list.map(a => `
              <button type="button" class="apick-opt" role="option" data-id="${a.id}"
                data-q="${escapeHtml(`${a.title} ${a.author || ''} ${articleKicker(a)}`.toLowerCase())}"
                onclick="ArticlePicker.choose('${id}', '${a.id}')">
                <span class="apick-title">${escapeHtml(a.title)}</span>
                <span class="apick-meta">${escapeHtml(a.author || '')} · ${escapeHtml(articleKicker(a))} · ${formatDate(a.createdAt)}</span>
              </button>`).join('')}
            <p class="apick-empty" hidden>No stories match.</p>
          </div>
        </div>
      </div>`;
  },
  _root(id) { return $(`[data-apick="${id}"]`); },
  toggle(id) {
    const root = this._root(id); if (!root) return;
    const panel = root.querySelector('.apick-panel');
    const opening = panel.hidden;
    ArticlePicker.closeAll();
    if (!opening) return;
    panel.hidden = false;
    root.querySelector('.apick-trigger').setAttribute('aria-expanded', 'true');
    const cur = root.querySelector('input[type=hidden]').value;
    root.querySelectorAll('.apick-opt').forEach(o => o.classList.toggle('is-current', o.dataset.id === cur));
    root.querySelector('.apick-search').focus();
    root.querySelector('.apick-opt.is-current')?.scrollIntoView({ block: 'nearest' });
  },
  closeAll() {
    $$('.apick').forEach(r => {
      r.querySelector('.apick-panel').hidden = true;
      r.querySelector('.apick-trigger').setAttribute('aria-expanded', 'false');
    });
  },
  filter(id, q) {
    const root = this._root(id); if (!root) return;
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    root.querySelectorAll('.apick-opt').forEach(o => {
      const hit = o.dataset.id === '' ? !words.length : words.every(w => o.dataset.q.includes(w));
      o.hidden = !hit;
      if (hit && o.dataset.id) shown++;
    });
    root.querySelector('.apick-empty').hidden = shown > 0 || !words.length;
  },
  key(e, id) {
    if (e.key === 'Escape') { e.preventDefault(); this.closeAll(); this._root(id)?.querySelector('.apick-trigger').focus(); }
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = [...this._root(id).querySelectorAll('.apick-opt')].find(o => !o.hidden);
      if (first) this.choose(id, first.dataset.id);
    }
  },
  choose(id, articleId) {
    const root = this._root(id); if (!root) return;
    root.querySelector('input[type=hidden]').value = articleId;
    const opt = [...root.querySelectorAll('.apick-opt')].find(o => o.dataset.id === articleId);
    const label = root.querySelector('.apick-current');
    label.textContent = articleId && opt ? opt.querySelector('.apick-title').textContent : root.dataset.none;
    label.classList.toggle('is-none', !articleId);
    this.closeAll();
    root.querySelector('.apick-trigger').focus();
  }
};
document.addEventListener('click', (e) => { if (!e.target.closest('.apick')) ArticlePicker.closeAll(); });

/* =====================================================================
   ROUTER
   ===================================================================== */

/* =====================================================================
   ROUTER BRIDGE
   ─────────────────────────────────────────────────────────────────────
   React Router owns the URL. This object keeps the old Router.go('page')
   and Router.go('page/id') calls working everywhere in the engine by
   handing them to React's navigate(), which App.jsx registers on load.

   Router.current / Router.params are set by each React page when it
   mounts (see src/lib/useLegacyPage.js).
   ===================================================================== */

const ROUTE_PATHS = {
  home:        '/',
  news:        '/news',
  archive:     '/archive',
  forum:       '/forum',
  corrections: '/feedback',
  changes:     '/whats-new',
  about:       '/about',
  article:     '/article',
  tribunee:    '/tribunee',
  write:       '/write',
  review:      '/review',
  more:        '/more'
};

const Router = {
  current: 'home',
  params: {},
  _navigate: null,                       // set by App.jsx

  go(path) {
    if (typeof path !== 'string' || !path) path = 'home';
    // Leaving the Writer's desk with unpublished work asks first.
    if (Editor._guardDesk(() => this.go(path))) return;
    const [page, id] = path.split('/');
    const base = ROUTE_PATHS[page] || '/';
    const url = id && base !== '/' ? `${base}/${id}` : base;

    // Same URL again (e.g. "Report a Tip" while already on it): just re-run.
    if (location.pathname === url) {
      Pages[this.current]?.render?.(this.params);
      this._deepLink(this.current, this.params.id);
      return;
    }
    if (this._navigate) this._navigate(url);
    else location.href = url;
  },

  /* Scroll to a spot inside the page after it renders. */
  _deepLink(page, id) {
    if (!id) return;
    const go = (sel, block = 'start') =>
      setTimeout(() => document.querySelector(sel)?.scrollIntoView({ behavior: 'smooth', block }), 120);

    if (page === 'forum') go('#post-' + CSS.escape(id), 'center');
    if (page === 'about' && id === 'standards') go('.standards-block');
    if (page === 'about' && id === 'tribunees') go('#tribunees-grid-area');
    if (page === 'corrections' && id === 'submit') {
      // In the Newsroom the reader's form is folded away; open it first.
      const own = document.getElementById('nr-own');
      if (own) own.open = true;
      go('#fc-submit-block', 'center');
      setTimeout(() => $('#fc-body')?.focus(), 520);
    }
  }
};

/* =====================================================================
   ICON SET (inline SVG)
   ===================================================================== */

const Icons = {
  home:    `<svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11l9-8 9 8v10a1 1 0 0 1-1 1h-5v-7h-6v7H4a1 1 0 0 1-1-1V11z"/></svg>`,
  news:    `<svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="1"/><line x1="7" y1="9" x2="13" y2="9"/><line x1="7" y1="13" x2="17" y2="13"/><line x1="7" y1="17" x2="17" y2="17"/></svg>`,
  archive: `<svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="5"/><path d="M5 9v11h14V9"/><line x1="10" y1="13" x2="14" y2="13"/></svg>`,
  newsroom: `<svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4h11a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H8l-4 3v-3H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z"/><path d="M18 8h3a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-1v3l-4-3h-5a1 1 0 0 1-1-1v-1"/></svg>`,
  forum:   `<svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>`,
  pencil:  `<svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`,
  about:   `<svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 8h.01"/></svg>`,
  extras:  `<svg class="tab-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6.5" height="6.5" rx="1"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1"/><path d="M16.75 13.5v6.5M13.5 16.75H20"/></svg>`,
  view_list: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><rect x="3" y="5" width="2.5" height="2.5" fill="currentColor" stroke="none"/><rect x="3" y="11" width="2.5" height="2.5" fill="currentColor" stroke="none"/><rect x="3" y="17" width="2.5" height="2.5" fill="currentColor" stroke="none"/></svg>`,
  view_grid: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="6.5" height="6.5"/><rect x="13.5" y="4" width="6.5" height="6.5"/><rect x="4" y="13.5" width="6.5" height="6.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5"/></svg>`,
  // Small action icons, drawn like the tab icons (24 grid, 2px round strokes).
  edit:    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>`,
  trash:   `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6"/><path d="M10 11v6M14 11v6"/></svg>`,
  photo:   `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>`,
  more:    `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>`,
  pin:     `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 3h6l-1 7 4 3H6l4-3z"/></svg>`,
  link:    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  empty:   `<svg class="es-icon" viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10 36l7-20h30l7 20v12a2 2 0 0 1-2 2H12a2 2 0 0 1-2-2z"/><path d="M10 36h14l3 5h10l3-5h14"/></svg>`
};

/* =====================================================================
   TABS / NAV RENDERING
   ===================================================================== */

const NAV_TABS = [
  { id: 'home',        label: 'Home',        icon: 'home' },
  { id: 'news',        label: 'News',        icon: 'news' },
  { id: 'archive',     label: 'Editions',    icon: 'archive' },
  { id: 'forum',       label: 'Forum',       icon: 'forum' },
  { id: 'corrections', label: 'Feedback & Corrections', icon: 'pencil' },
  { id: 'about',       label: 'About',       icon: 'about' },
  { id: 'more',        label: 'More',        icon: 'extras' }
];

/* The browser tab's title. Article, profile and edition pages name what
   they show, which is also what appears when a link is shared. */
const SITE_TITLE = 'Fitrah Tribune — Documenting FIWA And Beyond';
const PAGE_TITLES = {
  news: 'News', archive: 'Editions', forum: 'Forum', corrections: 'Feedback & Corrections',
  about: 'About', more: 'More', write: 'Writer’s desk', article: 'Article', tribunee: 'The Tribunees', changes: 'What’s new'
};
function setTitle(name) {
  document.title = name ? `${name} · Fitrah Tribune` : SITE_TITLE;
}

// Pages without their own tab light up the tab they belong to.
const TAB_FOR_PAGE = { article: 'news', tribunee: 'about', review: 'corrections' };

// For the Tribunees and supervisors, Feedback & Corrections is the Newsroom
// (Nov 2026): the same tab and URL, holding the chat, the editors' inbox
// and the public record. Readers still see Feedback & Corrections.
const NEWSROOM_TAB = { id: 'corrections', label: 'Newsroom', icon: 'newsroom' };

async function renderTabs() {
  const current = TAB_FOR_PAGE[Router.current] || Router.current;
  const room = await Auth.isNewsroom();
  const tabs = room ? NAV_TABS.map(t => t.id === 'corrections' ? NEWSROOM_TAB : t) : NAV_TABS;
  $('#tabs-list').innerHTML = tabs.map(t => `
    <button class="tab-btn ${current === t.id ? 'active' : ''}" data-page="${t.id}" onclick="Router.go('${t.id}')">
      ${Icons[t.icon]}<span>${t.label}</span>
    </button>
  `).join('');
}

async function renderUserArea() {
  const user = Auth.current();
  const isTribunee = await Auth.isTribunee();
  const title = await Auth.title();
  const slot = $('#tabs-user');

  if (Auth.isGuest()) {
    slot.innerHTML = `
      <span class="tier-badge guest">Guest</span>
      <button class="btn-signin" onclick="SignIn.open()">Sign in</button>
    `;
  } else {
    const editingActive = Editor.active;
    // Stories being checked (Dec 2026): the count is what waits on you.
    const room = await Auth.isNewsroom();
    const waiting = room ? (await Reviews.waiting().catch(() => [])).length : 0;
    slot.innerHTML = `
      ${isTribunee ? `<button class="btn-ghost btn-write" style="display:inline-flex" onclick="Router.go('write')">Write</button>` : ''}
      ${room ? `<button class="btn-ghost btn-checks${waiting ? ' has-waiting' : ''}" style="display:inline-flex" onclick="Router.go('review')" title="Stories being checked">Checks${waiting ? `<span class="checks-count">${waiting}</span>` : ''}</button>` : ''}
      ${isTribunee ? `<button class="btn-ghost ${editingActive ? 'editing-active' : ''}" style="display:inline-flex" onclick="Editor.toggle(${!editingActive})">${editingActive ? 'Exit editing' : 'Editing mode'}</button>` : ''}
      <span class="tier-badge ${user.tier}${title && title !== 'Admin' ? ' titled' : ''}">${title && title !== 'Admin' ? escapeHtml(title) : user.tier === 'fiwa' ? 'FIWA' : 'Public'}</span>
      ${isTribunee
        ? `<button class="user-name user-name-link" title="Your profile" onclick="Editor.openMyProfile()">${escapeHtml(user.name)}</button>`
        : `<span class="user-name">${escapeHtml(user.name)}</span>`}
      <div class="user-avatar"${isTribunee ? ' role="button" title="Your profile" style="cursor:pointer" onclick="Editor.openMyProfile()"' : ''}>${initials(user.name)}</div>
      <button class="btn-signout" onclick="SignIn.signOut()">Sign out</button>
    `;
  }
  // Signing in or out can turn Feedback & Corrections into the Newsroom.
  await renderTabs();
  window.dispatchEvent(new Event('fitr:user'));
}

/* =====================================================================
   SIGN-IN FLOW
   ===================================================================== */

const SignIn = {
  open() {
    if (Store.remote) return this.openGoogle();
    Modal.open({
      title: 'Sign in to Fitrah Tribune',
      body: `
        <div class="signin-tier-info">
          <strong>Three modes of access:</strong>
          <br>· <strong>Guest</strong> — read everything, no posting (default).
          <br>· <strong>Public account</strong> — any email; can read the forum and submit corrections.
          <br>· <strong>FIWA account</strong> — emails ending <strong>@fiwa.sch.id</strong> see additional reporting. Tribunees can post to the forum.
          <br><br><strong>Demo:</strong> any password works. Sign in as <strong>demo.ammar@fiwa.sch.id</strong> (an admin) or <strong>demo.arza@fiwa.sch.id</strong> (a Tribunee); each roster member with a login is <strong>demo.&lt;first name&gt;@fiwa.sch.id</strong>.
        </div>
        <div class="field">
          <label for="signin-email">Email</label>
          <input type="email" id="signin-email" placeholder="you@example.com or you@fiwa.sch.id" />
        </div>
        <div class="field">
          <label for="signin-password">Password</label>
          <input type="password" id="signin-password" placeholder="••••••••" />
          <div class="field-hint">Demo mode — any password works. Real authentication arrives with the production backend.</div>
        </div>
      `,
      foot: `
        <button class="btn-ghost" onclick="Modal.close()">Cancel</button>
        <button class="btn-navy" onclick="SignIn.submit()">Sign in</button>
      `
    });
    setTimeout(() => $('#signin-email')?.focus(), 100);
  },

  // The real site: one button, Google does the rest.
  openGoogle() {
    Modal.open({
      title: 'Sign in to Fitrah Tribune',
      body: `
        <p class="signin-lead">Use your Google account. Anyone can sign in to send the editors a note; Tribunees sign in with their <strong>@fiwa.sch.id</strong> account.</p>
      `,
      foot: `
        <button class="btn-ghost" onclick="Modal.close()">Cancel</button>
        <button class="btn-navy" onclick="SignIn.google()">Continue with Google</button>
      `
    });
  },

  async google() {
    try { await Auth.signIn(); }
    catch (e) { toast(e.message, 'error'); }
  },

  async submit() {
    const email = $('#signin-email').value.trim();
    const password = $('#signin-password').value;
    if (!email || !password) {
      toast('Please enter email and password', 'error');
      return;
    }
    try {
      const user = await Auth.signIn(email, password);
      Modal.close();
      await renderUserArea();
      Pages[Router.current]?.render?.(Router.params);
      toast(`Signed in as ${user.name}` + (user.tier === 'fiwa' ? ' (FIWA)' : ''), 'success');
    } catch (e) {
      toast(e.message, 'error');
    }
  },

  async signOut() {
    await Auth.signOut();
    Editor.active = false;
    try { sessionStorage.removeItem('fitrah:editing'); } catch (e) {}
    document.body.classList.remove('editing');
    $('#edit-banner').style.display = 'none';
    await renderUserArea();
    Pages[Router.current]?.render?.(Router.params);
    toast('Signed out');
  }
};

/* =====================================================================
   EDITING MODE
   ===================================================================== */

const Editor = {
  active: false,

  async toggle(on) {
    const allowed = await Auth.isTribunee();
    if (on && !allowed) {
      toast('Editing mode is for tribunees only', 'error');
      return;
    }
    this.active = !!on;
    try { sessionStorage.setItem('fitrah:editing', this.active ? '1' : '0'); } catch (e) {}
    document.body.classList.toggle('editing', this.active);
    $('#edit-banner').style.display = this.active ? 'flex' : 'none';
    await renderUserArea();
    // Re-render the current page. We re-derive params from the URL hash so
    // that toggling editing mode while on /tribunee/:id or /article/:id
    // never loses the id and shows a "Not specified" empty state.
    Pages[Router.current]?.render?.(Router.params);
  },

  /* Article ─────────────────────────── */
  async editArticleById(id) {
    const a = await Store.get('articles', id);
    if (a) this.newArticle(a);
  },

  // Articles are written on the Writer's desk, a page of its own
  // (/write and /write/:id). See Pages.write and mountDesk below.
  newArticle(existing = null) {
    Router.go(existing && existing.id ? `write/${existing.id}` : 'write');
  },

  _teardownDesk() {
    const s = Editor._articleState;
    if (s && s.bodyEditor && s.bodyEditor.destroy) {
      try { s.bodyEditor.destroy(); } catch (e) {}
    }
    if (s && s.stopDraft) s.stopDraft();
    Editor._articleState = null;
  },

  /* Drafts: the desk saves unpublished work as you go, one draft per
     writer per article ("new" for a story not yet published). Opening the
     desk again brings it back. Publishing deletes it. */
  _draftId(articleId) {
    const who = (Auth.current().email || 'guest').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    return `draft-${who}-${articleId || 'new'}`;
  },

  /* Returns true (and asks) if leaving now would leave the desk with
     unpublished changes; `go` runs if the writer chooses to leave. */
  _guardDesk(go) {
    const s = Editor._articleState;
    if (!s || !s.isDirty || !document.querySelector('.desk') || !s.isDirty()) return false;
    s.flushDraft();
    Modal.open({
      title: 'Leave the Writer’s desk?',
      body: s.review
        ? `<p class="desk-leave-text">Your fixes to this story aren’t saved. If you leave now, they’re lost.</p>`
        : `<p class="desk-leave-text">Your changes aren’t sent yet. They’re saved as a draft, and come back when you open ${s.isEditing ? 'this story’s editor' : 'the Writer’s desk'} again.</p>`,
      foot: `<button class="btn-ghost" id="desk-stay">Keep writing</button><button class="btn-navy" id="desk-leave">Leave</button>`
    });
    $('#desk-stay').onclick = () => Modal.close();
    $('#desk-leave').onclick = () => { Modal.close(); Editor._teardownDesk(); go(); };
    return true;
  },

  /* Builds the Writer's desk into `root`. The page column shows the story in
     the reader's own fonts; settings sit in the side panel. Field ids
     (#art-*) are what saveArticle reads. */
  async mountDesk(root, existing = null, review = null) {
    // Three ways in (Dec 2026): a new story, a published story, or a story
    // being checked (review). Stories being checked have no drafts: fixes
    // are saved on the story itself.
    const isEditing = review ? !!review.articleId : !!(existing && existing.id);
    if (review && !existing && review.articleId) existing = { id: review.articleId };
    const me = (Auth.current().email || '').toLowerCase();
    const isWriter = review && (review.writerEmail || '').toLowerCase() === me;
    const holds = review ? (review.stage === 'returned' ? isWriter : await Auth.canReview(review.stage)) : false;
    const editor = await Auth.isEditor();
    const draftId = Editor._draftId(isEditing ? existing.id : null);
    const draft = review ? null : await Store.get('drafts', draftId);
    const a = review ? { ...review.fields } : { ...(existing || {}), ...(draft ? draft.fields : {}) };
    // What the gold button does, and what the bar says.
    const mode = review ? (review.stage === 'returned' ? 'resend' : 'fix')
      : isEditing ? (editor ? 'save' : 'propose') : 'send';
    const MODE_LABEL = { send: 'Send for checking', propose: 'Send changes for checking', save: 'Save changes', resend: 'Send in again', fix: 'Save fixes' };
    const statusText = review
      ? (review.stage === 'returned' ? 'Sent back to the writer' : `Being checked: ${Reviews.stageLabel(review.stage)}`)
      : isEditing ? (editor ? 'Editing a published story' : 'Changes to a published story')
      : 'New story';
    const lastNote = review ? [...(review.log || [])].reverse().find(l => l.act === 'returned') : null;
    const articleState = {
      coverImage: a.coverImage || null,
      coverAspect: parseAspect(a.coverAspect, 16/9),
      // New stories keep the photo's own shape (Ammar, Dec 2026).
      coverOriginal: a.coverImage ? !!a.coverOriginal : a.coverOriginal !== false,
      coverFit: 'crop',
      bodyEditor: null
    };
    Editor._articleState = articleState;

    const tribunees = (await Store.list('tribunees')).slice().sort((x, y) => (x.name || '').localeCompare(y.name || ''));
    const writers = (a.author || Auth.current().name || '').split(/\s*(?:&|,|\band\b)\s*/).filter(Boolean);
    const emptyCover = `<span class="desk-cover-empty">${RichEditor.ICONS ? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${RichEditor.ICONS.image}"/></svg>` : ''}<b>Add a cover photo</b><span>Click, paste or drop a picture here (optional)</span></span>`;

    root.innerHTML = `
      <div class="desk">
        <div class="desk-bar">
          <a class="desk-back" onclick="Router.go(${review ? `'review/${review.id}'` : isEditing ? `'article/${existing.id}'` : `'news'`})">← Back</a>
          <span class="desk-name">Writer’s desk</span>
          <span class="desk-status${review ? ' desk-status-' + escapeHtml(review.stage) : ''}">${escapeHtml(statusText)}</span>
          <span class="desk-saved" id="desk-saved">${draft ? `Draft from ${relativeTime(draft.savedAt)} · <a id="desk-discard">Discard draft</a>` : ''}</span>
          <span class="desk-actions">
            ${isEditing && editor && !review ? `<button class="btn-ghost desk-delete" onclick="Editor.deleteArticle('${existing.id}')">Delete</button>` : ''}
            ${mode === 'resend' ? `<button class="btn-ghost" onclick="Editor.deskSubmit('fix')">Save</button>` : ''}
            <button class="btn-gold" onclick="Editor.deskSubmit('${mode}')">${MODE_LABEL[mode]}</button>
          </span>
        </div>
        ${mode === 'send' || mode === 'propose' ? `<div class="desk-flow">${Reviews.flowHTML(null)}<span>The story goes live after the Editors, the CAE and the Advisor approve it.</span></div>` : ''}
        ${review ? `<div class="desk-flow">${Reviews.flowHTML(review.stage)}</div>` : ''}
        ${lastNote && review.stage === 'returned' ? `
          <div class="desk-note"><b>${escapeHtml(lastNote.by || 'A checker')}${lastNote.title ? ` (${escapeHtml(lastNote.title)})` : ''} asked for changes:</b>
            <p>${escapeHtml(lastNote.note || '')}</p></div>` : ''}
        <div class="desk-main">
          <div class="desk-page">
            <div class="desk-kicker" id="desk-kicker"></div>
            <textarea id="art-title" class="desk-headline" rows="1" placeholder="Headline">${escapeHtml(a.title || '')}</textarea>
            <textarea id="art-deck" class="desk-deck" rows="1" placeholder="Deck: one line that sums up the story">${escapeHtml(a.deck || '')}</textarea>
            <div class="desk-byline" id="desk-byline"></div>
            <div class="cover-preview afp-preview desk-cover" id="cover-preview" style="aspect-ratio: ${articleState.coverAspect};">
              ${articleState.coverImage
                ? `<img src="${safeUrl(articleState.coverImage)}" alt="" /><button type="button" class="cover-clear" id="cover-clear">×</button>`
                : emptyCover}
            </div>
            <input type="text" id="art-cover-caption" class="desk-caption" value="${escapeHtml(a.coverCaption || '')}" placeholder="Caption: what the photo shows, and who took it" />
            <div id="art-body-editor" class="desk-body"></div>
          </div>

          <aside class="desk-panel">
            <h2>Story settings</h2>
            <div class="desk-group-label">Where it goes</div>
            <div class="field">
              <label>Section</label>
              <div class="desk-seg" id="desk-section">
                ${NEWS_SECTIONS.map(x => `<button type="button" data-sec="${x.id}" class="${a.section === x.id ? 'active' : ''}">${x.label}</button>`).join('')}
              </div>
              <select id="art-section" hidden>
                <option value=""></option>
                ${NEWS_SECTIONS.map(x => `<option value="${x.id}" ${a.section === x.id ? 'selected' : ''}>${x.label}</option>`).join('')}
              </select>
            </div>
            <div class="field">
              <label>Category (optional)</label>
              <select id="art-tab"></select>
            </div>
            <div class="desk-group-label">Who wrote it</div>
            <div class="field">
              <label>Writers</label>
              <div class="desk-chips" id="desk-writers"></div>
              <select id="desk-add-writer">
                <option value="">+ Add a Tribunee</option>
                ${tribunees.map(t => `<option value="${escapeHtml(t.name)}">${escapeHtml(t.name)}</option>`).join('')}
              </select>
              <input type="text" id="desk-other-writer" placeholder="Or type another name and press Enter" />
              <input type="hidden" id="art-author" />
              <div class="field-hint">Tribunees’ names link to their profiles on the article.</div>
            </div>
            <div class="desk-group-label">Cover photo</div>
            <div class="field">
              <label>Shape</label>
              <div class="desk-seg desk-shapes" id="desk-shape">
                ${DESK_SHAPES.map(x => `<button type="button" data-shape="${x.id}">${x.label}</button>`).join('')}
              </div>
              <div class="field-hint">“As uploaded” keeps the photo’s own shape. You can switch any time; nothing is cut off the photo itself.</div>
            </div>
            <div class="field-row">
              <div class="field">
                <label>Visibility</label>
                <select id="art-visibility">
                  <option value="public" ${a.visibility === 'public' || (isEditing && a.visibility !== 'fiwa') ? 'selected' : ''}>Public</option>
                  <option value="fiwa" ${a.visibility === 'fiwa' || (!isEditing && a.visibility !== 'public') ? 'selected' : ''}>FIWA only</option>
                </select>
                <div class="field-hint" id="art-visibility-hint">Internal News is always FIWA only.</div>
              </div>
              <div class="field">
                <label>Language</label>
                <select id="art-lang">
                  <option value="en" ${(a.lang || 'en') === 'en' ? 'selected' : ''}>English</option>
                  <option value="id" ${a.lang === 'id' ? 'selected' : ''}>Indonesian</option>
                </select>
              </div>
            </div>
            <div class="desk-group-label">In print</div>
            <div class="field">
              <label>Also in print? Edition number</label>
              <input type="number" id="art-edition" value="${escapeHtml(String(a.edition || ''))}" placeholder="Leave empty for web-only" min="1" />
              <div class="field-hint">Adds “In print · Edition N” to the byline.</div>
            </div>
            ${!isEditing && !review ? `
              <div class="pdf-import-row">
                <div class="pdf-icon">PDF</div>
                <div class="pdf-text"><strong>Import from PDF</strong>: text goes into the page; images go at the bottom for you to place.</div>
                <button id="pdf-import-btn">Choose PDF</button>
              </div>
            ` : mode !== 'save' ? '' : `
              <div class="field" style="background: var(--paper-deep); padding: 0.9rem 1rem; border-left: 3px solid var(--gold);">
                <label style="display: flex; align-items: center; gap: 0.5rem; cursor: pointer;">
                  <input type="checkbox" id="art-log-correction" style="width: auto;" />
                  <span style="text-transform: none; letter-spacing: 0; font-family: var(--ui); font-size: 0.9rem; color: var(--ink);">Log this edit as a public correction</span>
                </label>
                <div class="field-hint" style="margin-top: 0.4rem;">If checked, this change appears on the Corrections page (article itself stays clean).</div>
                <input type="text" id="art-correction-note" placeholder="What was corrected? (e.g. 'Misspelled name', 'Wrong date')" style="margin-top: 0.6rem; display: none;" />
              </div>
            `}
            <div class="desk-count" id="desk-count"></div>
          </aside>
        </div>
      </div>
    `;

    // Headline and deck grow with their text; Enter doesn't add a line.
    root.querySelectorAll('.desk-headline, .desk-deck').forEach(t => {
      const fit = () => { t.style.height = 'auto'; t.style.height = t.scrollHeight + 'px'; };
      t.addEventListener('input', fit);
      t.addEventListener('keydown', e => { if (e.key === 'Enter') e.preventDefault(); });
      requestAnimationFrame(fit);
    });

    // Section buttons drive the hidden select the save code reads.
    $('#desk-section').querySelectorAll('button').forEach(b => {
      b.onclick = () => {
        $('#desk-section').querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b));
        $('#art-section').value = b.dataset.sec;
        $('#art-section').onchange?.();
      };
    });

    // Writers: chips, kept in sync with the hidden byline field.
    const drawWriters = () => {
      $('#art-author').value = writers.join(' & ');
      $('#desk-writers').innerHTML = writers.map((n, i) => `
        <span class="desk-chip"><span class="ar-avatar sm">${escapeHtml(initials(n))}</span>${escapeHtml(n)}
          <button type="button" data-i="${i}" title="Remove">×</button></span>`).join('');
      $('#desk-writers').querySelectorAll('button').forEach(b => {
        b.onclick = () => { writers.splice(+b.dataset.i, 1); drawWriters(); };
      });
      drawByline();
    };
    const addWriter = (n) => { n = (n || '').trim(); if (n && !writers.includes(n)) writers.push(n); drawWriters(); };
    $('#desk-add-writer').onchange = (e) => { addWriter(e.target.value); e.target.value = ''; };
    $('#desk-other-writer').onkeydown = (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault(); addWriter(e.target.value); e.target.value = '';
    };

    // Live kicker, byline and word count, as the reader will see them.
    const countWords = () => {
      const ed = articleState.bodyEditor && articleState.bodyEditor.editor;
      return ed ? ed.textContent.replace(/\u200B/g, '').split(/\s+/).filter(Boolean).length : 0;
    };
    const drawByline = () => {
      const words = countWords();
      const mins = Math.max(1, Math.round(words / 200));
      $('#desk-byline').innerHTML = `
        <span class="ar-avatars">${writers.map(n => `<span class="ar-avatar">${escapeHtml(initials(n))}</span>`).join('')}</span>
        <span>By <b>${writers.map(escapeHtml).join(' &amp; ') || '…'}</b> <span class="ar-date">· ${mins} min read</span></span>`;
      $('#desk-count').textContent = `${words} word${words === 1 ? '' : 's'} · ${mins} min read`;
    };
    const tabsAll = await Store.list('newsTabs');
    const drawKicker = () => {
      const tabLabel = tabsAll.find(t => t.id === $('#art-tab').value)?.label || '';
      $('#desk-kicker').textContent = articleKicker({ section: $('#art-section').value, tabLabel, visibility: $('#art-visibility').value }, { fiwaLabel: 'FIWA-only' });
    };
    const coverPreview = $('#cover-preview');
    const syncCaption = () => { $('#art-cover-caption').style.display = articleState.coverImage ? '' : 'none'; };
    new MutationObserver(syncCaption).observe(coverPreview, { childList: true });
    syncCaption();

    // Mount rich editor
    const mount = RichEditor.mount($('#art-body-editor'), {
      initial: a.body || '',
      placeholder: 'Write your story here. Paste or drop pictures straight in; the toolbar adds headings, quotes, pictures and videos.',
      allowImages: true,
      allowVideo: true
    });
    articleState.bodyEditor = mount;

    // Wire tab dropdown
    const tabs = await Store.list('newsTabs');
    const tabSelect = $('#art-tab');
    const sectionSelect = $('#art-section');
    // Only offer categories that belong to the chosen section.
    const refreshTabs = () => {
      const sec = sectionSelect.value;
      const keep = tabSelect.value || a.tab;
      const fits = tabs.filter(t => !sec || t.section === sec);
      tabSelect.innerHTML = '<option value="">— None —</option>' +
        fits.map(t => `<option value="${t.id}" ${keep === t.id ? 'selected' : ''}>${escapeHtml(t.label)}</option>`).join('');
    };
    refreshTabs();
    // Internal News is always FIWA-only: the Public choice is turned off.
    const visSelect = $('#art-visibility');
    const lockVisibility = () => {
      const internal = sectionSelect.value !== 'external';
      if (internal) visSelect.value = 'fiwa';
      visSelect.querySelector('option[value="public"]').disabled = internal;
      $('#art-visibility-hint').style.display = internal ? '' : 'none';
    };
    lockVisibility();
    sectionSelect.onchange = () => { refreshTabs(); lockVisibility(); drawKicker(); };
    tabSelect.onchange = drawKicker;
    $('#art-visibility').onchange = drawKicker;

    // Cover photo: the whole photo is stored, and its shape on the page is
    // only how it is framed (Ammar, Dec 2026: simpler, and switchable).
    const previewEl = coverPreview;
    const shapeBtns = $('#desk-shape').querySelectorAll('button');
    const naturalAspect = (src) => new Promise((res) => {
      const im = new Image();
      im.onload = () => res(im.naturalWidth && im.naturalHeight ? im.naturalWidth / im.naturalHeight : 16/9);
      im.onerror = () => res(articleState.coverAspect);
      im.src = src;
    });
    const showShape = () => {
      const cur = articleState.coverOriginal ? 'original'
        : (DESK_SHAPES.find(x => x.ratio && Math.abs(x.ratio - articleState.coverAspect) < 0.01) || {}).id;
      shapeBtns.forEach(b => b.classList.toggle('active', b.dataset.shape === cur));
      const r = articleState.coverImage || !articleState.coverOriginal ? articleState.coverAspect : 16 / 9;
      previewEl.style.aspectRatio = String(r);
      previewEl.style.maxWidth = `min(100%, calc(75vh * ${r}))`;
      previewEl.style.marginInline = 'auto';
    };
    const setShape = async (id) => {
      const sh = DESK_SHAPES.find(x => x.id === id);
      if (!sh) return;
      articleState.coverOriginal = !sh.ratio;
      if (sh.ratio) articleState.coverAspect = sh.ratio;
      else if (articleState.coverImage) articleState.coverAspect = await naturalAspect(articleState.coverImage);
      showShape();
      schedule();
    };
    shapeBtns.forEach(b => { b.onclick = () => setShape(b.dataset.shape); });
    showShape();

    const setCover = async (dataUrl) => {
      articleState.coverImage = dataUrl;
      if (articleState.coverOriginal) articleState.coverAspect = await naturalAspect(dataUrl);
      previewEl.innerHTML = `<img src="${safeUrl(dataUrl)}" alt="" /><button type="button" class="cover-clear" id="cover-clear" title="Remove the cover photo">×</button>`;
      bindClear();
      showShape();
    };
    const bindClear = () => {
      const btn = $('#cover-clear');
      if (btn) btn.onclick = (e2) => {
        e2.stopPropagation();
        articleState.coverImage = null;
        previewEl.innerHTML = emptyCover;
        showShape();
      };
    };
    bindClear();
    previewEl.onclick = (e) => {
      if (e.target.id === 'cover-clear') return;
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/*';
      input.onchange = async (ev) => {
        const file = ev.target.files[0];
        if (!file) return;
        try { await setCover(await compressImage(file, 1600, 0.85)); }
        catch (err) { toast('Cover photo upload failed: ' + err.message, 'error'); }
      };
      input.click();
    };
    // Dropping a picture on the cover area sets it too.
    previewEl.addEventListener('dragover', (e) => { e.preventDefault(); previewEl.classList.add('drag'); });
    previewEl.addEventListener('dragleave', () => previewEl.classList.remove('drag'));
    previewEl.addEventListener('drop', async (e) => {
      e.preventDefault();
      previewEl.classList.remove('drag');
      const file = [...(e.dataTransfer?.files || [])].find(f => /^image\//.test(f.type));
      if (!file) return;
      try { await setCover(await compressImage(file, 1600, 0.85)); schedule(); }
      catch (err) { toast('Cover photo upload failed: ' + err.message, 'error'); }
    });

    // PDF import button
    const pdfBtn = $('#pdf-import-btn');
    if (pdfBtn) {
      pdfBtn.onclick = async () => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'application/pdf,.pdf';
        input.onchange = async (ev) => {
          const file = ev.target.files[0];
          if (!file) return;
          pdfBtn.disabled = true;
          pdfBtn.textContent = 'Importing…';
          try {
            const result = await importFromPDF(file);
            if (!result) { pdfBtn.disabled = false; pdfBtn.textContent = 'Choose PDF'; return; }

            // Inject text as paragraphs into editor
            const editor = articleState.bodyEditor.editor;
            const textHTML = result.text.split(/\n\n+/)
              .filter(p => p.trim())
              .map(p => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`)
              .join('');

            // Append images at the bottom with a visible header
            const imagesHTML = result.images.length
              ? `<hr><p><em>— Images extracted from the PDF (drag/move them into place):</em></p>` +
                result.images.map(src => `<img class="rte-image" src="${src}" alt="" />`).join('')
              : '';

            editor.innerHTML = (textHTML || '<p><br></p>') + imagesHTML;
            toast(`Imported ${result.text.split(/\s+/).length} words${result.images.length ? ' + ' + result.images.length + ' images' : ''}`, 'success');
          } catch (err) {
            console.error(err);
            toast('PDF import failed: ' + (err.message || 'unknown error'), 'error');
          }
          pdfBtn.disabled = false;
          pdfBtn.textContent = 'Choose PDF';
        };
        input.click();
      };
    }

    // Correction checkbox
    const cb = $('#art-log-correction');
    if (cb) cb.onchange = () => {
      $('#art-correction-note').style.display = cb.checked ? 'block' : 'none';
    };

    mount.editor.addEventListener('input', drawByline);
    drawWriters();
    drawKicker();

    // Autosave the draft a moment after each change, and on the way out.
    const collect = () => ({
      title: $('#art-title').value, deck: $('#art-deck').value,
      body: mount.getHTML(), author: $('#art-author').value,
      section: $('#art-section').value, tab: $('#art-tab').value,
      visibility: $('#art-visibility').value, lang: $('#art-lang').value,
      edition: $('#art-edition').value ? parseInt($('#art-edition').value, 10) : null,
      coverImage: articleState.coverImage, coverAspect: articleState.coverAspect,
      coverFit: 'crop', coverOriginal: !!articleState.coverOriginal,
      coverCaption: articleState.coverImage ? $('#art-cover-caption').value : ''
    });
    const original = JSON.stringify(collect());
    let lastSaved = draft ? null : original;
    let timer = null;
    const deskEl = root.querySelector('.desk');
    const flush = () => {
      clearTimeout(timer);
      if (!document.contains(deskEl)) return;
      const snap = JSON.stringify(collect());
      if (snap === lastSaved) return;
      if (review) {
        // No drafts for a story being checked: the button saves the fixes.
        const label = $('#desk-saved');
        if (label) label.textContent = snap === original ? '' : 'Not saved yet';
        return;
      }
      lastSaved = snap;
      const label = $('#desk-saved');
      if (snap === original && !draft) {
        Store.remove('drafts', draftId);
        if (label) label.textContent = '';
        return;
      }
      Store.save('drafts', { id: draftId, articleId: isEditing ? existing.id : null,
        email: Auth.current().email, fields: JSON.parse(snap), savedAt: Date.now() })
        .then(() => { if (label) label.textContent = 'Draft saved'; })
        .catch(() => { if (label) label.textContent = 'Couldn’t save the draft (too big for this browser)'; });
    };
    const schedule = () => { clearTimeout(timer); timer = setTimeout(flush, 1200); };
    ['input', 'change', 'click'].forEach(ev => deskEl.addEventListener(ev, schedule));
    const coverWatch = new MutationObserver(schedule);
    coverWatch.observe($('#cover-preview'), { childList: true });
    const onUnload = (e) => {
      flush();
      if (articleState.isDirty()) { e.preventDefault(); e.returnValue = ''; }
    };
    // Links React handles itself (the footer) go through the same question.
    const onLink = (e) => {
      const link = e.target.closest('a[href]');
      if (!link || deskEl.contains(link) || link.target === '_blank') return;
      const url = new URL(link.href, location.href);
      if (url.origin !== location.origin) return;
      if (Editor._guardDesk(() => Router._navigate ? Router._navigate(url.pathname) : (location.href = url.href))) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener('beforeunload', onUnload);
    window.addEventListener('popstate', flush);
    document.addEventListener('click', onLink, true);
    articleState.isEditing = isEditing;
    articleState.review = review;
    articleState.existingId = isEditing ? existing.id : null;
    articleState.collect = collect;
    articleState.flushDraft = flush;
    articleState.isDirty = () => JSON.stringify(collect()) !== original || !!draft;
    articleState.discardDraft = () => Store.remove('drafts', draftId);
    articleState.stopDraft = () => {
      clearTimeout(timer);
      coverWatch.disconnect();
      window.removeEventListener('beforeunload', onUnload);
      window.removeEventListener('popstate', flush);
      document.removeEventListener('click', onLink, true);
    };

    const discard = $('#desk-discard');
    if (discard) discard.onclick = async () => {
      if (!confirm('Discard this draft? Your unpublished changes will be lost.')) return;
      await Store.remove('drafts', draftId);
      Editor._teardownDesk();
      Pages.write.render(Router.params);
    };
  },

  /* The desk's buttons (Dec 2026). New stories and a writer's changes are
     sent in to be checked; Editors save changes to a published story
     directly (corrections); whoever holds a story being checked saves
     their fixes on it. See Reviews below. */
  async deskSubmit(mode) {
    const state = Editor._articleState || {};
    if (!state.collect) return;
    const f = state.collect();
    const fields = {
      title: f.title.trim(), deck: f.deck.trim(), body: f.body, author: f.author.trim(),
      section: f.section, tab: f.tab, subtab: '',
      visibility: f.section === 'external' ? f.visibility : 'fiwa',
      lang: f.lang, edition: f.edition,
      coverImage: f.coverImage || null,
      coverAspect: parseAspect(f.coverAspect, 16/9), coverFit: 'crop', coverOriginal: !!f.coverOriginal,
      coverCaption: f.coverImage ? f.coverCaption.trim() : ''
    };
    if (!fields.title) { toast('Add a headline first', 'error'); return; }
    if (!fields.section) { toast('Choose Internal or External News', 'error'); return; }
    const btns = $$('.desk-actions button');
    btns.forEach(b => { b.disabled = true; });
    try {
      if (mode === 'save') {
        // An Editor fixing a published story.
        const id = state.existingId;
        const item = { ...((await Store.get('articles', id)) || {}), ...fields, id };
        await Store.save('articles', item);
        const logCb = $('#art-log-correction');
        if (logCb && logCb.checked) {
          await Store.save('corrections', {
            articleId: id, articleTitle: fields.title, edition: fields.edition,
            note: $('#art-correction-note').value.trim() || 'Edited',
            editor: Auth.current().name
          });
        }
        state.discardDraft?.();
        Editor._teardownDesk();
        Router.go(`article/${id}`);
        toast('Story updated', 'success');
        return;
      }
      if (mode === 'send' || mode === 'propose') {
        const r = await Reviews.send(fields, state.existingId);
        state.discardDraft?.();
        Editor._teardownDesk();
        Router.go(`review/${r.id}`);
        toast('Sent to the Editors to check', 'success');
        return;
      }
      // A story being checked: fixes, or the writer sending it in again.
      const r = await Reviews.act(state.review.id, mode === 'resend' ? 'send' : 'edit', { fields });
      Editor._teardownDesk();
      Router.go(`review/${r.id}`);
      toast(mode === 'resend' ? 'Sent to the Editors again' : 'Fixes saved', 'success');
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btns.forEach(b => { b.disabled = false; });
    }
  },

  async deleteArticle(id) {
    if (!(await Auth.isEditor())) { toast('Only Editors can take a story off the site', 'error'); return; }
    if (!confirm('Delete this article? This cannot be undone.')) return;
    await Store.remove('articles', id);
    Editor._articleState?.discardDraft?.();
    Editor._teardownDesk();
    Router.go('news');
    toast('Article deleted');
  },

  async deleteArticleAndReturn(id) {
    if (!(await Auth.isEditor())) { toast('Only Editors can take a story off the site', 'error'); return; }
    if (!confirm('Delete this article? This cannot be undone.')) return;
    await Store.remove('articles', id);
    Router.go('news');
    toast('Article deleted');
  },

  /* Edition (archive) ───────────────── */
  async newEdition() {
    if (!(await Auth.isAdmin())) {
      toast('Only admins can manage archive editions', 'error');
      return;
    }
    Editor._editingEditionId = null;
    const editionState = {
      coverImage: null,
      coverAspect: 1/1.4,
      coverFit: 'crop'
    };
    Editor._editionState = editionState;

    Modal.open({
      title: 'Add a printed edition',
      body: `
        <div class="field">
          <label>Front-page cover (optional: page 1 of the PDF is used if empty)</label>
          <div class="afp-picker" id="ed-afp">
            <div class="afp-row">
              <label>Aspect</label>
              <div class="afp-pills">
                <button type="button" data-w="1" data-h="1.4">A4 ↕</button>
                <button type="button" data-w="1.4" data-h="1">A4 ↔</button>
                <button type="button" data-w="1" data-h="1">1:1</button>
                <button type="button" data-w="16" data-h="9">16:9</button>
                <button type="button" data-custom="1">Custom</button>
              </div>
              <div class="afp-custom-row" style="display:none">
                <input type="number" class="afp-w" min="0.1" step="any" value="1" />
                <span>:</span>
                <input type="number" class="afp-h" min="0.1" step="any" value="1.4" />
              </div>
            </div>
            <div class="afp-row afp-fit">
              <label>Fit</label>
              <div class="afp-pills">
                <button type="button" data-fit="crop">Crop</button>
                <button type="button" data-fit="letterbox">Letterbox</button>
              </div>
            </div>
            <div class="afp-hint">A4 ↕ matches a printed front page. Use letterbox if you'd rather keep the whole image and pad with cream.</div>
          </div>
          <div class="cover-preview afp-preview" id="ed-cover-preview" style="aspect-ratio: ${editionState.coverAspect}; max-width: 320px;">
            Click to upload a screenshot of the front page
          </div>
        </div>
        <div class="field-row">
          <div class="field">
            <label>Edition number</label>
            <input type="number" id="ed-num" placeholder="e.g. 3" />
          </div>
          <div class="field">
            <label>Publication date</label>
            <input type="date" id="ed-date" />
          </div>
        </div>
        <div class="field">
          <label>Headline / cover title</label>
          <input type="text" id="ed-title" placeholder="The lead story of this edition" />
        </div>
        ${Editor._editionFileFields({})}
        <div class="field">
          <label>Brief description</label>
          <textarea id="ed-desc" rows="3" placeholder="A short note about this edition's contents."></textarea>
          <div class="field-hint">Shown under the headline when this is the latest edition. A sentence or two.</div>
        </div>
        <div class="signin-tier-info">
          <strong>Note:</strong> An edition stays as it was printed. Swapping the PDF to fix a typo or the layout is fine; a factual fix goes in the Corrections log.
        </div>
      `,
      foot: `
        <button class="btn-ghost" onclick="Modal.close()">Cancel</button>
        <button class="btn-navy" onclick="Editor.saveEdition()">Add edition</button>
      `
    });

    setTimeout(() => Editor._wireEditionCoverPicker(editionState), 50);
  },

  // The PDF and the page titles, shared by the add and edit dialogs.
  _editionFileFields(e) {
    return `
        <div class="field">
          <label>PDF of the edition</label>
          <input type="text" id="ed-pdf" value="${escapeHtml(e.pdf || '')}" placeholder="private:edition-6.pdf" />
          <div class="field-hint">Upload the PDF to the private <code>editions</code> bucket in Supabase, then write <code>private:</code> and its file name, e.g. <code>private:edition-6.pdf</code>. Only FIWA accounts can open it. FIWA readers read it page by page here and can download it.</div>
        </div>
        <div class="field">
          <label>What's on each page (optional)</label>
          <textarea id="ed-contents" rows="5" placeholder="Front page&#10;Internal News: Building H&#10;…">${escapeHtml((e.contents || []).join('\n'))}</textarea>
          <div class="field-hint">One line per page, in order. Shown as the edition's contents; leave empty to hide them.</div>
        </div>`;
  },

  _wireEditionCoverPicker(state) {
    const previewEl = $('#ed-cover-preview');
    if (!previewEl) return;
    const pickerEl = $('#ed-afp');
    if (pickerEl) {
      wireAspectFitPicker(pickerEl, previewEl, state, 'coverAspect', 'coverFit');
    }

    // If state already carries an image (edit mode), render it
    if (state.coverImage) {
      previewEl.innerHTML = `<img src="${safeUrl(state.coverImage)}" alt="" /><button type="button" class="cover-clear" id="ed-cover-clear">×</button>`;
    }

    const bindClear = () => {
      const clearBtn = $('#ed-cover-clear');
      if (!clearBtn) return;
      clearBtn.onclick = (e) => {
        e.stopPropagation();
        state.coverImage = null;
        previewEl.innerHTML = 'Click to upload a screenshot of the front page';
      };
    };
    bindClear();

    previewEl.onclick = (e) => {
      if (e.target.id === 'ed-cover-clear') return;
      const input = document.createElement('input');
      input.type = 'file';
      input.accept = 'image/*';
      input.onchange = async (ev) => {
        const file = ev.target.files[0];
        if (!file) return;
        try {
          const cropped = await compressImageWithFit(
            file, state.coverFit, state.coverAspect, 1200, 0.85
          );
          state.coverImage = cropped;
          previewEl.innerHTML = `<img src="${safeUrl(cropped)}" alt="" /><button type="button" class="cover-clear" id="ed-cover-clear">×</button>`;
          bindClear();
        } catch (err) {
          toast('Cover upload failed: ' + err.message, 'error');
        }
      };
      input.click();
    };
  },

  async saveEdition() {
    if (!(await Auth.isAdmin())) {
      toast('Only admins can manage archive editions', 'error');
      return;
    }
    const num = parseInt($('#ed-num').value, 10);
    const date = $('#ed-date').value;
    const title = $('#ed-title').value.trim();
    const desc = $('#ed-desc').value.trim();

    if (!num || !date || !title) {
      toast('Edition number, date, and title are required', 'error');
      return;
    }

    const state = Editor._editionState || {};
    const wasEditing = !!Editor._editingEditionId;
    const existing = wasEditing
      ? (await Store.get('editions', Editor._editingEditionId)) || {}
      : {};

    const pdf = ($('#ed-pdf')?.value || '').trim();
    if (pdf && !/^(private:[\w.-]+$|https:\/\/)/.test(pdf)) {
      toast('The PDF must be private:<file name> (in the editions bucket) or an https:// link', 'error');
      return;
    }
    const contents = ($('#ed-contents')?.value || '').split('\n').map(l => l.trim()).filter(Boolean);
    // Count the pages from the PDF itself when it changes.
    let pages = pdf === existing.pdf ? existing.pages || 0 : 0;
    if (pdf && !pages && window.pdfjsLib) {
      try { pages = (await pdfjsLib.getDocument({ url: await Store.fileUrl(pdf), isEvalSupported: false }).promise).numPages; }
      catch (err) { toast('Saved, but the PDF could not be opened. Check its address.', 'error'); }
    }

    const item = {
      ...existing,
      number: num,
      date: new Date(date).getTime(),
      title, desc, pdf, contents,
      pages: pages || contents.length || 0,
      coverImage: state.coverImage || null,
      coverAspect: parseAspect(state.coverAspect, 1/1.4),
      coverFit: state.coverFit === 'letterbox' ? 'letterbox' : 'crop',
      archivedBy: existing.archivedBy || Auth.current().name
    };
    if (wasEditing) item.id = Editor._editingEditionId;

    await Store.save('editions', item);
    Editor._editingEditionId = null;
    Editor._editionState = null;

    Modal.close();
    // On an edition's own page whose number just changed, follow it.
    if (Router.current === 'archive' && Router.params.id && Number(Router.params.id) !== num) Router.go('archive/' + num);
    else Pages.archive.render(Router.params);
    toast(`${Editions.label(num)} ${wasEditing ? 'updated' : 'added'}`, 'success');
  },

  async editEdition(id) {
    if (!(await Auth.isAdmin())) {
      toast('Only admins can manage archive editions', 'error');
      return;
    }
    const e = await Store.get('editions', id);
    if (!e) { toast('Edition not found', 'error'); return; }
    Editor._editingEditionId = id;
    const editionState = {
      coverImage: e.coverImage || null,
      coverAspect: parseAspect(e.coverAspect, 1/1.4),
      coverFit: e.coverFit === 'letterbox' ? 'letterbox' : 'crop'
    };
    Editor._editionState = editionState;

    const dateStr = new Date(e.date).toISOString().slice(0, 10);
    Modal.open({
      title: `Edit ${Editions.label(e.number)}`,
      body: `
        <div class="field">
          <label>Front-page cover (optional: page 1 of the PDF is used if empty)</label>
          <div class="afp-picker" id="ed-afp">
            <div class="afp-row">
              <label>Aspect</label>
              <div class="afp-pills">
                <button type="button" data-w="1" data-h="1.4">A4 ↕</button>
                <button type="button" data-w="1.4" data-h="1">A4 ↔</button>
                <button type="button" data-w="1" data-h="1">1:1</button>
                <button type="button" data-w="16" data-h="9">16:9</button>
                <button type="button" data-custom="1">Custom</button>
              </div>
              <div class="afp-custom-row" style="display:none">
                <input type="number" class="afp-w" min="0.1" step="any" value="1" />
                <span>:</span>
                <input type="number" class="afp-h" min="0.1" step="any" value="1.4" />
              </div>
            </div>
            <div class="afp-row afp-fit">
              <label>Fit</label>
              <div class="afp-pills">
                <button type="button" data-fit="crop">Crop</button>
                <button type="button" data-fit="letterbox">Letterbox</button>
              </div>
            </div>
            <div class="afp-hint">Re-uploading applies the chosen aspect + fit. The existing image stays as-is until you upload a new one.</div>
          </div>
          <div class="cover-preview afp-preview" id="ed-cover-preview" style="aspect-ratio: ${editionState.coverAspect}; max-width: 320px;">
            Click to upload a screenshot of the front page
          </div>
        </div>
        <div class="field-row">
          <div class="field">
            <label>Edition number</label>
            <input type="number" id="ed-num" value="${e.number}" />
          </div>
          <div class="field">
            <label>Publication date</label>
            <input type="date" id="ed-date" value="${dateStr}" />
          </div>
        </div>
        <div class="field">
          <label>Headline / cover title</label>
          <input type="text" id="ed-title" value="${escapeHtml(e.title || '')}" />
        </div>
        ${Editor._editionFileFields(e)}
        <div class="field">
          <label>Brief description</label>
          <textarea id="ed-desc" rows="3">${escapeHtml(e.desc || '')}</textarea>
          <div class="field-hint">Shown under the headline when this is the latest edition. A sentence or two.</div>
        </div>
      `,
      foot: `
        <button class="btn-ghost" style="margin-right: auto; color: #c0392b;" onclick="Editor.deleteEdition('${id}')">Remove</button>
        <button class="btn-ghost" onclick="Editor._editingEditionId = null; Editor._editionState = null; Modal.close()">Cancel</button>
        <button class="btn-navy" onclick="Editor.saveEdition()">Save changes</button>
      `
    });

    setTimeout(() => Editor._wireEditionCoverPicker(editionState), 50);
  },

  async deleteEdition(id) {
    if (!(await Auth.isAdmin())) {
      toast('Only admins can manage archive editions', 'error');
      return;
    }
    const e = await Store.get('editions', id);
    if (!e) { toast('Edition not found', 'error'); return; }
    Modal.open({
      title: `Remove ${Editions.label(e.number)}?`,
      body: `
        <p style="font-family: var(--ui); line-height: 1.5; margin-bottom: 1.1rem; font-size: 1rem; color: var(--ink-soft);">
          You're about to remove <strong style="color: var(--ink);">"${escapeHtml(e.title)}"</strong> from the archive. The entry on this site will be wiped — including the front-page screenshot if you uploaded one.
        </p>
        <div class="signin-tier-info" style="background: rgba(192, 57, 62, 0.08); border-left: 3px solid #c0392b;">
          <strong>This cannot be undone.</strong> Only the entry on this site is removed; the PDF file itself isn't deleted.
        </div>
      `,
      foot: `
        <button class="btn-ghost" onclick="Modal.close()">Cancel</button>
        <button class="btn-navy" style="background: #c0392b; border-color: #c0392b;" onclick="Editor._confirmDeleteEdition('${id}')">Remove permanently</button>
      `
    });
  },

  async _confirmDeleteEdition(id) {
    await Store.remove('editions', id);
    Editor._editingEditionId = null;
    Editor._editionState = null;
    Modal.close();
    Router.go('archive');
    toast('Edition removed');
  },

  /* Correction ───────────────────────── */
  async editCorrection(id) {
    if (!(await Auth.isAdmin())) {
      toast('Only admins can edit corrections', 'error');
      return;
    }
    const c = await Store.get('corrections', id);
    if (!c) { toast('Correction not found', 'error'); return; }
    Modal.open({
      title: `Edit correction`,
      body: `
        <div class="field">
          <label>Article title</label>
          <input type="text" id="corr-title" value="${escapeHtml(c.articleTitle || '')}" />
        </div>
        <div class="field">
          <label>Edition number (optional)</label>
          <input type="number" id="corr-edition" value="${escapeHtml(String(c.edition || ''))}" placeholder="leave blank for online-only" min="1" />
        </div>
        <div class="field">
          <label>Description of the correction</label>
          <textarea id="corr-note" rows="4" placeholder="What was corrected and why.">${escapeHtml(c.note || '')}</textarea>
        </div>
        <div class="field-hint">Editing a correction updates the public record. The timestamp and original author are preserved.</div>
      `,
      foot: `
        <button class="btn-ghost" onclick="Modal.close()">Cancel</button>
        <button class="btn-navy" onclick="Editor.saveCorrection('${id}')">Save changes</button>
      `
    });
  },

  async saveCorrection(id) {
    if (!(await Auth.isAdmin())) {
      toast('Only admins can edit corrections', 'error');
      return;
    }
    const c = await Store.get('corrections', id);
    if (!c) { toast('Correction not found', 'error'); return; }
    c.articleTitle = $('#corr-title').value.trim();
    const ed = $('#corr-edition').value;
    c.edition = ed ? parseInt(ed, 10) : null;
    c.note = $('#corr-note').value.trim();
    if (!c.articleTitle) { toast('Article title is required', 'error'); return; }
    if (!c.note) { toast('Description is required', 'error'); return; }
    await Store.save('corrections', c);
    Modal.close();
    Pages.corrections.render();
    toast('Correction updated', 'success');
  },

  async deleteCorrection(id) {
    if (!(await Auth.isAdmin())) {
      toast('Only admins can remove corrections', 'error');
      return;
    }
    if (!confirm('Remove this correction from the public record?')) return;
    await Store.remove('corrections', id);
    Pages.corrections.render();
    toast('Correction removed');
  },

  /* Tribunee ─────────────────────────── */
  // The signed-in Tribunee's own profile (their name in the top band).
  async openMyProfile() {
    const me = (Auth.current().email || '').toLowerCase();
    const mine = (await Store.list('tribunees')).find(t => (t.email || '').toLowerCase() === me);
    if (!mine) {
      toast('Your profile isn\'t linked to your account yet. Ask an admin to link it.', 'error');
      return;
    }
    Router.go('tribunee/' + mine.id);
  },

  async editTribuneeById(id) {
    const t = await Store.get('tribunees', id);
    if (!t) return;
    if (!(await Auth.canEditTribunee(t))) {
      toast('You can only edit your own profile', 'error');
      return;
    }
    this.newTribunee(t);
  },

  async newTribunee(existing = null) {
    const t = existing || {};
    const isEditing = !!(existing && t.id);
    const isAdmin = await Auth.isAdmin();

    // Adding a brand-new tribunee is admin-only.
    if (!isEditing && !isAdmin) {
      toast('Only admins can add new tribunees', 'error');
      return;
    }
    // Editing someone else's profile is admin-only.
    if (isEditing && !(await Auth.canEditTribunee(t))) {
      toast('You can only edit your own profile', 'error');
      return;
    }

    const tribuneeState = {
      photo: tribuneePhoto(t) || null,
      bioEditor: null
    };

    // Admins edit everything. A Tribunee editing their own profile changes
    // their photo and writes their own bio (Ammar, Oct 2026); name, role,
    // grade and print credits stay with the admins.
    const identityReadOnly = isEditing && !isAdmin ? 'readonly' : '';
    const identityHint = isEditing && !isAdmin
      ? '<div class="field-hint" style="margin-bottom: 0.8rem; color: var(--ink-muted);">You can change your photo and write your own bio here. Your name, role, grade and credits are kept by the admins.</div>'
      : '';
    const latestEdition = Math.max(0, ...(await Store.list('editions')).map(e => Number(e.number) || 0));
    const editionChoices = Array.from({ length: Math.max(6, latestEdition + 1) }, (_, i) => i + 1);
    const tEditions = Credits.editions(t);
    const tStats = t.stats || {};

    Modal.open({
      title: isEditing ? `Edit profile — ${t.name}` : 'Add tribunee',
      wide: true,
      body: `
        ${identityHint}
        <div style="display: flex; gap: 1.4rem; align-items: flex-start; margin-bottom: 1rem;">
          <div style="display: flex; flex-direction: column; gap: 0.8rem; flex-shrink: 0;">
            <div class="tribunee-photo-picker ${tribuneeState.photo ? 'has-image' : ''}" id="tp-photo-picker" title="Add a photo (optional)">
              ${tribuneeState.photo
                ? `<img src="${safeUrl(tribuneeState.photo)}" alt="" /><button type="button" class="tp-clear" id="tp-photo-clear" title="Remove the photo">×</button>`
                : escapeHtml(initials(t.name || 'New'))}
            </div>
          </div>
          <div style="flex: 1;">
            <div class="field"><label>Full name</label><input type="text" id="tr-name" value="${escapeHtml(t.name || '')}" placeholder="e.g. Ammar Mufiid Johansyah" ${identityReadOnly} /></div>
            <div class="field"><label>FIWA email</label><input type="email" id="tr-email" value="${escapeHtml(t.email || '')}" placeholder="e.g. firstname.lastname@fiwa.sch.id" ${identityReadOnly} /></div>
            <div class="field-row">
              <div class="field"><label>Role</label><input type="text" id="tr-role" value="${escapeHtml(t.role || '')}" placeholder="e.g. Writer, Journalist" ${identityReadOnly} /></div>
              <div class="field"><label>Grade</label><input type="text" id="tr-grade" value="${escapeHtml(t.grade || '')}" placeholder="e.g. G8" ${identityReadOnly} /></div>
            </div>
            <div class="field-hint tr-photo-hint">
              <strong>A photo is optional.</strong> Without one, your initials are shown. If you add one, use a plain headshot:
              face and shoulders, a simple background, no filters, edits or posed shots. Everyone’s photo is shown at the
              same small size, in a circle. Click the circle to add one; × removes it.
            </div>
          </div>
        </div>
        <div class="field">
          <label>Bio</label>
          <div id="tr-bio-editor"></div>
          <div class="field-hint">The first paragraph shows on the About page; the whole bio shows on the profile.</div>
        </div>
        ${isAdmin ? `
        <div class="tr-credits">
          <div class="tr-credits-head">Credits · admins only</div>
          <div class="field-row">
            <div class="field"><label>Articles in print</label><input type="number" min="0" step="1" id="tr-articles" value="${Number.isFinite(tStats.articles) ? tStats.articles : ''}" placeholder="Counted from this site" /></div>
            <div class="field"><label>Photos credited</label><input type="number" min="0" step="1" id="tr-photos" value="${Number.isFinite(tStats.photos) ? tStats.photos : ''}" placeholder="0" /></div>
          </div>
          <div class="field">
            <label>Editions worked on</label>
            <div class="tr-editions">
              ${editionChoices.map(n => `<label><input type="checkbox" value="${n}" ${tEditions.includes(n) ? 'checked' : ''} /> Ed. ${Credits.roman(n)}</label>`).join('')}
            </div>
            <div class="field-hint">Articles in print: leave empty to count only this site's bylines; web-only articles are added on top. "Tribunee since" is the first edition ticked.</div>
          </div>
        </div>` : ''}
      `,
      foot: `
        ${isEditing && isAdmin ? `<button class="btn-ghost" style="margin-right: auto; color: #c0392b;" onclick="Editor.deleteTribunee('${t.id}')">Remove</button>` : ''}
        <button class="btn-ghost" onclick="Modal.close()">Cancel</button>
        <button class="btn-navy" onclick="Editor.saveTribunee(${t.id ? `'${t.id}'` : 'null'})">${isEditing ? 'Save' : 'Add'}</button>
      `
    });

    $('#modal-shell').classList.add('fullscreen');

    setTimeout(() => {
      // Rich bio editor, admins only (no images allowed)
      if ($('#tr-bio-editor')) {
        tribuneeState.bioEditor = RichEditor.mount($('#tr-bio-editor'), {
          initial: t.bio || '',
          placeholder: 'Who they are, what they write about, what they enjoy…',
          allowImages: false
        });
      }

      // Every photo is cropped the same way: a square, shown as a circle.
      const picker = $('#tp-photo-picker');

      // Photo upload
      picker.onclick = (e) => {
        if (e.target.id === 'tp-photo-clear') return;
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.onchange = async (ev) => {
          const file = ev.target.files[0];
          if (!file) return;
          try {
            const cropped = await compressImageWithFit(file, 'crop', 1, 400, 0.85);
            tribuneeState.photo = cropped;
            picker.classList.add('has-image');
            picker.innerHTML = `<img src="${safeUrl(cropped)}" alt="" /><button type="button" class="tp-clear" id="tp-photo-clear">×</button>`;
            $('#tp-photo-clear').onclick = (e2) => {
              e2.stopPropagation();
              tribuneeState.photo = null;
              picker.classList.remove('has-image');
              const name = $('#tr-name').value.trim() || 'New';
              picker.innerHTML = escapeHtml(initials(name));
            };
          } catch (err) {
            toast('Photo upload failed: ' + err.message, 'error');
          }
        };
        input.click();
      };
      const existingClear = $('#tp-photo-clear');
      if (existingClear) {
        existingClear.onclick = (e2) => {
          e2.stopPropagation();
          tribuneeState.photo = null;
          picker.classList.remove('has-image');
          const name = $('#tr-name').value.trim() || 'New';
          picker.innerHTML = escapeHtml(initials(name));
        };
      }

      // Update placeholder initials as the name is typed (when no photo set)
      $('#tr-name').addEventListener('input', () => {
        if (tribuneeState.photo) return;
        const name = $('#tr-name').value.trim() || 'New';
        picker.innerHTML = escapeHtml(initials(name));
      });
    }, 50);

    Editor._tribuneeState = tribuneeState;
  },

  async saveTribunee(id) {
    const state = Editor._tribuneeState || {};
    const isAdmin = await Auth.isAdmin();
    const existing = id ? (await Store.get('tribunees', id)) || {} : {};

    // Permission re-check (defence in depth — UI is already gated, but a
    // direct console call must also be blocked).
    if (id) {
      if (!(await Auth.canEditTribunee(existing))) {
        toast('You can only edit your own profile', 'error');
        return;
      }
    } else if (!isAdmin) {
      toast('Only admins can add new tribunees', 'error');
      return;
    }

    const t = { ...existing };

    // Anyone allowed past canEditTribunee writes the bio and photo. Identity
    // and credits are admin-only: a non-admin save keeps the stored values,
    // so a tampered-with read-only field cannot be persisted.
    if (state.bioEditor) t.bio = state.bioEditor.getHTML();
    if (isAdmin) {
      t.name  = $('#tr-name').value.trim();
      t.email = ($('#tr-email').value || '').trim().toLowerCase();
      t.role  = $('#tr-role').value.trim();
      t.grade = $('#tr-grade').value.trim();
      const count = (sel) => {
        const v = ($(sel)?.value || '').trim();
        const n = parseInt(v, 10);
        return v === '' || !(n >= 0) ? null : n;
      };
      t.stats = { articles: count('#tr-articles'), photos: count('#tr-photos') };
      t.editions = $$('.tr-editions input:checked').map(i => Number(i.value));
    }
    t.bio = t.bio || '';
    // Adding a photo is the opt-in; removing it opts out.
    t.photo = state.photo || null;
    t.showPhoto = !!t.photo;
    delete t.photoAspect;
    delete t.photoFit;

    if (!t.name) { toast('Name is required', 'error'); return; }
    if (id) t.id = id;
    let saved;
    try {
      saved = await Store.save('tribunees', t);
    } catch (err) {
      // Used to fail silently: the window just stayed open (Dec 2026).
      toast('Your profile wasn\'t saved: ' + err.message, 'error');
      return;
    }

    $('#modal-shell').classList.remove('fullscreen');
    Modal.close();
    Editor._tribuneeState = null;

    // Re-render whatever page is showing
    if (Router.current === 'tribunee' && Router.params.id === saved.id) {
      Pages.tribunee.render(Router.params);
    } else {
      Pages[Router.current]?.render?.(Router.params);
    }
    toast(id ? 'Profile updated' : 'Tribunee added', 'success');
  },

  async deleteTribunee(id) {
    if (!(await Auth.isAdmin())) {
      toast('Only admins can remove tribunees', 'error');
      return;
    }
    if (!confirm('Remove this tribunee?')) return;
    await Store.remove('tribunees', id);
    $('#modal-shell').classList.remove('fullscreen');
    Modal.close();
    if (Router.current === 'tribunee') {
      Router.go('about');
    } else {
      Pages.about.render();
    }
    toast('Tribunee removed');
  },

  /* Tabs ─────────────────────────────── */
  manageTabs() {
    const sectionOptions = (cur) =>
      NEWS_SECTIONS.map(x => `<option value="${x.id}" ${cur === x.id ? 'selected' : ''}>${x.label}</option>`).join('');
    Store.list('newsTabs').then(tabs => {
      Modal.open({
        title: 'Manage News Categories',
        body: `
          <div class="field-hint" style="margin-bottom: 1rem;">Each category sits inside Internal or External News (e.g. Internal News → Construction, External News → Sports).</div>
          <div id="tab-list">
            ${tabs.map(t => `
              <div class="field" style="display: grid; grid-template-columns: 1fr 1fr auto; gap: 0.5rem; align-items: end;" data-tab-id="${t.id}">
                <div>
                  <label>Label</label>
                  <input type="text" value="${escapeHtml(t.label)}" data-tab-label />
                </div>
                <div>
                  <label>Section</label>
                  <select data-tab-section>${sectionOptions(t.section)}</select>
                </div>
                <button class="btn-ghost" onclick="Editor.removeTab('${t.id}')" style="padding: 0.7rem;">×</button>
              </div>
            `).join('')}
          </div>
          <div class="field" style="display: grid; grid-template-columns: 1fr 1fr auto; gap: 0.5rem; align-items: end; padding-top: 1rem; border-top: 1px dashed var(--rule);">
            <div><label>New label</label><input type="text" id="new-tab-label" placeholder="e.g. Sports" /></div>
            <div><label>Section</label><select id="new-tab-section">${sectionOptions('')}</select></div>
            <button class="btn-add" onclick="Editor.addTab()">+ Add</button>
          </div>
        `,
        foot: `
          <button class="btn-ghost" onclick="Modal.close()">Cancel</button>
          <button class="btn-navy" onclick="Editor.saveTabs()">Save all</button>
        `
      });
    });
  },

  async addTab() {
    if (!(await Auth.isTribunee())) { toast('Only Tribunees can change categories', 'error'); return; }
    const label = $('#new-tab-label').value.trim();
    if (!label) { toast('Label required', 'error'); return; }
    const section = $('#new-tab-section').value;
    await Store.save('newsTabs', { label, section, subtabs: [] });
    Editor.manageTabs();
    Pages.news.render();
    toast('Category added', 'success');
  },

  async removeTab(id) {
    if (!(await Auth.isTribunee())) { toast('Only Tribunees can change categories', 'error'); return; }
    if (!confirm('Remove this category? Articles tagged with it will lose their category.')) return;
    await Store.remove('newsTabs', id);
    Editor.manageTabs();
    Pages.news.render();
  },

  async saveTabs() {
    if (!(await Auth.isTribunee())) { toast('Only Tribunees can change categories', 'error'); return; }
    const rows = $$('#tab-list > .field');
    for (const row of rows) {
      const id = row.dataset.tabId;
      const label = row.querySelector('[data-tab-label]').value.trim();
      const t = await Store.get('newsTabs', id);
      if (t) {
        t.label = label;
        t.section = row.querySelector('[data-tab-section]').value;
        t.subtabs = [];
        await Store.save('newsTabs', t);
      }
    }
    Modal.close();
    Pages.news.render();
    toast('Categories updated', 'success');
  },

  /* Featured (home) ──────────────────── */
  /* The front page has one lead story and up to two side stories. Each
     story in the picker gets its own Lead / Side / Off switch, so the
     editor chooses the lead directly (the list order no longer decides). */
  async featureArticle() {
    if (!(await Auth.isTribunee())) { toast('Only Tribunees can change the front page', 'error'); return; }
    const articles = await listVisibleArticles();
    if (!articles.length) { toast('No articles to feature yet', 'error'); return; }
    const featured = (await Store.list('featured')).sort((a, b) => a.order - b.order)
      .filter(f => articles.some(a => a.id === f.articleId));
    const ids = featured.map(f => f.articleId);
    this._feat = { lead: ids[0] || null, sides: ids.slice(1, 3) };
    // Newest first; the box at the top shows what's on the front page now.
    const list = [...articles].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    Modal.open({
      title: 'Front page stories',
      body: `
        <div class="field-hint" style="margin-bottom: 0.6rem;">Choose one <strong>lead</strong> story (the big one) and up to two <strong>side</strong> stories.</div>
        <div class="feat-pick-summary" id="feat-pick-summary"></div>
        <input type="search" class="apick-search feat-pick-search" placeholder="Search by title or writer" aria-label="Search stories"
          oninput="Editor.filterFeatPicker(this.value)" />
        <div class="feat-pick-list">
          ${list.map(a => `
            <div class="feat-pick-row" data-feat-row="${a.id}"
              data-q="${escapeHtml(`${a.title} ${a.author || ''} ${articleKicker(a)}`.toLowerCase())}">
              <div class="feat-pick-text">
                <div class="feat-pick-title">${escapeHtml(a.title)}</div>
                <div class="feat-pick-meta">By ${escapeHtml(a.author)} · ${escapeHtml(articleKicker(a))} · ${formatDate(a.createdAt)}</div>
              </div>
              <div class="desk-seg feat-pick-seg" role="group" aria-label="Place on the front page">
                <button type="button" data-role="lead" onclick="Editor.setFeatureRole('${a.id}', 'lead')">Lead</button>
                <button type="button" data-role="side" onclick="Editor.setFeatureRole('${a.id}', 'side')">Side</button>
                <button type="button" data-role="off" onclick="Editor.setFeatureRole('${a.id}', 'off')">Off</button>
              </div>
            </div>
          `).join('')}
          <p class="apick-empty" hidden>No stories match.</p>
        </div>
      `,
      foot: `
        <button class="btn-ghost" onclick="Modal.close()">Cancel</button>
        <button class="btn-navy" onclick="Editor.saveFeatured()">Save</button>
      `,
      fixed: true
    });
    this._drawFeatPicker(list);
  },

  filterFeatPicker(q) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    let shown = 0;
    $$('#modal-body [data-feat-row]').forEach(r => {
      const hit = words.every(w => r.dataset.q.includes(w));
      r.hidden = !hit;
      if (hit) shown++;
    });
    const empty = $('#modal-body .feat-pick-list .apick-empty');
    if (empty) empty.hidden = shown > 0;
  },

  setFeatureRole(id, role) {
    const f = this._feat;
    if (!f) return;
    const wasLead = f.lead === id;
    const wasSide = f.sides.includes(id);
    if (role === 'lead') {
      if (wasLead) return;
      const oldLead = f.lead;
      f.sides = f.sides.filter(x => x !== id);
      f.lead = id;
      // The story that was the lead moves to the side when there's room.
      if (oldLead && f.sides.length < 2) f.sides.push(oldLead);
    } else if (role === 'side') {
      if (wasSide) return;
      if (!wasLead && f.sides.length >= 2) { toast('There are only two side spots. Set one to Off first.', 'error'); return; }
      if (wasLead) f.lead = null;
      f.sides.push(id);
    } else {
      if (wasLead) f.lead = null;
      f.sides = f.sides.filter(x => x !== id);
    }
    this._drawFeatPicker();
  },

  async _drawFeatPicker(list) {
    const f = this._feat;
    if (!f) return;
    $$('#modal-body [data-feat-row]').forEach(row => {
      const id = row.dataset.featRow;
      const role = f.lead === id ? 'lead' : f.sides.includes(id) ? 'side' : 'off';
      row.classList.toggle('is-lead', role === 'lead');
      row.classList.toggle('is-side', role === 'side');
      row.querySelectorAll('button[data-role]').forEach(b => {
        const on = b.dataset.role === role;
        b.classList.toggle('active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    });
    const title = (id) => {
      const row = $(`#modal-body [data-feat-row="${id}"] .feat-pick-title`);
      return row ? row.textContent : '';
    };
    const sum = $('#feat-pick-summary');
    if (sum) {
      sum.innerHTML = `
        <div><span class="feat-pick-label">Lead</span> ${f.lead ? escapeHtml(title(f.lead)) : '<em>None chosen</em>'}</div>
        <div><span class="feat-pick-label">Side</span> ${f.sides.length ? f.sides.map(id => escapeHtml(title(id))).join(' · ') : '<em>None</em>'}</div>
      `;
    }
  },

  async saveFeatured() {
    if (!(await Auth.isTribunee())) { toast('Only Tribunees can change the front page', 'error'); return; }
    const f = this._feat || { lead: null, sides: [] };
    if (!f.lead && f.sides.length) { toast('Choose a lead story first', 'error'); return; }
    const picks = [f.lead, ...f.sides].filter(Boolean).slice(0, 3);
    const existing = await Store.list('featured');
    for (const x of existing) await Store.remove('featured', x.id);
    let order = 0;
    for (const articleId of picks) {
      await Store.save('featured', { articleId, order: order++ });
    }
    this._feat = null;
    Modal.close();
    Pages.home.render();
    toast('Front page updated', 'success');
  }
};

/* =====================================================================
   ARTICLE LIST HELPERS (apply tier filtering)
   ===================================================================== */

/* Every article belongs to one of two permanent sections. Categories
   (newsTabs) are optional and sit inside a section; a category with no
   section shows under both. */
const NEWS_SECTIONS = [
  { id: 'internal', label: 'Internal News', hint: 'What happens inside FIWA' },
  { id: 'external', label: 'External News', hint: 'Everything outside FIWA' }
];
// Cover photo shapes on the Writer's desk (Dec 2026). "As uploaded" keeps
// the photo's own shape; the others frame it (the photo itself is kept whole).
const DESK_SHAPES = [
  { id: 'original', label: 'As uploaded', ratio: null },
  { id: 'wide',     label: '16:9', ratio: 16 / 9 },
  { id: 'classic',  label: '4:3',  ratio: 4 / 3 },
  { id: 'square',   label: '1:1',  ratio: 1 }
];
// A cover's frame: its shape, and never taller than most of the screen
// (an upright photo kept "as uploaded" is narrower instead).
const coverFrame = (r) => `aspect-ratio: ${r}; max-width: min(100%, calc(75vh * ${r})); margin-left: auto; margin-right: auto;`;
const sectionLabel = (id) => NEWS_SECTIONS.find(x => x.id === id)?.label || '';

/* Who can read a story (Ammar, Nov 2026, after the Mudir's concern about
   the public seeing FIWA's internal matters). Internal News is always
   FIWA-only. An External News story is public only when an editor sets it
   to Public. The database enforces the same rule (supabase/schema.sql). */
const isPublicArticle = (a) => !!a && a.section === 'external' && a.visibility === 'public';

/* Kicker line on cards and article pages: "Internal News · Sports · Football".
   Internal News is always FIWA-only, so only External News says so. */
function articleKicker(a, { fiwaLabel = 'FIWA' } = {}) {
  const parts = [sectionLabel(a.section), a.tabLabel].filter(Boolean);
  if (a.section === 'external' && a.visibility !== 'public') parts.push(fiwaLabel);
  return parts.join(' · ') || 'News';
}

async function listVisibleArticles(filter = null) {
  const all = await Store.list('articles');
  const isFiwa = Auth.isFiwa();
  const visible = all.filter(a => isFiwa || isPublicArticle(a));
  const tabs = await Store.list('newsTabs');
  visible.forEach(a => {
    a.tabLabel = tabs.find(t => t.id === a.tab)?.label || '';
  });
  return filter ? visible.filter(filter) : visible;
}

/* =====================================================================
   IMAGE COMPRESSION + PDF IMPORT HELPERS
   ===================================================================== */

/* Normalize a stored aspect value to a positive number.
 *
 * Older articles stored coverAspect as the strings '16:9' or '4:3'. New
 * articles, editions, and tribunees store it as a raw number (e.g. 1.7777).
 * Anywhere we read the saved aspect, we route through this so old data
 * keeps working.
 */
function parseAspect(val, defaultRatio) {
  if (typeof val === 'number' && isFinite(val) && val > 0) return val;
  if (typeof val === 'string') {
    if (val.includes(':')) {
      const [w, h] = val.split(':').map(parseFloat);
      if (w > 0 && h > 0) return w / h;
    }
    const n = parseFloat(val);
    if (isFinite(n) && n > 0) return n;
  }
  return defaultRatio;
}

/* Pick the appropriate compressor based on a fit-mode string.
 * 'letterbox' preserves all source pixels and fills slack with bg.
 * 'crop' (default) center-crops the source to the target aspect.
 */
async function compressImageWithFit(file, fit, aspectRatio, maxWidth, quality, bg) {
  if (fit === 'letterbox') {
    return compressImageFit(file, aspectRatio, maxWidth, quality, bg || '#f5ecdb');
  }
  return compressImageCropped(file, aspectRatio, maxWidth, quality);
}

/* Wire up an aspect + fit picker that was rendered by renderAspectFitPicker.
 *
 * Caller passes:
 *   pickerEl    — the .afp-picker container element
 *   previewEl   — the .cover-preview element (gets aspect-ratio set inline)
 *   state       — an object on the caller's side; this fn reads/writes
 *                 state[aspectKey] (number) and state[fitKey] ('crop'|'letterbox')
 *   aspectKey   — name of the aspect field on state (e.g. 'coverAspect')
 *   fitKey      — name of the fit field on state (e.g. 'coverFit')
 *   onChange?   — optional callback fired after each change, useful for
 *                 re-displaying the preview at the new aspect.
 *
 * Initial values come from whatever is already on `state` — caller is
 * responsible for seeding sensible defaults before calling.
 */
function wireAspectFitPicker(pickerEl, previewEl, state, aspectKey, fitKey, onChange) {
  const presetBtns = Array.from(pickerEl.querySelectorAll('.afp-pills button[data-w]'));
  const customBtn = pickerEl.querySelector('.afp-pills button[data-custom="1"]');
  const customRow = pickerEl.querySelector('.afp-custom-row');
  const wInput = pickerEl.querySelector('.afp-w');
  const hInput = pickerEl.querySelector('.afp-h');
  const fitBtns = Array.from(pickerEl.querySelectorAll('.afp-fit button'));

  function applyAspect(w, h, isCustom) {
    if (!(w > 0 && h > 0)) return;
    presetBtns.forEach(b => b.classList.remove('active'));
    if (customBtn) customBtn.classList.remove('active');
    if (isCustom) {
      if (customBtn) customBtn.classList.add('active');
      if (customRow) customRow.style.display = '';
    } else {
      const match = presetBtns.find(b => parseFloat(b.dataset.w) === w && parseFloat(b.dataset.h) === h);
      if (match) match.classList.add('active');
      if (customRow) customRow.style.display = 'none';
    }
    state[aspectKey] = w / h;
    if (previewEl) previewEl.style.aspectRatio = `${w} / ${h}`;
    if (onChange) onChange();
  }
  function applyFit(mode) {
    fitBtns.forEach(b => b.classList.toggle('active', b.dataset.fit === mode));
    state[fitKey] = mode;
  }

  presetBtns.forEach(b => {
    b.onclick = () => {
      const w = parseFloat(b.dataset.w);
      const h = parseFloat(b.dataset.h);
      applyAspect(w, h, false);
    };
  });
  if (customBtn) {
    customBtn.onclick = () => {
      const w = parseFloat(wInput && wInput.value) || 1;
      const h = parseFloat(hInput && hInput.value) || 1;
      applyAspect(w, h, true);
    };
  }
  if (wInput && hInput) {
    const onCustomInput = () => {
      const w = parseFloat(wInput.value) || 0;
      const h = parseFloat(hInput.value) || 0;
      if (w > 0 && h > 0) applyAspect(w, h, true);
    };
    wInput.oninput = onCustomInput;
    hInput.oninput = onCustomInput;
  }
  fitBtns.forEach(b => {
    b.onclick = () => applyFit(b.dataset.fit);
  });

  // Seed UI from state. If state's aspect matches a preset, light it up;
  // otherwise default to custom and show the W:H inputs.
  const initial = state[aspectKey];
  let matched = false;
  if (typeof initial === 'number' && isFinite(initial) && initial > 0) {
    for (const b of presetBtns) {
      const w = parseFloat(b.dataset.w);
      const h = parseFloat(b.dataset.h);
      if (Math.abs(w / h - initial) < 0.005) {
        applyAspect(w, h, false);
        matched = true;
        break;
      }
    }
    if (!matched && wInput && hInput) {
      // Render as ratio:1 so the user can read it as e.g. 1.5 : 1.
      const w = parseFloat(initial.toFixed(4));
      wInput.value = w;
      hInput.value = 1;
      applyAspect(w, 1, true);
    }
  }
  applyFit(state[fitKey] === 'letterbox' ? 'letterbox' : 'crop');
}

async function compressImage(file, maxWidth = 1200, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const ratio = img.width / img.height;
        const w = Math.min(maxWidth, img.width);
        const h = Math.round(w / ratio);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => reject(new Error('Image load failed'));
      img.src = e.target.result;
    };
    reader.onerror = () => reject(new Error('File read failed'));
    reader.readAsDataURL(file);
  });
}

async function compressImageCropped(file, aspectRatio, maxWidth = 1600, quality = 0.85) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const srcW = img.width, srcH = img.height;
        const srcRatio = srcW / srcH;
        let sx = 0, sy = 0, sw = srcW, sh = srcH;
        if (srcRatio > aspectRatio) {
          sw = srcH * aspectRatio;
          sx = (srcW - sw) / 2;
        } else {
          sh = srcW / aspectRatio;
          sy = (srcH - sh) / 2;
        }
        const outW = Math.min(maxWidth, sw);
        const outH = Math.round(outW / aspectRatio);
        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, outW, outH);
        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, outW, outH);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => reject(new Error('Image load failed'));
      img.src = e.target.result;
    };
    reader.onerror = () => reject(new Error('File read failed'));
    reader.readAsDataURL(file);
  });
}

/* compressImageFit — letterbox/pillarbox version of the above.
 *
 * Unlike compressImageCropped, this NEVER discards source pixels. The full
 * source image is scaled (without upscaling beyond its native resolution) to
 * fit inside an output canvas locked to `aspectRatio`, and the slack on the
 * pair of sides that doesn't match is filled with `bg`.
 *
 * Defaults to cream (--paper, #f5ecdb) so bars vanish into the page on
 * article and edition covers. Pass a different bg for cards on dark
 * backgrounds (e.g. '#0f2138' navy for tribunees).
 *
 * Args:
 *   file        - File from <input type="file">
 *   aspectRatio - target output W/H (e.g. 16/9, 4/3, 1/1.4, 4/5)
 *   maxWidth    - cap on output width (1600 articles, 1200 editions, 800 tribunees)
 *   quality     - JPEG quality 0..1
 *   bg          - hex color for the letterbox/pillarbox bars; default cream
 */
async function compressImageFit(file, aspectRatio, maxWidth = 1600, quality = 0.85, bg = '#f5ecdb') {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const srcW = img.width, srcH = img.height;
        const srcRatio = srcW / srcH;

        // Natural fit width — biggest output that doesn't upscale the source.
        // If the source is wider than target ratio, source W is the bound;
        // if taller, the source's height-projected-to-target-ratio is.
        const natural = srcRatio > aspectRatio
          ? srcW
          : Math.round(srcH * aspectRatio);
        const outW = Math.min(maxWidth, natural);
        const outH = Math.round(outW / aspectRatio);

        // Scale source to fit inside (outW × outH), preserving aspect.
        let drawW, drawH;
        if (srcRatio > aspectRatio) {
          // Source wider — fit to outW, center vertically; bars top & bottom.
          drawW = outW;
          drawH = Math.round(outW / srcRatio);
        } else {
          // Source taller (or matching) — fit to outH, center horizontally; bars left & right.
          drawH = outH;
          drawW = Math.round(outH * srcRatio);
        }
        const dx = Math.round((outW - drawW) / 2);
        const dy = Math.round((outH - drawH) / 2);

        const canvas = document.createElement('canvas');
        canvas.width = outW;
        canvas.height = outH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, outW, outH);
        ctx.drawImage(img, 0, 0, srcW, srcH, dx, dy, drawW, drawH);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => reject(new Error('Image load failed'));
      img.src = e.target.result;
    };
    reader.onerror = () => reject(new Error('File read failed'));
    reader.readAsDataURL(file);
  });
}

async function importFromPDF(file) {
  if (!window.pdfjsLib) {
    toast('PDF library not loaded — refresh and try again', 'error');
    return null;
  }
  const buffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: buffer, isEvalSupported: false }).promise;
  const pageTexts = [];
  const allImages = [];

  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);

    // ── Text extraction ──
    try {
      const textContent = await page.getTextContent();
      let pageText = '';
      let lastY = null;
      for (const item of textContent.items) {
        const y = item.transform ? item.transform[5] : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
          pageText += '\n';
        }
        pageText += item.str;
        if (item.hasEOL) pageText += '\n';
        else pageText += ' ';
        lastY = y;
      }
      pageText = pageText.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      if (pageText) pageTexts.push(pageText);
    } catch (e) {
      console.warn('Text extraction failed for page', i, e);
    }

    // ── Image extraction (best-effort; some PDFs don't expose images) ──
    try {
      const opList = await page.getOperatorList();
      const seen = new Set();
      for (let j = 0; j < opList.fnArray.length; j++) {
        if (opList.fnArray[j] === pdfjsLib.OPS.paintImageXObject ||
            opList.fnArray[j] === pdfjsLib.OPS.paintInlineImageXObject) {
          const args = opList.argsArray[j];
          const imgName = args && args[0];
          if (!imgName || seen.has(imgName)) continue;
          seen.add(imgName);
          try {
            const imgObj = await new Promise((res) => {
              try { page.objs.get(imgName, (img) => res(img)); }
              catch { res(null); }
            });
            if (!imgObj || !imgObj.data || !imgObj.width || !imgObj.height) continue;
            if (imgObj.width < 30 || imgObj.height < 30) continue;
            const canvas = document.createElement('canvas');
            canvas.width = imgObj.width;
            canvas.height = imgObj.height;
            const ctx = canvas.getContext('2d');
            const imgData = ctx.createImageData(imgObj.width, imgObj.height);
            const src = imgObj.data;
            // Detect format by data length / pixel ratio
            const expectedRGBA = imgObj.width * imgObj.height * 4;
            const expectedRGB  = imgObj.width * imgObj.height * 3;
            const expectedGray = imgObj.width * imgObj.height;
            if (src.length === expectedRGBA) {
              imgData.data.set(src);
            } else if (src.length === expectedRGB) {
              for (let k = 0, p = 0; k < src.length; k += 3, p += 4) {
                imgData.data[p]   = src[k];
                imgData.data[p+1] = src[k+1];
                imgData.data[p+2] = src[k+2];
                imgData.data[p+3] = 255;
              }
            } else if (src.length === expectedGray) {
              for (let k = 0, p = 0; k < src.length; k++, p += 4) {
                const v = src[k];
                imgData.data[p] = v; imgData.data[p+1] = v; imgData.data[p+2] = v;
                imgData.data[p+3] = 255;
              }
            } else {
              // Unknown format — skip
              continue;
            }
            ctx.putImageData(imgData, 0, 0);
            allImages.push(canvas.toDataURL('image/jpeg', 0.82));
          } catch (e) {
            // Single image fail — keep going
          }
        }
      }
    } catch (e) {
      // Whole page failed — keep going
    }
  }

  return {
    text: pageTexts.join('\n\n'),
    images: allImages
  };
}

/* ── Cleaning rich text ────────────────────────────────────────────────
   Articles, bios and forum posts are saved as HTML and shown to every
   reader, so anything that could run code (scripts, onclick=…, javascript:
   links, iframes) is removed first. Parsing happens in a separate inert
   document, so nothing in it runs or loads while it is being read. */
const RICH_TAGS = new Set(['P', 'BR', 'B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'DEL', 'SPAN', 'DIV',
  'H2', 'H3', 'H4', 'BLOCKQUOTE', 'UL', 'OL', 'LI', 'A', 'IMG', 'FONT', 'SUB', 'SUP', 'FIGURE', 'FIGCAPTION', 'HR', 'VIDEO']);
const RICH_DROP = new Set(['SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'FORM', 'INPUT', 'BUTTON', 'TEXTAREA',
  'SELECT', 'LINK', 'META', 'BASE', 'SVG', 'MATH', 'TEMPLATE', 'NOSCRIPT', 'FRAME', 'FRAMESET', 'AUDIO', 'SOURCE', 'TRACK']);
const RICH_ATTRS = new Set(['style', 'class', 'href', 'src', 'alt', 'title', 'target', 'rel', 'data-style', 'color', 'face', 'size', 'width', 'height', 'controls', 'preload', 'playsinline']);
function inertBody(html) {
  return new DOMParser().parseFromString(String(html || ''), 'text/html').body;
}
function htmlText(html) {
  return (inertBody(html).textContent || '').replace(/\s+/g, ' ').trim();
}
/* Security review (Dec 2026): a story's own styles may only format text
   and pictures, never place anything over the page (a fake sign-in screen
   covering the site), so only these properties are kept, and a style with
   a backslash (CSS escapes) is dropped whole. Classes are only the
   editor's own; pictures only come from the site or its own storage (an
   outside picture could log every reader's address). */
const RICH_STYLE = new Set(['text-align', 'font-weight', 'font-style', 'text-decoration', 'text-decoration-line',
  'color', 'background-color', 'font-size', 'font-family', 'line-height', 'width', 'max-width', 'height',
  'aspect-ratio', 'object-fit', 'object-position', 'float', 'margin', 'margin-top', 'margin-right',
  'margin-bottom', 'margin-left', 'vertical-align']);
const RICH_CLASS = /^(rte-[a-z-]+|drop-cap)$/;
function mediaOrigin() {
  try { return new URL(supabaseDriver.client.supabaseUrl).origin; } catch { return ''; }
}
function richImageOk(v) {
  if (/^data:image\/(png|jpe?g|gif|webp);/.test(v) || /^\/(?![\/\\])/.test(v)) return true;
  const origin = mediaOrigin();
  return /^\/m\/media\/[a-z0-9/._-]+$/.test(v)
    || (!!origin && v.startsWith(origin.toLowerCase() + '/storage/v1/object/public/media/'));
}
/* Videos in stories (Dec 2026) are uploaded files in our own storage,
   never links to other sites. The demo keeps small ones inline. */
function richVideoOk(v) {
  if (!Store.remote && /^data:video\/(mp4|webm|quicktime);/.test(v)) return true;
  return /^\/m\/video\/[a-z0-9/._-]+$/.test(v);
}
function cleanStyle(el) {
  const raw = el.getAttribute('style') || '';
  if (/[\\]|url\(|expression|javascript:|image-set|@import/i.test(raw)) { el.removeAttribute('style'); return; }
  const keep = [];
  for (let i = 0; i < el.style.length; i++) {
    const prop = el.style[i], val = el.style.getPropertyValue(prop);
    if (!RICH_STYLE.has(prop)) continue;
    if (prop.startsWith('margin') && /-/.test(val.replace(/var\(--[a-z-]+\)/g, ''))) continue;   // no negative margins
    keep.push(`${prop}: ${val}`);
  }
  if (keep.length) el.setAttribute('style', keep.join('; ')); else el.removeAttribute('style');
}
/* Spacing (Ammar, Dec 2026): the gaps between lines and paragraphs come
   from the page's own styles, so typed and pasted text look the same.
   Text pasted from Google Docs or Word brings its own line height,
   paragraph margins (usually none) and sizes in pt; those are dropped. The
   writer's own choices stay: sizes from the size box (var(--rte-base)) and
   indents (margin-left in em). Pictures and videos keep their margins. */
const SPACING_KEEP_TAGS = new Set(['IMG', 'VIDEO', 'FIGURE']);
function cleanSpacing(el, pasted = false) {
  if (SPACING_KEEP_TAGS.has(el.tagName) || !el.style || !el.style.length) return;
  const ml = el.style.marginLeft;
  ['margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left', 'line-height'].forEach(prop => el.style.removeProperty(prop));
  if (/^[0-9.]+em$/.test(ml)) el.style.marginLeft = ml;
  if (el.style.fontSize && !el.style.fontSize.includes('--rte-base')) el.style.removeProperty('font-size');
  // Only the paper's three fonts (the Font box); Arial, Calibri and the
  // like come from pasting and are dropped, in old stories too.
  if (el.style.fontFamily && (pasted || !/Times New Roman|Libre Baskerville|Work Sans|var\(--/.test(el.style.fontFamily))) el.style.removeProperty('font-family');
  if (pasted) {
    if (/^(rgb\(0, 0, 0\)|#000000|black)$/.test(el.style.color)) el.style.removeProperty('color');
    if (/^(transparent|rgba\(0, 0, 0, 0\)|rgb\(255, 255, 255\)|#ffffff|white)$/.test(el.style.backgroundColor)) el.style.removeProperty('background-color');
    if (/^(normal|400)$/.test(el.style.fontWeight)) el.style.removeProperty('font-weight');
  }
  if (!el.style.length) el.removeAttribute('style');
}
/* Every line of a story sits in a paragraph: a bare line, or one the
   browser wrapped in a <div>, gets the same spacing as a typed one. */
const INLINE_WRAP = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'SPAN', 'FONT', 'S', 'STRIKE', 'DEL', 'SUB', 'SUP']);
const BLOCK_TAGS = new Set(['P', 'DIV', 'H2', 'H3', 'H4', 'BLOCKQUOTE', 'UL', 'OL', 'FIGURE', 'HR', 'VIDEO']);
/* Pasted blocks are reshaped into the editor's own (Dec 2026 bug hunt), so
   what the writer sees in the editor is what gets published:
   - headings the editor doesn't offer (h1, h5, h6) become its nearest one;
   - a paragraph inside a list item (Google Docs does this) is unwrapped,
     so pasted bullets are as tight as typed ones;
   - a table becomes one paragraph per row, cells separated by " · ";
   - a box (figure) left with no picture or video goes, caption and all. */
function renameEl(el, tag) {
  const n = el.ownerDocument.createElement(tag);
  for (const { name, value } of [...el.attributes]) n.setAttribute(name, value);
  n.append(...el.childNodes);
  el.replaceWith(n);
  return n;
}
function normaliseBlocks(root) {
  root.querySelectorAll('h1').forEach(h => renameEl(h, 'h2'));
  root.querySelectorAll('h5, h6').forEach(h => renameEl(h, 'h4'));
  root.querySelectorAll('li').forEach(li => {
    const ps = [...li.children].filter(c => c.tagName === 'P' || c.tagName === 'DIV');
    ps.forEach((p, i) => {
      if (i > 0) p.before(li.ownerDocument.createElement('br'));
      p.replaceWith(...p.childNodes);
    });
  });
  root.querySelectorAll('table').forEach(table => {
    const doc = table.ownerDocument;
    const rows = [...table.querySelectorAll('tr')].map(tr => {
      const p = doc.createElement('p');
      [...tr.children].filter(c => c.tagName === 'TD' || c.tagName === 'TH').forEach((cell, i) => {
        if (i > 0) p.append(' · ');
        cell.querySelectorAll('p, div, br').forEach((b, j) => { if (j > 0 || b.tagName === 'BR') b.before(' '); b.replaceWith(...b.childNodes); });
        p.append(...cell.childNodes);
      });
      return p;
    }).filter(p => p.textContent.trim() || p.querySelector('img'));
    table.replaceWith(...rows);
  });
  root.querySelectorAll('figure').forEach(f => { if (!f.querySelector('img, video')) f.remove(); });
  root.querySelectorAll('figcaption').forEach(c => { if (!c.closest('figure')) c.remove(); });
}
/* A paste from a web page keeps its outer wrapper (<div><div>…</div></div>),
   so its lines would never become paragraphs: a wrapper that holds blocks
   is let go, then each remaining line-box becomes a paragraph. */
function divsToParagraphs(body) {
  const doc = body.ownerDocument;
  let wrapper;
  while ((wrapper = [...body.children].find(c => c.tagName === 'DIV' && [...c.children].some(k => BLOCK_TAGS.has(k.tagName))))) {
    wrapper.replaceWith(...wrapper.childNodes);
  }
  for (const div of [...body.children].filter(c => c.tagName === 'DIV')) {
    if ([...div.children].some(c => BLOCK_TAGS.has(c.tagName))) continue;
    const p = doc.createElement('p');
    for (const { name, value } of [...div.attributes]) p.setAttribute(name, value);
    p.append(...div.childNodes);
    div.replaceWith(p);
  }
}
function paragraphise(body) {
  const doc = body.ownerDocument;
  divsToParagraphs(body);
  let run = null;
  for (const n of [...body.childNodes]) {
    const inline = n.nodeType === 3 ? n.textContent.trim() !== '' : (n.nodeType === 1 && !BLOCK_TAGS.has(n.tagName) && n.tagName !== 'BR');
    if (inline) {
      if (!run) { run = doc.createElement('p'); n.before(run); }
      run.append(n);
    } else {
      // A loose <br> between paragraphs (a pasted blank line) becomes a
      // blank line like a typed one.
      if (n.nodeType === 1 && n.tagName === 'BR') { run = null; const b = doc.createElement('p'); b.append(doc.createElement('br')); n.replaceWith(b); continue; }
      run = null;
    }
  }
  tidyBlankLines(body);
}
/* Paragraphs are separated by a blank line the writer types, like any
   normal text box (Ammar, 21 Dec 2026: the automatic gap was confusing).
   Paragraphs themselves have no gap. Several blank lines in a row become
   one, and blank lines at the very start or end go. A lone empty
   paragraph (an empty box) stays. `keep` is a line not to touch (the one
   holding the caret). */
function isBlankLine(el) {
  return !!el && (el.tagName === 'P' || el.tagName === 'DIV') &&
    !el.textContent.replace(/[\s\u00a0\u200b]/g, '') && !el.querySelector('img, video, hr, iframe');
}
function tidyBlankLines(body, keep = null) {
  [...body.children].forEach(el => {
    if (el !== keep && isBlankLine(el) && isBlankLine(el.previousElementSibling)) el.remove();
  });
  while (body.children.length > 1 && isBlankLine(body.firstElementChild) && body.firstElementChild !== keep) body.firstElementChild.remove();
  while (body.children.length > 1 && isBlankLine(body.lastElementChild) && body.lastElementChild !== keep) body.lastElementChild.remove();
  // A blank line needs something in it to take up a line's height.
  [...body.children].forEach(el => {
    if (el !== keep && isBlankLine(el) && (el.querySelectorAll('br').length !== 1 || el.children.length !== 1) && !/\u00a0/.test(el.textContent)) {
      el.textContent = ''; el.append(el.ownerDocument.createElement('br'));
    }
  });
}
/* Plain-text boxes (notes, chat): at most one blank line between paragraphs. */
function tidyPlainText(t) {
  return String(t || '').replace(/\r\n?/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function cleanRichHTML(html) {
  const body = inertBody(html);
  normaliseBlocks(body);
  const walk = (node) => {
    for (const el of [...node.children]) {
      if (RICH_DROP.has(el.tagName)) { el.remove(); continue; }
      walk(el);
      if (!RICH_TAGS.has(el.tagName)) { el.replaceWith(...el.childNodes); continue; }
      for (const { name, value } of [...el.attributes]) {
        const v = value.trim().toLowerCase();
        const ok = RICH_ATTRS.has(name)
          && !(name === 'href' && !/^(https?:|mailto:|\/(?![\/\\])|#)/.test(v))
          && !(name === 'src' && !(el.tagName === 'VIDEO' ? richVideoOk(v) : richImageOk(v)))
          && !(name !== 'src' && el.tagName !== 'VIDEO' && ['controls', 'preload', 'playsinline'].includes(name));
        if (!ok) el.removeAttribute(name);
      }
      if (el.hasAttribute('style')) { cleanStyle(el); cleanSpacing(el); }
      // An inline wrapper around whole paragraphs (Google Docs pastes a
      // <b style="font-weight:normal"> round everything) is let go.
      if (INLINE_WRAP.has(el.tagName) && [...el.children].some(c => BLOCK_TAGS.has(c.tagName))) { el.replaceWith(...el.childNodes); continue; }
      if (el.hasAttribute('class')) {
        const cls = el.getAttribute('class').split(/\s+/).filter(c => RICH_CLASS.test(c));
        if (cls.length) el.setAttribute('class', cls.join(' ')); else el.removeAttribute('class');
      }
      if (el.tagName === 'IMG' && !el.hasAttribute('src')) { el.remove(); continue; }
      if (el.tagName === 'VIDEO') {
        if (!el.hasAttribute('src')) { el.remove(); continue; }
        // Always with controls, never playing by itself.
        el.textContent = '';
        el.setAttribute('controls', '');
        el.setAttribute('preload', 'metadata');
        el.setAttribute('playsinline', '');
      }
      if (el.tagName === 'A') {
        const href = (el.getAttribute('href') || '').trim();
        const outside = /^https?:/i.test(href) && (() => { try { return new URL(href).origin !== location.origin; } catch { return true; } })();
        if (outside || el.getAttribute('target') === '_blank') el.setAttribute('rel', 'noopener noreferrer');
      }
    }
  };
  walk(body);
  // A picture dropped above (from another site) can leave an empty box.
  body.querySelectorAll('figure').forEach(f => { if (!f.querySelector('img, video')) f.remove(); });
  body.querySelectorAll('figcaption').forEach(c => { if (!c.closest('figure')) c.remove(); });
  paragraphise(body);
  return body.innerHTML;
}

/* Render article body — handle both HTML (rich) and legacy plain text */
function renderArticleBody(body) {
  if (!body) return '';
  if (/<\w+/.test(body)) return cleanRichHTML(body);
  // Otherwise treat as plain text with paragraph breaks
  return body.split(/\n\n+/).map(p =>
    `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`
  ).join('<p><br></p>');
}

/* =====================================================================
   RICH TEXT EDITOR
   ===================================================================== */

const RichEditor = {
  // Text sizes are numbered like a word processor; 12 is normal article text.
  // A size is stored as a multiple of the editor's base size (--rte-base),
  // so it scales with the page and never compounds when sizes are nested.
  SIZES: [8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36, 48, 60, 72],
  COLOURS: [
    { name: 'Tribune colours', list: [
      ['Ink', '#1a1814'], ['Navy', '#1c3658'], ['Deep navy', '#0f2138'], ['Soft navy', '#2d4f7a'],
      ['Gold', '#c08e3a'], ['Bright gold', '#d8a956'], ['Muted', '#877f6e'], ['Paper', '#ebdfc4'],
    ]},
    { name: 'Standard', list: [
      ['Black', '#000000'], ['Dark grey', '#555555'], ['Grey', '#999999'], ['Red', '#c0392b'],
      ['Orange', '#d9822b'], ['Yellow', '#e2b714'], ['Green', '#3e7a4a'], ['Blue', '#2f6fb5'],
      ['Purple', '#7a4fa0'], ['Pink', '#c2477f'],
    ]},
  ],

  // Mount editor into target element. Returns { editor, getHTML, destroy }
  mount(target, opts = {}) {
    const { initial = '', placeholder = 'Start writing…', allowImages = true, allowVideo = false } = opts;

    target.innerHTML = `
      <div class="rte-shell">
        <div class="rte-toolbar"></div>
        <div class="rte-editor" contenteditable="true" spellcheck="true" autocapitalize="sentences" autocorrect="on" data-placeholder="${escapeHtml(placeholder)}"></div>
      </div>
    `;
    const editor  = target.querySelector('.rte-editor');
    const toolbar = target.querySelector('.rte-toolbar');

    toolbar.innerHTML = this._toolbarHTML(allowImages, allowVideo);

    if (initial && initial.trim()) {
      // Inject as HTML if it has tags, else as plain-text-with-paragraph-breaks
      if (/<\w+/.test(initial)) {
        editor.innerHTML = cleanRichHTML(initial);
      } else {
        editor.innerHTML = initial.split(/\n\n+/)
          .map(p => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('');
      }
    } else {
      editor.innerHTML = '<p><br></p>';
    }
    // A new line is always a new paragraph, never a bare <div>.
    editor.addEventListener('focus', () => { try { document.execCommand('defaultParagraphSeparator', false, 'p'); } catch { /* older browsers */ } });

    // Track the selection inside the editor so toolbar controls that take
    // focus (dropdowns, the size box, colour and link menus) still act on the
    // text the writer selected.
    let _savedRange = null;
    const _saveSelection = () => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return;
      const r = sel.getRangeAt(0);
      if (editor.contains(r.commonAncestorContainer)) {
        _savedRange = r.cloneRange();
      }
    };
    const _restoreSelection = () => {
      if (!_savedRange) return false;
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(_savedRange);
      return true;
    };
    editor.addEventListener('focus', _saveSelection);
    editor.addEventListener('blur',  _saveSelection);
    // Pin the selection when the writer reaches for a control that takes
    // focus, and put it back before applying.
    let _pinned = null;
    const _pin = () => { _saveSelection(); if (_savedRange) _pinned = _savedRange.cloneRange(); };
    const _unpin = () => {
      editor.focus();
      if (_pinned) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(_pinned);
        _pinned = null;
      } else {
        _restoreSelection();
      }
    };
    const $t = (sel) => toolbar.querySelector(sel);

    /* ── Undo / redo ──────────────────────────────────────────────────
       Toolbar actions rewrite the page directly, which the browser's own
       undo can't follow (that's what made Ctrl+Z jump about). So the editor
       keeps its own history of snapshots: typing is grouped into one step
       per pause, every toolbar action is one step. */
    const hist = { stack: [], at: -1, timer: null, mute: false };
    const cleanHTML = () => {
      const clone = editor.cloneNode(true);
      clone.querySelectorAll('img.rte-image.selected').forEach(i => i.classList.remove('selected'));
      clone.querySelectorAll('.rte-resize-handle').forEach(h => h.remove());
      return clone.innerHTML;
    };
    const offsetOf = (node, off) => {
      const r = document.createRange();
      r.selectNodeContents(editor);
      r.setEnd(node, off);
      return r.toString().length;
    };
    const pointAt = (n) => {
      const w = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      let t, last = null;
      while ((t = w.nextNode())) {
        if (n <= t.data.length) return [t, n];
        n -= t.data.length;
        last = t;
      }
      return last ? [last, last.data.length] : [editor, editor.childNodes.length];
    };
    const snap = () => {
      const sel = window.getSelection();
      let at = null;
      if (sel.rangeCount && editor.contains(sel.anchorNode)) {
        const r = sel.getRangeAt(0);
        at = [offsetOf(r.startContainer, r.startOffset), offsetOf(r.endContainer, r.endOffset)];
      }
      return { html: cleanHTML(), at };
    };
    const record = () => {
      clearTimeout(hist.timer);
      hist.timer = null;
      const s = snap();
      const cur = hist.stack[hist.at];
      if (cur && cur.html === s.html) { if (s.at) cur.at = s.at; return; }
      hist.stack.splice(hist.at + 1);
      hist.stack.push(s);
      if (hist.stack.length > 200) hist.stack.shift();
      hist.at = hist.stack.length - 1;
      updateState();
    };
    const restore = (i) => {
      hist.at = i;
      const s = hist.stack[i];
      this._removeHandles();
      editor.innerHTML = s.html;
      editor.focus();
      if (s.at) {
        const r = document.createRange();
        r.setStart(...pointAt(s.at[0]));
        r.setEnd(...pointAt(s.at[1]));
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(r);
      }
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      updateState();
    };
    // Commands that change the page in several steps (a style is
    // formatBlock and then a span) are saved as one undo step.
    const asOneStep = (fn) => { hist.mute = true; try { fn(); } finally { hist.mute = false; } record(); };
    const undo = () => { if (hist.timer) record(); if (hist.at > 0) restore(hist.at - 1); };
    const redo = () => { if (hist.at < hist.stack.length - 1) restore(hist.at + 1); };
    editor.addEventListener('input', (e) => {
      if (hist.mute) return;
      const typing = e.inputType && /^(insertText|insertCompositionText|deleteContent)/.test(e.inputType);
      if (typing) { clearTimeout(hist.timer); hist.timer = setTimeout(record, 700); }
      else record();
    });
    editor.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); redo(); }
    });
    // One blank line separates paragraphs; a second one wouldn't be kept,
    // so Enter on a blank line that follows another blank line adds
    // nothing. In a list, Enter on an empty item still ends it.
    editor.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
      let block = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
      while (block && block.parentElement !== editor) block = block.parentElement;
      if (!block || !['P', 'DIV'].includes(block.tagName)) return;
      if (!isBlankLine(block) || !isBlankLine(block.previousElementSibling)) return;
      e.preventDefault();
    });
    editor.addEventListener('beforeinput', (e) => {
      if (e.inputType === 'historyUndo') { e.preventDefault(); undo(); }
      if (e.inputType === 'historyRedo') { e.preventDefault(); redo(); }
    });
    // A toolbar action is its own step: close off any typing first.
    toolbar.addEventListener('mousedown', () => { if (hist.timer) record(); }, true);

    /* ── Show what's under the caret (like Docs) ─────────────────────── */
    const styleSel = $t('select[data-cmd="formatBlock"]');
    const fontSel = $t('select[data-cmd="fontName"]');
    const sizeInput = $t('.rte-size-input');
    const updateState = () => {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !editor.contains(sel.anchorNode)) return;
      const el = sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement;
      toolbar.querySelectorAll('button[data-cmd]').forEach(b => {
        let on = false;
        try { on = document.queryCommandState(b.dataset.cmd); } catch (e) {}
        b.classList.toggle('on', !!on);
      });
      const block = el.closest('h2, h3, blockquote, p, li, div.rte-editor');
      const tag = block && block !== editor ? block.tagName.toLowerCase() : 'p';
      styleSel.value = tag === 'p' && block.classList.contains('drop-cap') ? 'dropcap'
        : ['h2', 'h3', 'blockquote'].includes(tag) ? tag : 'p';
      const fam = getComputedStyle(el).fontFamily;
      const match = [...fontSel.options].find(o => fam.includes(o.value));
      if (match) fontSel.value = match.value;
      if (document.activeElement !== sizeInput) {
        const base = parseFloat(getComputedStyle(editor).fontSize);
        const px = parseFloat(getComputedStyle(el).fontSize);
        if (base && px) sizeInput.value = Math.round(px / base * 12);
      }
    };
    const _onSelChange = () => {
      _saveSelection();
      const sel = window.getSelection();
      if (sel && sel.rangeCount && editor.contains(sel.anchorNode)) updateState();
    };
    document.addEventListener('selectionchange', _onSelChange);

    /* ── Buttons ─────────────────────────────────────────────────────── */
    toolbar.querySelectorAll('button[data-cmd], button[data-act]').forEach(btn => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        const act = btn.dataset.act;
        if (act === 'undo') return undo();
        if (act === 'redo') return redo();
        editor.focus();
        _restoreSelection();
        if (act === 'image') { if (allowImages) this._insertImage(editor); return; }
        if (act === 'video') { if (allowVideo) this._insertVideo(editor); return; }
        if (act === 'indent' || act === 'outdent') return this._indent(editor, act === 'indent' ? 1 : -1);
        if (act === 'clear') {
          document.execCommand('removeFormat', false, null);
          this._clearInline(editor);
          return;
        }
        if (/List$/.test(btn.dataset.cmd)) {
          asOneStep(() => { document.execCommand(btn.dataset.cmd, false, null); this._liftLists(editor); });
        } else {
          document.execCommand(btn.dataset.cmd, false, null);
        }
        updateState();
      });
    });

    /* ── Style and font dropdowns ────────────────────────────────────── */
    [styleSel, fontSel].forEach(sel => {
      sel.addEventListener('mousedown', _pin);
      sel.addEventListener('change', () => {
        _unpin();
        if (sel === styleSel) {
          asOneStep(() => this._applyBlockStyle(editor, sel.value));
        } else {
          const fallback = sel.value === 'Work Sans' ? 'sans-serif' : 'serif';
          this._applyInlineStyle(editor, 'font-family', `'${sel.value}', ${fallback}`);
        }
        _saveSelection();
        updateState();
      });
    });

    /* ── Text size: number box with − / +. 12 = normal text. ─────────── */
    const applySize = (n) => {
      n = Math.max(6, Math.min(96, Math.round(+n || 12)));
      sizeInput.value = n;
      _unpin();
      this._applyInlineStyle(editor, 'font-size', n === 12 ? 'var(--rte-base)' : `calc(var(--rte-base) * ${n} / 12)`);
      _saveSelection();
    };
    sizeInput.addEventListener('focus', _pin);
    sizeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applySize(sizeInput.value); } });
    sizeInput.addEventListener('change', () => { if (_pinned) applySize(sizeInput.value); });
    toolbar.querySelectorAll('[data-size-step]').forEach(b => {
      b.addEventListener('mousedown', (e) => { e.preventDefault(); _pin(); });
      b.addEventListener('click', () => {
        const cur = +sizeInput.value || 12;
        const up = +b.dataset.sizeStep > 0;
        const next = up ? this.SIZES.find(x => x > cur) : [...this.SIZES].reverse().find(x => x < cur);
        applySize(next || cur);
      });
    });

    /* ── Pop-up menus: text colour, highlight, link ──────────────────── */
    const closeMenus = (except) => toolbar.querySelectorAll('.rte-pop').forEach(p => { if (p !== except && !p.contains(except)) p.hidden = true; });
    const customKey = 'fitrah:customColours';
    const readCustom = () => { try { return JSON.parse(localStorage.getItem(customKey) || '[]'); } catch (e) { return []; } };
    const swatch = (name, hex) =>
      `<button type="button" class="rte-swatch" data-colour="${hex}" title="${escapeHtml(name)}" style="background:${hex}"></button>`;
    const colourTool = (wrap, prop, first, autoValue, autoLabel) => {
      const menu = wrap.querySelector('.rte-pop');
      const bar = wrap.querySelector('.rte-colour-bar');
      let last = first;
      bar.style.background = last;
      const apply = (c) => {
        _unpin();
        this._applyInlineStyle(editor, prop, c || autoValue);
        _saveSelection();
        if (c) { last = c; bar.style.background = c; }
        menu.hidden = true;
      };
      const draw = () => {
        menu.innerHTML = `
          <button type="button" class="rte-colour-auto" data-colour="">${autoLabel}</button>
          ${this.COLOURS.map(g => `
            <div class="rte-colour-label">${g.name}</div>
            <div class="rte-swatches">${g.list.map(([n, h]) => swatch(n, h)).join('')}</div>`).join('')}
          <div class="rte-colour-label">Custom</div>
          <div class="rte-swatches">
            ${readCustom().map(h => swatch(h, h)).join('')}
            <label class="rte-swatch rte-swatch-add" title="Add a custom colour">+<input type="color" value="${last}" /></label>
          </div>`;
        menu.querySelectorAll('[data-colour]').forEach(b => {
          b.addEventListener('mousedown', (e) => e.preventDefault());
          b.addEventListener('click', () => apply(b.dataset.colour));
        });
        const picker = menu.querySelector('input[type=color]');
        picker.addEventListener('change', () => {
          const h = picker.value;
          const list = [h, ...readCustom().filter(x => x !== h)].slice(0, 16);
          try { localStorage.setItem(customKey, JSON.stringify(list)); } catch (e) {}
          apply(h);
        });
      };
      const main = wrap.querySelector('.rte-colour-apply');
      const open = wrap.querySelector('.rte-colour-open');
      main.addEventListener('mousedown', (e) => { e.preventDefault(); _pin(); });
      main.addEventListener('click', () => apply(last));
      open.addEventListener('mousedown', (e) => { e.preventDefault(); _pin(); });
      open.addEventListener('click', () => {
        if (menu.hidden) draw();
        closeMenus(menu);
        menu.hidden = !menu.hidden;
        RichEditor._keepOnScreen(menu);
      });
    };
    colourTool($t('.rte-colour[data-prop="color"]'), 'color', '#c08e3a', 'inherit', 'Automatic');
    colourTool($t('.rte-colour[data-prop="background-color"]'), 'background-color', '#f3e3b5', 'transparent', 'None');

    // Link: a small box to paste the address into.
    const linkWrap = $t('.rte-link');
    const linkMenu = linkWrap.querySelector('.rte-pop');
    const linkInput = linkMenu.querySelector('input');
    linkWrap.querySelector('.rte-link-open').addEventListener('mousedown', (e) => { e.preventDefault(); _pin(); });
    linkWrap.querySelector('.rte-link-open').addEventListener('click', () => {
      closeMenus(linkMenu);
      linkMenu.hidden = !linkMenu.hidden;
      RichEditor._keepOnScreen(linkMenu);
      if (!linkMenu.hidden) {
        const a = _pinned && (_pinned.startContainer.nodeType === 1 ? _pinned.startContainer : _pinned.startContainer.parentElement).closest('a');
        linkInput.value = a ? a.getAttribute('href') : '';
        linkInput.focus();
      }
    });
    const applyLink = () => {
      let url = linkInput.value.trim();
      if (url && !/^(https?:|mailto:)/i.test(url)) url = 'https://' + url.replace(/^\/+/, '');
      linkMenu.hidden = true;
      _unpin();
      if (!url) { document.execCommand('unlink', false, null); return; }
      if (window.getSelection().isCollapsed) {
        document.execCommand('insertHTML', false, `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
      } else {
        document.execCommand('createLink', false, url);
      }
      editor.querySelectorAll('a[href]').forEach(a => { a.target = '_blank'; a.rel = 'noopener'; });
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    };
    linkInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); applyLink(); }
      if (e.key === 'Escape') { linkMenu.hidden = true; _unpin(); }
    });
    linkMenu.querySelector('[data-link="apply"]').addEventListener('click', applyLink);
    linkMenu.querySelector('[data-link="remove"]').addEventListener('click', () => { linkInput.value = ''; applyLink(); });

    record();

    // Image select on click
    editor.addEventListener('click', (e) => {
      editor.querySelectorAll('img.rte-image.selected').forEach(i => i.classList.remove('selected'));
      this._removeHandles();
      if (e.target.tagName === 'IMG' && e.target.classList.contains('rte-image')) {
        e.target.classList.add('selected');
        this._attachResizeHandle(e.target, editor);
      }
    });
    // Click outside editor deselects images. We track this listener so it can
    // be removed when the editor unmounts — otherwise opening the article/bio
    // editor repeatedly leaks one listener per open.
    // Like Docs: whatever doesn't fit on one line goes into a ⋮ menu at
    // the end, a group at a time, and comes back when there's room.
    const more = toolbar.querySelector('.rte-more');
    const morePop = more.querySelector('.rte-pop');
    more.querySelector('.rte-more-open').addEventListener('click', () => {
      closeMenus(morePop);
      morePop.hidden = !morePop.hidden;
      RichEditor._keepOnScreen(morePop);
    });
    const fitToolbar = () => {
      while (morePop.firstChild) toolbar.insertBefore(morePop.firstChild, more);
      more.hidden = true;
      if (toolbar.scrollWidth <= toolbar.clientWidth + 1) return;
      more.hidden = false;
      while (toolbar.scrollWidth > toolbar.clientWidth + 1) {
        const group = [];
        let el = more.previousElementSibling;
        while (el && !el.classList.contains('rte-sep')) { group.unshift(el); el = el.previousElementSibling; }
        if (!el || !el.previousElementSibling) break;
        group.unshift(el);
        group.reverse().forEach(g => morePop.prepend(g));
      }
    };
    const _fitObserver = new ResizeObserver(fitToolbar);
    _fitObserver.observe(toolbar);

    const _onDocClick = (e) => {
      toolbar.querySelectorAll('.rte-pop').forEach(p => { if (!p.parentElement.contains(e.target)) p.hidden = true; });
      if (!target.contains(e.target)) {
        editor.querySelectorAll('img.rte-image.selected').forEach(i => i.classList.remove('selected'));
        this._removeHandles();
      }
    };
    document.addEventListener('click', _onDocClick);

    // Pictures pasted or dropped in (Ammar, Dec 2026): a copied picture or
    // screenshot goes in at the cursor and is uploaded with the story. A
    // dropped video is uploaded like one picked with the video button.
    const takeFiles = (files, e) => {
      const imgs = [...files].filter(f => /^image\//.test(f.type));
      const vids = [...files].filter(f => /^video\//.test(f.type));
      if (!(imgs.length && allowImages) && !(vids.length && allowVideo)) return false;
      e.preventDefault();
      (async () => {
        for (const f of allowImages ? imgs : []) {
          try {
            const dataUrl = await compressImage(f, 1200, 0.82);
            editor.focus();
            document.execCommand('insertHTML', false, `<img class="rte-image" src="${dataUrl}" alt="" />`);
          } catch (err) { toast('That picture couldn’t be added: ' + err.message, 'error'); }
        }
        for (const f of allowVideo ? vids : []) await this._uploadVideo(editor, f);
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      })();
      return true;
    };
    editor.addEventListener('paste', (e) => {
      const cd = e.clipboardData;
      if (!cd) return;
      if (cd.files && cd.files.length && takeFiles(cd.files, e)) return;
      // Once the browser has pasted, tidy the spacing it brought along.
      const had = new Set(editor.querySelectorAll('p, div'));
      const fromHTML = !!cd.getData('text/html');
      setTimeout(() => {
        const sel = window.getSelection();
        editor.querySelectorAll('[style]').forEach(el => cleanSpacing(el, true));
        // Shape the paste like the published story (see normaliseBlocks).
        normaliseBlocks(editor);
        // Pictures from other websites are never published, so they go now
        // (the toast below says why) rather than vanish on publish.
        editor.querySelectorAll('img').forEach(img => {
          const src = (img.getAttribute('src') || '').trim().toLowerCase();
          if (!richImageOk(src)) img.remove();
        });
        editor.querySelectorAll('figure').forEach(f => { if (!f.querySelector('img, video')) f.remove(); });
        divsToParagraphs(editor);
        // Google Docs wraps a paste in <b style="font-weight:normal">.
        editor.querySelectorAll('b[id^="docs-internal-guid"]').forEach(b => b.replaceWith(...b.childNodes));
        // Its blank lines arrive as loose <br>s between paragraphs.
        [...editor.children].forEach(c => {
          if (c.tagName === 'BR' && c.previousElementSibling && c.nextElementSibling) {
            const b = document.createElement('p'); b.append(document.createElement('br')); c.replaceWith(b);
          }
        });
        // Docs and Word space paragraphs with margins, not blank lines, so
        // pasted paragraphs get one blank line between them, like typed ones.
        if (fromHTML) {
          [...editor.children].forEach(el => {
            const prev = el.previousElementSibling;
            if (!prev || (had.has(el) && had.has(prev))) return;
            if (el.tagName === 'P' && prev.tagName === 'P' && !isBlankLine(el) && !isBlankLine(prev)) {
              const b = document.createElement('p'); b.append(document.createElement('br')); el.before(b);
            }
          });
        }
        let caretLine = sel && sel.anchorNode && editor.contains(sel.anchorNode) ? sel.anchorNode : null;
        while (caretLine && caretLine.parentElement !== editor) caretLine = caretLine.parentElement;
        tidyBlankLines(editor, caretLine);
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      }, 0);
      // A picture copied from another website arrives as a link we can't
      // use (it would load from that site): say so instead of dropping it.
      const html = cd.getData('text/html');
      if (allowImages && /<img[^>]+src=["']?https?:/i.test(html) && !/<img[^>]+src=["']?data:/i.test(html)) {
        setTimeout(() => toast('Pictures copied from other websites aren’t pasted. Save the picture, then paste or upload the file.', 'info'), 0);
      }
    });
    editor.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        const pos = document.caretRangeFromPoint ? document.caretRangeFromPoint(e.clientX, e.clientY) : null;
        if (pos) { const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(pos); }
        takeFiles(e.dataTransfer.files, e);
      }
    });

    // Ensure images get the rte-image class even after paste
    editor.addEventListener('input', () => {
      editor.querySelectorAll('img:not(.rte-image)').forEach(img => img.classList.add('rte-image'));
    });

    return {
      editor,
      getHTML: () => {
        // Strip selection styling
        const clone = editor.cloneNode(true);
        clone.querySelectorAll('img.rte-image.selected').forEach(i => i.classList.remove('selected'));
        clone.querySelectorAll('.rte-resize-handle').forEach(h => h.remove());
        // At most one blank line in a row, none at the start or end.
        normaliseBlocks(clone);
        paragraphise(clone);
        return clone.innerHTML;
      },
      destroy: () => {
        document.removeEventListener('click', _onDocClick);
        document.removeEventListener('selectionchange', _onSelChange);
        _fitObserver.disconnect();
        this._removeHandles();
      }
    };
  },

  // Toolbar icons (Material icon shapes, drawn inline like Icons above).
  ICONS: {
    undo: 'M12.5 8c-2.65 0-5.05.99-6.9 2.6L2 7v9h9l-3.62-3.62c1.39-1.16 3.16-1.88 5.12-1.88 3.54 0 6.55 2.31 7.6 5.5l2.37-.78C21.08 11.03 17.15 8 12.5 8z',
    redo: 'M18.4 10.6C16.55 8.99 14.15 8 11.5 8c-4.65 0-8.58 3.03-9.96 7.22L3.9 16c1.05-3.19 4.05-5.5 7.6-5.5 1.95 0 3.73.72 5.12 1.88L13 16h9V7l-3.6 3.6z',
    bold: 'M15.6 10.79c.97-.67 1.65-1.77 1.65-2.79 0-2.26-1.75-4-4-4H7v14h7.04c2.09 0 3.71-1.7 3.71-3.79 0-1.52-.86-2.82-2.15-3.42zM10 6.5h3c.83 0 1.5.67 1.5 1.5s-.67 1.5-1.5 1.5h-3v-3zm3.5 9H10v-3h3.5c.83 0 1.5.67 1.5 1.5s-.67 1.5-1.5 1.5z',
    italic: 'M10 4v3h2.21l-3.42 8H6v3h8v-3h-2.21l3.42-8H18V4z',
    underline: 'M12 17c3.31 0 6-2.69 6-6V3h-2.5v8c0 1.93-1.57 3.5-3.5 3.5S8.5 12.93 8.5 11V3H6v8c0 3.31 2.69 6 6 6zm-7 2v2h14v-2H5z',
    strike: 'M7.24 8.75c-.26-.48-.39-1.03-.39-1.67 0-.61.13-1.16.4-1.67.26-.5.63-.93 1.11-1.29.48-.35 1.05-.63 1.7-.83.66-.19 1.39-.29 2.18-.29.81 0 1.54.11 2.21.34.66.22 1.23.54 1.69.94.47.4.83.88 1.08 1.43.25.55.38 1.15.38 1.81h-3.01c0-.31-.05-.59-.15-.85-.09-.27-.24-.49-.44-.68-.2-.19-.45-.33-.75-.44-.3-.1-.66-.16-1.06-.16-.39 0-.74.04-1.03.13-.29.09-.53.21-.72.36-.19.16-.34.34-.44.55-.1.21-.15.43-.15.66 0 .48.25.88.74 1.21.38.25.77.48 1.41.7H7.39c-.05-.08-.11-.17-.15-.25zM21 12v-2H3v2h9.62c.18.07.4.14.55.2.37.17.66.34.87.51.21.17.35.36.43.57.07.2.11.43.11.69 0 .23-.05.45-.14.66-.09.2-.23.38-.42.53-.19.15-.42.26-.71.35-.29.08-.63.13-1.01.13-.43 0-.83-.04-1.18-.13s-.66-.23-.91-.42c-.25-.19-.45-.44-.59-.75-.14-.31-.25-.76-.25-1.21H6.4c0 .55.08 1.13.24 1.58.16.45.37.85.65 1.21.28.35.6.66.98.92.37.26.78.48 1.22.65.44.17.9.3 1.38.39.48.08.96.13 1.44.13.8 0 1.53-.09 2.18-.28s1.21-.45 1.67-.79c.46-.34.82-.77 1.07-1.27s.38-1.07.38-1.71c0-.6-.1-1.14-.31-1.61-.05-.11-.11-.23-.17-.33H21z',
    textcolor: 'M5.49 17h2.42l1.27-3.58h5.65L16.09 17h2.42L13.25 3h-2.5L5.49 17zm4.42-5.61l2.03-5.79h.12l2.03 5.79H9.91z',
    highlight: 'M13.06 3.19l3.75 3.75L7.75 16H4v-3.75l9.06-9.06zm4.82 2.68-3.75-3.75 1.83-1.83c.39-.39 1.02-.39 1.41 0l2.34 2.34c.39.39.39 1.02 0 1.41l-1.83 1.83z',
    link: 'M3.9 12c0-1.71 1.39-3.1 3.1-3.1h4V7H7c-2.76 0-5 2.24-5 5s2.24 5 5 5h4v-1.9H7c-1.71 0-3.1-1.39-3.1-3.1zM8 13h8v-2H8v2zm9-6h-4v1.9h4c1.71 0 3.1 1.39 3.1 3.1s-1.39 3.1-3.1 3.1h-4V17h4c2.76 0 5-2.24 5-5s-2.24-5-5-5z',
    video: 'M17 10.5V7c0-.55-.45-1-1-1H4c-.55 0-1 .45-1 1v10c0 .55.45 1 1 1h12c.55 0 1-.45 1-1v-3.5l4 4v-11l-4 4z',
    image: 'M21 19V5c0-1.1-.9-2-2-2H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2zM8.5 13.5l2.5 3.01L14.5 12l4.5 6H5l3.5-4.5z',
    left: 'M15 15H3v2h12v-2zm0-8H3v2h12V7zM3 13h18v-2H3v2zm0 8h18v-2H3v2zM3 3v2h18V3H3z',
    center: 'M7 15v2h10v-2H7zm-4 6h18v-2H3v2zm0-8h18v-2H3v2zm4-6v2h10V7H7zM3 3v2h18V3H3z',
    right: 'M3 21h18v-2H3v2zm6-4h12v-2H9v2zm-6-4h18v-2H3v2zm6-4h12V7H9v2zM3 3v2h18V3H3z',
    justify: 'M3 21h18v-2H3v2zm0-4h18v-2H3v2zm0-4h18v-2H3v2zm0-4h18V7H3v2zm0-6v2h18V3H3z',
    bullets: 'M4 10.5c-.83 0-1.5.67-1.5 1.5s.67 1.5 1.5 1.5 1.5-.67 1.5-1.5-.67-1.5-1.5-1.5zm0-6c-.83 0-1.5.67-1.5 1.5S3.17 7.5 4 7.5 5.5 6.83 5.5 6 4.83 4.5 4 4.5zm0 12c-.83 0-1.5.68-1.5 1.5s.68 1.5 1.5 1.5 1.5-.68 1.5-1.5-.67-1.5-1.5-1.5zM7 19h14v-2H7v2zm0-6h14v-2H7v2zm0-8v2h14V5H7z',
    numbers: 'M2 17h2v.5H3v1h1v.5H2v1h3v-4H2v1zm1-9h1V4H2v1h1v3zm-1 3h1.8L2 13.1v.9h3v-1H3.2L5 10.9V10H2v1zm5-6v2h14V5H7zm0 14h14v-2H7v2zm0-6h14v-2H7v2z',
    outdent: 'M11 17h10v-2H11v2zm-8-5l4 4V8l-4 4zm0 9h18v-2H3v2zM3 3v2h18V3H3zm8 6h10V7H11v2zm0 4h10v-2H11v2z',
    indent: 'M3 21h18v-2H3v2zM3 8v8l4-4-4-4zm8 9h10v-2H11v2zM3 3v2h18V3H3zm8 6h10V7H11v2zm0 4h10v-2H11v2z',
    more: 'M12 8c1.1 0 2-.9 2-2s-.9-2-2-2-2 .9-2 2 .9 2 2 2zm0 2c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2zm0 6c-1.1 0-2 .9-2 2s.9 2 2 2 2-.9 2-2-.9-2-2-2z',
    clear: 'M3.27 5L2 6.27l6.97 6.97L6.5 19h3l1.57-3.66L16.73 21 18 19.73 3.55 5.27 3.27 5zM6 5v.18L8.82 8h2.4l-.72 1.68 2.1 2.1L14.21 8H20V5H6z',
    caret: 'M7 10l5 5 5-5z',
  },

  _toolbarHTML(allowImages, allowVideo) {
    const ic = (name) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${RichEditor.ICONS[name]}"/></svg>`;
    const btn = (attr, name, title) => `<button type="button" class="rte-btn" ${attr} title="${title}">${ic(name)}</button>`;
    const sep = '<span class="rte-sep"></span>';
    return `
      ${btn('data-act="undo"', 'undo', 'Undo (Ctrl+Z)')}
      ${btn('data-act="redo"', 'redo', 'Redo (Ctrl+Y)')}
      ${sep}
      <select class="rte-select rte-style" data-cmd="formatBlock" title="Styles">
        <option value="p">Normal text</option>
        <option value="h2">Heading</option>
        <option value="h3">Subheading</option>
        <option value="blockquote">Quote</option>
        <option value="dropcap">Drop cap</option>
      </select>
      ${sep}
      <select class="rte-select rte-font" data-cmd="fontName" title="Font">
        <option value="Times New Roman">Times New Roman</option>
        <option value="Libre Baskerville">Libre Baskerville</option>
        <option value="Work Sans">Work Sans</option>
      </select>
      ${sep}
      <span class="rte-size" title="Font size (12 = normal text)">
        <button type="button" class="rte-btn rte-step" data-size-step="-1" title="Decrease font size">−</button>
        <input class="rte-size-input" type="number" min="6" max="96" step="1" value="12" list="rte-size-list" aria-label="Font size" />
        <datalist id="rte-size-list">${RichEditor.SIZES.map(n => `<option value="${n}">`).join('')}</datalist>
        <button type="button" class="rte-btn rte-step" data-size-step="1" title="Increase font size">+</button>
      </span>
      ${sep}
      ${btn('data-cmd="bold"', 'bold', 'Bold (Ctrl+B)')}
      ${btn('data-cmd="italic"', 'italic', 'Italic (Ctrl+I)')}
      ${btn('data-cmd="underline"', 'underline', 'Underline (Ctrl+U)')}
      ${btn('data-cmd="strikeThrough"', 'strike', 'Strikethrough')}
      <span class="rte-colour" data-prop="color">
        <button type="button" class="rte-btn rte-colour-apply" title="Text colour">${ic('textcolor')}<span class="rte-colour-bar"></span></button><button type="button" class="rte-btn rte-colour-open" title="More text colours">${ic('caret')}</button>
        <div class="rte-pop" hidden></div>
      </span>
      <span class="rte-colour" data-prop="background-color">
        <button type="button" class="rte-btn rte-colour-apply" title="Highlight colour">${ic('highlight')}<span class="rte-colour-bar"></span></button><button type="button" class="rte-btn rte-colour-open" title="More highlight colours">${ic('caret')}</button>
        <div class="rte-pop" hidden></div>
      </span>
      ${sep}
      <span class="rte-link">
        <button type="button" class="rte-btn rte-link-open" title="Insert link (paste a web address)">${ic('link')}</button>
        <div class="rte-pop rte-link-pop" hidden>
          <input type="text" placeholder="Paste or type a link" />
          <div class="rte-link-actions">
            <button type="button" data-link="remove">Remove</button>
            <button type="button" data-link="apply" class="primary">Apply</button>
          </div>
        </div>
      </span>
      ${allowImages ? btn('data-act="image"', 'image', 'Insert picture (or paste one)') : ''}
      ${allowVideo ? btn('data-act="video"', 'video', 'Insert video (up to 50 MB)') : ''}
      ${sep}
      ${btn('data-cmd="justifyLeft"', 'left', 'Left align')}
      ${btn('data-cmd="justifyCenter"', 'center', 'Center align')}
      ${btn('data-cmd="justifyRight"', 'right', 'Right align')}
      ${btn('data-cmd="justifyFull"', 'justify', 'Justify')}
      ${sep}
      ${btn('data-cmd="insertUnorderedList"', 'bullets', 'Bulleted list')}
      ${btn('data-cmd="insertOrderedList"', 'numbers', 'Numbered list')}
      ${btn('data-act="outdent"', 'outdent', 'Decrease indent')}
      ${btn('data-act="indent"', 'indent', 'Increase indent')}
      ${sep}
      ${btn('data-act="clear"', 'clear', 'Clear formatting')}
      <span class="rte-more" hidden>
        <button type="button" class="rte-btn rte-more-open" title="More">${ic('more')}</button>
        <div class="rte-pop rte-more-pop" hidden></div>
      </span>
    `;
  },

  // A menu opened near the right edge of a phone screen slides left to fit.
  _keepOnScreen(pop) {
    pop.style.transform = '';
    if (pop.hidden) return;
    const over = pop.getBoundingClientRect().right - (document.documentElement.clientWidth - 8);
    if (over > 0) pop.style.transform = `translateX(${-Math.ceil(over)}px)`;
  },

  // Chrome makes a list inside the paragraph it started from
  // (<p><ul>…</ul></p>), which isn't valid and breaks styles applied after.
  // Lift such lists out so they stand on their own, keeping the caret.
  _liftLists(editor) {
    const sel = window.getSelection();
    // Moving nodes collapses live ranges, so keep the end points instead.
    const r0 = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    const pts = r0 && [r0.startContainer, r0.startOffset, r0.endContainer, r0.endOffset];
    editor.querySelectorAll('p > ul, p > ol').forEach(list => {
      const p = list.parentElement;
      const after = document.createElement('p');
      while (list.nextSibling) after.appendChild(list.nextSibling);
      p.after(list);
      if (after.textContent.trim() || after.querySelector('img')) list.after(after);
      if (!p.textContent.trim() && !p.querySelector('img')) p.remove();
    });
    if (pts && editor.contains(pts[0]) && editor.contains(pts[2])) {
      const r = document.createRange();
      r.setStart(pts[0], pts[1]);
      r.setEnd(pts[2], pts[3]);
      sel.removeAllRanges();
      sel.addRange(r);
    }
  },

  // Indent paragraphs by 2em steps (lists use the browser's own nesting).
  // Not execCommand('indent') on paragraphs: Chrome wraps them in a
  // blockquote, which would look like a Quote.
  _indent(editor, dir) {
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const el = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    if (el.closest('li')) {
      document.execCommand(dir > 0 ? 'indent' : 'outdent', false, null);
      return;
    }
    [...editor.children].filter(b => range.intersectsNode(b)).forEach(b => {
      const cur = parseFloat(b.style.marginLeft) || 0;
      const next = Math.max(0, Math.min(8, cur + 2 * dir));
      b.style.marginLeft = next ? next + 'em' : '';
      if (!b.getAttribute('style')) b.removeAttribute('style');
    });
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  },

  // Clear formatting also removes the size, font and colour spans this
  // editor adds (the browser's removeFormat leaves some of them).
  _clearInline(editor) {
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    editor.querySelectorAll('span[style]:not([data-style]), font').forEach(el => {
      if (range.intersectsNode(el)) el.replaceWith(...el.childNodes);
    });
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  },

  _insertImage(editor) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const dataUrl = await compressImage(file, 1200, 0.82);
        editor.focus();
        // Use insertHTML so it goes at cursor
        const html = `<img class="rte-image" src="${dataUrl}" alt="" />`;
        document.execCommand('insertHTML', false, html);
        editor.dispatchEvent(new Event('input', { bubbles: true }));
      } catch (err) {
        toast('Image insert failed: ' + err.message, 'error');
      }
    };
    input.click();
  },

  // Videos (Dec 2026): uploaded straight away to the site's own storage,
  // up to 50 MB; the story keeps the link.
  VIDEO_MAX: 50 * 1024 * 1024,
  _insertVideo(editor) {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'video/mp4,video/webm,video/quicktime';
    input.onchange = async (e) => {
      const file = e.target.files[0];
      if (file) await this._uploadVideo(editor, file);
    };
    input.click();
  },
  async _uploadVideo(editor, file) {
    if (!/^video\/(mp4|webm|quicktime)$/.test(file.type)) { toast('Use an MP4, WebM or MOV video', 'error'); return; }
    if (file.size > this.VIDEO_MAX) { toast(`That video is ${Math.round(file.size / 1048576)} MB. Videos can be up to 50 MB; trim it or lower its quality first.`, 'error'); return; }
    const sel = window.getSelection();
    const at = sel && sel.rangeCount && editor.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
    toast('Uploading the video…', 'info');
    try {
      const url = await Store.uploadFile('articles', file);
      editor.focus();
      if (at) { sel.removeAllRanges(); sel.addRange(at); }
      document.execCommand('insertHTML', false,
        `<p><video class="rte-video" src="${escapeHtml(url)}" controls preload="metadata" playsinline></video></p><p><br></p>`);
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      toast('Video added', 'success');
    } catch (err) {
      toast('The video couldn’t be uploaded: ' + err.message, 'error');
    }
  },

  /* Text styles. Choosing one sets the block's size and spacing (CSS) and
     gives its text a starting format: a span the writer can change like any
     other formatting. Choosing another style swaps that span; Body removes it.
     "Drop cap" is a Body paragraph with a large first letter, only when the
     writer asks for it. */
  STYLE_PRESETS: {
    h2:         { fontFamily: "'Libre Baskerville', serif", fontWeight: 'bold' },
    h3:         { fontFamily: "'Times New Roman', serif", fontWeight: 'bold' },
    blockquote: { fontFamily: "'Libre Baskerville', serif", fontStyle: 'italic' },
  },

  _applyBlockStyle(editor, value) {
    // A style on a list item takes it out of the list first (as in Docs);
    // otherwise Chrome wraps the whole list in the heading.
    const at = window.getSelection();
    const list = at && at.rangeCount
      ? [...editor.querySelectorAll('ul, ol')].find(l => at.getRangeAt(0).intersectsNode(l))
      : null;
    if (list) {
      document.execCommand(list.tagName === 'OL' ? 'insertOrderedList' : 'insertUnorderedList', false, null);
      // Chrome copies the list's look onto the text as inline styles
      // (a fixed font size, "background-color: initial"); drop those.
      editor.querySelectorAll('[style]').forEach(el => {
        if (el.style.backgroundColor === 'initial') el.style.removeProperty('background-color');
        if (el.style.fontSize && !el.style.fontSize.includes('--rte-base')) el.style.removeProperty('font-size');
        if (!el.getAttribute('style')) el.removeAttribute('style');
      });
    }
    document.execCommand('formatBlock', false, value === 'dropcap' ? 'p' : value);
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    const blocks = [...editor.children].filter(b => range.intersectsNode(b));
    const preset = this.STYLE_PRESETS[value];
    let last = null;
    for (const block of blocks) {
      block.querySelectorAll('span[data-style]').forEach(s => s.replaceWith(...s.childNodes));
      block.classList.remove('drop-cap');
      if (value === 'dropcap') block.classList.add('drop-cap');
      if (!block.classList.length) block.removeAttribute('class');
      if (!preset) continue;
      const span = document.createElement('span');
      span.dataset.style = value;
      Object.assign(span.style, preset);
      const empty = !block.textContent.replace(/\u200B/g, '').trim();
      if (empty) {
        block.textContent = '';
        span.textContent = '\u200B';
      } else {
        span.append(...block.childNodes);
      }
      block.append(span);
      last = span;
    }
    // Keep the caret in the styled text so typing carries the format.
    if (last && blocks.length === 1) {
      const r = document.createRange();
      if (last.textContent === '\u200B') { r.setStart(last.firstChild, 1); r.collapse(true); }
      else r.selectNodeContents(last);
      sel.removeAllRanges();
      sel.addRange(r);
    }
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  },

  // Apply an inline CSS style to the current selection by wrapping in a <span>.
  // Works for both ranged selections (wraps the selected text) and collapsed
  // selections (inserts an empty styled span and places caret inside, so the
  // next-typed characters take the style — matching user expectation).
  _applyInlineStyle(editor, prop, value) {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    // Make sure the selection is still inside the editor
    if (!editor.contains(range.commonAncestorContainer)) return;

    if (range.collapsed) {
      // Empty span with a zero-width space so the caret can sit inside it
      const span = document.createElement('span');
      span.style.setProperty(prop, value);
      span.appendChild(document.createTextNode('\u200B'));
      range.insertNode(span);
      // Move caret inside the span, after the ZWSP
      const newRange = document.createRange();
      newRange.setStart(span.firstChild, 1);
      newRange.collapse(true);
      sel.removeAllRanges();
      sel.addRange(newRange);
    } else {
      // Style each selected run of text on its own, so a selection that
      // crosses paragraphs never wraps whole paragraphs in a span.
      const { startContainer: sc, startOffset: so, endContainer: ec, endOffset: eo } = range;
      const root = range.commonAncestorContainer;
      const texts = [];
      if (root.nodeType === 3) texts.push(root);
      else {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let t;
        while ((t = w.nextNode())) if (range.intersectsNode(t)) texts.push(t);
      }
      const wrapped = [];
      texts.forEach(t => {
        const s = t === sc ? so : 0;
        const e = t === ec ? eo : t.data.length;
        if (s >= e) return;
        // Skip the line breaks between paragraphs and list items.
        if (!t.data.slice(s, e).trim() && /^(UL|OL|DIV)$/.test(t.parentElement.tagName)) return;
        let node = t;
        if (e < node.data.length) node.splitText(e);
        if (s > 0) node = node.splitText(s);
        const par = node.parentElement;
        if (par.tagName === 'SPAN' && !par.dataset.style && par.childNodes.length === 1) {
          par.style.setProperty(prop, value);
          wrapped.push(par);
        } else {
          const span = document.createElement('span');
          span.style.setProperty(prop, value);
          node.replaceWith(span);
          span.appendChild(node);
          wrapped.push(span);
        }
      });
      if (!wrapped.length) return;
      // The new style replaces the same style further up the same text.
      wrapped.forEach(span => {
        for (let el = span.parentElement; el && el !== editor; el = el.parentElement) {
          if (el.tagName === 'SPAN' && el.style.getPropertyValue(prop) && el.textContent === span.textContent) {
            el.style.removeProperty(prop);
          }
          if (el.tagName === 'FONT' && prop === 'color' && el.textContent === span.textContent) el.removeAttribute('color');
        }
      });
      // Tidy up: drop empty spans, and unwrap spans with no style left.
      editor.querySelectorAll('span').forEach(el => {
        if (wrapped.includes(el)) return;
        if (!el.textContent && !el.querySelector('img')) el.remove();
        else if ([...el.attributes].every(a => a.name === 'style' && !a.value.trim())) el.replaceWith(...el.childNodes);
      });
      // Reselect the styled text so consecutive style changes stack
      const newRange = document.createRange();
      newRange.setStartBefore(wrapped[0].firstChild);
      newRange.setEndAfter(wrapped[wrapped.length - 1].lastChild);
      sel.removeAllRanges();
      sel.addRange(newRange);
    }
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  },

  /* Image resizing, Canva-style, from the gold corner handle:
     · drag        crop: the frame changes shape, the picture is never
                   stretched (object-fit: cover keeps it filled).
     · Shift+drag  scale: the whole image grows or shrinks, keeping its
                   current shape.
     Size is saved as a % of the column width plus an aspect ratio, so the
     image keeps its look on phones, and two or more small images sit side
     by side in the same row. */
  _attachResizeHandle(img, editor) {
    this._removeHandles();
    const wrap = editor.parentElement;
    if (!wrap) return;
    wrap.style.position = 'relative';

    const handle = document.createElement('div');
    handle.className = 'rte-resize-handle';
    handle.title = 'Drag to crop · Shift + drag to resize';
    const hint = document.createElement('div');
    hint.className = 'rte-resize-hint';
    hint.textContent = 'Drag: crop · Shift + drag: resize';
    wrap.appendChild(handle);
    wrap.appendChild(hint);

    const positionHandle = () => {
      const imgRect = img.getBoundingClientRect();
      const wrapRect = wrap.getBoundingClientRect();
      handle.style.left = (imgRect.right - wrapRect.left - 9) + 'px';
      handle.style.top  = (imgRect.bottom - wrapRect.top - 9) + 'px';
      hint.style.left = (imgRect.left - wrapRect.left) + 'px';
      hint.style.top  = (imgRect.bottom - wrapRect.top + 8) + 'px';
    };
    positionHandle();

    const columnWidth = () => {
      const cs = getComputedStyle(editor);
      return editor.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    };

    let drag = null;
    const onDown = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const w = img.offsetWidth, h = img.offsetHeight;
      drag = { x: e.clientX, y: e.clientY, w, h, ratio: w / h, col: columnWidth() };
      handle.setPointerCapture?.(e.pointerId);
    };
    const onMove = (e) => {
      if (!drag) return;
      const maxW = drag.col;
      let w = Math.min(maxW, Math.max(60, drag.w + (e.clientX - drag.x)));
      let h;
      if (e.shiftKey) {
        h = w / drag.ratio;                                   // scale
      } else {
        h = Math.max(40, drag.h + (e.clientY - drag.y));      // crop
      }
      img.style.width = (w / maxW * 100).toFixed(2) + '%';
      img.style.height = '';
      img.style.aspectRatio = `${Math.round(w)} / ${Math.round(h)}`;
      img.style.objectFit = 'cover';
      positionHandle();
    };
    const onUp = () => {
      if (!drag) return;
      drag = null;
      positionHandle();
      editor.dispatchEvent(new Event('input', { bubbles: true }));
    };
    handle.addEventListener('pointerdown', onDown);
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    editor.addEventListener('scroll', positionHandle);
    window.addEventListener('resize', positionHandle);
    handle._cleanup = () => {
      document.removeEventListener('pointermove', onMove);
      document.removeEventListener('pointerup', onUp);
      editor.removeEventListener('scroll', positionHandle);
      window.removeEventListener('resize', positionHandle);
      hint.remove();
    };
  },

  _removeHandles() {
    document.querySelectorAll('.rte-resize-handle').forEach(h => {
      if (h._cleanup) h._cleanup();
      h.remove();
    });
  }
};

/* =====================================================================
   PAGES
   ===================================================================== */

const Pages = {};

/* ── HOME ────────────────────────────────────────────────────────────── */
Pages.home = {
  async render() {
    const isEditing = Editor.active;
    const articles = await listVisibleArticles();
    const featured = (await Store.list('featured')).sort((a, b) => a.order - b.order);
    let featArticles = featured
      .map(f => articles.find(a => a.id === f.articleId))
      .filter(Boolean);
    // Guests can't open FIWA-only picks, so when none of the picks is
    // public they get the newest public stories on the front page instead.
    if (featArticles.length === 0 && !Auth.isFiwa()) {
      featArticles = [...articles].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 3);
    }

    // Featured area
    const fa = $('#home-featured-area');
    if (featArticles.length === 0) {
      fa.innerHTML = `
        <div class="empty-state">
          ${Icons.empty}
          <h3>The front page is unlit</h3>
          <p>No articles have been featured yet. ${isEditing ? 'Use the "+ Feature Article" button above to surface stories from the news desk.' : 'Tribunees will surface stories here as they\'re published.'}</p>
          <div class="es-hint">Lighthouse · standing by</div>
        </div>
      `;
    } else {
      const main = featArticles[0];
      const sides = featArticles.slice(1, 3);
      const coverStyle = (a) => a.coverImage
        ? `style="background-image: url('${safeUrl(a.coverImage)}'); background-size: cover; background-position: center;"`
        : '';
      const single = sides.length === 0 && !isEditing;
      fa.innerHTML = `
        <div class="featured-grid${single ? ' single' : ''}">
          <article class="featured-main" onclick="Pages.news.openArticle('${main.id}')">
            ${main.coverImage ? `<div class="feat-img" ${coverStyle(main)}></div>` : ''}
            <div class="feat-cat">${escapeHtml(articleKicker(main))}</div>
            <h3 class="feat-title">${escapeHtml(main.title)}</h3>
            <p class="feat-deck">${escapeHtml(main.deck || '')}</p>
            <div class="feat-byline">
              <span>By <span class="author">${escapeHtml(main.author)}</span></span>
              <span>${formatDate(main.createdAt)}</span>
            </div>
          </article>
          ${single ? '' : `<div class="featured-side">
            <h3 class="feat-side-head">Also Featured</h3>
            ${sides.length ? sides.map(a => `
              <article class="featured-card" onclick="Pages.news.openArticle('${a.id}')">
                <div class="feat-cat">${escapeHtml(articleKicker(a))}</div>
                <h3 class="feat-title">${escapeHtml(a.title)}</h3>
                <p class="feat-deck">${escapeHtml(a.deck || '')}</p>
                <div class="feat-byline">
                  <span class="author">${escapeHtml(a.author)}</span>
                  <span>${formatDate(a.createdAt)}</span>
                </div>
              </article>
            `).join('') : `<div class="empty-state" style="padding: 2rem 1rem;"><p style="font-size: 0.9rem;">Two more featured slots available.</p></div>`}
          </div>`}
        </div>
      `;
    }

    // More stories
    const others = articles.filter(a => !featArticles.some(f => f.id === a.id))
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 6);
    const sa = $('#home-stories-area');
    if (others.length === 0) {
      sa.innerHTML = `
        <div class="empty-state">
          ${Icons.empty}
          <h3>No additional stories yet</h3>
          <p>The news desk is just getting started. ${isEditing ? 'Use the News tab to add articles.' : 'Check back soon — we publish every fortnight.'}</p>
        </div>
      `;
    } else {
      sa.innerHTML = `<div class="stories-grid">${others.map(a => `
        <article class="story-card" onclick="Pages.news.openArticle('${a.id}')">
          ${a.coverImage ? `<div class="story-img" style="background-image: url('${safeUrl(a.coverImage)}');"></div>` : ''}
          <div class="story-cat">${escapeHtml(articleKicker(a))}</div>
          <h3 class="story-title">${escapeHtml(a.title)}</h3>
          <p class="story-deck">${escapeHtml(a.deck || '')}</p>
          <div class="story-meta">By <span class="author">${escapeHtml(a.author)}</span> · ${formatDate(a.createdAt)}</div>
        </article>
      `).join('')}</div>`;
    }

    Weather.render();

    // Forum preview — latest posts from the feed
    // The forum is for FIWA accounts (Nov 2026); the database enforces it.
    const posts = Auth.isFiwa() ? (await Store.list('threads'))
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 4) : [];
    const fp = $('#home-forum-preview');
    if (!Auth.isFiwa()) {
      fp.innerHTML = `<p style="font-family: var(--article); font-style: italic; font-size: 1.05rem; color: var(--ink-soft); padding: 1rem 0;">The Tribune’s feed is for the FIWA community. Sign in with your @fiwa.sch.id account to see it.</p>`;
    } else if (posts.length === 0) {
      fp.innerHTML = `<p style="font-family: var(--article); font-style: italic; font-size: 1.05rem; color: var(--ink-soft); padding: 1rem 0;">Nothing posted yet. Announcements and notices from the Tribune will appear here.</p>`;
    } else {
      fp.innerHTML = posts.map(p => {
        const isAnn = p.category === 'announcement';
        return `
          <div onclick="Router.go('forum/${p.id}')" style="display: grid; grid-template-columns: auto 1fr auto; gap: 1rem; padding: 0.7rem 0; border-bottom: 1px dashed var(--rule); cursor: pointer; align-items: center;">
            <div class="thread-avatar" style="width: 36px; height: 36px; font-size: 0.85rem;">${initials(p.author)}</div>
            <div>
              <div style="font-family: var(--article); font-size: 1rem; line-height: 1.3;">${escapeHtml(Pages.home._postExcerpt(p))}</div>
              <div style="font-size: 0.76rem; color: var(--ink-muted); margin-top: 0.2rem;">By <span style="color: var(--navy);">${escapeHtml(p.author)}</span> · ${relativeTime(p.createdAt)}</div>
            </div>
            <span class="post-cat ${isAnn ? 'announcement' : ''}">${isAnn ? 'Announcement' : 'General'}</span>
          </div>
        `;
      }).join('');
    }
  }
};

/* A forum post for the home preview: its title (older posts) or the
   start of its text. */
Pages.home._postExcerpt = (p) => {
  if (p.title) return p.title;
  const t = htmlText(p.body);
  if (!t) return p.photo ? 'Shared a photo' : '';
  return t.length > 90 ? t.slice(0, 88).trimEnd() + '…' : t;
};

/* Live weather for the home page, from Open-Meteo (free, no key).
   Kept for 30 minutes per visit so moving around the site doesn't refetch.
   If it can't be reached, the box says so instead of guessing. */
/* Weather icons: one per BMKG condition, drawn on a 48×48 grid in the
   Tribune's colours (gold sun, navy outlines, cream clouds). */
const WeatherIcons = (() => {
  const C = { gold: '#c08e3a', goldSoft: '#e8cf94', navy: '#1c3658', navyDeep: '#0f2138', navySoft: '#2d4f7a',
              cream: '#fbf6ea', mist: '#d8cbb0', grey: '#a39d90', moon: '#e8e4d8' };
  const sw = 'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  // A cloud whose flat base starts at x and sits at height y, w wide.
  // Drawn as overlapping puffs: a thick outline pass, then the fill on top,
  // so only the outer edge shows.
  const cloud = (x, y, w, fill = C.cream, stroke = C.navy) => {
    const s = w / 30;
    const shape = (attrs) => `<circle cx="6.5" cy="-6" r="6" ${attrs}/><circle cx="15" cy="-11" r="8.5" ${attrs}/><circle cx="24" cy="-6.5" r="6.5" ${attrs}/><rect x="6.5" y="-7" width="17.5" height="7" ${attrs}/>`;
    return `<g transform="translate(${x} ${y}) scale(${s.toFixed(3)})">${shape(`fill="${stroke}" stroke="${stroke}" stroke-width="${(4 / s).toFixed(2)}"`)}${shape(`fill="${fill}"`)}</g>`;
  };
  const sun = (cx, cy, r, rays = true) => {
    let out = '';
    if (rays) for (let i = 0; i < 8; i++) {
      const a = i * Math.PI / 4, r1 = r + 3, r2 = r + 6.5;
      out += `<line x1="${(cx + r1 * Math.cos(a)).toFixed(2)}" y1="${(cy + r1 * Math.sin(a)).toFixed(2)}" x2="${(cx + r2 * Math.cos(a)).toFixed(2)}" y2="${(cy + r2 * Math.sin(a)).toFixed(2)}" stroke="${C.gold}" ${sw}/>`;
    }
    return out + `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${C.goldSoft}" stroke="${C.gold}" ${sw}/>`;
  };
  // A crescent: a disc with a bite taken out towards the upper right.
  const moon = (cx, cy, r) => {
    const b = r * 0.78;
    return `<path d="M${cx + r * 0.35} ${cy - r * 0.94} A${r} ${r} 0 1 0 ${cx + r * 0.94} ${cy + r * 0.35} A${b} ${b} 0 0 1 ${cx + r * 0.35} ${cy - r * 0.94} Z" fill="${C.moon}" stroke="${C.navySoft}" ${sw}/>`;
  };
  const drops = (pts, color = C.navySoft, len = 5) => pts.map(([x, y]) =>
    `<line x1="${x}" y1="${y}" x2="${x - 2}" y2="${y + len}" stroke="${color}" ${sw}/>`).join('');
  const bolt = (x, y) => `<path d="M${x} ${y} l-4 8 h4 l-3 7 l8 -10 h-4 l3 -5 z" fill="${C.gold}" stroke="${C.gold}" stroke-width="1.5" stroke-linejoin="round"/>`;
  const lines = (rows, color) => rows.map(([x1, x2, y]) =>
    `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${color}" ${sw}/>`).join('');
  const svg = (body, label) => `<svg viewBox="0 0 48 48" role="img" aria-label="${label}">${body}</svg>`;

  const ICONS = {
    clear:             { label: 'Clear',                body: sun(24, 24, 8.5) },
    'clear-night':     { label: 'Clear night',          body: moon(24, 24, 12) },
    'mostly-clear':    { label: 'Mostly clear',         body: sun(19, 19, 8) + cloud(21, 40, 22) },
    'mostly-clear-night': { label: 'Mostly clear night', body: moon(19, 19, 11) + cloud(21, 40, 22) },
    'partly-cloudy':   { label: 'Partly cloudy',        body: sun(16, 15, 7) + cloud(13, 41, 29) },
    'partly-cloudy-night': { label: 'Partly cloudy night', body: moon(16, 15, 10) + cloud(13, 41, 29) },
    cloudy:            { label: 'Cloudy',               body: cloud(17, 29, 26, C.mist) + cloud(4, 41, 30) },
    overcast:          { label: 'Overcast',             body: cloud(17, 29, 26, C.grey, C.navyDeep) + cloud(4, 41, 30, C.mist, C.navyDeep) },
    haze:              { label: 'Haze',                 body: sun(24, 18, 7, false) + lines([[8, 40, 31], [12, 36, 36.5], [16, 32, 42]], C.grey) },
    smoke:             { label: 'Smoke',                body: `<path d="M14 40c-4-4 4-6 0-11s4-8 1-13M24 40c-4-4 4-6 0-11s4-8 1-13M34 40c-4-4 4-6 0-11s4-8 1-13" fill="none" stroke="${C.grey}" ${sw}/>` },
    fog:               { label: 'Fog',                  body: cloud(8.5, 29, 31, C.mist) + lines([[8, 40, 34], [12, 36, 39.5], [10, 30, 45]], C.grey) },
    'light-rain':      { label: 'Light rain',           body: cloud(8.5, 31, 31) + drops([[20, 36], [29, 36]]) },
    rain:              { label: 'Rain',                 body: cloud(8.5, 31, 31) + drops([[16, 36], [24.5, 36], [33, 36]]) },
    'heavy-rain':      { label: 'Heavy rain',           body: cloud(8.5, 30, 31, C.mist, C.navyDeep) + drops([[14, 35], [21, 35], [28, 35], [35, 35], [17.5, 42], [31.5, 42]], C.navy, 4) },
    shower:            { label: 'Showers',              body: sun(16, 15, 6) + cloud(13, 33, 29) + drops([[23, 38], [32, 38]]) },
    'shower-night':    { label: 'Showers at night',     body: moon(16, 14, 9) + cloud(13, 33, 29) + drops([[23, 38], [32, 38]]) },
    thunderstorm:      { label: 'Thunderstorm',         body: cloud(8.5, 30, 31, C.grey, C.navyDeep) + bolt(26, 32) + drops([[16, 35], [36, 35]], C.navy) }
  };

  // BMKG weather code → icon name. Codes from BMKG's public forecast API.
  const forCode = (code, night) => {
    const n = night ? '-night' : '';
    switch (Number(code)) {
      case 0: return 'clear' + n;
      case 1: return 'mostly-clear' + n;
      case 2: return 'partly-cloudy' + n;
      case 3: return 'cloudy';
      case 4: return 'overcast';
      case 5: return 'haze';
      case 10: return 'smoke';
      case 45: return 'fog';
      case 60: return 'light-rain';
      case 61: return 'rain';
      case 63: return 'heavy-rain';
      case 80: return 'shower' + n;
      case 95: case 97: return 'thunderstorm';
      default: return 'cloudy';
    }
  };
  const html = (name) => { const i = ICONS[name] || ICONS.cloudy; return svg(i.body, i.label); };
  return { ICONS, forCode, html };
})();

const Weather = {
  // BMKG's public forecast for Karihkil, Ciseeng (village code 32.01.33.2006).
  // BMKG asks to be credited as the source wherever its data is shown.
  // /api/weather is the site's own copy (functions/api/weather.js), which
  // avoids browser cross-site limits; BMKG directly is the fallback.
  SOURCES: ['/api/weather', 'https://api.bmkg.go.id/publik/prakiraan-cuaca?adm4=32.01.33.2006'],
  KEEP_MS: 30 * 60 * 1000,
  steps: json => ((json.data && json.data[0] && json.data[0].cuaca) || []).flat(),
  when: s => s.utc_datetime
    ? Date.parse(s.utc_datetime.replace(' ', 'T') + 'Z')
    : Date.parse(String(s.local_datetime).replace(' ', 'T') + '+07:00'),
  // BMKG gives 3-hourly steps; take the one nearest to now.
  nearest(json) {
    let best = null;
    for (const s of this.steps(json)) {
      const d = Math.abs(this.when(s) - Date.now());
      if (!best || d < best.d) best = { s, d };
    }
    return best && best.s;
  },
  async current() {
    try {
      const kept = JSON.parse(sessionStorage.getItem('fitrah:weather-bmkg') || 'null');
      if (kept && Date.now() - kept.at < this.KEEP_MS) return kept.data;
    } catch { /* storage unavailable: just fetch */ }
    for (const url of this.SOURCES) {
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        const step = this.nearest(await res.json());
        if (!step) continue;
        try { sessionStorage.setItem('fitrah:weather-bmkg', JSON.stringify({ at: Date.now(), data: step })); } catch { /* ignore */ }
        return step;
      } catch { /* try the next source */ }
    }
    throw new Error('weather unavailable');
  },
  // The next few 3-hourly steps from now (the More page's forecast row).
  async upcoming(count = 4) {
    let steps = null;
    try {
      const kept = JSON.parse(sessionStorage.getItem('fitrah:weather-bmkg-steps') || 'null');
      if (kept && Date.now() - kept.at < this.KEEP_MS) steps = kept.data;
    } catch { /* storage unavailable: just fetch */ }
    for (const url of steps ? [] : this.SOURCES) {
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        const list = this.steps(await res.json()).map(s => ({
          utc_datetime: s.utc_datetime, local_datetime: s.local_datetime, t: s.t,
          weather: s.weather, weather_desc_en: s.weather_desc_en, weather_desc: s.weather_desc
        }));
        if (!list.length) continue;
        steps = list;
        try { sessionStorage.setItem('fitrah:weather-bmkg-steps', JSON.stringify({ at: Date.now(), data: steps })); } catch { /* ignore */ }
        break;
      } catch { /* try the next source */ }
    }
    if (!steps) throw new Error('weather unavailable');
    const from = Date.now() - 90 * 60 * 1000;
    return steps.filter(s => this.when(s) >= from).sort((a, b) => this.when(a) - this.when(b)).slice(0, count);
  },
  // BMKG's live warnings (nowcasts) that cover FIWA, from the site's own
  // /api/weather-alerts (functions/api/weather-alerts.js). Empty when there
  // are none, or when BMKG can't be reached.
  async alerts() {
    try {
      const kept = JSON.parse(sessionStorage.getItem('fitrah:weather-alerts') || 'null');
      if (kept && Date.now() - kept.at < 5 * 60 * 1000) return kept.data;
    } catch { /* storage unavailable: just fetch */ }
    try {
      const res = await fetch('/api/weather-alerts');
      if (!res.ok) return [];
      const data = ((await res.json()).alerts || []).filter(a => !a.expires || Date.parse(a.expires) > Date.now());
      try { sessionStorage.setItem('fitrah:weather-alerts', JSON.stringify({ at: Date.now(), data })); } catch { /* ignore */ }
      return data;
    } catch { return []; }
  },
  // CAP severity → the warning's colour and name on the site.
  LEVELS: {
    Extreme:  { cls: 'red',    label: 'Red warning' },
    Severe:   { cls: 'orange', label: 'Orange warning' },
    Moderate: { cls: 'yellow', label: 'Yellow warning' },
    Minor:    { cls: 'grey',   label: 'Weather advisory' }
  },
  level(a) { return this.LEVELS[a.severity] || this.LEVELS.Minor; },
  until(a) {
    const t = Date.parse(a.expires);
    if (!Number.isFinite(t)) return '';
    return new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
  },
  alertHtml(a) {
    const lv = this.level(a), until = this.until(a);
    const safeUrl = /^https:\/\/[^/]*bmkg\.go\.id\//.test(a.web || '') ? a.web : 'https://www.bmkg.go.id/peringatan-dini';
    return `<div class="wx-alert ${lv.cls}" role="alert">
      <div class="wx-alert-head"><span class="wx-alert-level">${lv.label}</span>${until ? `<span class="wx-alert-until">until ${until} WIB</span>` : ''}</div>
      <div class="wx-alert-title">${escapeHtml(a.event || a.headline || 'Weather warning')}</div>
      ${a.headline && a.event && a.headline !== a.event ? `<div class="wx-alert-text">${escapeHtml(a.headline)}</div>` : ''}
      <a class="wx-alert-link" href="${escapeHtml(safeUrl)}" target="_blank" rel="noopener">Details from BMKG</a>
    </div>`;
  },
  async renderAlerts() {
    const box = $('#home-weather-alerts');
    if (!box) return;
    const list = await this.alerts();
    box.innerHTML = list.slice(0, 2).map(a => this.alertHtml(a)).join('');
  },
  async render() {
    this.renderAlerts();
    const box = $('#home-weather');
    if (!box) return;
    try {
      const w = await this.current();
      const time = String(w.local_datetime || '').slice(11, 16);
      const hour = Number(time.slice(0, 2));
      box.querySelector('.weather-icon').innerHTML = WeatherIcons.html(WeatherIcons.forCode(w.weather, hour >= 18 || hour < 6));
      box.querySelector('.weather-temp').innerHTML = `${Math.round(Number(w.t))}<span class="unit">°C</span>`;
      box.querySelector('.weather-cond').textContent = w.weather_desc_en || w.weather_desc || '';
      box.querySelector('.weather-loc').textContent = time ? `Karihkil, Ciseeng · BMKG, ${time}` : 'Karihkil, Ciseeng · BMKG';
    } catch {
      box.querySelector('.weather-icon').innerHTML = WeatherIcons.html('cloudy');
      box.querySelector('.weather-temp').textContent = '–';
      box.querySelector('.weather-cond').textContent = 'Weather unavailable right now';
    }
  }
};

/* ── NEWS ────────────────────────────────────────────────────────────── */
Pages.news = {
  state: { activeSection: 'all', activeTab: 'all', search: '' },

  async render() {
    const isEditing = Editor.active;
    const sec = this.state.activeSection;
    const allTabs = await Store.list('newsTabs');
    // Under All News, categories with the same name in both sections
    // (e.g. Sports) show as one pill and match both.
    const tabs = allTabs.filter((t, i) => sec === 'all'
      ? allTabs.findIndex(x => x.label === t.label) === i
      : t.section === sec);
    if (this.state.activeTab !== 'all' && !tabs.some(t => t.id === this.state.activeTab)) {
      this.state.activeTab = 'all';
    }

    // Section switch: Internal / External News
    $('#news-sections').innerHTML = [{ id: 'all', label: 'All News' }, ...NEWS_SECTIONS].map(x => `
      <button class="section-tab ${sec === x.id ? 'active' : ''}" onclick="Pages.news.setSection('${x.id}')">${x.label}</button>
    `).join('');

    // Tab pills
    const tabsEl = $('#news-tabs');
    tabsEl.innerHTML = `
      <button class="filter-pill ${this.state.activeTab === 'all' ? 'active' : ''}" onclick="Pages.news.setTab('all')">All</button>
      ${tabs.map(t => `
        <button class="filter-pill ${this.state.activeTab === t.id ? 'active' : ''}" onclick="Pages.news.setTab('${t.id}')">
          ${escapeHtml(t.label)}
          <span class="pill-edit" onclick="event.stopPropagation(); Editor.manageTabs()">${Icons.edit}</span>
        </button>
      `).join('')}
      ${isEditing ? `<button class="filter-pill" style="border-style: dashed; color: var(--gold);" onclick="Editor.manageTabs()">+ Manage categories</button>` : ''}
    `;

    // Articles
    let articles = await listVisibleArticles();
    if (sec !== 'all') articles = articles.filter(a => a.section === sec);
    if (this.state.activeTab !== 'all') {
      const label = allTabs.find(t => t.id === this.state.activeTab)?.label;
      const ids = sec === 'all' ? allTabs.filter(t => t.label === label).map(t => t.id) : [this.state.activeTab];
      articles = articles.filter(a => ids.includes(a.tab));
    }
    // No EN/ID toggle for now (Ammar, Oct 2026): every language shows.
    if (this.state.search) {
      // Search the words people read, not the HTML around them.
      const q = this.state.search.toLowerCase();
      const bodyText = (html) => htmlText(html).toLowerCase();
      articles = articles.filter(a =>
        a.title.toLowerCase().includes(q) ||
        (a.deck || '').toLowerCase().includes(q) ||
        (a.author || '').toLowerCase().includes(q) ||
        bodyText(a.body).includes(q)
      );
    }
    // The page's HTML is rebuilt each visit, but the filters are kept,
    // so show the language and search the list is actually using.
    const searchBox = $('.news-search');
    if (searchBox && document.activeElement !== searchBox) searchBox.value = this.state.search;
    articles.sort((a, b) => b.createdAt - a.createdAt);

    // List or grid: each reader's choice, kept in this browser.
    const view = this.view();
    $('#news-view').innerHTML = [['list', 'List'], ['grid', 'Grid']].map(([v, label]) => `
      <button type="button" class="${view === v ? 'active' : ''}" aria-pressed="${view === v}" onclick="Pages.news.setView('${v}')">${Icons['view_' + v]}<span>${label}</span></button>
    `).join('');

    // Browse: every category with how many stories it has.
    const visible = await listVisibleArticles();
    const count = (fn) => visible.filter(fn).length;
    const browseLink = (label, n, active, onclick) => `
      <a class="browse-link ${active ? 'active' : ''}" onclick="${onclick}"><span>${escapeHtml(label)}</span><span class="browse-n">${n}</span></a>`;
    $('#news-browse').innerHTML = `
      <div class="browse-head">Browse</div>
      ${browseLink('Everything', visible.length, sec === 'all' && this.state.activeTab === 'all', "Pages.news.browse('all','all')")}
      ${NEWS_SECTIONS.map(x => `
        <div class="browse-head">${x.label}</div>
        ${browseLink('All ' + x.label, count(a => a.section === x.id), sec === x.id && this.state.activeTab === 'all', `Pages.news.browse('${x.id}','all')`)}
        ${allTabs.filter(t => t.section === x.id).map(t =>
          browseLink(t.label, count(a => a.section === x.id && a.tab === t.id), sec === x.id && this.state.activeTab === t.id, `Pages.news.browse('${x.id}','${t.id}')`)).join('')}
      `).join('')}
      ${isEditing ? `<button class="browse-manage" onclick="Editor.manageTabs()">+ Manage categories</button>` : ''}
      <p class="browse-note">Looking for a printed paper? The <a onclick="Router.go('archive')">Editions</a> page has every PDF.</p>
    `;

    const grid = $('#news-grid');
    if (sec === 'internal' && !Auth.isFiwa() && !this.state.search) {
      // Internal News is for the FIWA community (Nov 2026).
      grid.innerHTML = `<p class="forum-fiwa-note">Internal News is for the FIWA community. Sign in with your <strong>@fiwa.sch.id</strong> account to read it.</p>`;
    } else if (articles.length === 0) {
      grid.innerHTML = `
        <div class="empty-state">
          ${Icons.empty}
          <h3>${this.state.search ? `Nothing matches “${escapeHtml(this.state.search)}”`
            : 'No stories here yet'}</h3>
          <p>${this.state.search ? 'Try another word, or clear the search to see every story.'
            : isEditing ? 'Click "+ New Article" up top to write the first one.'
            : 'Tribunees are working on it. Check back soon.'}</p>
        </div>
      `;
    } else if (view === 'list') {
      // Newest first, grouped by the day they were published.
      const mins = (a) => Math.max(1, Math.round(htmlText(renderArticleBody(a.body)).split(' ').filter(Boolean).length / 200));
      const days = [];
      articles.forEach(a => {
        const d = formatDate(a.createdAt);
        if (!days.length || days[days.length - 1].d !== d) days.push({ d, items: [] });
        days[days.length - 1].items.push(a);
      });
      grid.innerHTML = days.map(({ d, items }) => `
        <div class="news-day"><h2>${escapeHtml(d)}</h2><span>${items.length} ${items.length === 1 ? 'story' : 'stories'}</span></div>
        ${items.map(a => `
          <article class="news-row" onclick="Pages.news.openArticle('${a.id}')">
            <div class="news-row-text">
              <div class="story-cat">${escapeHtml(articleKicker(a))}</div>
              <h3 class="story-title">${escapeHtml(a.title)}</h3>
              ${a.deck ? `<p class="story-deck">${escapeHtml(a.deck)}</p>` : ''}
              <div class="story-meta">By <span class="author">${escapeHtml(a.author)}</span> · ${mins(a)} min read</div>
            </div>
            ${a.coverImage ? `<img class="news-row-img" src="${safeUrl(a.coverImage)}" alt="" />` : ''}
          </article>
        `).join('')}
      `).join('');
    } else {
      const newsCoverStyle = (a) => {
        const ar = parseAspect(a.coverAspect, 16/9);
        return `style="background-image: url('${safeUrl(a.coverImage)}'); background-size: cover; background-position: center; aspect-ratio: ${ar};"`;
      };
      grid.innerHTML = `<div class="news-grid">${articles.map(a => `
        <article class="story-card" onclick="Pages.news.openArticle('${a.id}')">
          ${a.coverImage ? `<div class="feat-img" ${newsCoverStyle(a)}></div>` : ''}
          <div class="story-cat">${escapeHtml(articleKicker(a))}</div>
          <h3 class="story-title">${escapeHtml(a.title)}</h3>
          <p class="story-deck">${escapeHtml(a.deck || '')}</p>
          <div class="story-meta">By <span class="author">${escapeHtml(a.author)}</span> · ${formatDate(a.createdAt)}</div>
        </article>
      `).join('')}</div>`;
    }
  },

  setSection(id) { this.state.activeSection = id; this.render(); },
  browse(sec, tab) { this.state.activeSection = sec; this.state.activeTab = tab; this.render(); },
  view() {
    let v = null;
    try { v = localStorage.getItem('fitrah:newsView'); } catch (e) {}
    return v === 'grid' ? 'grid' : 'list';
  },
  setView(v) {
    try { localStorage.setItem('fitrah:newsView', v); } catch (e) {}
    this.render();
  },
  setTab(id) { this.state.activeTab = id; this.render(); },
  search(q) {
    this.state.search = q.trim();
    this.render();
    const input = $('.news-search');
    if (input && document.activeElement !== input) input.value = q;
  },

  openArticle(id) {
    Router.go('article/' + id);
  }
};

/* ── ARTICLE FULL PAGE ──────────────────────────────────────────────── */
Pages.article = {
  async render(params) {
    const id = params && params.id;
    const root = $('#article-content');
    if (!id) {
      root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>No article specified</h3></div>`;
      return;
    }
    const a = await Store.get('articles', id);
    if (a) setTitle(a.title);
    if (!a) {
      root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>Article not found</h3><p>It may have been removed or never existed.</p></div>`;
      return;
    }
    if (!isPublicArticle(a) && !Auth.isFiwa()) {
      root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>Article not found</h3></div>`;
      return;
    }

    const tabs = await Store.list('newsTabs');
    const tabLabel = tabs.find(t => t.id === a.tab)?.label || '';
    const isEditing = Editor.active;
    const isEditor = isEditing && await Auth.isEditor();
    const coverAspect = parseAspect(a.coverAspect, 16/9);

    // Writers: match each name in the byline to a Tribunee profile, if any.
    const tribunees = await Store.list('tribunees');
    const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const names = (a.author || '').split(/\s*(?:&|,|\band\b)\s*/).filter(Boolean);
    const writers = names.map(n => ({ name: n, t: tribunees.find(t => norm(t.name) === norm(n)) }));
    const avatar = (w, cls) => tribuneePhoto(w.t)
      ? `<span class="${cls}"><img src="${safeUrl(tribuneePhoto(w.t))}" alt="" /></span>`
      : `<span class="${cls}">${escapeHtml(initials(w.name))}</span>`;
    const nameLink = (w) => w.t
      ? `<a class="author" onclick="Router.go('tribunee/${w.t.id}')">${escapeHtml(w.name)}</a>`
      : `<span class="author">${escapeHtml(w.name)}</span>`;
    const byline = writers.map(nameLink).join(' &amp; ');
    const plain = htmlText;
    const words = plain(renderArticleBody(a.body)).split(' ').filter(Boolean).length;
    const readMins = Math.max(1, Math.round(words / 200));

    // More stories from the same section, newest first.
    const more = (await listVisibleArticles(x => x.id !== a.id && x.section === a.section))
      .sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0)).slice(0, 3);
    const secLabel = sectionLabel(a.section);

    root.innerHTML = `
      <div class="article-page">
        <div class="ar-head">
          <a class="ar-back" onclick="Router.go('news')">← News</a>
          <div class="ar-cat">${escapeHtml(articleKicker({ ...a, tabLabel }, { fiwaLabel: 'FIWA-only' }))}</div>
          <h1 class="article-headline">${escapeHtml(a.title)}</h1>
          ${a.deck ? `<p class="article-deck">${escapeHtml(a.deck)}</p>` : ''}
          <div class="article-byline">
            <span class="ar-avatars">${writers.map(w => avatar(w, 'ar-avatar')).join('')}</span>
            <div class="ar-byline-text">
              <div>By ${byline}</div>
              <div class="ar-date">${formatDate(a.createdAt)} · ${readMins} min read</div>
            </div>
            ${a.edition ? `<span class="ar-print">In print · ${Editions.label(a.edition)}</span>` : ''}
          </div>
        </div>
        ${a.coverImage ? `<figure class="article-cover-fig">
          <div class="article-cover" style="${coverFrame(coverAspect)}">
            <img src="${safeUrl(a.coverImage)}" alt="" />
          </div>
          ${a.coverCaption ? `<figcaption>${escapeHtml(a.coverCaption)}</figcaption>` : ''}
        </figure>` : ''}
        <div class="article-body">${renderArticleBody(a.body)}</div>
        <div class="ar-after">
          ${writers.filter(w => w.t).map(w => `
            <div class="ar-writer">
              ${avatar(w, 'ar-avatar lg')}
              <div>
                <div class="ar-writer-name">${escapeHtml(w.t.name)}</div>
                ${w.t.bio ? `<p class="ar-writer-bio">${escapeHtml(plain(w.t.bio).slice(0, 220))}${plain(w.t.bio).length > 220 ? '…' : ''}</p>` : ''}
                <a class="ar-link" onclick="Router.go('tribunee/${w.t.id}')">More by ${escapeHtml(w.t.name.split(' ')[0])}</a>
              </div>
            </div>
          `).join('')}
          <div class="ar-error-box">
            <p><strong>Spot an error in this story?</strong> Send a note to the editors. Only the editorial team sees it. If we got it wrong, we fix it and log a public correction.</p>
            <button class="btn-navy" onclick="Pages.corrections.reportError('${a.id}')">Report an error</button>
          </div>
          ${isEditing ? `
            <div class="article-edit-bar">
              <button class="btn-ghost" onclick="Editor.editArticleById('${a.id}')">${isEditor ? 'Edit article' : 'Suggest changes'}</button>
              ${isEditor ? `<button class="btn-ghost" style="color: #c0392b; border-color: rgba(192,57,62,0.4);" onclick="Editor.deleteArticleAndReturn('${a.id}')">Delete</button>` : ''}
            </div>
          ` : ''}
        </div>
        ${more.length ? `
          <div class="ar-more">
            <div class="ar-more-head">
              <h2>More ${escapeHtml(secLabel || 'News')}</h2>
              <a class="ar-link" onclick="Router.go('news')">All news</a>
            </div>
            <div class="ar-more-grid">${more.map(m => `
              <article class="ar-more-card" onclick="Router.go('article/${m.id}')">
                ${m.coverImage ? `<div class="ar-more-img" style="background-image: url('${safeUrl(m.coverImage)}')"></div>` : ''}
                <div class="story-cat">${escapeHtml(articleKicker(m))}</div>
                <h3>${escapeHtml(m.title)}</h3>
                <div class="ar-date">${formatDate(m.createdAt)}</div>
              </article>
            `).join('')}</div>
          </div>
        ` : ''}
      </div>
    `;
  }
};

/* ── WRITER'S DESK (/write, /write/:id, /write/rev-…) ─────────────────── */
Pages.write = {
  async render(params) {
    const root = $('#write-content');
    Editor._teardownDesk();
    const id = params && params.id;
    // A story being checked opens on the desk for whoever holds it now:
    // the writer when it was sent back, else that stage's checker (the CAE
    // and the Advisor are supervisors, not Tribunees).
    if (id && id.startsWith('rev-')) {
      const r = await Store.get('reviews', id);
      if (!r) { root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>Story not found</h3><p>It may have been taken back by its writer.</p></div>`; return; }
      if (!(await Reviews.holds(r))) {
        root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>This story isn’t with you right now</h3><p>${escapeHtml(Reviews.whereText(r))}</p></div>`;
        return;
      }
      await Editor.mountDesk(root, null, r);
      return;
    }
    if (!(await Auth.isTribunee())) {
      root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>The Writer’s desk is for Tribunees</h3><p>Sign in with your FIWA email to write for the Tribune.</p></div>`;
      return;
    }
    const a = id ? await Store.get('articles', id) : null;
    if (id && !a) {
      root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>Article not found</h3><p>It may have been removed.</p></div>`;
      return;
    }
    await Editor.mountDesk(root, a);
  }
};

/* ── THE THREE CHECKS (Ammar, Dec 2026) ───────────────────────────────
   A story is sent in from the Writer's desk, then the Editors, the CAE
   and the Advisor each approve it or send it back with a note. Whoever
   holds it can fix the text. The Advisor's approval puts it on the site.
   On Supabase the database does every step (fitr_save 'reviews'); the
   demo does the same steps here. */
const REVIEW_STAGES = [
  { id: 'editors', label: 'Editors', who: 'the Editors' },
  { id: 'cae',     label: 'CAE',     who: 'the CAE' },
  { id: 'advisor', label: 'Advisor', who: 'the Advisor' }
];
const Reviews = {
  stageLabel(id) {
    if (id === 'returned') return 'Sent back';
    if (id === 'published') return 'Live';
    return REVIEW_STAGES.find(x => x.id === id)?.label || '';
  },
  whereText(r) {
    if (r.stage === 'published') return 'It’s on the site now.';
    if (r.stage === 'returned') return `It was sent back to ${r.writer || 'its writer'} to fix.`;
    return `It’s with ${REVIEW_STAGES.find(x => x.id === r.stage)?.who || 'a checker'}.`;
  },
  // The three steps as a small strip: done, current, to come.
  flowHTML(stage) {
    const at = REVIEW_STAGES.findIndex(x => x.id === stage);
    const done = stage === 'published' ? 3 : at;
    return `<ol class="rv-flow">${REVIEW_STAGES.map((x, i) => `
      <li class="${i < done ? 'done' : i === at ? 'now' : ''}${stage === 'returned' ? ' back' : ''}">${x.label}</li>`).join('')}
      <li class="${stage === 'published' ? 'done' : ''}">Live</li></ol>`;
  },
  isWriter(r) { return (r.writerEmail || '').toLowerCase() === (Auth.current().email || '').toLowerCase(); },
  async holds(r) {
    if (r.stage === 'returned') return this.isWriter(r);
    if (r.stage === 'published') return false;
    return Auth.canReview(r.stage);
  },
  // Stories waiting on the signed-in person: theirs to check, or theirs to fix.
  async waiting() {
    if (!(await Auth.isNewsroom())) return [];
    const out = [];
    for (const r of await Store.list('reviews')) {
      if (r.stage === 'published') continue;
      if (r.stage === 'returned' ? this.isWriter(r)
          : (await Auth.canReview(r.stage)) && !(r.stage === 'editors' && this.isWriter(r))) out.push(r);
    }
    return out;
  },
  async _name() {
    const u = Auth.current();
    return u.name || (u.email || '').split('@')[0];
  },

  async send(fields, articleId = null) {
    if (Store.remote) return Store.save('reviews', { fields, articleId });
    const by = await this._name();
    return Store.save('reviews', {
      fields, articleId, stage: 'editors', writer: by, writerEmail: Auth.current().email,
      log: [{ act: 'sent', by, at: Date.now() }]
    });
  },

  async act(id, act, extra = {}) {
    if (Store.remote) return Store.save('reviews', { id, act, ...extra });
    // The demo: the same steps the database takes.
    const r = await Store.get('reviews', id);
    if (!r) throw new Error('That story is no longer here');
    if (r.stage === 'published') throw new Error('This story is already on the site');
    const by = await this._name();
    const title = await Auth.title();
    const fields = extra.fields || r.fields;
    if (act === 'edit') {
      if (!(await this.holds(r))) throw new Error('You can’t change this story now');
      r.fields = fields;
    } else if (act === 'send') {
      if (!(r.stage === 'returned' && this.isWriter(r))) throw new Error('You can’t send this story in now');
      Object.assign(r, { fields, stage: 'editors' });
      r.log = [...(r.log || []), { act: 'sent', by, at: Date.now() }];
    } else if (act === 'approve' || act === 'return') {
      if (!(await Auth.canReview(r.stage))) throw new Error('This check isn’t yours');
      const note = (extra.note || '').trim();
      if (act === 'return' && !note) throw new Error('Say what needs fixing');
      if (act === 'approve' && r.stage === 'editors' && this.isWriter(r)) throw new Error('Another Editor checks your own story');
      const from = r.stage;
      const next = act === 'return' ? 'returned' : { editors: 'cae', cae: 'advisor', advisor: 'published' }[from];
      r.fields = fields;
      r.stage = next;
      r.log = [...(r.log || []), { act: act === 'return' ? 'returned' : 'approved', stage: from, by, ...(title ? { title } : {}), ...(note ? { note } : {}), at: Date.now() }];
      if (next === 'published') {
        const f = { ...fields };
        if (f.section !== 'external') f.visibility = 'fiwa';
        const old = r.articleId ? await Store.get('articles', r.articleId) : null;
        const saved = await Store.save('articles', old ? { ...old, ...f, id: old.id } : { ...f, authorEmail: r.writerEmail });
        r.articleId = saved.id;
        r.publishedAt = Date.now();
      }
    } else {
      throw new Error('Approve, send back or fix?');
    }
    return Store.save('reviews', r);
  },

  async withdraw(id) {
    if (!confirm('Take this story back? It leaves the checks, and nothing goes on the site.')) return;
    try {
      await Store.remove('reviews', id);
      toast('Story taken back');
      Router.go('review');
    } catch (err) { toast(err.message, 'error'); }
  },

  async approve(id) {
    try {
      const r = await this.act(id, 'approve');
      toast(r.stage === 'published' ? 'Approved: the story is on the site' : `Approved: on to ${REVIEW_STAGES.find(x => x.id === r.stage)?.who}`, 'success');
      if (r.stage === 'published') Router.go('article/' + r.articleId);
      else Pages.review.render(Router.params);
      renderUserArea();
    } catch (err) { toast(err.message, 'error'); }
  },

  sendBack(id) {
    Modal.open({
      title: 'Send it back to the writer',
      body: `
        <div class="field">
          <label for="rv-note">What needs fixing?</label>
          <textarea id="rv-note" rows="5" maxlength="2000" placeholder="Be specific: which paragraph, which fact, what to change."></textarea>
          <div class="field-hint">The writer sees this note with your name. After they fix it, the story starts again with the Editors.</div>
        </div>`,
      foot: `<button class="btn-ghost" onclick="Modal.close()">Cancel</button><button class="btn-navy" id="rv-send-back">Send back</button>`
    });
    $('#rv-send-back').onclick = async () => {
      const note = $('#rv-note').value.trim();
      if (!note) { toast('Say what needs fixing', 'error'); return; }
      try {
        await this.act(id, 'return', { note });
        Modal.close();
        toast('Sent back to the writer', 'success');
        Pages.review.render(Router.params);
        renderUserArea();
      } catch (err) { toast(err.message, 'error'); }
    };
  }
};

/* ── CHECKS PAGE (/review, /review/:id) ────────────────────────────────
   The team and the supervisors see every story being checked; each story
   opens as the reader will see it, with the actions for whoever holds it. */
Pages.review = {
  async render(params) {
    const root = $('#review-content');
    if (!root) return;
    if (!(await Auth.isNewsroom())) {
      root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>Checks are for the team</h3><p>Tribunees and the Tribune’s supervisors see stories here before they go live.</p></div>`;
      return;
    }
    const id = params && params.id;
    if (id) return this.renderOne(root, id);
    const all = (await Store.list('reviews')).sort((x, y) => (y.updatedAt || 0) - (x.updatedAt || 0));
    const mineToDo = new Set((await Reviews.waiting()).map(r => r.id));
    const open = all.filter(r => r.stage !== 'published');
    const live = all.filter(r => r.stage === 'published').slice(0, 10);
    const row = (r) => `
      <a class="rv-row${mineToDo.has(r.id) ? ' rv-yours' : ''}" onclick="Router.go('review/${r.id}')">
        <span class="rv-row-main">
          <span class="rv-row-title">${escapeHtml(r.fields?.title || 'Untitled')}</span>
          <span class="rv-row-meta">${escapeHtml(r.writer || '')} · ${r.articleId && r.stage !== 'published' ? 'changes to a live story · ' : ''}${relativeTime(r.updatedAt)}</span>
        </span>
        ${mineToDo.has(r.id) ? `<span class="rv-badge yours">${r.stage === 'returned' ? 'Yours to fix' : 'Yours to check'}</span>` : ''}
        <span class="rv-badge stage-${escapeHtml(r.stage)}">${escapeHtml(Reviews.stageLabel(r.stage))}</span>
      </a>`;
    root.innerHTML = `
      <div class="rv-page">
        <header class="rv-head">
          <h1>Checks</h1>
          <p>Every story goes live after the Editors, the CAE and the Advisor approve it. Anyone holding a story can fix it; sending it back starts it again with the Editors.</p>
          ${await Auth.isTribunee() ? `<button class="btn-gold" onclick="Router.go('write')">Write a story</button>` : ''}
        </header>
        ${REVIEW_STAGES.concat([{ id: 'returned', label: 'Sent back to the writer' }]).map(st => {
          const list = open.filter(r => r.stage === st.id);
          return `<section class="rv-group"><h2>${st.id === 'returned' ? st.label : `With the ${st.label}`} <span>${list.length}</span></h2>
            ${list.length ? list.map(row).join('') : '<p class="rv-empty">Nothing here.</p>'}</section>`;
        }).join('')}
        ${live.length ? `<section class="rv-group rv-done"><h2>Recently approved</h2>${live.map(row).join('')}</section>` : ''}
      </div>`;
  },

  async renderOne(root, id) {
    const r = await Store.get('reviews', id);
    if (!r) {
      root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>Story not found</h3><p>It may have been taken back by its writer.</p><p><a onclick="Router.go('review')">← All checks</a></p></div>`;
      return;
    }
    const f = r.fields || {};
    setTitle(f.title || 'Checks');
    const holds = await Reviews.holds(r);
    const canCheck = holds && r.stage !== 'returned';
    const ownAtEditors = r.stage === 'editors' && Reviews.isWriter(r);
    const verb = { sent: 'sent it in', approved: 'approved', returned: 'sent it back' };
    const tabs = await Store.list('newsTabs');
    const kicker = articleKicker({ ...f, tabLabel: tabs.find(t => t.id === f.tab)?.label || '' });
    root.innerHTML = `
      <div class="rv-page rv-one">
        <a class="tp-back" onclick="Router.go('review')">← All checks</a>
        <div class="rv-bar">
          ${Reviews.flowHTML(r.stage)}
          <span class="rv-where">${escapeHtml(Reviews.whereText(r))}${r.articleId && r.stage !== 'published' ? ' These are changes to a story already on the site.' : ''}</span>
          <span class="rv-actions">
            ${Reviews.isWriter(r) && r.stage !== 'published' ? `<button class="btn-ghost" onclick="Reviews.withdraw('${r.id}')">Take back</button>` : ''}
            ${holds ? `<button class="btn-ghost" onclick="Router.go('write/${r.id}')">${r.stage === 'returned' ? 'Fix it' : 'Fix the text'}</button>` : ''}
            ${canCheck ? `<button class="btn-ghost" onclick="Reviews.sendBack('${r.id}')">Send back</button>` : ''}
            ${canCheck && !ownAtEditors ? `<button class="btn-gold" onclick="Reviews.approve('${r.id}')">${r.stage === 'advisor' ? 'Approve and publish' : 'Approve'}</button>` : ''}
            ${r.stage === 'published' && r.articleId ? `<button class="btn-gold" onclick="Router.go('article/${r.articleId}')">Open the live story</button>` : ''}
          </span>
        </div>
        ${ownAtEditors && canCheck ? `<p class="rv-own">This is your story, so another Editor approves it.</p>` : ''}
        <div class="rv-layout">
          <article class="rv-story">
            <div class="ar-kicker">${escapeHtml(kicker)}</div>
            <h1 class="ar-title">${escapeHtml(f.title || 'Untitled')}</h1>
            ${f.deck ? `<p class="ar-deck">${escapeHtml(f.deck)}</p>` : ''}
            <div class="rv-byline">By ${escapeHtml(f.author || r.writer || '')}${f.edition ? ` · In print, Edition ${escapeHtml(String(f.edition))}` : ''}</div>
            ${f.coverImage ? `<figure class="article-cover-fig"><div class="article-cover" style="${coverFrame(parseAspect(f.coverAspect, 16/9))}"><img src="${safeUrl(f.coverImage)}" alt="" /></div>${f.coverCaption ? `<figcaption>${escapeHtml(f.coverCaption)}</figcaption>` : ''}</figure>` : ''}
            <div class="article-body">${renderArticleBody(f.body || '')}</div>
          </article>
          <aside class="rv-log">
            <h2>History</h2>
            <ol>${(r.log || []).slice().reverse().map(l => `
              <li class="rv-log-${escapeHtml(l.act || '')}">
                <b>${escapeHtml(l.by || '')}</b>${l.title ? ` <span class="rv-title">${escapeHtml(l.title)}</span>` : ''} ${verb[l.act] || ''}${l.stage ? ` (${escapeHtml(Reviews.stageLabel(l.stage))})` : ''}
                <time>${relativeTime(l.at)}</time>
                ${l.note ? `<p>${escapeHtml(l.note)}</p>` : ''}
              </li>`).join('')}</ol>
          </aside>
        </div>
      </div>`;
  }
};

/* ── TRIBUNEE CREDITS ──────────────────────────────────────────────────
   Articles on this site are matched to a Tribunee by the names in their
   byline ("A & B" credits both). Print credits the site can't see
   (articles in print, photos, editions worked on) are kept on the profile
   and edited by admins; see PRINT_CREDITS for the starting values. */
const Credits = {
  norm: (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim(),
  bylineNames: (a) => (a.author || '').split(/\s*(?:&|,|\band\b)\s*/).filter(Boolean),
  wrote(t, a) { return this.bylineNames(a).some(n => this.norm(n) === this.norm(t.name)); },
  // Visible articles by this Tribunee, newest first.
  async articlesBy(t) {
    return (await listVisibleArticles(a => this.wrote(t, a)))
      .sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
  },
  // Print articles (admin-entered) plus web-only articles on the site.
  // A site article with an edition number is a copy of a printed one, so
  // it is already in the print count.
  articleCount(t, siteArticles) {
    const printed = t.stats && t.stats.articles;
    if (!Number.isFinite(printed)) return siteArticles.length;
    return printed + siteArticles.filter(a => !a.edition).length;
  },
  roman(n) {
    const map = [[10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
    let out = '';
    for (const [v, r] of map) while (n >= v) { out += r; n -= v; }
    return out;
  },
  editions: (t) => (Array.isArray(t.editions) ? t.editions : []).slice().sort((a, b) => a - b)
};

/* ── TRIBUNEE FULL PROFILE PAGE ─────────────────────────────────────── */
Pages.tribunee = {
  async render(params) {
    const id = params && params.id;
    const root = $('#tribunee-content');
    if (!id) {
      root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>No tribunee specified</h3></div>`;
      return;
    }
    const t = await Store.get('tribunees', id);
    if (t) setTitle(t.name);
    if (!t) {
      root.innerHTML = `<div class="empty-state">${Icons.empty}<h3>Tribunee not found</h3><p>They may have moved on from the team.</p></div>`;
      return;
    }
    const isEditing = Editor.active;
    // A Tribunee can always edit their own profile (bio reports, Dec 2026:
    // the button used to hide until editing mode was on); admins edit
    // anyone's in editing mode.
    const ownProfile = !!t.email && t.email.toLowerCase() === (Auth.current().email || '').toLowerCase();
    const canEdit   = (isEditing || ownProfile) && (await Auth.canEditTribunee(t));

    // Credits: site articles from bylines; print numbers typed in by admins.
    const articles = await Credits.articlesBy(t);
    const articleTotal = Credits.articleCount(t, articles);
    const editions = Credits.editions(t);
    const photos = (t.stats && t.stats.photos) || 0;
    const editionRange = !editions.length ? ''
      : editions.length === 1 ? `Edition ${Credits.roman(editions[0])}`
      : editions.every((n, i) => i === 0 || n === editions[i - 1] + 1)
        ? `${Credits.roman(editions[0])} to ${Credits.roman(editions[editions.length - 1])}`
        : editions.map(Credits.roman).join(', ');
    const stat = (n, label, sub) => `
      <div class="tp-stat"><span class="tp-stat-n">${n}</span><span class="tp-stat-label">${label}</span>${sub ? `<span class="tp-stat-sub">${escapeHtml(sub)}</span>` : ''}</div>`;
    const stats = [
      articleTotal ? stat(articleTotal, articleTotal === 1 ? 'Article' : 'Articles',
        Number.isFinite(t.stats && t.stats.articles) ? 'in print and online' : 'on this site') : '',
      editions.length ? stat(editions.length, editions.length === 1 ? 'Edition' : 'Editions', editionRange) : '',
      photos ? stat(photos, photos === 1 ? 'Photo' : 'Photos', 'credited') : ''
    ].join('');
    const meta = [t.grade, editions.length ? `Tribunee since Edition ${Credits.roman(editions[0])}` : '']
      .filter(Boolean).map(escapeHtml).join(' · ');
    const firstName = (t.name || '').split(/\s+/)[0];
    const SHOWN = 3;
    const articleRow = (a, i) => `
      <article class="tp-article${i >= SHOWN ? ' tp-more' : ''}" onclick="Router.go('article/${a.id}')">
        <div class="story-cat">${escapeHtml(articleKicker(a))}</div>
        <h3 class="tp-article-title">${escapeHtml(a.title)}</h3>
        <div class="tp-article-date">${escapeHtml(formatDate(a.createdAt))}</div>
      </article>`;

    root.innerHTML = `
      <div class="tribunee-profile">
        <div class="tp-portrait">
          ${tribuneePhoto(t) ? `<img src="${safeUrl(tribuneePhoto(t))}" alt="${escapeHtml(t.name)}" />` : escapeHtml(initials(t.name))}
        </div>
        <div class="tp-content">
          <a class="tp-back" onclick="Router.go('about/tribunees')">← The Tribunees</a>
          <h1>${escapeHtml(t.name)}</h1>
          ${t.role ? `<div class="tp-role">${escapeHtml(t.role)}</div>` : ''}
          <div class="tp-grade">${meta}</div>
          ${stats ? `<div class="tp-stats">${stats}</div>` : ''}
          ${t.bio ? `<div class="tp-bio"><div class="bio-label">Bio:</div>${renderArticleBody(t.bio)}</div>` : ''}
          ${canEdit ? `
            <div class="tp-edit-bar">
              <button class="btn-ghost" onclick="Editor.editTribuneeById('${t.id}')">Edit profile</button>
            </div>
          ` : ''}
          ${articles.length ? `
            <div class="tp-articles">
              <h2>Articles by ${escapeHtml(firstName)}</h2>
              ${articles.map(articleRow).join('')}
              ${articles.length > SHOWN ? `<button class="tp-show-all" onclick="this.parentNode.classList.add('all'); this.remove();">Show all ${articles.length}</button>` : ''}
            </div>
          ` : ''}
        </div>
      </div>
    `;
  }
};

/* ── ARCHIVE ─────────────────────────────────────────────────────────── */
/* ── EDITIONS (the printed papers) ──────────────────────────────────────
   /archive is the shelf: the latest edition up top, the rest below.
   /archive/<number> is one edition, read page by page on the site with
   pdf.js. Editions are kept as printed; fixes go in the Corrections log. */
const Editions = {
  label: (n) => `Edition ${Credits.roman(Number(n) || 0)}`,
  dateLong: (ts) => new Date(ts).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }),
  meta(e) {
    return [this.dateLong(e.date), e.pages ? `${e.pages} page${e.pages === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
  },
  href: (e) => `/archive/${e.number}`,
  linkAttrs: (e) => `href="/archive/${e.number}" onclick="event.preventDefault(); Router.go('archive/${e.number}')"`,
  // Edition files live in the private bucket; swap each "private:" path
  // for a link that works (only FIWA accounts get one).
  async list() {
    const eds = (await Store.list('editions')).sort((a, b) => b.number - a.number);
    return Promise.all(eds.map(async e => ({
      ...e,
      pdf: await Store.fileUrl(e.pdf),
      cover: await Store.fileUrl(e.cover),
      coverImage: await Store.fileUrl(e.coverImage)
    })));
  },
  fiwaNote: `<p class="forum-fiwa-note">The printed editions are for the FIWA community. Sign in with your <strong>@fiwa.sch.id</strong> account to read them.</p>`,
  // The front page: an uploaded cover, the shipped cover, or page 1 of the
  // PDF (drawn by Editions.drawPdfCovers after the page renders).
  cover(e, cls = '') {
    const src = e.coverImage || e.cover;
    if (src) return `<img class="${cls}" src="${escapeHtml(src)}" alt="${this.label(e.number)} front page" loading="lazy" />`;
    if (e.pdf) return `<canvas class="${cls} ed-pdf-cover" data-pdf="${escapeHtml(e.pdf)}" aria-label="${this.label(e.number)} front page"></canvas>`;
    return `<div class="${cls} ed-cover-blank"><span>Fitrah Tribune</span><b>${Credits.roman(Number(e.number) || 0)}</b></div>`;
  },
  async drawPdfCovers(root) {
    if (!window.pdfjsLib) return;
    for (const c of root.querySelectorAll('canvas.ed-pdf-cover')) {
      try {
        const doc = await pdfjsLib.getDocument({ url: c.dataset.pdf, isEvalSupported: false }).promise;
        const page = await doc.getPage(1);
        const vp = page.getViewport({ scale: 600 / page.getViewport({ scale: 1 }).width });
        c.width = vp.width; c.height = vp.height;
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      } catch (err) { /* leave the frame empty */ }
    }
  },
  async stories(n) {
    return (await listVisibleArticles(a => Number(a.edition) === Number(n)))
      .sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
  },
  pdfButton(e, cls) {
    return e.pdf
      ? `<a class="${cls}" href="${escapeHtml(e.pdf)}" download="Fitrah-Tribune-Edition-${e.number}.pdf">Download PDF</a>`
      : (e.link ? `<a class="${cls}" href="${escapeHtml(e.link)}" target="_blank" rel="noopener">Open the edition</a>` : '');
  },
  adminButtons(e) {
    return `
      <div class="edit-overlay">
        <button class="edit-icon-btn" title="Edit edition" onclick="event.stopPropagation(); Editor.editEdition('${e.id}')">${Icons.edit}</button>
        <button class="edit-icon-btn delete" title="Remove edition" onclick="event.stopPropagation(); Editor.deleteEdition('${e.id}')">
          ${Icons.trash}
        </button>
      </div>`;
  }
};

Pages.archive = {
  async render(params) {
    const n = parseInt(params && params.id, 10);
    if (n) return this.renderEdition(n);
    EditionReader.close();

    const canEdit = Editor.active && await Auth.isAdmin();
    const root = $('#archive-area');
    const editions = Auth.isFiwa() ? await Editions.list() : [];
    const head = `
      <div class="section-head">
        <h2>Editions</h2>
        <span class="sub">— every printed Fitrah Tribune, kept as it went to print</span>
        ${canEdit ? `<div class="head-action"><button class="btn-add" onclick="Editor.newEdition()">+ Add Edition</button></div>` : ''}
      </div>
      <p class="ed-intro">Each edition stays exactly as we printed it. When we find a mistake later, we don’t quietly change the paper: the fix is listed in our <a href="/feedback" onclick="event.preventDefault(); Router.go('corrections')">Corrections log</a>.</p>`;

    if (!Auth.isFiwa()) { root.innerHTML = head + Editions.fiwaNote; return; }
    if (editions.length === 0) {
      root.innerHTML = head + `
        <div class="empty-state">
          ${Icons.empty}
          <h3>No editions yet</h3>
          <p>${canEdit ? 'Click "+ Add Edition" up top to add a printed edition.' : 'Printed editions of Fitrah Tribune will appear here.'}</p>
        </div>`;
      return;
    }

    const [latest, ...rest] = editions;
    const stories = await Editions.stories(latest.number);
    const SHOWN = 3;
    root.innerHTML = head + `
      <section class="ed-latest archive-item" aria-label="Latest edition">
        <a class="ed-cover-frame" ${Editions.linkAttrs(latest)}>${Editions.cover(latest, 'ed-cover-img')}</a>
        <div class="ed-latest-text">
          <div class="ed-kicker">Latest edition</div>
          <div class="ed-num">${Editions.label(latest.number)}</div>
          <h3 class="ed-headline"><a ${Editions.linkAttrs(latest)}>${escapeHtml(latest.title)}</a></h3>
          <div class="ed-meta">${Editions.meta(latest)}</div>
          ${latest.desc ? `<p class="ed-deck">${escapeHtml(latest.desc)}</p>` : ''}
          <div class="ed-actions">
            <a class="btn-navy" ${Editions.linkAttrs(latest)}>Read the edition</a>
            ${Editions.pdfButton(latest, 'btn-ghost')}
          </div>
          ${stories.length ? `
            <div class="ed-stories">
              <div class="ed-label">From this edition, on the site</div>
              <ul>${stories.slice(0, SHOWN).map(a => `<li><a href="/article/${escapeHtml(a.id)}" onclick="event.preventDefault(); Router.go('article/${a.id}')">${escapeHtml(a.title)}</a></li>`).join('')}</ul>
              ${stories.length > SHOWN ? `<a class="ed-more" ${Editions.linkAttrs(latest)}>All ${stories.length} stories from ${Editions.label(latest.number)} →</a>` : ''}
            </div>` : ''}
        </div>
        ${canEdit ? Editions.adminButtons(latest) : ''}
      </section>
      ${rest.length ? `
        <div class="ed-shelf-head"><h2>All editions</h2><span class="sub">newest first</span></div>
        <div class="ed-shelf">
          ${rest.map(e => `
            <div class="ed-card archive-item">
              <a class="ed-card-link" ${Editions.linkAttrs(e)}>
                <div class="ed-card-cover">${Editions.cover(e, 'ed-cover-img')}</div>
                <div class="ed-num">${Editions.label(e.number)}</div>
                <div class="ed-card-title">${escapeHtml(e.title)}</div>
                <div class="ed-meta">${Editions.meta(e)}</div>
              </a>
              ${canEdit ? Editions.adminButtons(e) : ''}
            </div>`).join('')}
        </div>` : ''}`;
    Editions.drawPdfCovers(root);
  },

  async renderEdition(n) {
    const root = $('#archive-area');
    const canEdit = Editor.active && await Auth.isAdmin();
    if (!Auth.isFiwa()) {
      EditionReader.close();
      root.innerHTML = `
        <a class="ed-back" href="/archive" onclick="event.preventDefault(); Router.go('archive')">← All editions</a>
        ${Editions.fiwaNote}`;
      return;
    }
    const editions = await Editions.list();
    const e = editions.find(x => Number(x.number) === n);
    if (e) setTitle(Editions.label(n));
    if (!e) {
      EditionReader.close();
      root.innerHTML = `
        <a class="ed-back" href="/archive" onclick="event.preventDefault(); Router.go('archive')">← All editions</a>
        <div class="empty-state"><h3>There is no ${Editions.label(n)} yet</h3><p>It may not have been printed yet.</p></div>`;
      return;
    }
    const isLatest = editions[0] === e;
    const newer = editions.filter(x => x.number > e.number).pop();
    const older = editions.find(x => x.number < e.number);
    const stories = await Editions.stories(n);
    const corrections = (await Store.list('corrections'))
      .filter(c => Number(c.edition) === n)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const contents = (Array.isArray(e.contents) ? e.contents : []).filter(Boolean);
    const pages = e.pages || contents.length || 0;

    root.innerHTML = `
      <a class="ed-back" href="/archive" onclick="event.preventDefault(); Router.go('archive')">← All editions</a>
      <div class="ed-page-head">
        <div>
          <div class="ed-num">${Editions.label(e.number)}</div>
          <h2 class="ed-title">${escapeHtml(e.title)}</h2>
          <div class="ed-meta">${Editions.meta(e)}</div>
          ${isLatest ? '' : '<p class="ed-asprinted">Printed as it was at the time, typos included.</p>'}
        </div>
        <div class="ed-head-actions">
          ${e.pdf && document.fullscreenEnabled ? `<button class="btn-ghost" onclick="EditionReader.fullscreen()">Full screen</button>` : ''}
          ${Editions.pdfButton(e, 'btn-navy')}
          ${canEdit ? `<button class="btn-ghost" onclick="Editor.editEdition('${e.id}')">Edit</button>` : ''}
        </div>
      </div>
      <div class="ed-reader-grid${e.pdf ? '' : ' no-pdf'}">
        ${e.pdf ? `
          <nav class="ed-thumbs" aria-label="Pages">
            ${Array.from({ length: pages }, (_, i) => `
              <button type="button" class="ed-thumb" data-page="${i + 1}" aria-label="Page ${i + 1}" onclick="EditionReader.go(${i + 1})">
                <canvas></canvas><span>${i + 1}</span>
              </button>`).join('')}
          </nav>
          <div class="ed-reader" id="ed-reader">
            <div class="ed-page-frame" id="ed-page-frame">
              <canvas id="ed-canvas" aria-label="${Editions.label(e.number)}, page 1"></canvas>
              <div class="ed-loading" id="ed-loading">Loading the edition…</div>
            </div>
            <div class="ed-pager">
              <button type="button" class="btn-ghost" id="ed-prev" onclick="EditionReader.step(-1)">← Previous</button>
              <span class="ed-pnum">Page <b id="ed-pnum">1</b> of <span id="ed-ptotal">${pages || '…'}</span></span>
              <button type="button" class="btn-ghost" id="ed-next" onclick="EditionReader.step(1)">Next →</button>
              <button type="button" class="ed-exit-full" onclick="EditionReader.fullscreen()">Exit full screen</button>
            </div>
          </div>` : `
          <div class="ed-reader">
            <div class="ed-page-frame">${Editions.cover(e, 'ed-cover-img')}</div>
          </div>`}
        <aside class="ed-side">
          ${contents.length ? `
            <section class="ed-box">
              <h3>In this edition</h3>
              <ol class="ed-contents">
                ${contents.map((t, i) => `<li><span>${i + 1}</span>${e.pdf
                  ? `<button type="button" data-page="${i + 1}" onclick="EditionReader.go(${i + 1})">${escapeHtml(t)}</button>`
                  : escapeHtml(t)}</li>`).join('')}
              </ol>
            </section>` : ''}
          <section class="ed-box">
            <h3>Stories on the site</h3>
            ${stories.length
              ? `<ul class="ed-story-list">${stories.map(a => `<li><a href="/article/${escapeHtml(a.id)}" onclick="event.preventDefault(); Router.go('article/${a.id}')">${escapeHtml(a.title)}</a></li>`).join('')}</ul>`
              : `<p>None of this edition’s stories are on the website yet.</p>`}
          </section>
          <section class="ed-box">
            <h3>Corrections</h3>
            ${corrections.length
              ? `<ul class="ed-corr-list">${corrections.map(c => `<li><b>${escapeHtml(c.articleTitle || '')}</b><span>${escapeHtml(c.note || '')}</span></li>`).join('')}</ul>`
              : `<p>No corrections logged for ${Editions.label(n)}.</p>`}
            <a class="ed-more" href="/feedback" onclick="event.preventDefault(); Router.go('corrections')">See the Corrections log →</a>
          </section>
        </aside>
      </div>
      <div class="ed-prevnext">
        ${older ? `<a ${Editions.linkAttrs(older)}>← ${Editions.label(older.number)} · ${escapeHtml(older.title)}</a>` : '<span></span>'}
        ${newer ? `<a class="ed-newer" ${Editions.linkAttrs(newer)}>${Editions.label(newer.number)} · ${escapeHtml(newer.title)} →</a>` : ''}
      </div>`;

    if (e.pdf) EditionReader.open(e, 1);
    else { EditionReader.close(); Editions.drawPdfCovers(root); }
  }
};

/* ── EDITION READER ── one page at a time, drawn by pdf.js ──────────── */
const EditionReader = {
  doc: null,
  edition: null,
  page: 1,
  token: 0,
  task: null,
  _wired: false,

  close() {
    this.token++;
    this.doc = null;
    this.edition = null;
  },

  async open(edition, start = 1) {
    const token = ++this.token;
    this.edition = edition;
    this.doc = null;
    this._wire();
    const loading = $('#ed-loading');
    if (!window.pdfjsLib) {
      if (loading) loading.textContent = 'The page reader could not load. Use “Download PDF” instead.';
      return;
    }
    try {
      const doc = await pdfjsLib.getDocument({ url: edition.pdf, isEvalSupported: false }).promise;
      if (token !== this.token) return;
      this.doc = doc;
    } catch (err) {
      if (token === this.token && loading) loading.textContent = 'This edition could not be opened here. Use “Download PDF” instead.';
      return;
    }
    const total = this.doc.numPages;
    if ($('#ed-ptotal')) $('#ed-ptotal').textContent = total;
    await this.go(start);
    if (loading) loading.remove();
    this._drawThumbs(token);
  },

  async go(n) {
    const canvas = $('#ed-canvas');
    if (!this.doc || !canvas) return;
    const total = this.doc.numPages;
    n = Math.min(Math.max(1, n), total);
    this.page = n;
    $('#ed-pnum').textContent = n;
    canvas.setAttribute('aria-label', `${Editions.label(this.edition.number)}, page ${n}`);
    $('#ed-prev').disabled = n <= 1;
    $('#ed-next').disabled = n >= total;
    $$('.ed-thumb, .ed-contents button').forEach(b => b.classList.toggle('active', Number(b.dataset.page) === n));
    $(`.ed-thumb[data-page="${n}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });

    const page = await this.doc.getPage(n);
    if (this.page !== n) return;
    const frame = $('#ed-page-frame');
    const base = page.getViewport({ scale: 1 });
    let cssW = frame.clientWidth;
    if (document.fullscreenElement) cssW = Math.min(cssW, (window.innerHeight - 90) * base.width / base.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const vp = page.getViewport({ scale: (cssW / base.width) * dpr });
    if (this.task) { try { this.task.cancel(); } catch (e) {} }
    canvas.width = vp.width;
    canvas.height = vp.height;
    canvas.style.width = cssW + 'px';
    this.task = page.render({ canvasContext: canvas.getContext('2d'), viewport: vp });
    try { await this.task.promise; } catch (e) { /* cancelled by a newer page */ }
  },

  step(d) { this.go(this.page + d); },

  async _drawThumbs(token) {
    for (const b of $$('.ed-thumb')) {
      if (token !== this.token || !this.doc) return;
      const n = Number(b.dataset.page);
      if (n > this.doc.numPages) { b.remove(); continue; }
      const page = await this.doc.getPage(n);
      const c = b.querySelector('canvas');
      const vp = page.getViewport({ scale: 160 / page.getViewport({ scale: 1 }).width });
      c.width = vp.width; c.height = vp.height;
      try { await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise; } catch (e) {}
    }
  },

  fullscreen() {
    const el = $('#ed-reader');
    if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen();
    else if (el.requestFullscreen) el.requestFullscreen();
  },

  // Arrow keys, swipes and resizing, wired once for the whole site.
  _wire() {
    if (this._wired) return;
    this._wired = true;
    const onReader = () => this.doc && $('#ed-canvas');
    document.addEventListener('keydown', (e) => {
      if (!onReader() || $('#modal-backdrop')?.classList.contains('open')) return;
      if (e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (e.key === 'ArrowRight') { e.preventDefault(); this.step(1); }
      if (e.key === 'ArrowLeft')  { e.preventDefault(); this.step(-1); }
    });
    let x0 = null;
    document.addEventListener('touchstart', (e) => {
      x0 = e.target.closest && e.target.closest('#ed-page-frame') ? e.touches[0].clientX : null;
    }, { passive: true });
    document.addEventListener('touchend', (e) => {
      if (x0 === null || !onReader()) return;
      const dx = e.changedTouches[0].clientX - x0;
      if (Math.abs(dx) > 50) this.step(dx < 0 ? 1 : -1);
      x0 = null;
    });
    let t = null;
    const redraw = () => { clearTimeout(t); t = setTimeout(() => onReader() && this.go(this.page), 150); };
    window.addEventListener('resize', redraw);
    document.addEventListener('fullscreenchange', redraw);
  }
};

/* ── FORUM ────────────────────────────────────────────────────────────── */
Pages.forum = {
  /* The Forum is one feed of short Tribune posts, newest first.
     Two categories:
       · announcement — admin-only. The Tribune's institutional voice.
       · general      — any Tribunee. Everything else.
     A post is up to 500 characters of formatted text (the Writer's desk
     menu, minus images) plus one optional photo. No titles, replies or
     likes: readers respond through Feedback & Corrections. An admin can
     pin one announcement. Admins delete any post; a Tribunee their own. */
  LIMIT: 2000,   // characters of text (Ammar, Dec 2026: 500 was too short for announcements)
  state: { tab: 'all', composeCategory: 'general', photo: '' },
  _rte: null,

  async render() {
    await this._renderComposer();
    await this._renderFeed();
  },

  /* Plain text of a post body, for counting and previews. */
  plain(html) {
    return htmlText(html);
  },

  /* ── Composer: Tribunees only. Guests and readers see just the feed. */
  async _renderComposer() {
    const area = $('#forum-compose-area');
    if (this._rte) { this._rte.destroy(); this._rte = null; }
    const isTribunee = await Auth.isTribunee();
    if (!isTribunee) { area.innerHTML = ''; return; }
    const isAdmin = await Auth.isAdmin();
    // Non-admin Tribunees can't select Announcement; force them onto general.
    if (!isAdmin && this.state.composeCategory === 'announcement') this.state.composeCategory = 'general';
    this.state.photo = '';

    const me = await this._person(Auth.current().email, Auth.current().name);
    const cat = this.state.composeCategory;
    area.innerHTML = `
      <section class="pb" aria-label="New post">
        ${this._avatar(me)}
        <div class="pb-main">
          <div id="pb-editor"></div>
          <div id="pb-photo"></div>
          <div class="pb-foot">
            <button type="button" class="pb-photo-btn" title="Add a photo" aria-label="Add a photo" onclick="Pages.forum.pickPhoto()">
              ${Icons.photo}
            </button>
            <div class="pb-cats" role="group" aria-label="Post type">
              <button type="button" class="pb-cat ${cat === 'general' ? 'selected' : ''}" data-cat="general"
                      onclick="Pages.forum.setComposeCategory('general')">General</button>
              <button type="button" class="pb-cat ${cat === 'announcement' ? 'selected' : ''}" data-cat="announcement"
                      ${isAdmin ? '' : 'disabled title="Admins only"'}
                      onclick="Pages.forum.setComposeCategory('announcement')">Announcement</button>
            </div>
            <span class="pb-count" id="pb-count">0 / ${this.LIMIT}</span>
            <button type="button" class="pb-post" onclick="Pages.forum.postToFeed()">Post</button>
          </div>
        </div>
      </section>
    `;
    this._rte = RichEditor.mount($('#pb-editor'), {
      placeholder: 'What’s happening at FIWA?',
      allowImages: false
    });
    const ed = this._rte.editor;
    const update = () => {
      const n = this.plain(ed.innerHTML).length;
      ed.classList.toggle('is-empty', n === 0);
      const c = $('#pb-count');
      if (c) { c.textContent = `${n} / ${this.LIMIT}`; c.classList.toggle('over', n > this.LIMIT); }
    };
    ed.addEventListener('input', update);
    update();
  },

  /* ── Feed ─────────────────────────────────────────────────────────── */
  async _renderFeed() {
    const isAdmin    = await Auth.isAdmin();
    const isTribunee = await Auth.isTribunee();
    const myEmail    = (Auth.current().email || '').toLowerCase();
    const tab        = this.state.tab;

    $$('.forum-tab').forEach(b => {
      const on = b.dataset.tab === tab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });

    // The whole feed is for FIWA accounts (Ammar, Nov 2026, after the
    // Mudir's concern about the public seeing FIWA's internal matters).
    // The database enforces it.
    let posts = Auth.isFiwa() ? await Store.list('threads') : [];
    if (tab === 'announcement') posts = posts.filter(p => p.category === 'announcement');
    else if (tab === 'general') posts = posts.filter(p => p.category !== 'announcement');
    // Newest first; the pinned announcement sits on top (not on General).
    posts.sort((a, b) => b.createdAt - a.createdAt);
    const pinned = posts.find(p => p.pinned && p.category === 'announcement');
    if (pinned) posts = [pinned, ...posts.filter(p => p !== pinned)];

    const list = $('#forum-post-list');
    const fiwaNote = Auth.isFiwa() ? '' : `
      <p class="forum-fiwa-note">The Tribune’s feed is for the FIWA community. Sign in with your <strong>@fiwa.sch.id</strong> account to see it.</p>`;
    if (fiwaNote) { list.innerHTML = fiwaNote; return; }
    if (posts.length === 0) {
      const emptyCopy = tab === 'announcement'
        ? 'No announcements have been posted yet.'
        : tab === 'general'
          ? 'No general posts yet.'
          : (isTribunee
              ? 'Nothing here yet. Write the first post.'
              : 'Nothing here yet. When the Tribune posts an announcement or notice, it appears here.');
      list.innerHTML = fiwaNote + `
        <div class="empty-state">
          ${Icons.empty}
          <h3>The feed is empty</h3>
          <p>${emptyCopy}</p>
        </div>
      `;
      return;
    }

    const people = await Store.list('tribunees');
    list.innerHTML = posts.map(p => {
      const isAnn   = p.category === 'announcement';
      const isOwner = (p.authorEmail || '').toLowerCase() === myEmail;
      const canDel  = isAdmin || (isTribunee && isOwner);
      const canPin  = isAdmin && isAnn;
      const who     = this._personFrom(people, p.authorEmail, p.author);
      const name    = who.t
        ? `<a class="fp-name" onclick="Router.go('tribunee/${who.t.id}')">${escapeHtml(who.name)}</a>`
        : `<span class="fp-name">${escapeHtml(who.name)}</span>`;
      // Posts from before the redesign had a title and plain text.
      const legacyTitle = p.title ? `<p><strong>${escapeHtml(p.title)}</strong></p>` : '';
      const menu = (canPin || canDel) ? `
        <div class="fp-menu">
          <button type="button" class="fp-more" aria-label="More" aria-haspopup="true" onclick="Pages.forum.toggleMenu(event, '${p.id}')">
            ${Icons.more}
          </button>
          <div class="fp-pop" id="fp-pop-${p.id}" hidden>
            ${canPin ? `<button type="button" onclick="Pages.forum.pinPost('${p.id}')">${p.pinned ? 'Unpin' : 'Pin to the top'}</button>` : ''}
            ${canDel ? `<button type="button" class="danger" onclick="Pages.forum.deletePost('${p.id}')">Delete</button>` : ''}
          </div>
        </div>` : '';
      return `
        <article class="fp${isAnn ? ' announcement' : ''}${p === pinned ? ' pinned' : ''}" id="post-${p.id}">
          ${p === pinned ? `<div class="fp-pin">${Icons.pin} Pinned by the editors</div>` : ''}
          <div class="fp-row">
            ${this._avatar(who)}
            <div class="fp-main">
              <div class="fp-meta">
                ${name}
                ${who.role ? `<span class="fp-role">${escapeHtml(who.role)}</span>` : ''}
                <span class="fp-time">· ${relativeTime(p.createdAt)}</span>
                ${isAnn ? '<span class="fp-badge">Announcement</span>' : ''}
                ${menu}
              </div>
              <div class="fp-text">${legacyTitle}${renderArticleBody(p.body)}</div>
              ${p.photo ? `<img class="fp-photo" src="${safeUrl(p.photo)}" alt="" />` : ''}
              <div class="fp-actions">
                <button type="button" onclick="Pages.forum.copyLink('${p.id}')">
                  ${Icons.link}
                  Copy link
                </button>
              </div>
            </div>
          </div>
        </article>
      `;
    }).join('') + fiwaNote;
  },

  /* The roster entry behind a post, matched by email, then by name. */
  _personFrom(people, email, name) {
    const e = (email || '').toLowerCase();
    const t = (e && people.find(x => (x.email || '').toLowerCase() === e))
      || people.find(x => (x.name || '').toLowerCase() === (name || '').toLowerCase());
    return { t, name: (t && t.name) || name || 'Tribunee', role: t ? t.role : '', photo: tribuneePhoto(t) };
  },
  async _person(email, name) {
    return this._personFrom(await Store.list('tribunees'), email, name);
  },
  _avatar(who) {
    return who.photo
      ? `<span class="fp-avatar"><img src="${safeUrl(who.photo)}" alt="" /></span>`
      : `<span class="fp-avatar" aria-hidden="true">${escapeHtml(initials(who.name))}</span>`;
  },

  setTab(tab) {
    this.state.tab = tab;
    this._renderFeed();
  },

  async setComposeCategory(cat) {
    // Defence in depth: the disabled attribute is a UI hint, not a guarantee.
    if (cat === 'announcement' && !(await Auth.isAdmin())) {
      toast('Only admins can post announcements', 'error');
      return;
    }
    this.state.composeCategory = cat;
    $$('.pb-cat').forEach(b => b.classList.toggle('selected', b.dataset.cat === cat));
  },

  pickPhoto() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        this.state.photo = await compressImage(file, 1200, 0.82);
        this._showPhoto();
      } catch (err) {
        toast('Couldn’t add that photo: ' + err.message, 'error');
      }
    };
    input.click();
  },
  _showPhoto() {
    const box = $('#pb-photo');
    if (!box) return;
    box.innerHTML = this.state.photo ? `
      <div class="pb-photo">
        <img src="${safeUrl(this.state.photo)}" alt="" />
        <button type="button" aria-label="Remove photo" title="Remove photo" onclick="Pages.forum.removePhoto()">×</button>
      </div>` : '';
  },
  removePhoto() {
    this.state.photo = '';
    this._showPhoto();
  },

  async postToFeed() {
    if (!(await Auth.isTribunee())) { toast('Only Tribunees can post to the forum', 'error'); return; }
    const cat = this.state.composeCategory;
    if (cat === 'announcement' && !(await Auth.isAdmin())) {
      toast('Only admins can post announcements', 'error');
      return;
    }
    if (!this._rte) return;
    const body = this._rte.getHTML();
    const text = this.plain(body);
    if (!text && !this.state.photo) { toast('Write something first', 'error'); return; }
    if (text.length > this.LIMIT) { toast(`Posts are up to ${this.LIMIT} characters`, 'error'); return; }
    await Store.save('threads', {
      body: text ? body : '',
      photo: this.state.photo || '',
      category: cat,
      author: Auth.current().name,
      authorEmail: Auth.current().email
    });
    this.state.tab = 'all';
    this.state.composeCategory = 'general';
    await this.render();
    Pages.home.render();
    toast(cat === 'announcement' ? 'Announcement posted' : 'Posted', 'success');
  },

  toggleMenu(e, id) {
    e.stopPropagation();
    const pop = $('#fp-pop-' + CSS.escape(id));
    const open = pop && pop.hidden;
    $$('.fp-pop').forEach(p => { p.hidden = true; });
    if (pop && open) {
      pop.hidden = false;
      const close = (ev) => { if (!pop.contains(ev.target)) { pop.hidden = true; document.removeEventListener('click', close); } };
      document.addEventListener('click', close);
    }
  },

  /* One pinned announcement at a time. Admins only. */
  async pinPost(id) {
    if (!(await Auth.isAdmin())) { toast('Only admins can pin posts', 'error'); return; }
    const post = await Store.get('threads', id);
    if (!post) return;
    if (post.category !== 'announcement') { toast('Only announcements can be pinned', 'error'); return; }
    const pin = !post.pinned;
    for (const p of await Store.list('threads')) {
      if (p.pinned && p.id !== id) await Store.save('threads', { ...p, pinned: false });
    }
    await Store.save('threads', { ...post, pinned: pin });
    await this._renderFeed();
    toast(pin ? 'Pinned to the top' : 'Unpinned');
  },

  async deletePost(id) {
    const post = await Store.get('threads', id);
    if (!post) return;
    const isAdmin    = await Auth.isAdmin();
    const isTribunee = await Auth.isTribunee();
    const isOwner    = (post.authorEmail || '').toLowerCase() === (Auth.current().email || '').toLowerCase();
    if (!isAdmin && !(isTribunee && isOwner)) { toast('You can only delete your own posts', 'error'); return; }
    if (!confirm('Delete this post? This cannot be undone.')) return;
    await Store.remove('threads', id);
    await this._renderFeed();
    Pages.home.render();
    toast('Post deleted');
  },

  async copyLink(id) {
    const url = location.origin + '/forum/' + id;
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied');
    } catch {
      toast(url);
    }
  },

  /* Kept as an alias — older call sites may still reference it. */
  reportTip() {
    Pages.corrections.openSubmit();
  }
};

/* ── FEEDBACK & CORRECTIONS ───────────────────────────────────────────
   Two things live on this page, and the boundary between them is the
   whole point:

     · TICKETS   — private. A reader writes to the editors. Nobody outside
                   the Tribune and the sender ever sees it. Ever.
     · THE LOG   — public. If a ticket (or anything else) produces a
                   factual correction, the CORRECTION is published — never
                   the conversation that prompted it.

   Each ticket is a small chat between its sender and the editors. Replies
   are shown to the reader as "Fitrah Tribune Editors", never a person.

   Permissions:
     Guest      → read the public log. Sign-in prompt.
     Public+    → send tickets, see and add to their own (and only their own).
     Tribunee   → all of the above + READ every ticket in the inbox.
     Admin      → all of the above + REPLY, SET A STATUS (which can close) and REOPEN.

   The sender decides whether the editors see their name. The site still
   stores who sent it, so it can show them their own tickets.

   Each ticket has a status (NOTE_STATUSES). A final one closes it, and a
   closed ticket is FROZEN: nobody can add to it, admins included. Only an
   admin can reopen it.
   ─────────────────────────────────────────────────────────────────── */

const NOTE_KINDS = {
  mistake: 'A mistake in a story',
  tip:      'A news tip',
  question: 'A question',
  other:    'Other feedback'
};

/* Every note has a status. The final ones close it: a closed note is
   frozen until an admin reopens it. */
const NOTE_STATUSES = {
  received:  { label: 'Received',                   cls: 'recv',    final: false, help: 'The editors have your note.' },
  progress:  { label: 'In progress',                cls: 'prog',    final: false, help: 'The editors are checking it.' },
  corrected: { label: 'Corrected',                  cls: 'fixed',   final: true,  help: 'We fixed the story and logged it below.' },
  checked:   { label: 'Checked, no change needed',  cls: 'checked', final: true,  help: 'We looked into it; the story stands.' },
  passed:    { label: 'Thanks, passed to a writer', cls: 'passed',  final: true,  help: 'For tips: a Tribunee will follow it up.' },
  answered:  { label: 'Answered',                   cls: 'answered', final: true, help: 'For questions: the editors have replied.' }
};

const Cases = {
  /* Human-readable, quotable reference. Short enough to write on paper. */
  newRef() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 — misread on paper
    let out = '';
    for (let i = 0; i < 4; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
    return `FTR-${out}`;
  },

  async canSubmit()    { return !Auth.isGuest(); },
  // The team and the supervisors read the inbox; only admins act on it.
  async canViewInbox() { return (await Auth.isTribunee()) || (await Auth.isSupervisor()); },
  async canReply()     { return await Auth.isAdmin(); },
  async canClose()     { return await Auth.isAdmin(); },

  status(c) { return NOTE_STATUSES[c.status] || NOTE_STATUSES.received; },
  isOpen(c) { return !this.status(c).final; },
  chip(c) { const st = this.status(c); return `<span class="note-st ${st.cls}">${st.label}</span>`; },

  async messagesFor(caseId) {
    const msgs = await Store.list('casemsgs', m => m.caseId === caseId);
    return msgs.sort((a, b) => a.createdAt - b.createdAt);
  },

  async isMine(c) {
    const email = (Auth.current().email || '').toLowerCase();
    return !!email && (c.submitterEmail || '').toLowerCase() === email;
  },

  /* One message in a ticket's chat. `team` shows the inbox view: which
     admin replied, and who sent the note (no anonymous notes, Nov 2026). */
  msg(m, c, team) {
    const editors = m.side === 'tribune';
    let who;
    if (editors) who = `Fitrah Tribune Editors${team && m.author ? ` <span class="msg-by">· ${escapeHtml(m.author)}</span>` : ''}`;
    else if (team) who = escapeHtml(c.submitterName || 'Reader');
    else who = 'You';
    return `
      <div class="note-msg ${editors ? 'editors' : 'reader'}">
        <div class="note-msg-meta"><b>${who}</b> · ${relativeTime(m.createdAt)}</div>
        <p>${escapeHtml(tidyPlainText(m.body))}</p>
      </div>`;
  }
};

Pages.corrections = {
  state: { kind: 'mistake', articleId: '', inbox: 'open', inboxKind: 'all', selected: null },
  _preset: null,

  async render() {
    if (document.querySelector('#page-corrections.newsroom')) setTitle('Newsroom');
    // Spam (Dec 2026): more than 3 notes in a minute closes Feedback &
    // Corrections to that account for a day. The database enforces it.
    const acc = await Store.access().catch(() => ({}));
    if (acc.notesBlockedUntil && !(await Auth.isAdmin())) {
      const until = new Date(acc.notesBlockedUntil).toLocaleString('en-US', { weekday: 'long', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Jakarta' });
      const area = $('#fc-submit-area');
      if (area) area.innerHTML = `
        <div class="fc-blocked">
          <h3>Feedback is paused for your account</h3>
          <p>You sent more than three notes in under a minute, so you can’t use Feedback &amp; Corrections for a day. You can write to the editors again on <b>${escapeHtml(until)}</b>.</p>
          <p class="fc-blocked-note">If this was a mistake, tell a Tribunee in person.</p>
        </div>`;
      ['#fc-mycases-block', '#fc-inbox-block'].forEach(sel => { const b = $(sel); if (b) b.style.display = 'none'; });
      return;
    }
    await this.renderSubmit();
    await this.renderMyCases();
    await this.renderInbox();
    await this.renderLog();
  },

  /* ── Entry points. "Report a Tip" (home, forum, footer) opens the form
        with "A news tip" picked; an article's error box picks "A mistake"
        and that story. ─────────────────────────────────────────────── */
  openSubmit(kind = 'tip', articleId = '') {
    this._preset = { kind, articleId };
    Router.go('corrections/submit');
  },
  reportError(articleId) { this.openSubmit('mistake', articleId); },

  /* ── SUBMIT ────────────────────────────────────────────────────────── */
  async renderSubmit() {
    const el = $('#fc-submit-area');
    if (!el) return;
    if (Auth.isGuest()) {
      el.innerHTML = `
        <div class="fc-submit locked">
          <div class="compose-locked-msg">
            <a onclick="SignIn.open()">Sign in</a> to send a note to the editors. We ask for an account so the editors can reply to you, not so we can publish your name.
          </div>
        </div>
      `;
      return;
    }
    // A preset from "Report a Tip" or an article; /feedback/submit alone is the footer's tip link.
    // The URL preset applies once per visit, so picking another kind isn't undone by a re-render.
    const visit = history.state && history.state.key;
    let preset = this._preset;
    if (!preset && Router.params && Router.params.id === 'submit' && visit !== this._presetVisit) preset = { kind: 'tip', articleId: '' };
    this._preset = null;
    if (preset) this._presetVisit = visit;
    if (preset) { this.state.kind = preset.kind; this.state.articleId = preset.articleId || ''; }
    const articles = (await listVisibleArticles()).sort((x, y) => (y.createdAt || 0) - (x.createdAt || 0));
    const placeholder = {
      mistake: 'Tell us what we got wrong and how you know. Links or the page number help us check faster.',
      tip:     'What’s happening, where, and when? Tell us how you know.',
      question: 'What would you like to ask the editors?',
      other:   'What would you like the editors to know?'
    }[this.state.kind];
    el.innerHTML = `
      <div class="fc-form">
        <div class="fc-q">What is it?</div>
        <div class="fc-kinds">${Object.entries(NOTE_KINDS).map(([k, label]) =>
          `<button type="button" class="${this.state.kind === k ? 'active' : ''}" onclick="Pages.corrections.setKind('${k}')">${label}</button>`).join('')}</div>
        <div class="fc-q">Which story? (optional)</div>
        ${ArticlePicker.html({ id: 'fc-article', articles, selected: this.state.articleId })}
        <label class="fc-q" for="fc-body">Your note</label>
        <textarea class="fc-body" id="fc-body" maxlength="3000" placeholder="${placeholder}"></textarea>
        <p class="fc-showname"><span><b>The editors see your name</b><br>So they know who to reply to. Your name is never published.</span></p>
        <div class="fc-submit-foot">
          <span class="fc-submit-note">You’ll get a reference like <b>FTR-7KQ2</b>. The editors reply under your note, and you can add to it until it’s closed.</span>
          <button class="btn-navy" onclick="Pages.corrections.submitCase()">Send to the editors</button>
        </div>
      </div>
    `;
  },

  setKind(k) {
    if (!NOTE_KINDS[k]) return;
    // Keep what's been typed while switching.
    const body = $('#fc-body')?.value || '';
    const art = $('#fc-article')?.value || '';
    this.state.kind = k;
    this.state.articleId = art;
    this.renderSubmit().then(() => {
      $('#fc-body').value = body;
    });
  },

  async submitCase() {
    if (!(await Cases.canSubmit())) { SignIn.open(); return; }
    const body = $('#fc-body').value.trim();
    if (!body) { toast('Please write your note first', 'error'); return; }
    const articleId = $('#fc-article').value;
    const article = articleId ? await Store.get('articles', articleId) : null;
    let rec;
    try {
    rec = await Store.save('cases', {
      ref: Cases.newRef(),
      kind: NOTE_KINDS[this.state.kind] ? this.state.kind : 'other',
      articleId: article ? article.id : '',
      articleTitle: article ? article.title : '',
      status: 'received',
      submitterName:  Auth.current().name,
      submitterEmail: Auth.current().email
    });
    if (rec.blocked) { await this.render(); toast('Too many notes too quickly. Feedback is paused for a day.', 'error'); return; }
    await Store.save('casemsgs', {
      caseId: rec.id,
      body,
      side: 'reader',
      author: Auth.current().name,
      authorEmail: Auth.current().email
    });
    } catch (e) { toast(e.message, 'error'); await this.render(); return; }
    this.state.articleId = '';
    await this.render();
    toast(`Sent. Your reference is ${rec.ref}`, 'success');
    setTimeout(() => {
      $('#fc-mycases-block')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 300);
  },

  /* ── YOUR NOTES (Public+) ──────────────────────────────────────────── */
  async renderMyCases() {
    const block = $('#fc-mycases-block');
    const el    = $('#fc-mycases-area');
    if (!block || !el) return;

    if (Auth.isGuest()) { block.style.display = 'none'; return; }
    const email = (Auth.current().email || '').toLowerCase();
    const mine  = (await Store.list('cases', c => (c.submitterEmail || '').toLowerCase() === email))
                    .sort((a, b) => b.createdAt - a.createdAt);

    block.style.display = '';
    $('#fc-mycases-count').textContent = mine.length ? `${mine.length} sent` : '';

    if (mine.length === 0) {
      el.innerHTML = `<p class="fc-empty">Nothing sent yet. When you send a note, it appears here with the editors’ replies.</p>`;
      return;
    }
    el.innerHTML = (await Promise.all(mine.map(async c => {
      const msgs = await Cases.messagesFor(c.id);
      const foot = Cases.isOpen(c) ? `
        <div class="note-add">
          <input type="text" id="add-${c.id}" maxlength="3000" placeholder="Add something to this note…"
                 onkeydown="if(event.key==='Enter')Pages.corrections.followUp('${c.id}')" />
          <button class="btn-ghost" onclick="Pages.corrections.followUp('${c.id}')">Send</button>
        </div>` : `<p class="note-frozen">${Cases.status(c).help} This note is closed. To add something, send a new note and mention ${escapeHtml(c.ref)}.</p>`;
      const last = msgs[msgs.length - 1];
      const open = this._expanded.has(c.id);
      return `
        <article class="note-row ${open ? 'expanded' : ''}" id="note-${c.id}">
          <div class="note-head" role="button" tabindex="0" aria-expanded="${open}"
               onclick="Pages.corrections.toggleNote('${c.id}')"
               onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();Pages.corrections.toggleNote('${c.id}')}">
            <div class="note-top">
              <span class="note-ref">${escapeHtml(c.ref)}</span>
              <span class="note-meta">${NOTE_KINDS[c.kind] || 'Other feedback'} · ${relativeTime(c.createdAt)}</span>
              ${Cases.chip(c)}
            </div>
            ${c.articleTitle || c.subject ? `<h3 class="note-title">${escapeHtml(c.articleTitle || c.subject)}</h3>` : ''}
            ${last ? `<p class="note-latest"><b>${last.side === 'tribune' ? 'Fitrah Tribune Editors' : 'You'}:</b> ${escapeHtml(last.body)}</p>` : ''}
            <span class="note-toggle">${msgs.length} message${msgs.length === 1 ? '' : 's'} · <span class="when-closed">Show conversation</span><span class="when-open">Hide</span></span>
          </div>
          <div class="note-thread">
            <div class="note-chat">${msgs.map(m => Cases.msg(m, c, false)).join('')}</div>
            ${foot}
          </div>
        </article>`;
    }))).join('');
  },

  /* Open notes stay open across re-renders (e.g. after adding to one). */
  _expanded: new Set(),
  toggleNote(id) {
    const el = $(`#note-${id}`);
    if (!el) return;
    const open = !this._expanded.has(id);
    if (open) this._expanded.add(id); else this._expanded.delete(id);
    el.classList.toggle('expanded', open);
    el.querySelector('.note-head')?.setAttribute('aria-expanded', String(open));
  },

  /* ── EDITORS' INBOX (Tribunees read / admins reply, close, reopen) ─── */
  async renderInbox() {
    const block = $('#fc-inbox-block');
    const el    = $('#fc-inbox-area');
    if (!block || !el) return;

    if (!(await Cases.canViewInbox())) { block.style.display = 'none'; return; }
    block.style.display = '';

    const all = (await Store.list('cases')).sort((a, b) => b.createdAt - a.createdAt);
    const open = all.filter(c => Cases.isOpen(c));
    const st = this.state;
    let list = st.inbox === 'open' ? open : st.inbox === 'closed' ? all.filter(c => !Cases.isOpen(c)) : all;
    if (st.inboxKind !== 'all') list = list.filter(c => (c.kind || 'other') === st.inboxKind);
    $('#fc-inbox-count').textContent = all.length ? `${open.length} open · ${all.length} total` : '';

    const tabs = [['open', 'Open', open.length], ['closed', 'Closed', all.length - open.length], ['all', 'All', null]];
    const head = `
      <div class="inbox-bar">
        <div class="inbox-tabs">${tabs.map(([k, label, n]) =>
          `<button class="${st.inbox === k ? 'active' : ''}" onclick="Pages.corrections.inboxTab('${k}')">${label}${n !== null ? ` <span>${n}</span>` : ''}</button>`).join('')}</div>
        <div class="inbox-kinds">${[['all', 'All kinds'], ['mistake', 'Mistakes'], ['tip', 'Tips'], ['question', 'Questions'], ['other', 'Other']].map(([k, label]) =>
          `<button class="${st.inboxKind === k ? 'active' : ''}" onclick="Pages.corrections.inboxKind('${k}')">${label}</button>`).join('')}</div>
      </div>`;

    if (list.length === 0) {
      el.innerHTML = head + `<p class="fc-empty">${all.length ? 'Nothing here.' : 'No notes from readers yet.'}</p>`;
      return;
    }
    if (!list.some(c => c.id === st.selected)) st.selected = list[0].id;
    const c = list.find(x => x.id === st.selected);
    el.innerHTML = head + `
      <div class="inbox">
        <div class="inbox-list">${list.map(x => `
          <button class="inbox-item ${x.id === c.id ? 'active' : ''}" onclick="Pages.corrections.selectNote('${x.id}')">
            <span class="inbox-item-top"><span class="note-ref">${escapeHtml(x.ref)}</span><span class="note-meta">${relativeTime(x.updatedAt || x.createdAt)}</span></span>
            <span class="inbox-item-title">${escapeHtml(x.articleTitle || x.subject || 'No story picked')}</span>
            <span class="inbox-item-top"><span class="note-meta">${NOTE_KINDS[x.kind] || 'Other feedback'}</span>${Cases.chip(x)}</span>
          </button>`).join('')}
        </div>
        <div class="inbox-detail">${await this.noteDetail(c)}</div>
      </div>`;
  },

  async noteDetail(c) {
    const canReply = await Cases.canReply();
    const open = Cases.isOpen(c);
    const msgs = await Cases.messagesFor(c.id);
    const when = new Date(c.createdAt);
    const stamp = `${when.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}, ${when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}`;
    const from = `From <b>${escapeHtml(c.submitterName || 'Reader')}</b>`;

    let action;
    if (!open) {
      action = `
        <p class="inbox-locked">Closed${c.closedBy ? ` by ${escapeHtml(c.closedBy)}` : ''}${c.closedAt ? ` · ${formatDate(c.closedAt)}` : ''}. Nobody can add to it${canReply ? ' unless you reopen it' : ''}.</p>
        ${canReply ? `<div class="inbox-actions"><button class="btn-ghost" onclick="Pages.corrections.reopenCase('${c.id}')">Reopen</button></div>` : ''}`;
    } else if (!canReply) {
      action = `<p class="inbox-locked">Only admins reply to notes or set a status.</p>`;
    } else {
      action = `
        <label class="fc-q" for="inbox-reply">Reply to the reader</label>
        <textarea id="inbox-reply" maxlength="3000" placeholder="Shown to the reader as “Fitrah Tribune Editors”."></textarea>
        <div class="inbox-actions">
          <button class="btn-ghost" onclick="Pages.corrections.caseToCorrection('${c.id}')">Log a public correction</button>
          <button class="btn-navy" onclick="Pages.corrections.replyToCase('${c.id}')">Send reply</button>
        </div>
        <div class="fc-q">Set a status</div>
        <div class="inbox-statuses">${Object.entries(NOTE_STATUSES).filter(([k]) => k !== 'received').map(([k, st]) =>
          `<button class="${c.status === k ? 'active' : ''}" onclick="Pages.corrections.setStatus('${c.id}','${k}')">${st.label}</button>`).join('')}</div>
        <p class="inbox-hint">${Object.values(NOTE_STATUSES).filter(st => st.final).map(st => `“${st.label}”`).join(', ')} close the note.</p>`;
    }
    return `
      <div class="note-top"><span class="note-ref">${escapeHtml(c.ref)}</span><span class="note-meta">${NOTE_KINDS[c.kind] || 'Other feedback'} · ${escapeHtml(c.articleTitle || c.subject || 'No story picked')} · ${stamp}</span>${Cases.chip(c)}</div>
      <div class="inbox-from">${from}</div>
      <div class="note-chat">${msgs.map(m => Cases.msg(m, c, true)).join('')}</div>
      <div class="inbox-head">${action}</div>
    `;
  },

  inboxTab(k) { this.state.inbox = k; this.state.selected = null; this.renderInbox(); },
  inboxKind(k) { this.state.inboxKind = k; this.state.selected = null; this.renderInbox(); },
  selectNote(id) { this.state.selected = id; this.renderInbox(); },

  /* ── Actions ───────────────────────────────────────────────────────── */

  async replyToCase(caseId) {
    if (!(await Cases.canReply())) { toast('Only admins can reply to notes', 'error'); return; }
    const c = await Store.get('cases', caseId);
    if (!c) return;
    if (!Cases.isOpen(c)) { toast('This note is closed', 'error'); return; }
    const body = ($('#inbox-reply')?.value || '').trim();
    if (!body) { toast('Write a reply first', 'error'); return; }
    await Store.save('casemsgs', {
      caseId, body,
      side: 'tribune',
      author: Auth.current().name,
      authorEmail: Auth.current().email
    });
    if (c.status === 'received') c.status = 'progress'; // a reply means someone is on it
    await Store.save('cases', c); // bumps updatedAt
    this.state.selected = c.id;
    await this.render();
    toast('Reply sent', 'success');
  },

  async followUp(caseId) {
    const c = await Store.get('cases', caseId);
    if (!c) return;
    if (!(await Cases.isMine(c))) { toast('This is not your note', 'error'); return; }
    if (!Cases.isOpen(c)) { toast('This note is closed', 'error'); return; }
    const body = ($(`#add-${caseId}`)?.value || '').trim();
    if (!body) return;
    let saved;
    try {
      saved = await Store.save('casemsgs', {
        caseId, body,
        side: 'reader',
        author: Auth.current().name,
        authorEmail: Auth.current().email
      });
    } catch (e) { toast(e.message, 'error'); return; }
    if (saved && saved.blocked) { await this.render(); toast('Too many notes too quickly. Feedback is paused for a day.', 'error'); return; }
    await Store.save('cases', c);
    await this.render();
    toast('Sent', 'success');
  },

  /* In progress applies at once; a final status asks first, since it
     closes the note. */
  async setStatus(caseId, status) {
    const st = NOTE_STATUSES[status];
    if (!st || status === 'received') return;
    if (!(await Cases.canClose())) { toast('Only admins can set a status', 'error'); return; }
    if (!st.final) return this.applyStatus(caseId, status);
    Modal.open({
      title: `Mark as “${st.label}” and close?`,
      body: `<p class="field-hint">Once closed the note is frozen: neither the editors nor the reader can add to it. Only an admin can reopen it.</p>`,
      foot: `
        <button class="btn-ghost" onclick="Modal.close()">Cancel</button>
        <button class="btn-navy" onclick="Modal.close(); Pages.corrections.applyStatus('${caseId}','${status}')">Close note</button>
      `
    });
  },

  async applyStatus(caseId, status) {
    const st = NOTE_STATUSES[status];
    if (!st || status === 'received') return;
    if (!(await Cases.canClose())) { toast('Only admins can set a status', 'error'); return; }
    const c = await Store.get('cases', caseId);
    if (!c) return;
    if (!Cases.isOpen(c)) { toast('This note is closed. Reopen it first.', 'error'); return; }
    c.status = status;
    if (st.final) { c.closedAt = Date.now(); c.closedBy = Auth.current().name; }
    await Store.save('cases', c);
    this.state.selected = c.id;
    await this.render();
    toast(`${c.ref}: ${st.label}`);
  },

  async reopenCase(caseId) {
    if (!(await Cases.canClose())) { toast('Only admins can reopen notes', 'error'); return; }
    const c = await Store.get('cases', caseId);
    if (!c || Cases.isOpen(c)) return;
    c.status = 'progress';
    c.closedAt = null;
    c.closedBy = null;
    await Store.save('cases', c);
    // Follow the note back to "Open" instead of losing it from the list.
    if (this.state.inbox === 'closed') this.state.inbox = 'open';
    this.state.selected = c.id;
    await this.render();
    toast(`${c.ref} reopened`);
  },

  /* Publish a correction that a note surfaced. The correction goes on the
     public record; the NOTE DOES NOT. Nothing from the reader's note is
     carried over automatically — an admin writes the public note from
     scratch, in the Tribune's own words. That is deliberate. */
  async caseToCorrection(caseId) {
    if (!(await Auth.isAdmin())) { toast('Only admins can log corrections', 'error'); return; }
    const c = await Store.get('cases', caseId);
    if (!c) return;
    Modal.open({
      title: 'Log a public correction',
      body: `
        <div class="field-hint" style="margin-bottom: 1.1rem;">
          This publishes a correction to the public record. <strong>Nothing from note ${escapeHtml(c.ref)} is copied across</strong> — not the reader's name, not their words, not the fact that they wrote in. Write the note yourself, in the Tribune's voice.
        </div>
        <div class="field">
          <label>Article title</label>
          <input type="text" id="c2c-title" placeholder="Which article is being corrected?" />
        </div>
        <div class="field">
          <label>Edition number (optional)</label>
          <input type="number" id="c2c-edition" placeholder="leave blank for online-only" min="1" />
        </div>
        <div class="field">
          <label>Description of the correction</label>
          <textarea id="c2c-note" rows="4" placeholder="A plain, public note: what we got wrong, and what it now says."></textarea>
        </div>
      `,
      foot: `
        <button class="btn-ghost" onclick="Modal.close()">Cancel</button>
        <button class="btn-navy" onclick="Pages.corrections.saveCaseCorrection()">Publish correction</button>
      `
    });
  },

  async saveCaseCorrection() {
    if (!(await Auth.isAdmin())) { toast('Only admins can log corrections', 'error'); return; }
    const articleTitle = $('#c2c-title').value.trim();
    const note         = $('#c2c-note').value.trim();
    const edition      = $('#c2c-edition').value.trim();
    if (!articleTitle || !note) { toast('Article title and description are required', 'error'); return; }

    await Store.save('corrections', {
      articleTitle,
      note,
      edition: edition ? parseInt(edition, 10) : null,
      editor: Auth.current().name
    });
    Modal.close();
    await this.render();
    toast('Correction published to the public record', 'success');
  },

  /* ── THE PUBLIC LOG ────────────────────────────────────────────────── */
  async renderLog() {
    const isEditing = Editor.active;
    const isAdmin   = await Auth.isAdmin();
    const canEdit   = isEditing && isAdmin;
    // A correction is public only when the story it fixes is public, so the
    // log never shows guests anything about FIWA's internal news or the
    // printed editions (Nov 2026). The database enforces the same.
    let list = (await Store.list('corrections')).sort((a, b) => b.createdAt - a.createdAt);
    if (!Auth.isFiwa()) {
      const open = new Set((await listVisibleArticles()).map(a => a.id));
      list = list.filter(c => c.articleId && open.has(c.articleId));
    }
    const el = $('#corrections-list');
    if (!el) return;
    if (list.length === 0) {
      el.innerHTML = `
        <div class="empty-state">
          ${Icons.empty}
          <h3>No corrections logged yet</h3>
          <p>When Tribunees update an article, the change is recorded here in public — kept transparent for as long as Fitrah Tribune exists.</p>
        </div>
      `;
      return;
    }
    el.innerHTML = `<div class="correction-list">${list.map(c => `
      <div class="correction-entry${canEdit ? ' has-admin-actions' : ''}">
        <div class="correction-date">
          <strong>${formatDate(c.createdAt)}</strong>
          ${relativeTime(c.createdAt)}
        </div>
        <div class="correction-body">
          <div class="cb-edition">${c.edition ? Editions.label(c.edition) : 'Online article'}</div>
          <h4>${escapeHtml(c.articleTitle)}</h4>
          <p>${escapeHtml(c.note)}</p>
        </div>
        <div class="correction-by">
          Corrected by
          <strong>${escapeHtml(c.editor)}</strong>
        </div>
        ${canEdit ? `
          <div class="correction-admin-actions">
            <button class="edit-icon-btn" title="Edit correction" onclick="Editor.editCorrection('${c.id}')">${Icons.edit}</button>
            <button class="edit-icon-btn delete" title="Remove correction" onclick="Editor.deleteCorrection('${c.id}')">
              ${Icons.trash}
            </button>
          </div>
        ` : ''}
      </div>
    `).join('')}</div>`;
  }
};

/* ── ABOUT ───────────────────────────────────────────────────────────── */
Pages.about = {
  async render() {
    const isEditing = Editor.active;
    const isAdmin   = await Auth.isAdmin();
    const currentEmail = (Auth.current().email || '').toLowerCase();
    const tribunees = (await Store.list('tribunees')).sort((a, b) => (a.order || 0) - (b.order || 0));
    const grid = $('#tribunees-grid-area');
    const articles = await listVisibleArticles();

    if (tribunees.length === 0) {
      grid.innerHTML = `<div class="empty-state">${Icons.empty}<h3>The tribunee roster is empty</h3><p>${isEditing && isAdmin ? 'Click "+ Add Tribunee" to add the team.' : 'The team page is being prepared.'}</p></div>`;
      return;
    }

    const card = (t) => {
      const photo = tribuneePhoto(t);
      const portraitInner = photo ? `<img src="${safeUrl(photo)}" alt="${escapeHtml(t.name)}" />` : escapeHtml(initials(t.name));
      // Per-card edit permission: admin can edit anyone; non-admin tribunees can edit only their own profile.
      const isSelf = !!(t.email && t.email.toLowerCase() === currentEmail);
      const canEditCard = isEditing && (isAdmin || isSelf);
      // The bio's first line only (Ammar, 18 Nov): a line ends at a line
      // break or at the end of a paragraph, whichever comes first.
      const bioText = (() => {
        if (!t.bio) return '';
        const tmp = inertBody(t.bio);
        tmp.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
        tmp.querySelectorAll('p, div, blockquote, h1, h2, h3, h4, li').forEach(b => b.append('\n'));
        const line = (tmp.textContent || '').split('\n').map(l => l.replace(/\s+/g, ' ').trim()).find(Boolean);
        return line || '';
      })();
      const articleTotal = Credits.articleCount(t, articles.filter(a => Credits.wrote(t, a)));
      const meta = [t.grade, articleTotal ? `${articleTotal} ${articleTotal === 1 ? 'article' : 'articles'}` : '']
        .filter(Boolean).map(escapeHtml).join(' · ');
      return `
        <article class="tribunee-card" onclick="Router.go('tribunee/${t.id}')">
          ${canEditCard ? `<div class="edit-overlay"><button class="edit-icon-btn" onclick="event.stopPropagation(); Editor.editTribuneeById('${t.id}')">${Icons.edit}</button></div>` : ''}
          <div class="tribunee-head">
            <div class="tribunee-portrait">${portraitInner}</div>
            <div class="tribunee-id">
              <div class="tribunee-name">${escapeHtml(t.name)}</div>
              ${t.role ? `<div class="tribunee-role">${escapeHtml(t.role)}</div>` : ''}
              ${meta ? `<div class="tribunee-grade">${meta}</div>` : ''}
            </div>
          </div>
          ${bioText ? `<div class="tribunee-bio-wrap"><span class="bio-label">Bio:</span><p class="tribunee-bio">${escapeHtml(bioText)}</p></div>` : ''}
        </article>
      `;
    };
    // Grouped by division (SOP section 2). Someone with several roles sits
    // under the division of the first role that names one.
    grid.innerHTML = groupByDivision(tribunees).map(g => `
      <div class="division-group">
        <div class="division-head"><h3>${escapeHtml(g.name)}</h3><span>${g.people.length} ${g.people.length === 1 ? 'Tribunee' : 'Tribunees'}</span></div>
        <div class="tribunees-grid">${g.people.map(t => card(t)).join('')}</div>
      </div>
    `).join('');
  }
};

/* FITR's four divisions (SOP section 2). Divisions only group people; a
   Tribunee's division comes from their role, so editing the role moves them. */
const DIVISIONS = [
  { name: 'Editorial',  roles: ['editor-in-chief', 'editor', 'english check'] },
  { name: 'Writing',    roles: ['journalist', 'writer'] },
  { name: 'Production', roles: ['layout', 'it & coding', 'photographer'] },
  { name: 'Operations', roles: ['operations', 'administrator', 'coordinator'] }
];
const divisionOf = (role) => {
  for (const part of String(role || '').toLowerCase().split('·').map(r => r.trim())) {
    const d = DIVISIONS.find(d => d.roles.some(r => part.includes(r)));
    if (d) return d.name;
  }
  return null;
};
const groupByDivision = (people) => {
  const groups = DIVISIONS.map(d => ({ name: d.name, people: [] }));
  const other = { name: 'Other Tribunees', people: [] };
  for (const t of people) (groups.find(g => g.name === divisionOf(t.role)) || other).people.push(t);
  return [...groups, other].filter(g => g.people.length);
};

/* =====================================================================
   MIGRATION — bring older localStorage data forward to the current schema.

   We bump fitrah:schemaVersion in lock-step with breaking shape changes
   so existing browser data isn't silently corrupted or lost.

   Versions:
     v1 → v2  (May 2026)
       · Allowlist: founder boolean renamed to admin; emails updated to
         actual firstname.lastname@fiwa.sch.id form; Alde + Fathan promoted
         to admin alongside Ammar.
       · Tribunees: gained an email field linking each record to its
         allowlist entry, so non-admin tribunees can edit their own
         profile.
       · Two new tribunees added: Muhammad Shahza (Photographer) and
         Muhammad Razqa Abyan (Writer).
       · Fathan Assyauqi Hiliry's default role was extended from
         "Writer · EN/ID Translator" to "Representative · Writer · EN/ID
         Translator" to reflect his Representative duties.

   The migration is conservative: bios, photos, aspect/fit choices, and
   any role text customised by the tribunees themselves are preserved.
   ===================================================================== */

const SCHEMA_VERSION = 24;

/* ─── THE ROSTER — EDIT THIS LIST as tribunees join or leave ───────────
   One list for both the first-time seed and the migrations.
   · login: a short name for the demo sign-in (demoEmail below), or null.
     Only people with one go on the demo allowlist (and so can unlock
     editing mode). Someone without one still gets a card on the About page.
     No real school emails here: this file is public. On Supabase the real
     allowlist and emails live in people.sql, outside the repo (Nov 2026).
   · admin: true for accounts that can manage the team, archive, and cases.
   · order: About-page order — editors, then operations, then
     journalists/writers, then production.
   When this list changes, bump SCHEMA_VERSION and add a migration step.
   ──────────────────────────────────────────────────────────────────── */
const ROSTER = [
  // Editors
  { name: 'Ammar Mufiid Johansyah',          login: 'ammar',                        role: 'Founder · Editor-in-Chief', grade: 'G9',  admin: true  },
  { name: 'Khalifah Agidra Filard',          login: 'khalifah',                     role: 'Format Editor',             grade: 'G11', admin: false },
  { name: 'Muhammad Ananda Syamsuddin',      login: null,                           role: 'Fact-Checking Editor',      grade: 'G7',  admin: false },
  // Operations
  { name: 'Fathan Assyauqi Hiliry',          login: 'fathan',                       role: 'Operations Lead',          grade: 'G8',  admin: true  },
  { name: 'Yahya Abdullah Mahmudi',          login: null,                           role: 'Coordinator',               grade: 'G8',  admin: false },
  { name: 'Aldebaran Gibran Altaf',          login: 'aldebaran',                    role: 'IT & Coding · Writer',      grade: 'G8',  admin: true  },
  { name: 'Muhammad Arza Zaydan Suralaga',   login: 'arza',                         role: 'IT & Coding · Writer',      grade: 'G10', admin: false },
  // Journalists and writers
  { name: 'Akio Hideaka Takijoeddin',        login: 'akio',                         role: 'Journalist',                grade: 'G9',  admin: false },
  { name: 'Fathan Rasyid',                   login: null,                           role: 'Journalist',                grade: 'G7',  admin: false },
  { name: 'Fathi Rizqi Ramadhan',            login: 'fathi',                        role: 'Writer',                    grade: 'G12', admin: false },
  { name: 'Muhammad Ziya Ibrahim',           login: null,                           role: 'Writer (Science)',          grade: 'G10', admin: false },
  { name: 'Mohamad Zahran',                  login: null,                           role: 'Writer',                    grade: 'G7',  admin: false },
  { name: 'Kafa Althaf Habibi',              login: null,                           role: 'Writer',                    grade: 'G7',  admin: false },
  { name: 'Tubagus Attariza Rayyan Athaya',  login: null,                           role: 'Writer',                    grade: 'G7',  admin: false },
  { name: 'Yunus Mahdi Abdullah',            login: null,                           role: 'Writer',                    grade: 'G7',  admin: false },
  // Production
  { name: 'Muhammad Shahza Kentzhad Sakrade', login: 'shahza',                       role: 'Photographer',             grade: 'G10', admin: false }
].map((p, order) => ({ ...p, order }));

/* Print credits, counted from bylines in Editions I to V (Oct 2026).
   articles: one per story (a story split over sections or pages counts
   once), shared bylines counted for each writer. Left out: quizzes, the
   unprinted Edition 5 Student Challenge, and the "About us" pages that
   only describe Fitrah Tribune (Ammar's call, Oct 2026).
   editions: credited in that edition or named in its team list.
   Photos aren't credited per photo in print, so admins add those. */
const PRINT_CREDITS = {
  'Ammar Mufiid Johansyah':         { articles: 37, editions: [1, 2, 3, 4, 5] },
  'Khalifah Agidra Filard':         { articles: 2,  editions: [2, 3, 4, 5] },
  'Muhammad Ananda Syamsuddin':     { articles: 0,  editions: [5] },
  'Fathan Assyauqi Hiliry':         { articles: 7,  editions: [2, 3, 4, 5] },
  'Yahya Abdullah Mahmudi':         { articles: 0,  editions: [5] },
  'Aldebaran Gibran Altaf':         { articles: 2,  editions: [2, 3, 4, 5] },
  'Muhammad Arza Zaydan Suralaga':  { articles: 2,  editions: [2, 3, 4, 5] },
  'Akio Hideaka Takijoeddin':       { articles: 4,  editions: [2, 3, 4, 5] },
  'Fathan Rasyid':                  { articles: 2,  editions: [5] },
  'Fathi Rizqi Ramadhan':           { articles: 5,  editions: [2, 3, 4, 5] },
  'Muhammad Ziya Ibrahim':          { articles: 2,  editions: [4, 5] },
  'Mohamad Zahran':                 { articles: 1,  editions: [5] },
  'Kafa Althaf Habibi':             { articles: 1,  editions: [5] },
  'Tubagus Attariza Rayyan Athaya': { articles: 2,  editions: [5] },
  'Muhammad Shahza Kentzhad Sakrade': { articles: 0, editions: [3, 4, 5] }
};
const withPrintCredits = (t) => {
  const c = PRINT_CREDITS[t.name];
  if (!c) return t;
  const stats = t.stats || {};
  if (c.articles && !Number.isFinite(stats.articles)) t.stats = { ...stats, articles: c.articles };
  if (!Array.isArray(t.editions) || !t.editions.length) t.editions = c.editions.slice();
  return t;
};

/* Every roster member gets a fixed id made from their name, so a profile
   link (/tribunee/ammar-mufiid-johansyah) opens the same page for anyone. */
const tribuneeSlug = (name) => 'tri-' + name.toLowerCase().normalize('NFKD')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/* Demo sign-in address for a roster member, e.g. demo.ammar@fiwa.sch.id.
   Made up on purpose: it only works in the demo (any password does). */
const demoEmail = (p) => p.login ? `demo.${p.login}@fiwa.sch.id` : null;

/* Tribunee and allowlist records built from ROSTER. */
const rosterTribunee = (p) => {
  const t = { id: tribuneeSlug(p.name), name: p.name, role: p.role, grade: p.grade, order: p.order };
  if (p.login) t.email = demoEmail(p);
  return withPrintCredits(t);
};
const rosterAllowlist = () => [
  ...ROSTER.filter(p => p.login).map(p => ({ email: demoEmail(p), admin: p.admin })),
  ...SUPERVISORS.map(p => ({ email: demoEmail(p), supervisor: true, title: p.title, name: p.name, ...(p.review ? { review: p.review } : {}) }))
];

/* The first change-log entries (What's new), Nov 2026. The same entries
   are in supabase/seed-content.sql. */
const CHANGELOG_SEED = [
 {
  "id": "chg-2026-12-14-desk-spacing",
  "date": "2026-12-14",
  "audience": "tribunees",
  "title": "Even spacing in the Writer's desk",
  "body": "Text pasted from Google Docs or Word now gets the same line and paragraph spacing as text you type, in the Writer's desk, forum posts and bios. Its own fonts, pt sizes and blank lines are dropped; your bold, italics, colours, sizes from the size box and indents stay. Empty lines between paragraphs are removed, since paragraphs already have a gap. Blank lines in Newsroom chat messages are kept to one."
 },
 {
  "id": "chg-2026-12-14-spacing",
  "date": "2026-12-14",
  "audience": "fiwa",
  "title": "Tidier spacing in stories",
  "body": "Stories, forum posts and bios now have the same even gaps between lines and paragraphs everywhere, including older ones that had text pasted in. Blank lines in feedback notes are kept to one."
 },
 {
  "id": "chg-2026-12-10-sectors",
  "date": "2026-12-10",
  "audience": "staff",
  "title": "Who can open the site after alpha",
  "body": "After alpha the site is for FIWA's ikhwan accounts. Akhwat accounts see that support for their sector is still being built, and any account not on either list sees that it isn't on the list yet. The lists are kept by the admins."
 },
 {
  "id": "chg-2026-11-19-typing",
  "date": "2026-11-19",
  "audience": "everyone",
  "title": "Edition VI’s Typing Test",
  "body": "The Student Challenge is back as a 30-second Typing Test: our third Student Challenge, and the first held on the website. Find it under More."
 },
 {
  "id": "chg-2026-11-19-reading",
  "date": "2026-11-19",
  "audience": "everyone",
  "title": "Easier reading on phones",
  "body": "The menu now fits in two rows on a phone, and paragraphs in stories, forum posts and bios are spaced the same way everywhere."
 },
 {
  "id": "chg-2026-11-19-chat",
  "date": "2026-11-19",
  "audience": "tribunees",
  "title": "The Newsroom tab and its chat",
  "body": "For Tribunees and supervisors, the Feedback & Corrections tab is now the Newsroom: the team chat, the editors’ inbox and the public record in one place. Your own “send a note” form is folded away at the bottom.\n\nThe Mudir, the CAE and our advisor can read everything in it, including removed messages. Messages can’t be edited; you can remove your own."
 },
 {
  "id": "chg-2026-11-19-bios",
  "date": "2026-11-19",
  "audience": "tribunees",
  "title": "Shorter bios on the About page",
  "body": "Each card on the About page shows only the first line of your bio. The full bio is on your profile."
 },
 {
  "id": "chg-2026-11-19-supervisors",
  "date": "2026-11-19",
  "audience": "staff",
  "title": "Supervisor accounts",
  "body": "The Mudir, the CAE and the advisor sign in under their own named roles. They read the forum, the editors’ inbox, the Newsroom chat and every entry in this log, and can remove chat messages. They can’t publish or change the site."
 },
 {
  "id": "chg-2026-11-19-log",
  "date": "2026-11-19",
  "audience": "staff",
  "title": "A change log, shown by rank",
  "body": "Admins add entries on this page and choose who sees each one: everyone, FIWA accounts, Tribunees, or supervisors and admins."
 },
 {
  "id": "chg-2026-11-19-notes",
  "date": "2026-11-19",
  "audience": "everyone",
  "title": "Notes to the editors show your name",
  "body": "The editors now always see who sent a note, so they know who to reply to. Your name is still never published: not your name, not your words, not the fact that you wrote in."
 },
 {
  "id": "chg-2026-11-19-tribunees-typing",
  "date": "2026-11-19",
  "audience": "fiwa",
  "title": "Tribunees in the Typing Test",
  "body": "Tribunees can take the Typing Test too, but they don’t count towards the final ranking. They’re shown in grey where their speed puts them, and the students’ places skip them."
 },
 {
  "id": "chg-2026-12-02-ed5-full",
  "date": "2026-12-02",
  "audience": "everyone",
  "title": "Three Edition 5 stories in full",
  "body": "The Houthis, Nobel Prize and Super El Niño stories from Edition 5 now have their whole text on the site, as printed. Before, they stopped partway with a note pointing to the paper."
 },
 {
  "id": "chg-2026-12-04-front-page-lead",
  "date": "2026-12-04",
  "audience": "tribunees",
  "title": "Choose the front page’s lead story",
  "body": "On the front page, “+ Feature Article” now gives each story its own Lead, Side and Off switch. You choose the lead story yourself and up to two side stories. Before, the lead was whichever ticked story came first in the list. The window stays one size, lists stories newest first, and has a search box."
 },
 {
  "id": "chg-2026-12-04-story-search",
  "date": "2026-12-04",
  "audience": "everyone",
  "title": "Search for a story when you send a note",
  "body": "When you send the editors a note, “Which story?” now opens a list you can search by title or writer, with the newest stories first."
 },
 {
  "id": "chg-2026-12-07-typing-check",
  "date": "2026-12-07",
  "audience": "fiwa",
  "title": "Fast Typing Test scores are checked",
  "body": "Scores over 150 wpm now go on the Typing Test leaderboard only after an admin has checked them. Until then you see your own fast score as waiting, and your best checked score stays on the board."
 },
 {
  "id": "chg-2026-12-07-typing-check-admins",
  "date": "2026-12-07",
  "audience": "staff",
  "title": "Checking fast Typing Test scores",
  "body": "Admins now see a “Waiting for a check” box above the Typing Test leaderboard. Approve a score over 150 wpm to put it on the board, or turn it down to keep the person’s earlier best. Scores over 150 saved before this are waiting too."
 },
 {
  "id": "chg-2026-12-07-limits",
  "date": "2026-12-07",
  "audience": "fiwa",
  "title": "Limits on notes and Typing Test results",
  "body": "Sending more than three notes to the editors within a minute pauses Feedback & Corrections for your account for a day. Typing Test results are now checked against the keys you actually pressed, so scores made by scripts are refused. The test always measures in words per minute (other speed units, like characters per minute, aren’t saved)."
 },
 {
  "id": "chg-2026-12-07-story-pictures",
  "date": "2026-12-07",
  "audience": "tribunees",
  "title": "Pictures and styles in stories",
  "body": "Pictures in stories, posts and bios now have to be uploaded to the site; pictures linked from other websites don’t show (they could track readers). Text styles still work, but a story can no longer place anything over the rest of the page."
 },
 {
  "id": "chg-2026-12-08-checks",
  "date": "2026-12-08",
  "audience": "tribunees",
  "title": "Three checks before a story goes live",
  "body": "Stories are now sent for checking instead of published straight away. The Editors, then the CAE, then the Advisor each approve your story or send it back with a note. Whoever has it can fix the text, and if it comes back to you, fix it and send it in again. Find everything under Checks in the top bar; the number shows stories waiting on you. Changes to a story that's already live go through the same checks, except quick fixes by an Editor."
 },
 {
  "id": "chg-2026-12-08-desk",
  "date": "2026-12-08",
  "audience": "tribunees",
  "title": "A smoother Writer's desk",
  "body": "Paste or drop pictures straight into a story, add videos (up to 50 MB), and drop a cover photo onto the cover area. The cover now keeps its own shape (As uploaded), or you can frame it 16:9, 4:3 or square and switch any time. The settings are grouped, and the top bar stays in view while you write."
 },
 {
  "id": "chg-2026-12-08-profile",
  "date": "2026-12-08",
  "audience": "tribunees",
  "title": "Editing your profile",
  "body": "Click your name in the top bar to open your profile, where Edit profile is always there for you (no need for Editing mode). If your bio couldn't be saved, you now see why. Bios are spaced like every other piece of writing on the site."
 },
 {
  "id": "chg-2026-12-08-video",
  "date": "2026-12-08",
  "audience": "everyone",
  "title": "Videos in stories",
  "body": "Stories can now include videos, and cover photos keep the shape they were taken in."
 },
 {
  "id": "chg-2026-12-08-private-media",
  "date": "2026-12-08",
  "audience": "fiwa",
  "title": "Photos and videos stay inside FIWA",
  "body": "Pictures and videos in stories now open only for FIWA accounts, like the stories themselves. Photos in stories the editors made public, and Tribunees' profile photos, still show to everyone."
 },
 {
  "id": "chg-2026-12-08-staff-checks",
  "date": "2026-12-08",
  "audience": "staff",
  "title": "Checking stories before they go live",
  "body": "Every story now needs the Editors', the CAE's and the Advisor's approval before it goes on the site. Open Checks in the top bar to read a story, fix its text, approve it, or send it back to the writer with a note. The Advisor's approval publishes it."
 },
 {
  "id": "chg-2026-12-07-forum-length",
  "date": "2026-12-07",
  "audience": "tribunees",
  "title": "Longer forum posts",
  "body": "Forum posts can now be up to 2,000 characters (it was 500), so announcements have room to explain things properly."
 },
 {
  "id": "chg-2026-12-07-staff-hours",
  "date": "2026-12-07",
  "audience": "staff",
  "title": "The testers’ list",
  "body": "During alpha, only Tribunees, supervisors, admins and the accounts on the testers’ list can open the website. Admins can lift a Feedback pause if it caught someone by mistake."
 }
];

/* The supervisors (Nov 2026): they read everything the team reads (the
   forum, the editors' inbox, the Newsroom chat, every change-log entry)
   and can remove chat messages, under their own named role. Demo logins
   only; their real accounts go in people.sql. */
const SUPERVISORS = [
  { name: 'Demo Mudir', title: 'Mudir', login: 'mudir' },
  { name: 'Demo CAE',       title: 'CAE',       login: 'cae',     review: 'cae' },
  { name: 'Demo Advisor',   title: 'Advisor',   login: 'advisor', review: 'advisor' },
];

// Default categories, each inside one section (decided by Ammar, Oct 2026).
const DEFAULT_NEWS_TABS = [
  { label: 'Construction', section: 'internal' },
  { label: 'Sports', section: 'internal' },
  { label: 'Science & Technology', section: 'external' },
  { label: 'World', section: 'external' },
  { label: 'Indonesia', section: 'external' },
  { label: 'Sports', section: 'external' },
];
// Used by the v6 migration: the categories that were External News then.
const EXTERNAL_NEWS_TABS = ['Indonesia', 'World'];

/* ─── PRINTED EDITIONS I–V ─────────────────────────────────────────────
   The web copies (PDF + front-page JPG, shrunk for the web) live in the
   private Supabase "editions" bucket, readable only by FIWA accounts
   (Nov 2026), so the demo shows no pages. Pages that were never printed are left out: a blank
   background page in I, and in III the draft Gaza page and a blank page.
   Decks are the cover lines printed on each front page. */
const EDITION_SEED = [
  { number: 1, date: Date.UTC(2026, 3, 8), pages: 5,
    title: 'Skybridge Finally Available for Public Use?',
    desc: 'Rain-avoiding routes? New tiles? An upcoming café? FIWA welcomes students back after the holiday.',
    contents: ['Front page', 'More construction progress', 'Internal FIWA News, part 1', 'Internal FIWA News, part 2', 'External News: Artemis II launch'] },
  { number: 2, date: Date.UTC(2026, 3, 27), pages: 6,
    title: 'FIWA Goes to Taman Safari for Excursion!',
    desc: 'The FIWA excursion, a global oil crisis, EDU EXPO, and more.',
    contents: ['Front page', 'FIWA goes to Taman Safari', 'Internal FIWA News: blackout & achievements', 'Internal FIWA News: weather', 'Internal FIWA News: construction plans', 'External News: oil crisis, football & motorsport'] },
  { number: 3, date: Date.UTC(2026, 4, 13), pages: 8,
    title: 'FIWA EDU EXPO 2026 Done & Completed!',
    desc: 'EDU EXPO is done, SOFWA SMP leadership news, and the plans for Gedung H.',
    contents: ['Front page', 'FIWA EDU EXPO, part 1', 'FIWA EDU EXPO, part 2', 'Internal FIWA News: Gedung H, basketball & achievements', 'Internal FIWA News: weather updates', 'Fitrah Tribune news', 'External News: meteor shower & football', 'External News: motorsport & a new virus'] },
  { number: 4, date: Date.UTC(2026, 8, 6), pages: 10,
    title: 'We’re Still Alive, and Finally Back!',
    desc: 'FIWA’s first ever OSN gold medal, Indonesia’s Independence Day, Graduation 26/27, and more.',
    contents: ['Front page', 'Merdeka Indonesia!', 'FIWA 2026/27 Graduation', 'Internal News: construction', 'Internal News: first OSN gold medal', 'Internal News: more achievements', 'Fitrah Tribune: what we do', 'External News: football & Industry 4.0', 'External News: Saudi education expo', 'Student Challenge'] },
  { number: 5, date: Date.UTC(2026, 9, 21), pages: 15,
    title: 'Missiles, Medals, Water Plants and Transformers?!',
    desc: 'Houthi strikes, Nobel Prizes, the water treatment plant moved and improved, a new electric transformer, and the search for the next SOFWA SMA leader.',
    contents: ['Front page', 'Internal News: Building H', 'Internal News: water treatment plant', 'Internal News: a new transformer', 'Internal News: weather', 'Internal News: new rooms & a lab', 'Student achievements: WICE & MUN', 'Fitrah Tribune: what we do', 'External News: Houthi attacks', 'External News: Nobel Prizes', 'External News: Nobel Prizes & a major weather event', 'External News: the Super El Niño', 'External News: ammonia & space', 'External News: motorsport', 'The Houthi story, continued'] }
].map(e => ({ ...e, pdf: `private:edition-${e.number}.pdf`, cover: `private:edition-${e.number}.jpg` }));

// Adds any of Editions I–V the browser doesn't have. An edition an admin
// already archived keeps its own words; it only gains the PDF and pages.
async function seedEditions() {
  const have = await Store.list('editions');
  for (const seed of EDITION_SEED) {
    const old = have.find(e => Number(e.number) === seed.number);
    if (!old) { await Store.save('editions', { ...seed, id: `ed-${seed.number}` }); continue; }
    await Store.save('editions', {
      ...old,
      pdf: old.pdf || seed.pdf,
      cover: old.cover || seed.cover,
      pages: old.pages || seed.pages,
      contents: Array.isArray(old.contents) && old.contents.length ? old.contents : seed.contents,
      desc: old.desc || seed.desc
    });
  }
}

async function migrateLegacyData() {
  const stored = localStorage.getItem('fitrah:schemaVersion');
  const current = stored ? parseInt(stored, 10) : 0;
  if (current >= SCHEMA_VERSION) return;

  // ─── v1 → v4 (May to Oct 2026) ─────────────────────────────────────────
  // Data this old is early demo scaffolding. The old steps matched people
  // by their school emails, which no longer live in this file (Nov 2026),
  // so the team and the allowlist are cleared and seedIfEmpty rebuilds
  // them from ROSTER. The old forum threads and comments go too (the forum
  // became a feed in v3).
  if (current < 4) {
    for (const coll of ['allowlist', 'tribunees', 'comments', 'threads']) {
      for (const x of await Store.list(coll)) await Store.remove(coll, x.id);
    }
  }

  // ─── v4 → v5 migration (fixed profile ids, Oct 2026) ───────────────────
  // Roster members used to get a random id per browser, so a shared profile
  // link opened nothing for anyone else. Move each roster member's record to
  // the fixed id from tribuneeSlug(), matched by email, else by roster name.
  // The record itself (bio, photo, edits) moves across unchanged.
  if (current < 5) {
    const people = await Store.list('tribunees');
    for (const p of ROSTER) {
      const id = tribuneeSlug(p.name);
      if (people.some(x => x.id === id)) continue;
      const t = people.find(x => x.name === p.name);
      if (!t) continue;
      await Store.remove('tribunees', t.id);
      t.id = id;
      await Store.save('tribunees', t);
    }
  }

  // ─── v5 → v6 migration (Internal / External News, Oct 2026) ───────────
  // Articles now sit in one of two sections and categories are optional.
  // Indonesia and World stories become External News, the rest Internal;
  // those two categories move into External News, the rest show in both.
  if (current < 6) {
    const tabs = await Store.list('newsTabs');
    for (const t of tabs) {
      if (t.section === undefined) {
        t.section = EXTERNAL_NEWS_TABS.includes(t.label) ? 'external' : '';
        await Store.save('newsTabs', t);
      }
    }
    for (const a of await Store.list('articles')) {
      if (a.section) continue;
      const label = tabs.find(t => t.id === a.tab)?.label;
      a.section = EXTERNAL_NEWS_TABS.includes(label) ? 'external' : 'internal';
      await Store.save('articles', a);
    }
  }

  // ─── v6 → v7 migration (two tiers only, Oct 2026) ─────────────────────
  // Sections → categories; sub-categories are gone. Every category now sits
  // in exactly one section: "Technology/Science" becomes "Science &
  // Technology", the old defaults and any "both" category go to External
  // News, and Construction and Sports are added under Internal News. An
  // article keeps its section; if its category now sits in the other
  // section, it moves to the category with the same name in its own
  // section, or loses its category if there is none.
  if (current < 7) {
    const tabs = await Store.list('newsTabs');
    for (const t of tabs) {
      if (t.label === 'Technology/Science') t.label = 'Science & Technology';
      if (t.section !== 'internal') t.section = 'external';
      t.subtabs = [];
      await Store.save('newsTabs', t);
    }
    for (const label of ['Construction', 'Sports']) {
      if (tabs.length && !tabs.some(t => t.label === label && t.section === 'internal')) {
        tabs.push(await Store.save('newsTabs', { label, section: 'internal', subtabs: [] }));
      }
    }
    for (const a of await Store.list('articles')) {
      const tab = tabs.find(t => t.id === a.tab);
      if (!a.subtab && (!a.tab || (tab && tab.section === a.section))) continue;
      a.subtab = '';
      if (a.tab && (!tab || tab.section !== a.section)) {
        a.tab = tabs.find(t => tab && t.label === tab.label && t.section === a.section)?.id || '';
      }
      await Store.save('articles', a);
    }
  }

  // ─── v7 → v8 migration (Sports under Internal News too, Oct 2026) ──────
  // Browsers that already ran v7 before Sports was added to Internal News.
  if (current < 8 && current >= 7) {
    const tabs = await Store.list('newsTabs');
    if (tabs.length && !tabs.some(t => t.label === 'Sports' && t.section === 'internal')) {
      await Store.save('newsTabs', { label: 'Sports', section: 'internal', subtabs: [] });
    }
  }

  // ─── v8 → v9 migration (feedback form with kinds, Oct 2026) ─────────
  // Older tickets predate the kind and name choices. They were sent under
  // the reader's own name, so it stays visible to the editors.
  if (current < 9) {
    for (const c of await Store.list('cases')) {
      if (c.kind) continue;
      c.kind = 'other';
      c.showName = true;
      c.status = c.status === 'resolved' ? 'checked'
        : (await Store.list('casemsgs', m => m.caseId === c.id && m.side === 'tribune')).length ? 'progress' : 'received';
      c.articleId = c.articleId || '';
      c.articleTitle = c.articleTitle || '';
      await Store.save('cases', c);
    }
  }

  // ─── v9 → v10 migration (roster, Oct 2026) ─────────────────────────────
  // Muhammad Baary Salman has left FIWA, so his card comes off the team.
  if (current < 10) {
    for (const t of await Store.list('tribunees')) {
      if (t.name === 'Muhammad Baary Salman') await Store.remove('tribunees', t.id);
    }
  }

  // ─── v10 → v11 migration (print credits, Oct 2026) ─────────────────────
  // Fill in each Tribunee's print credits, leaving any an admin already set.
  if (current < 11) {
    for (const t of await Store.list('tribunees')) {
      if (PRINT_CREDITS[t.name]) await Store.save('tribunees', withPrintCredits(t));
    }
  }

  // ─── v11 → v12 migration (Editions, Oct 2026) ──────────────────────────
  // The printed Editions I–V, readable on the site.
  if (current < 12) await seedEditions();

  // ─── v12 → v13 migration (no school emails in the code, Nov 2026) ──────
  // The demo used to sign people in with their real @fiwa.sch.id
  // addresses. It now uses made-up demo addresses (demoEmail below), so
  // the demo allowlist is rebuilt and each roster card gets its demo
  // address. Bios, photos and edits are kept.
  if (current < 13) {
    for (const a of await Store.list('allowlist')) await Store.remove('allowlist', a.id);
    for (const a of rosterAllowlist()) await Store.save('allowlist', a);
    for (const t of await Store.list('tribunees')) {
      const p = ROSTER.find(r => r.name === t.name);
      if (!p) continue;   // added by an admin in this browser: left as is
      if (p.login) t.email = demoEmail(p); else delete t.email;
      await Store.save('tribunees', t);
    }
  }

  // ─── v13 → v14 migration (FIWA-only, Nov 2026) ─────────────────────────
  // Internal News is always FIWA-only, and the edition files moved out of
  // the public site into the private "editions" bucket.
  if (current < 14) {
    for (const a of await Store.list('articles')) {
      if (a.section !== 'external' && a.visibility !== 'fiwa') { a.visibility = 'fiwa'; await Store.save('articles', a); }
    }
    for (const e of await Store.list('editions')) {
      let dirty = false;
      for (const k of ['pdf', 'cover']) {
        const m = typeof e[k] === 'string' && e[k].match(/^\/editions\/(edition-\d+\.(?:pdf|jpg))$/);
        if (m) { e[k] = 'private:' + m[1]; dirty = true; }
      }
      if (dirty) await Store.save('editions', e);
    }
  }

  // ─── v14 → v15 migration (supervisors, Nov 2026) ──────────────────────
  // The demo supervisors join the allowlist.
  if (current < 15) {
    const have = new Set((await Store.list('allowlist')).map(a => (a.email || '').toLowerCase()));
    for (const a of rosterAllowlist()) if (a.supervisor && !have.has(a.email)) await Store.save('allowlist', a);
    const logged = new Set((await Store.list('changes')).map(c => c.id));
    for (const c of CHANGELOG_SEED) if (!logged.has(c.id)) await Store.save('changes', { ...c });
  }

  // ─── v15 → v17 (Nov–Dec 2026): change-log entries added since v15 ──────
  if (current < 17) {
    const logged = new Set((await Store.list('changes')).map(c => c.id));
    for (const c of CHANGELOG_SEED) if (!logged.has(c.id)) await Store.save('changes', { ...c });
    // v17 (Dec 2026): three Edition 5 stories now have their full text.
    const full = window.FITR_DEMO_PLACEHOLDERS || [];
    for (const a of await Store.list('articles')) {
      const f = full.find(x => x.id === a.id);
      if (f && /\[Placeholder:/.test(a.body || '')) { a.body = f.body; await Store.save('articles', a); }
    }
    // The Principal's account is now the Mudir's (Ammar, 3 Dec 2026).
    for (const a of await Store.list('allowlist')) {
      if ((a.email || '').toLowerCase() === 'demo.principal@fiwa.sch.id') await Store.remove('allowlist', a.id);
    }
    const have = new Set((await Store.list('allowlist')).map(a => (a.email || '').toLowerCase()));
    for (const a of rosterAllowlist()) if (a.supervisor && !have.has(a.email)) await Store.save('allowlist', a);
    for (const c of await Store.list('changes')) {
      const seed = CHANGELOG_SEED.find(x => x.id === c.id);
      if (seed && /Principal/.test(c.body || '')) { c.body = seed.body; await Store.save('changes', c); }
    }
  }

  // ─── v17 → v21 (Dec 2026) ─────────────────────────────────────────────
  if (current < 22) {
    // v18–22 (Dec 2026): change-log entries for choosing the lead story,
    // the searchable story picker and checking fast typing scores.
    const logged = new Set((await Store.list('changes')).map(c => c.id));
    for (const c of CHANGELOG_SEED) if (!logged.has(c.id)) await Store.save('changes', { ...c });
  }

  // ─── v23 (Dec 2026): the three checks ───────────────────────────────
  if (current < 23) {
    // The demo CAE and Advisor get their checks; new change-log entries.
    for (const a of await Store.list('allowlist')) {
      const sup = SUPERVISORS.find(p => p.review && demoEmail(p) === (a.email || '').toLowerCase());
      if (sup && a.review !== sup.review) { a.review = sup.review; await Store.save('allowlist', a); }
    }
    const logged = new Set((await Store.list('changes')).map(c => c.id));
    for (const c of CHANGELOG_SEED) if (!logged.has(c.id)) await Store.save('changes', { ...c });
  }

  // ─── v24 (Dec 2026): ikhwan/akhwat screens; new change-log entry ─────
  if (current < 24) {
    const logged = new Set((await Store.list('changes')).map(c => c.id));
    for (const c of CHANGELOG_SEED) if (!logged.has(c.id)) await Store.save('changes', { ...c });
  }

  localStorage.setItem('fitrah:schemaVersion', String(SCHEMA_VERSION));
}

/* =====================================================================
   SEED — only the absolute minimum the system needs to function:
   · An allowlist of tribunee emails so editing mode is unlockable
     (with admin: true marking which accounts can manage the team and archive)
   · The named tribunees as cards (name + email + role + grade only)
   ===================================================================== */

async function seedIfEmpty() {
  // Allowlist — at least one tribunee email so the editor role is reachable
  const allowlist = await Store.list('allowlist');
  if (allowlist.length === 0) {
    /* Built from ROSTER (top of this section): everyone with a demo login.
       An email here, paired with a FIWA-tier sign-in, unlocks editing mode.
       admin: true accounts can also add/remove tribunees, edit other
       tribunees' profiles, manage archive editions, and act on cases.
       All emails are stored lowercase. Sign-in is case-insensitive. */
    const seedAllow = rosterAllowlist();
    for (const a of seedAllow) await Store.save('allowlist', a);
  }

  // Tribunees — names + roles + grades only, no bios (they fill those in)
  const tribunees = await Store.list('tribunees');
  if (tribunees.length === 0) {
    const seedT = ROSTER.map(rosterTribunee);
    for (const t of seedT) await Store.save('tribunees', t);
  }

  await seedDemoArticles();
  await seedDemoPlaceholders();
}

/* The Edition 5 articles (src/lib/demo-articles.js, loaded by backend.js
   only in a build without Supabase), for the in-browser
   demo. Seeded once, and only into a browser with no articles of its own.
   On Supabase the same stories come from seed-content.sql. */
async function seedDemoArticles() {
  const demo = window.FITR_DEMO_ARTICLES;
  if (!Array.isArray(demo) || localStorage.getItem('fitrah:demoSeeded')) return;
  localStorage.setItem('fitrah:demoSeeded', '1');
  if ((await Store.list('articles')).length > 0) return;

  const tabs = await Store.list('newsTabs');
  const published = Date.UTC(2026, 9, 21, 1, 0);   // 21 Oct 2026, 08:00 WIB
  for (const [i, d] of demo.entries()) {
    const { featured, tabLabel, ...article } = d;
    await Store.save('articles', {
      ...article,
      tab: tabs.find(t => t.label === tabLabel && t.section === article.section)?.id || '',
      subtab: '',
      visibility: article.section === 'external' ? 'public' : 'fiwa',
      lang: 'en',
      coverAspect: 16 / 9,
      coverFit: 'crop',
      createdAt: published - i * 60000,
    });
    if (featured !== undefined) {
      await Store.save('featured', { articleId: article.id, order: featured });
    }
  }
}

// Second demo step (Oct 2026): the rest of Edition 5, so every category has
// an article. It also files all the demo stories under the current
// categories (they changed in v7). Runs once per browser per version
// (fitrah:demoPlaceholders), even if the browser already has articles.
async function seedDemoPlaceholders() {
  const items = window.FITR_DEMO_PLACEHOLDERS;
  const first = window.FITR_DEMO_ARTICLES;
  if (!Array.isArray(items) || localStorage.getItem('fitrah:demoPlaceholders') === '2') return;
  localStorage.setItem('fitrah:demoPlaceholders', '2');

  const tabs = await Store.list('newsTabs');
  const tabFor = (label, section) => tabs.find(t => t.label === label && t.section === section)?.id || '';
  const existing = await Store.list('articles');
  for (const { id, tabLabel } of Array.isArray(first) ? first : []) {
    const a = existing.find(x => x.id === id);
    if (a) { a.tab = tabFor(tabLabel, a.section); a.subtab = ''; await Store.save('articles', a); }
  }
  const published = Date.UTC(2026, 9, 21, 1, 0);   // 21 Oct 2026, 08:00 WIB
  for (const [i, { tabLabel, ...article }] of items.entries()) {
    const old = existing.find(x => x.id === article.id);
    if (old) { old.tab = tabFor(tabLabel, old.section); old.subtab = ''; await Store.save('articles', old); continue; }
    await Store.save('articles', {
      coverAspect: 16 / 9,
      coverFit: 'crop',
      ...article,
      edition: 5,
      tab: tabFor(tabLabel, article.section),
      subtab: '',
      visibility: article.section === 'external' ? 'public' : 'fiwa',
      lang: 'en',
      createdAt: published - (10 + i) * 60000,
    });
  }
}

/* =====================================================================
   BOOTSTRAP
   ===================================================================== */

/* =====================================================================
   BOOT
   ─────────────────────────────────────────────────────────────────────
   FITR.ready       data is migrated, seeded, and the user is known.
   FITR.mountChrome fills the nav and user area; Layout.jsx calls it once
                    the header exists in the DOM.
   ===================================================================== */

const ready = (async () => {
  // The demo builds its data in this browser. The real database is set up
  // once from supabase/ and never seeded by visitors.
  if (!(await Store.isRemote())) {
    await migrateLegacyData();
    await seedIfEmpty();
  }
  await Auth.refresh();

  // React unmounts pages it isn't showing. Any render() for a page that is
  // not on screen (e.g. the forum refreshing the home preview) is a no-op,
  // and a render interrupted by navigating away is dropped quietly.
  Object.keys(Pages).forEach(key => {
    const original = Pages[key].render;
    if (typeof original !== 'function') return;
    Pages[key].render = async function (...args) {
      if (!document.getElementById('page-' + key)) return;
      setTitle(PAGE_TITLES[key]);
      try { return await original.apply(this, args); }
      catch (e) { if (document.getElementById('page-' + key)) throw e; }
    };
  });
})();

let chromeMounted = false;
async function mountChrome() {
  await ready;
  // Editing mode survives a page reload (per browser tab).
  try {
    if (sessionStorage.getItem('fitrah:editing') === '1' && await Auth.isTribunee()) {
      Editor.active = true;
      document.body.classList.add('editing');
      $('#edit-banner').style.display = 'flex';
      // The page may have drawn itself before this check finished.
      Pages[Router.current]?.render?.(Router.params);
    }
  } catch (e) {}
  await renderTabs();
  await renderUserArea();
  if (!chromeMounted) {
    chromeMounted = true;
    document.addEventListener('keydown', e => { if (e.key === 'Escape') Modal.close(); });
  }
}

/* The only door between the engine and React. */
window.FITR = {
  ready, mountChrome, renderTabs, renderUserArea, setTitle,
  Router, Pages, Auth, Store, Editor, Modal, SignIn, toast, Weather, WeatherIcons, OPEN_HOURS
};

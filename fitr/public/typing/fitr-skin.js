/* Fitrah Tribune additions to Monkeytype (loaded by monkeytype.html).
 *
 * 1. Before Monkeytype starts: fix the test to 30 seconds of plain
 *    English, the only test the Student Challenge counts, and set the
 *    Tribune's colours. Everything else
 *    the reader set (caret, sounds, tape mode, …) is kept.
 * 2. When a test ends: tell the Tribune page around this frame the result.
 * 3. Monkeytype's leaderboard (crown) button opens the Tribune's FIWA
 *    leaderboard on the page around this frame, not Monkeytype's own
 *    (which is empty offline).
 * 5. Count the keys behind each result (Dec 2026, after fake scores):
 *    how many, whether they came from a real keyboard, and how even the
 *    gaps between them were. The database checks these before it keeps
 *    a score (fitr_typing_keys_ok in supabase/schema.sql).
 * 4. Hide the "Account settings have moved" box on the settings page
 *    (there are no Monkeytype accounts here). It has no name of its own
 *    to hide it by in CSS, so it is found by its words.
 */
(function () {
  try {
    var cfg = JSON.parse(localStorage.getItem('config') || '{}');
    Object.assign(cfg, {
      mode: 'time', time: 30, language: 'english', punctuation: false, numbers: false,
      funbox: [], lazyMode: false, britishEnglish: false,
      // Speed in words per minute: other units (cpm, wps…) would be read
      // as wpm by the leaderboard (Dec 2026: 50 wpm showed as 250 cpm).
      typingSpeedUnit: 'wpm',
      // The Tribune's colours, as Monkeytype's own custom theme so the
      // result chart and everything else it draws match the site:
      // paper, gold, navy caret, muted ink, deep paper, ink, errors.
      customTheme: true, randomTheme: 'off', autoSwitchTheme: false,
      customThemeColors: ['#f5ecdb', '#c08e3a', '#1c3658', '#877f6e', '#ebdfc4',
        '#1a1814', '#b2422e', '#8a3323', '#b2422e', '#8a3323'],
      customBackground: '', colorfulMode: false, flipTestColors: false
    });
    localStorage.setItem('config', JSON.stringify(cfg));
  } catch (e) { /* storage blocked: Monkeytype uses its defaults, which are the same test */ }
})();

(function () {
  var sent = null;
  // Keys pressed lately: [time, from a real keyboard?]. Only typing keys.
  var keys = [];
  document.addEventListener('keydown', function (e) {
    if (!(e.key && (e.key.length === 1 || e.key === 'Backspace'))) return;
    keys.push([performance.now(), e.isTrusted === true]);
    if (keys.length > 3000) keys.splice(0, 1000);
  }, true);
  function keyStats() {
    var end = performance.now(), from = end - 34000, k = [];
    for (var i = 0; i < keys.length; i++) if (keys[i][0] >= from) k.push(keys[i]);
    var bad = 0, gaps = [], fast = 0;
    for (var j = 0; j < k.length; j++) {
      if (!k[j][1]) bad++;
      if (j > 0) {
        var g = k[j][0] - k[j - 1][0];
        if (g < 15) fast++;
        if (g < 1500) gaps.push(g);
      }
    }
    var mean = 0, sd = 0;
    for (var a = 0; a < gaps.length; a++) mean += gaps[a];
    mean = gaps.length ? mean / gaps.length : 0;
    for (var b = 0; b < gaps.length; b++) sd += (gaps[b] - mean) * (gaps[b] - mean);
    sd = gaps.length ? Math.sqrt(sd / gaps.length) : 0;
    return { n: k.length, bad: bad, fast: fast, span: k.length > 1 ? Math.round(k[k.length - 1][0] - k[0][0]) : 0,
      cv: mean ? Math.round((sd / mean) * 1000) / 1000 : 0 };
  }
  function shown(sel) { var el = document.querySelector(sel); return el ? (el.textContent || '').trim() : ''; }
  function label(sel) { var el = document.querySelector(sel); return el ? (el.getAttribute('aria-label') || '').trim() : ''; }
  function check() {
    var box = document.getElementById('result');
    if (!box || box.classList.contains('hidden')) { sent = null; return; }
    var wpm = shown('#result .stats .wpm .bottom'), acc = shown('#result .stats .acc .bottom');
    var raw = shown('#result .morestats .raw .bottom'), type = shown('#result .morestats .testType .bottom');
    var unit = shown('#result .stats .wpm .top .text').toLowerCase();
    if (!wpm || wpm === '-' || !acc || acc === '-') return;
    var key = [wpm, acc, raw, type, unit].join('|');
    if (key === sent) return;
    sent = key;
    window.parent.postMessage({ type: 'fitr-typing-result', wpm: wpm, acc: acc, raw: raw, testType: type, unit: unit,
      exactWpm: label('#result .stats .wpm .bottom') || wpm, ks: keyStats() }, location.origin);
    keys = [];
  }
  function tidy() {
    var page = document.querySelector('.pageSettings.active');
    if (!page) return;
    var all = page.querySelectorAll('div:not(.fitr-hide)');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.parentElement && el.parentElement.matches('.grid.gap-8') &&
          /^\s*Account settings have moved/.test(el.textContent || '')) el.classList.add('fitr-hide');
    }
  }
  function openBoard() { window.parent.postMessage({ type: 'fitr-open-leaderboard' }, location.origin); }
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest && e.target.closest('[data-nav-item="leaderboards"], a[href$="/leaderboards"]');
    if (!t) return;
    e.preventDefault(); e.stopImmediatePropagation(); openBoard();
  }, true);
  // Reached another way (the command line, a key): go back to the test.
  function offBoard() {
    if (/leaderboards/.test(location.pathname + location.hash)) { history.back(); openBoard(); }
  }
  window.addEventListener('hashchange', offBoard);
  window.addEventListener('popstate', offBoard);
  function start() {
    new MutationObserver(function () { setTimeout(check, 300); tidy(); })
      .observe(document.documentElement, { subtree: true, attributes: true, attributeFilter: ['class'], childList: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

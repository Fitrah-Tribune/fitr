// Cloudflare Pages Function: /m/<bucket>/<file>
// Pictures and videos in stories, posts and profiles (Dec 2026). Their
// buckets are private, so a link alone no longer opens them: this asks
// Supabase for the file as the person viewing it (their sign-in, kept in
// the fitr_at cookie, or no one for guests), and the database decides
// (fitr_media_readable in supabase/schema.sql): FIWA accounts see
// everything; anyone the site is open to sees pictures used in public
// stories and Tribunee photos on the About page.
const BUCKETS = new Set(['media', 'video']);

export async function onRequestGet({ request, params, env }) {
  let base;
  try { base = new URL(env.VITE_SUPABASE_URL || env.SUPABASE_URL).origin; } catch { return new Response('Not set up', { status: 503 }); }
  const key = env.VITE_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY;
  const parts = [].concat(params.path || []);
  const [bucket, ...rest] = parts;
  const file = rest.join('/');
  if (!BUCKETS.has(bucket) || !/^[A-Za-z0-9][A-Za-z0-9/._-]{0,200}$/.test(file) || file.includes('..')) {
    return new Response('Not found', { status: 404 });
  }
  const token = (request.headers.get('cookie') || '').match(/(?:^|;\s*)fitr_at=([A-Za-z0-9._-]+)/)?.[1];
  const headers = { apikey: key, authorization: `Bearer ${token || key}` };
  const range = request.headers.get('range');
  if (range) headers.range = range;
  const res = await fetch(`${base}/storage/v1/object/authenticated/${bucket}/${file}`, { headers });
  if (!res.ok && res.status !== 206) {
    // A signed-in person's sign-in may have run out: let the page retry.
    return new Response('Not available', { status: res.status === 400 || res.status === 403 ? 404 : res.status, headers: { 'cache-control': 'no-store' } });
  }
  const out = new Headers();
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const v = res.headers.get(h); if (v) out.set(h, v);
  }
  // Files fetched with someone's sign-in may be FIWA-only: don't keep them,
  // so the next person on a shared Chromebook can't see them after sign-out.
  // Guest-readable files may stay in the viewer's own browser for an hour.
  out.set('cache-control', token ? 'private, no-store' : 'private, max-age=3600');
  out.set('x-content-type-options', 'nosniff');
  out.set('content-security-policy', "default-src 'none'; sandbox");
  return new Response(res.body, { status: res.status, headers: out });
}

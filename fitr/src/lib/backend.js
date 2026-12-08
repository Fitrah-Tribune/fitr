import { createClient } from '@supabase/supabase-js'

// Set these in Cloudflare Pages (Settings → Environment variables) and in
// fitr/.env.local for local work. Both are safe to be public: the database
// rules in supabase/schema.sql decide what anyone can do. Without them the
// site runs as the in-browser demo.
// Only the project address counts (https://<id>.supabase.co); a pasted
// callback or dashboard link would otherwise break every request.
const url = (() => {
  try { return new URL(import.meta.env.VITE_SUPABASE_URL).origin } catch { return '' }
})()
const key = import.meta.env.VITE_SUPABASE_ANON_KEY

const client = url && key
  ? createClient(url, key, { auth: { flowType: 'pkce', persistSession: true, detectSessionInUrl: true } })
  : null

// Pictures and videos come through /m/… (functions/m), which asks Supabase
// for them as the signed-in person. An <img> can't send a sign-in header,
// so the current one is kept in a cookie for that path only (Dec 2026).
if (client) {
  const keep = (session) => {
    const secure = location.protocol === 'https:' ? '; Secure' : ''
    document.cookie = session?.access_token
      ? `fitr_at=${session.access_token}; Path=/m; Max-Age=3600; SameSite=Lax${secure}`
      : `fitr_at=; Path=/m; Max-Age=0; SameSite=Lax${secure}`
  }
  client.auth.getSession().then(({ data }) => keep(data.session))
  client.auth.onAuthStateChange((_e, session) => keep(session))
}

console.info(client ? '[FITR] Using Supabase' : '[FITR] Demo mode: no Supabase keys in this build')
// The Edition 5 stories for the in-browser demo. Only a build without
// Supabase includes them: the site's own copies are in the database, where
// the rules keep Internal News for FIWA accounts and the gate applies
// (security review, Dec 2026: a public file let anyone read them).
if (!import.meta.env.VITE_SUPABASE_URL || !import.meta.env.VITE_SUPABASE_ANON_KEY) {
  import('./demo-articles.js').finally(() => window.__fitrBackend?.(client))
} else {
  window.__fitrBackend?.(client)
}

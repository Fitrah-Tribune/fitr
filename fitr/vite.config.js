import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import process from 'node:process'
import fs from 'node:fs'
import path from 'node:path'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // Say in the build log whether this build talks to Supabase, so a missing
  // Cloudflare variable shows up there instead of as a silent demo site.
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const has = (k) => (env[k] ? 'set' : 'MISSING')
  console.log(`[fitr] Supabase: VITE_SUPABASE_URL ${has('VITE_SUPABASE_URL')}, VITE_SUPABASE_ANON_KEY ${has('VITE_SUPABASE_ANON_KEY')}`)
  // public/_headers allows any *.supabase.co project; narrow the built copy
  // to this site's own project, so the policy can't send data to another one.
  let origin = ''
  try { origin = new URL(env.VITE_SUPABASE_URL).origin } catch { /* demo build */ }
  let outDir = path.resolve(process.cwd(), 'dist')
  const exactSupabase = {
    name: 'fitr-exact-supabase-csp',
    apply: 'build',
    configResolved(c) { outDir = path.resolve(c.root, c.build.outDir) },
    closeBundle() {
      if (!origin) return
      const file = path.join(outDir, '_headers')
      if (!fs.existsSync(file)) { console.warn(`[fitr] WARNING: ${file} missing, CSP not narrowed`); return }
      const host = new URL(origin).host
      const text = fs.readFileSync(file, 'utf8')
        .replaceAll('wss://*.supabase.co', `wss://${host}`)
        .replaceAll('https://*.supabase.co', origin)
      fs.writeFileSync(file, text)
      console.log(`[fitr] CSP narrowed to ${host}`)
    },
  }
  return { plugins: [react(), exactSupabase] }
})

/**
 * The Student Challenge leaderboard's storage. The page itself is
 * src/pages/TypingTest.jsx; the test is Monkeytype (public/typing/).
 *
 * Scores live in the `typing` collection, one record per person holding
 * their best result. On Supabase the rules are enforced in
 * supabase/schema.sql (FIWA accounts only, best score kept, impossible
 * scores refused); the checks here are for the demo and for the buttons.
 */

export const TEST_SECONDS = 30
export const MAX_WPM = 250          // anything faster is refused
export const CHECK_WPM = 150        // anything faster waits for an admin's check
export const PAGE_SIZE = 50         // leaderboard rows shown at first, and per "Show more"
export const PREVIEW_SIZE = 5       // the More page's "Leading so far"

/* Which Monkeytype results count: 30 seconds of plain English (its default). */
export const counts = (testType) => String(testType || '').replace(/\s+/g, '') === `time${TEST_SECONDS}english`

/* ── Leaderboard ── */

const F = () => window.FITR

/* Sorted fastest first. Tribunees take part but don't count towards the
   final ranking (Ammar, Nov 2026): they keep their place by speed, shown
   in grey, with no number, and the students' places skip them. On
   Supabase the database marks each Tribunee's score (from the allowlist);
   in the demo it is worked out here. */
export function rankScores(list) {
  const sorted = list
    .filter(r => isNum(r.wpm))
    .sort((a, b) => (b.wpm - a.wpm) || (b.acc - a.acc) || ((a.updatedAt || 0) - (b.updatedAt || 0)))
  let place = 0
  return sorted.map(r => ({ ...r, place: r.tribunee ? null : ++place }))
}

/* The first `n` students, with any Tribunees who sit between them. */
export function topScores(list, n) {
  const out = []
  for (const r of list) {
    if (r.place && r.place > n) break
    out.push(r)
  }
  return out
}

/* Fast scores wait for an admin's check (Ammar, Dec 2026, after fake
   250s on the alpha board: the browser reports the score, so it can be
   faked). A record keeps the person's checked best (wpm/acc/raw) and, in
   `pending`, a score over CHECK_WPM waiting for an admin. Only its owner
   and the admins see `pending`. On Supabase this is done in schema.sql
   (fitr_typing_best / fitr_typing_pending); these do the same for the demo. */
const isNum = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v))
function bestOf(r) {
  if (!isNum(r.wpm)) return null
  if (Number(r.wpm) > CHECK_WPM && !r.verified) return null
  return { wpm: Number(r.wpm), acc: r.acc, raw: r.raw, ...(r.verified ? { verified: true } : {}) }
}
function pendingOf(r) {
  const best = bestOf(r)
  if (r.pending && Number(r.pending.wpm) > (best ? best.wpm : -1)) return r.pending
  if (isNum(r.wpm) && !best) return { wpm: Number(r.wpm), acc: r.acc, raw: r.raw }
  return null
}
function viewOf(r, canSeePending) {
  const best = bestOf(r), pending = pendingOf(r)
  const out = { ...r }
  delete out.wpm; delete out.acc; delete out.raw; delete out.verified; delete out.pending
  Object.assign(out, best || {})
  if (pending && canSeePending) out.pending = pending
  return (best || out.pending) ? out : null
}

export async function listScores() {
  const { Auth, Store } = F()
  if (!Auth.isFiwa()) return []
  let list = await Store.list('typing')
  if (!Store.remote) {
    const team = new Set((await Store.list('allowlist'))
      .filter(a => !a.supervisor).map(a => (a.email || '').toLowerCase()))
    const me = (Auth.current().email || '').toLowerCase()
    const admin = await Auth.isAdmin()
    list = list
      .map(r => viewOf(r, admin || (r.email || '').toLowerCase() === me))
      .filter(Boolean)
      .map(r => ({ ...r, tribunee: team.has((r.email || '').toLowerCase()) }))
  }
  // People with only a waiting score sit after the board, unranked.
  return [...rankScores(list), ...list.filter(r => !isNum(r.wpm))]
}

/* The board itself: only checked scores. */
export const onBoard = (list) => list.filter(r => isNum(r.wpm))
/* Scores waiting for a check (admins see everyone's, others only their own). */
export const waiting = (list) => list.filter(r => r.pending)

/* The signed-in person's own record, if any. On Supabase only your own
   record carries your email; in the demo every record does. */
export function findMine(list) {
  const me = (F().Auth.current().email || '').toLowerCase()
  return me ? list.find(r => (r.email || '').toLowerCase() === me) || null : null
}

/* Saves a result if it beats the person's best (or, over CHECK_WPM, their
   score waiting for a check). Returns the record kept. */
export async function submitScore(result, current) {
  const { Auth, Store } = F()
  if (!Auth.isFiwa()) throw new Error('The Student Challenge is for FIWA accounts')
  if (!(result.wpm >= 0 && result.wpm <= MAX_WPM)) throw new Error('That score could not be saved')
  const best = current && isNum(current.wpm) ? Number(current.wpm) : -1
  const pend = current?.pending ? Number(current.pending.wpm) : -1
  const fast = result.wpm > CHECK_WPM
  if (fast ? Math.max(best, pend) >= result.wpm : best >= result.wpm) return current
  const me = Auth.current()
  const score = { wpm: result.wpm, acc: result.acc, raw: result.raw }
  if (Store.remote) return await Store.save('typing', { ...score, ks: result.ks })
  // The demo keeps the same shape the database does.
  const item = {
    id: current?.id || 'typ-' + me.email.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
    email: me.email.toLowerCase(),
    name: me.name,
    seconds: TEST_SECONDS,
    ...(best >= 0 ? { wpm: best, acc: current.acc, raw: current.raw, ...(current.verified ? { verified: true } : {}) } : {}),
    ...(pend >= 0 ? { pending: current.pending } : {}),
    ...(fast ? { pending: { ...score, at: Date.now() } } : score)
  }
  if (!fast && item.pending && Number(item.pending.wpm) <= result.wpm) delete item.pending
  await Store.save('typing', item)
  return viewOf(item, true)
}

/* An admin approves or turns down a score waiting for a check. */
export async function reviewScore(r, approve) {
  const { Auth, Store } = F()
  if (!(await Auth.isAdmin())) throw new Error('Only admins can check scores')
  if (Store.remote) return await Store.save('typing', { id: r.id, review: approve ? 'approve' : 'reject' })
  const rec = await Store.get('typing', r.id)
  if (!rec) throw new Error('That score is no longer there')
  const pending = pendingOf(rec)
  if (!pending) throw new Error('There is no score to check')
  let best = bestOf(rec)
  if (approve && (!best || pending.wpm > best.wpm)) best = { wpm: pending.wpm, acc: pending.acc, raw: pending.raw, verified: true }
  const next = { ...rec }
  delete next.wpm; delete next.acc; delete next.raw; delete next.verified; delete next.pending
  await Store.save('typing', { ...next, ...(best || {}) })
}

export async function removeScore(id) {
  const { Auth, Store } = F()
  if (!(await Auth.isAdmin())) throw new Error('Only admins can remove scores')
  await Store.remove('typing', id)
}

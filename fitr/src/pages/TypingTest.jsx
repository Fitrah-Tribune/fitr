import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import useReactPage from '../lib/useReactPage'
import { TEST_SECONDS, PAGE_SIZE, CHECK_WPM, counts, listScores, findMine, submitScore, removeScore, reviewScore, onBoard, waiting } from '../lib/typing'

// Route: /more/typing (the test) and /more/typing?view=leaderboard
// The Student Challenge: Monkeytype in a frame, and the FIWA leaderboard,
// which opens from Monkeytype's own leaderboard (crown) button. Only FIWA
// accounts can take it or see the board (also enforced in
// supabase/schema.sql).
export default function TypingTest() {
  const { ready, version } = useReactPage('more', 'Typing Test')
  const F = window.FITR
  const fiwa = ready && F.Auth.isFiwa()

  const [board, setBoard] = useState({ loading: true, list: [] })
  const [admin, setAdmin] = useState(false)
  const [save, setSave] = useState(null)       // what happened to the last result
  const [params, setParams] = useSearchParams()
  const showBoard = params.get('view') === 'leaderboard'
  const openBoard = useCallback(() => setParams({ view: 'leaderboard' }), [setParams])
  const closeBoard = () => setParams({})

  const loadBoard = useCallback(async () => {
    try {
      const list = await listScores()
      setBoard({ loading: false, list })
      return list
    } catch (e) {
      setBoard({ loading: false, list: [], error: e.message })
      return []
    }
  }, [])

  useEffect(() => {
    if (!ready) return
    let live = true
    listScores()
      .then(list => { if (live) setBoard({ loading: false, list }) })
      .catch(e => { if (live) setBoard({ loading: false, list: [], error: e.message }) })
    window.FITR.Auth.isAdmin().then(a => { if (live) setAdmin(a) })
    return () => { live = false }
  }, [ready, version])

  const onResult = useCallback(async (result) => {
    if (result.unit && result.unit !== 'wpm') { setSave({ state: 'unit', unit: result.unit }); return }
    if (!counts(result.testType)) { setSave({ state: 'skipped', testType: result.testType }); return }
    setSave({ state: 'saving' })
    try {
      const before = findMine(await listScores())
      const kept = await submitScore(result, before)
      const list = await loadBoard()
      const row = list.find(r => r.id === kept?.id)
      if (result.wpm > CHECK_WPM) {
        // Fast scores wait for an admin's check before they go on the board.
        setSave({ state: 'waiting', wpm: result.wpm, kept: row || kept, fresh: Number(row?.pending?.wpm) === result.wpm })
        return
      }
      const had = Number.isFinite(Number(before?.wpm)) && before?.wpm !== null && before?.wpm !== undefined
      const best = !had || result.wpm > Number(before.wpm)
      setSave({ state: 'done', best, kept: row || kept, rank: row?.place, tribunee: !!row?.tribunee, wpm: result.wpm })
    } catch (e) {
      setSave({ state: 'error', message: e.message })
    }
  }, [loadBoard])

  return (
    <section className="page active" id="page-more">
      <Link to="/more" className="typing-back">← More</Link>
      <div className="section-head">
        <h2>Typing Test</h2>
        <span className="sub">— Now i wonder who suggested and made this.....</span>
      </div>

      {!ready ? null : !fiwa ? <Locked /> : (
        <>
          {/* The frame stays loaded while the board is open, so a test isn't lost. */}
          <div hidden={showBoard}>
            <MonkeyFrame onResult={onResult} onOpenBoard={openBoard} />
            <SaveNote save={save} onOpenBoard={openBoard} />
          </div>
          {showBoard && (
            <>
              <button className="btn-ghost typing-return" onClick={closeBoard}>← Back to the test</button>
              {admin && <ChecksBox list={waiting(board.list)} onReview={async (r, approve) => {
                try { await reviewScore(r, approve); await loadBoard() }
                catch (e) { window.FITR.toast(e.message, 'error') }
              }} />}
              <Leaderboard board={board} admin={admin} onRemove={async (r) => {
                if (!window.confirm(`Remove ${r.name || 'this'}'s score from the leaderboard?`)) return
                try { await removeScore(r.id); await loadBoard() }
                catch (e) { window.FITR.toast(e.message, 'error') }
              }} />
            </>
          )}
        </>
      )}
    </section>
  )
}

/* ── For guests and non-FIWA accounts ── */
function Locked() {
  const F = window.FITR
  const guest = F.Auth.isGuest()
  return (
    <div className="empty-state typing-locked">
      <h3>For FIWA accounts</h3>
      {guest ? (
        <p>The Student Challenge is open to the FIWA community. Sign in with your @fiwa.sch.id account to take the test and see the leaderboard.</p>
      ) : (
        <p>You’re signed in as {F.Auth.current().email}, which isn’t a FIWA account. Sign in with your @fiwa.sch.id account to take the test.</p>
      )}
      {guest
        ? <button className="btn-navy" onClick={() => F.SignIn.open()}>Sign in</button>
        : <button className="btn-ghost" onClick={() => F.SignIn.signOut()}>Sign out</button>}
    </div>
  )
}

/* ── The test: Monkeytype, in a frame ──
   public/typing/monkeytype.html is Monkeytype's offline build (GPL-3.0),
   with a policy that stops it contacting outside services and a small
   script (fitr-skin.js) that posts each result here, and asks for the
   Tribune leaderboard when its leaderboard button is pressed. */
function MonkeyFrame({ onResult, onOpenBoard }) {
  const frame = useRef(null)
  useEffect(() => {
    const onMessage = (e) => {
      if (e.origin !== location.origin || e.source !== frame.current?.contentWindow) return
      const d = e.data
      if (d && d.type === 'fitr-open-leaderboard') { onOpenBoard(); return }
      if (!d || d.type !== 'fitr-typing-result') return
      const num = (v) => parseFloat(String(v || '').replace(/[^0-9.]/g, ''))
      onResult({
        wpm: Math.round(num(d.exactWpm) || num(d.wpm)),
        acc: Math.round(num(d.acc) * 10) / 10,
        raw: Math.round(num(d.raw)),
        testType: String(d.testType || '').replace(/\s+/g, ' ').trim(),
        unit: String(d.unit || '').trim().toLowerCase(),
        // The keys behind the result; the database checks them.
        ks: d.ks && typeof d.ks === 'object' ? {
          n: Number(d.ks.n) || 0, bad: Number(d.ks.bad) || 0, span: Number(d.ks.span) || 0,
          cv: Number(d.ks.cv) || 0, fast: Number(d.ks.fast) || 0 } : null
      })
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [onResult, onOpenBoard])
  return (
    <div className="typing-frame">
      <iframe ref={frame} src="/typing/monkeytype.html" title="Typing test" allow="clipboard-write" />
      <p className="typing-credit">
        Typing test by <a href="https://github.com/monkeytypegame/monkeytype" target="_blank" rel="noreferrer">Monkeytype</a>,
        free software under the <a href="/typing/LICENSE-monkeytype.txt" target="_blank" rel="noreferrer">GNU GPL v3</a>,
        restyled by the Tribune (<a href="https://github.com/Fitrah-Tribune/fitr/tree/development/fitr/public/typing" target="_blank" rel="noreferrer">our changes</a>).
      </p>
    </div>
  )
}

function SaveNote({ save, onOpenBoard }) {
  const board = <button className="more-link-btn" onClick={onOpenBoard}>See the leaderboard</button>
  if (!save) return <p className="tr-save">Each result goes on the FIWA leaderboard if it’s your best. {board}</p>
  const text = save.state === 'saving' ? 'Saving to the leaderboard…'
    : save.state === 'waiting' ? (save.fresh
      ? `${save.wpm} wpm! Scores over ${CHECK_WPM} wpm go on the leaderboard once an admin has checked them. ${save.kept && save.kept.wpm != null ? `Until then your best on the board is ${save.kept.wpm} wpm.` : ''}`
      : `${save.wpm} wpm. You already have a faster score waiting for an admin’s check.`)
    : save.state === 'unit' ? `That speed was in ${save.unit}, so it wasn’t saved. Set the speed unit back to wpm in Settings for the leaderboard.`
    : save.state === 'skipped' ? `That was a “${save.testType}” test, so it doesn’t count. Switch to time 30, English for the leaderboard.`
      : save.state === 'error' ? `Couldn’t save this score: ${save.message}`
        : save.tribunee ? (save.best
          ? `${save.wpm} wpm: a new personal best! Tribunees don’t count towards the final ranking, so you’re on the board in grey.`
          : `${save.wpm} wpm. Your best is still ${save.kept.wpm} wpm, shown in grey: Tribunees don’t count towards the final ranking.`)
        : save.best ? `${save.wpm} wpm: a new personal best! You’re #${save.rank} on the leaderboard.`
          : `${save.wpm} wpm. Your best is still ${save.kept.wpm} wpm (#${save.rank} on the leaderboard).`
  return <p className="tr-save">{text} {(save.state === 'done' || save.state === 'waiting') && board}</p>
}

/* ── Leaderboard ── */
function Leaderboard({ board, admin, onRemove }) {
  const [shown, setShown] = useState(PAGE_SIZE)
  const list = onBoard(board.list)          // only checked scores
  const mine = findMine(list)
  const myWait = findMine(board.list)?.pending
  const myAt = mine ? list.indexOf(mine) + 1 : 0
  const anyTeam = list.some(r => r.tribunee)
  const rows = list.slice(0, shown)
  const date = (ms) => ms ? new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' }) : ''

  const row = (r) => (
    <tr key={r.id} className={(r === mine ? 'me' : '') + (r.tribunee ? ' trib' : '') + (r.place && r.place <= 3 ? ' podium' : '')}>
      <td className="lb-rank">{r.place || ''}</td>
      <td className="lb-name">{r.name || 'FIWA student'}{r.tribunee && <span className="lb-trib">Tribunee</span>}{r === mine && <span className="lb-you">You</span>}</td>
      <td className="lb-wpm">{r.wpm}</td>
      <td className="lb-acc">{r.acc}%</td>
      <td className="lb-date">{date(r.updatedAt)}</td>
      {admin && <td className="lb-act"><button onClick={() => onRemove(r)} title="Remove this score">Remove</button></td>}
    </tr>
  )

  return (
    <div className="typing-board">
      <div className="strip-head">
        <h3>Leaderboard</h3>
        <span className="lb-count">{list.length ? `${list.length} ${list.length === 1 ? 'person' : 'people'}` : ''}</span>
      </div>
      {board.loading ? <p className="lb-empty">Loading…</p>
        : board.error ? <p className="lb-empty">The leaderboard couldn’t load: {board.error}</p>
          : !list.length ? <p className="lb-empty">No scores yet. Be the first on the board.</p>
            : (
              <table className="lb-table">
                <thead>
                  <tr><th>#</th><th>Name</th><th>WPM</th><th>Accuracy</th><th className="lb-date">Date</th>{admin && <th />}</tr>
                </thead>
                <tbody>
                  {rows.map(r => row(r))}
                  {mine && myAt > shown && (
                    <>
                      <tr className="lb-gap"><td colSpan={admin ? 6 : 5}>⋯</td></tr>
                      {row(mine)}
                    </>
                  )}
                </tbody>
              </table>
            )}
      {list.length > shown && (
        <button className="btn-ghost lb-more" onClick={() => setShown(s => s + PAGE_SIZE)}>
          Show more ({list.length - shown} more)
        </button>
      )}
      {myWait && !admin && <p className="lb-note lb-wait">Your {myWait.wpm} wpm is waiting for an admin’s check before it goes on the board.</p>}
      <p className="lb-note">
        Each person’s best {TEST_SECONDS}-second result counts. Scores over {CHECK_WPM} wpm go on the board once an admin has checked them.
        {anyTeam && ' Tribunees can take part too, but they don’t count towards the final ranking: they’re shown in grey where their speed puts them.'}
      </p>
    </div>
  )
}

/* ── Admins: fast scores waiting for a check ──
   The browser reports the score, so a fast one could be faked (Dec 2026).
   An admin approves it (it goes on the board) or turns it down (the
   person's checked best stays). Ask them to retake it in front of a
   Tribunee if unsure. */
function ChecksBox({ list, onReview }) {
  const [busy, setBusy] = useState(null)
  const go = async (r, approve) => { setBusy(r.id); try { await onReview(r, approve) } finally { setBusy(null) } }
  return (
    <div className="typing-checks">
      <div className="strip-head">
        <h3>Waiting for a check</h3>
        <span className="lb-count">{list.length ? `${list.length} ${list.length === 1 ? 'score' : 'scores'}` : ''}</span>
      </div>
      {!list.length ? <p className="lb-empty">No fast scores waiting. Scores over {CHECK_WPM} wpm appear here before they go on the board.</p> : (
        <table className="lb-table">
          <thead><tr><th>Name</th><th>WPM</th><th>Accuracy</th><th className="lb-date">Raw</th><th /></tr></thead>
          <tbody>
            {list.map(r => (
              <tr key={r.id}>
                <td className="lb-name">{r.name || 'FIWA student'}{r.email && <span className="lb-mail">{r.email}</span>}
                  {r.wpm != null && <span className="lb-mail">Best on the board: {r.wpm} wpm</span>}</td>
                <td className="lb-wpm">{r.pending.wpm}</td>
                <td className="lb-acc">{r.pending.acc}%</td>
                <td className="lb-date">{r.pending.raw}</td>
                <td className="lb-act lb-check">
                  <button disabled={busy === r.id} onClick={() => go(r, true)}>Approve</button>
                  <button disabled={busy === r.id} onClick={() => go(r, false)}>Turn down</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="lb-note">Not sure it’s real? Ask them to retake the test in front of a Tribunee.</p>
    </div>
  )
}

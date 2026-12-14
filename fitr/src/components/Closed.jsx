/**
 * The screen shown instead of the page when someone may not use the site
 * right now (Dec 2026):
 *   'alpha':  not on the readers list. During alpha (phase 'alpha') only
 *             Tribunees, supervisors, admins and the testers get in; after
 *             release (phase 'release') the list is FIWA's ikhwan accounts;
 *   'sector': on the akhwat list: the site doesn't serve that sector yet
 *             (Ammar, 10 Dec 2026);
 *   'hours': outside FIWA's device hours (OPEN_HOURS in the engine).
 * The database enforces both (fitr_gate in supabase/schema.sql); this
 * screen only explains it.
 */
const fmt = (hhmm) => {
  const [h, m] = hhmm.split(':').map(Number)
  return `${((h + 11) % 12) + 1}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

function nextOpening(now, hours) {
  const t = (now || '').slice(11, 16)
  const next = hours.find(([a]) => a > t)
  return next ? { at: next[0], tomorrow: false } : { at: hours[0][0], tomorrow: true }
}

export default function Closed({ access }) {
  const F = window.FITR
  const hours = F.OPEN_HOURS || []
  const signOut = (text) => (
    <p className="closed-who">
      <span>{text} <b>{F.Auth.current().email}</b>.</span>
      <button className="btn-ghost" onClick={() => F.SignIn.signOut()}>Sign out</button>
    </p>
  )
  if (access.gate === 'sector') {
    return (
      <section className="closed-screen">
        <div className="closed-kicker">Coming soon</div>
        <h2 className="closed-title">Support for the Akhwat sector is still being built</h2>
        <p className="closed-text">
          Fitrah Tribune is only open to FIWA’s ikhwan sector for now.
          It’s coming soon, insya’allah. In the meantime, go study for the
          exam or something ig idk
        </p>
        {signOut('You’re signed in as')}
      </section>
    )
  }
  if (access.gate === 'alpha' && access.phase === 'release') {
    return (
      <section className="closed-screen">
        <div className="closed-kicker">Fitrah Tribune</div>
        <h2 className="closed-title">This account isn’t on our list yet</h2>
        <p className="closed-text">
          Fitrah Tribune is for FIWA students. Sign in with your own FIWA student
          account. If that is what you used, the editors may not have added you
          yet: ask a Tribunee to tell them.
        </p>
        {access.signedIn
          ? signOut('You’re signed in as')
          : (
            <p className="closed-who">
              <button className="btn-navy" onClick={() => F.SignIn.open()}>Sign in</button>
            </p>
          )}
      </section>
    )
  }
  if (access.gate === 'alpha') {
    return (
      <section className="closed-screen">
        <div className="closed-kicker">Alpha testing</div>
        <h2 className="closed-title">Fitrah Tribune is being tested</h2>
        <p className="closed-text">
          For now, only Tribunees and the alpha testers can open the website.
          Insya’Allah, it’ll be opened for the rest of FIWA. In the mean time, go back to
          focusing on KBM and the exams bro why are you opening this useless website in the
          middle of the exam season go back to learning
        </p>
        {access.signedIn ? (
          <p className="closed-who">
            <span>You’re signed in as <b>{F.Auth.current().email}</b>, which isn’t on the testers’ list.</span>
            <button className="btn-ghost" onClick={() => F.SignIn.signOut()}>Sign out</button>
          </p>
        ) : (
          <p className="closed-who">
            Are you a tester? <button className="btn-navy" onClick={() => F.SignIn.open()}>Sign in</button>
          </p>
        )}
      </section>
    )
  }
  const next = nextOpening(access.now, hours)
  const t = (access.now || '').slice(11, 16)
  return (
    <section className="closed-screen">
      <div className="closed-kicker">Closed for now</div>
      <h2 className="closed-title">The Tribune is closed right now</h2>
      <p className="closed-text">
        Fitrah Tribune opens at set times each day, following FIWA’s rules for devices.
        Come back {next.tomorrow ? 'tomorrow at' : 'at'} <b>{fmt(next.at)}</b>.
      </p>
      <ul className="closed-hours" aria-label="Opening hours">
        {hours.map(([a, b]) => {
          const isNext = a === next.at
          const past = !next.tomorrow && b <= t
          return (
            <li key={a} className={(isNext ? 'next' : '') + (past ? ' past' : '')}>
              <span>{fmt(a)} – {fmt(b)}</span>
              {isNext && <em>{next.tomorrow ? 'Tomorrow' : 'Next'}</em>}
            </li>
          )
        })}
      </ul>
      <p className="closed-foot">Times are Western Indonesia Time (WIB).</p>
    </section>
  )
}

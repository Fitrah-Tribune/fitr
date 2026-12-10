import { useEffect, useState } from 'react'
import { Link, Navigate, Outlet, useLocation } from 'react-router-dom'
import Masthead from './Masthead'
import Mark from './Mark'
import Closed from './Closed'

/**
 * Everything around the page: top band, editing banner, masthead, nav,
 * footer, and the modal/toast hosts the engine draws into.
 *
 * #tabs-list and #tabs-user (in the top band) are left empty on purpose. The engine fills
 * them (it knows who is signed in and whether they are a Tribunee).
 */
export default function Layout() {
  useEffect(() => { window.FITR.mountChrome() }, [])

  // Alpha list and opening hours (Dec 2026): asked again on sign-in or out
  // and every minute, so the page closes (or opens) on time.
  const [access, setAccess] = useState(null)
  useEffect(() => {
    let live = true
    const check = () => window.FITR.ready
      .then(() => window.FITR.Store.access())
      .then(a => { if (live) setAccess(a) })
      .catch(() => { if (live) setAccess({ gate: '' }) })
    check()
    const timer = setInterval(check, 60000)
    window.addEventListener('fitr:user', check)
    return () => { live = false; clearInterval(timer); window.removeEventListener('fitr:user', check) }
  }, [])
  // An akhwat account while "All FIWA" stories are on (Dec 2026): it reads
  // the News page and the stories shared with all of FIWA, nothing else.
  const sector = !!(access && access.gate === 'sector' && access.allFiwa)
  const shut = !!(access && access.gate) && !sector
  const { pathname } = useLocation()
  const sectorOk = pathname === '/news' || pathname.startsWith('/article/')
  useEffect(() => { document.body.classList.toggle('site-closed', shut) }, [shut])
  useEffect(() => { document.body.classList.toggle('sector-reader', sector) }, [sector])
  const F = () => window.FITR
  const today = new Date().toLocaleDateString('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
  })

  return (
    <>
      <div className="tribune-band">
        <span className="band-date">{today}</span>
        <span className="band-mid">Est. 2026</span>
        <div className="tabs-user" id="tabs-user"></div>
      </div>

      <div className="edit-banner" id="edit-banner" style={{ display: 'none' }}>
        <div className="eb-left">
          <span className="eb-dot"></span>
          <span>Editing Mode — changes are live</span>
        </div>
        <button onClick={() => F().Editor.toggle(false)}>Exit editing</button>
      </div>

      <Masthead />

      <nav className="tabs">
        <div className="tabs-inner">
          <div className="tabs-list" id="tabs-list"></div>
        </div>
      </nav>

      <div className="page-shell">
        {shut ? <Closed access={access} />
          : sector && !sectorOk ? <Navigate to="/news" replace />
          : <>
              {sector && (
                <p className="sector-note">
                  You’re reading the stories Fitrah Tribune shares with all of FIWA.
                  The rest of the site is for the ikhwan sector for now.
                </p>
              )}
              <Outlet />
            </>}
      </div>

      <footer className="tribune-footer">
        <div className="footer-inner">
          <div className="footer-brand">
            <div className="footer-mark">
              <Mark decorative />
              <span className="name">Fitrah Tribune</span>
            </div>
            <p>FIWA's Student Journalism Community, creating Newspaper and more.</p>
          </div>
          <div className="footer-col">
            <h5>Read</h5>
            <ul>
              <li><Link to="/">Front Page</Link></li>
              <li><Link to="/news">News</Link></li>
              <li><Link to="/archive">Editions</Link></li>
            </ul>
          </div>
          <div className="footer-col">
            <h5>Engage</h5>
            <ul>
              <li><Link to="/forum">Forum</Link></li>
              <li><Link to="/feedback">Feedback &amp; Corrections</Link></li>
              <li><Link to="/feedback/submit">Send a note</Link></li>
            </ul>
          </div>
          <div className="footer-col">
            <h5>About</h5>
            <ul>
              <li><Link to="/about">Our Mission</Link></li>
              <li><Link to="/about/standards">Editorial Standards</Link></li>
              <li><Link to="/about/tribunees">The Tribunees</Link></li>
              <li><Link to="/whats-new">What’s new</Link></li>
            </ul>
          </div>
        </div>
        <div className="footer-bottom">
          <span>© 2026 Fitrah Tribune · All bylines retained by their authors</span>
          <span>Documenting FIWA And Beyond</span>
        </div>
      </footer>

      <div className="modal-backdrop" id="modal-backdrop"
           onClick={e => { if (e.target === e.currentTarget) F().Modal.close() }}>
        <div className="modal" id="modal-shell">
          <div className="modal-head">
            <h3 id="modal-title">—</h3>
            <button className="modal-close" onClick={() => F().Modal.close()}>×</button>
          </div>
          <div className="modal-body" id="modal-body"></div>
          <div className="modal-foot" id="modal-foot"></div>
        </div>
      </div>

      <div className="toast-container" id="toast-container"></div>
    </>
  )
}

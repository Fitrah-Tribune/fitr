import LegacyPage from '../lib/LegacyPage'
import useLegacyPage from '../lib/useLegacyPage'

// Routes: /review (every story being checked), /review/:id (one story).
// The three checks before a story goes live: Editors, CAE, Advisor
// (Ammar, Dec 2026). Built by the engine's Pages.review and Reviews.
const html = `
<section class="page active" id="page-review">
  <div id="review-content"><!-- rendered --></div>
</section>
`

export default function Review() {
  useLegacyPage('review')
  return <LegacyPage html={html} />
}

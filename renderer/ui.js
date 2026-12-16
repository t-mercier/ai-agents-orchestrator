const STATUS_ORDER = { waiting: 0, busy: 1, idle: 2 }

// Inject one color rule per configured category (replaces the hardcoded CSS).
// Scoped exactly like the originals so inactive filter chips stay neutral.
function applyCategoryColors(colorMap) {
  if (!colorMap) return
  const css = Object.entries(colorMap).map(([name, color]) => {
    const c = CSS.escape(name)
    return `.category-name[data-cat="${c}"]{color:${color}}`
  }).join('')
  let el = document.getElementById('cat-colors')
  if (!el) { el = document.createElement('style'); el.id = 'cat-colors'; document.head.appendChild(el) }
  el.textContent = css
}
window.applyCategoryColors = applyCategoryColors

// Persisted across re-renders — categories start expanded
const collapsedCategories = new Set()
// Same, for the space sections shown in All mode (list view groups by space → category).
const collapsedSpaces = new Set()

// Frozen sort order: rebuilt only on tab switch / search / manual refresh,
// NOT on the 5s poll — so the list never reorders under the user's cursor.
let sortRank = new Map()        // sessionKey → rank (lower = higher in list)
// Activity timestamps seen on the previous render — used to flash changed cards.
let prevActivity = new Map()    // sessionId → epoch ms

// Pure helpers live in renderer/lib/* (loaded as <script> before this file).
// Destructure so existing call sites stay unchanged.
const { truncate, escapeHtml, statusLabel, sessionTime, formatTimestamp, formatDateTime, formatAge, firstNextStep } = window.CSMFormatters
// board.js reads it off window; a destructured const is not a global.
window.firstNextStep = firstNextStep
const { renderMarkdown } = window.CSMMarkdown

// Keyed by sessionKey, not sessionId: a collab or a Codex session not yet matched to its
// rollout has an empty id, and every one of them would share one rank.
function rebuildSortRank(sessions) {
  const sorted = [...sessions].sort((a, b) => sessionTime(b) - sessionTime(a))
  sortRank = new Map(sorted.map((s, i) => [sessionKey(s), i]))
}

function rankOf(s) {
  const k = sessionKey(s)
  return sortRank.has(k) ? sortRank.get(k) : Number.MAX_SAFE_INTEGER
}

// Stable unique identity: sessionId can be null or duplicated across historical
// notes.md files, but notesPath is unique per session folder.
function sessionKey(s) {
  return s.notesPath || s.sessionId || s.name || ''
}

// The List holds one tab's sessions; the Board holds every state at once. A button on a
// board card (or in the drawer it opens) carries a key the current List tab may not know
// — resolve against the board's index too, or the click silently does nothing.
function sessionByKey(key) {
  return (window._lastSessions || []).find(x => sessionKey(x) === key) || (window._boardIndex || {})[key] || null
}


// Manual order + groups + drag apply on Running, Closed and Archived, each tab in its own
// buckets (CSMListOrg.bucketName), and never during a search. Search is a find mode, not
// an organize mode: applying the model during a search would render groups with only
// their matching members (often none → an empty group title) and make drops confusing.
function listReorgActive() {
  const q = (typeof searchQuery === 'string' ? searchQuery : '').trim()
  return ['running', 'closed', 'archived'].includes(activeTab) && !q
}
// The bucket a category's order and groups live under on the current tab.
function orgBucket(category, space) {
  return window.CSMListOrg.bucketName(activeTab, space, category, !!(window.multiSpace && window.multiSpace()))
}

// Display title with the redundant leading "<CATEGORY> | " prefix stripped — the
// category is already shown (group header in list, chip on the board). Full name
// stays in the title= tooltip. Only strips when the name actually starts with it.
function displayName(s) {
  const name = s.name || 'unnamed'
  const cat = (s.category || '').trim()
  if (!cat) return name
  const re = new RegExp('^\\s*' + cat.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\|\\s*', 'i')
  const stripped = name.replace(re, '').trim()
  return stripped || name
}
window.displayName = displayName

// Set innerHTML only when it changed — avoids resetting cursor/hover every poll
function setHtml(el, html) {
  if (el._lastHtml !== html) {
    el.innerHTML = html
    el._lastHtml = html
  }
}

// Detail-panel template helpers (label is a trusted literal; value/body are
// already-built HTML). Consolidates the repeated meta-row / section boilerplate.
function metaRow(label, value) {
  return `<div class="meta-row"><span class="meta-label">${label}</span>${value}</div>`
}
function detailSection(label, body) {
  return `<div class="detail-section"><div class="section-label">${label}</div>${body}</div>`
}

// The session's meta rows (working dir / branch / worktree / category / dates).
// Shared by the detail info-pane and the info popover (shown over the embedded
// terminal), so both stay in sync — single source of truth for "the card info".
// A meta-row value listing references (tickets, PR urls). Each opens externally when we
// can build a URL for it; without one (no tracker configured) it stays plain text rather
// than a dead link.
function refLinks(values, hrefOf, labelOf = (v) => v) {
  return values.map(v => {
    const href = hrefOf(v)
    const label = escapeHtml(labelOf(v))
    return href
      ? `<button class="ref-link" data-url="${escapeHtml(href)}" title="${escapeHtml(v)}">${label}</button>`
      : `<span class="ref-plain" title="${escapeHtml(v)}">${label}</span>`
  }).join('<span class="ref-sep">·</span>')
}

// The tickets, one per row with the tracker's own status word — the same shape as the
// PR list below. A ticket whose status we do not have keeps the plain link: inventing a
// chip that says "unknown" would add a column of nothing.
function ticketStateRows(s) {
  const tickets = ticketsOf(s)
  const anyStatus = tickets.some(t => ticketStatusOf(s, t))
  if (!anyStatus) return refLinks(tickets, ticketUrl)
  return `<div class="pr-list">` + tickets.map(t => {
    const word = ticketStatusOf(s, t)
    const fam = ticketFamilyOf(s, t)
    const chip = word
      ? `<span class="pr-chip pr-${fam}"><span class="pr-glyph">${svgIcon(PR_GLYPH[fam])}</span>${escapeHtml(word)}</span>`
      : '<span class="pr-chip pr-unknown">—</span>'
    const href = ticketUrl(t)
    const label = href
      ? `<button class="ref-link" data-url="${escapeHtml(href)}" title="${escapeHtml(t)}">${escapeHtml(t)}</button>`
      : `<span class="ref-plain">${escapeHtml(t)}</span>`
    return `<div class="pr-row">${chip}${label}</div>`
  }).join('') + `</div>`
}

// The detail panel's PR list (mock B): one labelled chip per PR, and the age of what you
// are reading. The age is not a nicety — Sync is manual, so every state on screen is a
// cached answer, and a stale one you believe is live is worse than no state at all.
// The Sync button itself lives in the Actions row (syncBtn), next to the other verbs.
function prStateRows(s) {
  const prs = prLinksOf(s)
  const synced = prs.map(u => (window._prStatus[u] || {}).checkedAt).filter(Boolean).sort()
  const rows = prs.map(u => {
    const st = prStateOf(u)
    // "#5107 Fix the orphaned instruction source" — the number identifies it, the title
    // says what it is. The title only exists once synced, so the row degrades to the
    // number alone rather than showing an empty gap.
    const title = (window._prStatus[u] || {}).title || ''
    return `<div class="pr-row">` +
      `<span class="pr-chip pr-${st}"><span class="pr-glyph">${svgIcon(PR_GLYPH[st])}</span>${PR_WORD[st]}</span>` +
      `<button class="ref-link" data-url="${escapeHtml(u)}" title="${escapeHtml(title || u)}">` +
      `<span class="pr-num">${escapeHtml(prNumber(u))}</span>` +
      (title ? `<span class="pr-title">${escapeHtml(title)}</span>` : '') +
      `</button></div>`
  }).join('')
  const when = synced.length
    ? `<div class="pr-synced">synced ${escapeHtml(synced[0])}</div>`
    : `<div class="pr-synced">never synced</div>`
  return `<div class="pr-list">${rows}${when}</div>`
}

// Sync sits with the actions, not with the data it refreshes: it is a verb, and it is the
// only thing in this app that touches the network. Only rendered when there is something
// to ask about.
function syncBtn(s) {
  // Shown as soon as there is a ticket OR a PR: with a ticket alone there is still a
  // status to refresh, and a PR opened since the last checkpoint is exactly what Sync is
  // now able to discover.
  const prs = prLinksOf(s)
  if (!prs.length && !ticketsOf(s).length) return ''
  const busy = s.notesPath && notesInFlight.has(s.notesPath) ? ' disabled' : ''
  return `<button class="act" data-sync-prs="${escapeHtml(prs.join(' '))}" data-sync-notes="${escapeHtml(s.notesPath || '')}" data-sync-cwd="${escapeHtml(s.cwd || '')}"${busy} aria-label="Sync tickets and pull requests"
           data-tip="Refresh ticket statuses and pull requests — the only network calls this app makes">${svgIcon('<path d="M3 12a9 9 0 0 1 9-9 9 9 0 0 1 6.36 2.64L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9 9 0 0 1-6.36-2.64L3 16"/><path d="M3 21v-5h5"/>')}</button>`
}

function buildMetaRows(s, isHistorical) {
  const lastUpdate = formatDateTime(s.updatedAt || s.lastActivityAt)
  return [
    !isHistorical && s.cwd ? metaRow('Working directory', pathLink(s.cwd)) : '',
    (s.gitBranch || s.branch) ? metaRow('Branch', `🌿 ${escapeHtml(s.gitBranch || s.branch)}`) : '',
    !isHistorical && s.worktree ? metaRow('Worktree', pathLink(s.worktree, '🗂 ')) : '',
    s.category ? metaRow('Category', escapeHtml(s.category)) : '',
    // Tickets and PRs get their own rows: this is where a session's full reference list
    // is spelled out (a card only has room for "FEAT-1 +1"), and where you click through.
    ticketsOf(s).length ? metaRow(ticketsOf(s).length > 1 ? 'Tickets' : 'Ticket', ticketStateRows(s)) : '',
    prLinksOf(s).length ? metaRow(prLinksOf(s).length > 1 ? 'PRs' : 'PR', prStateRows(s)) : '',
    s.root ? metaRow('Space', escapeHtml(String(s.root))) : '',
    isHistorical && s.startedAt ? metaRow('Started', escapeHtml(s.startedAt)) : '',
    lastUpdate ? metaRow('Last update', escapeHtml(lastUpdate)) : '',
  ].filter(Boolean).join('')
}

// Abbreviate an absolute path to ~/… for display (home comes from the config).
function shortHome(p) {
  if (!p) return p
  const h = (window.CSM_CONFIG && window.CSM_CONFIG.home) || ''
  return h && (p === h || p.startsWith(h + '/')) ? '~' + p.slice(h.length) : p
}

// A path rendered clickable (opens it in Finder via the data-folder handler),
// shown abbreviated with ~/.
function pathLink(fullPath, prefix = '') {
  return `<span class="path-link" data-folder="${escapeHtml(fullPath)}" title="Open in Finder — ${escapeHtml(fullPath)}">${prefix}${escapeHtml(shortHome(fullPath))}</span>`
}

// The group a session falls under: its real category, else — for an unmanaged live
// session opened via the Claude Desktop app (no notes.md, so no category) — a dedicated
// "Claude Desktop" group instead of the generic catch-all "OTHER".
function displayCategory(s) {
  if (s.category) return s.category
  return s.entrypoint === 'claude-desktop' ? 'Claude Desktop' : 'OTHER'
}

// ── Left panel: grouped by category ──

function groupByCategory(sessions) {
  const groups = {}
  for (const s of sessions) {
    const cat = displayCategory(s)
    if (!groups[cat]) groups[cat] = []
    groups[cat].push(s)
  }
  // Sort within each group by the frozen rank (stable across polls).
  for (const cat of Object.keys(groups)) {
    groups[cat].sort((a, b) => rankOf(a) - rankOf(b))
  }
  // Sort categories by configured order, unknown ones alphabetically after
  const order = window.CSMCategories.order()
  return Object.entries(groups).sort(([a], [b]) => {
    const ai = order.indexOf(a)
    const bi = order.indexOf(b)
    if (ai === -1 && bi === -1) return a.localeCompare(b)
    if (ai === -1) return 1
    if (bi === -1) return -1
    return ai - bi
  })
}

function hasBusy(sessions) {
  return sessions.some(s => s.status === 'waiting' || s.status === 'busy' || s.status === 'shell')
}

// Pin state is owned by app.js (persisted in localStorage, capped). These read it.
// Closed and archived sessions cannot be pinned, and a pin they still hold (dropped on the
// next Running poll) does not float them.
const canPin = (s) => s.state !== 'closed' && s.state !== 'archived'
function isPinnedSession(s) {
  return canPin(s) && !!(window.isPinned && window.isPinned(sessionKey(s)))
}
function pinBtn(s) {
  if (!canPin(s)) return ''
  const k = sessionKey(s)
  const p = isPinnedSession(s)
  return `<button class="pin-btn ${p ? 'pinned' : ''}" data-pin-key="${escapeHtml(k)}"
           title="${p ? 'Unpin' : 'Pin to top'}" aria-label="${p ? 'Unpin' : 'Pin to top'}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg></button>`
}

// Lifecycle granularity: Running/Stale → Close → Closed → Archive → Archived.
// Close button — only on STALE sessions (in the Running tab: terminal gone, never
// /close-session'd). Click → confirm → a real wrap-up (wrap_session resumes the session
// headless so /wrap-session can summarise it), falling back to the plain close marker.
// Only stale: a session with a live terminal must close through its own "Close session ✕",
// since resuming a running conversation forks it.
// The data- payload the close handler reads, shared by the list card's hover icon and the
// detail panel's verb. The session id is only passed when it can actually be resumed —
// without a transcript there is nothing to summarise, so the plain marker is all we can do.
function closeArgs(s) {
  return { notes: s.notesPath, name: s.name || '', sid: canResume(s) && !agentOf(s) ? (s.sessionId || '') : '', cwd: s.cwd || '', agent: agentOf(s) }
}
function closeAttrs(s) {
  const a = closeArgs(s)
  return `data-close-notes="${escapeHtml(a.notes)}" data-close-name="${escapeHtml(a.name)}"` +
    ` data-close-sid="${escapeHtml(a.sid)}" data-close-cwd="${escapeHtml(a.cwd)}"` +
    (a.agent ? ` data-close-agent="${a.agent}"` : '') +
    (notesInFlight.has(s.notesPath) ? ' disabled' : '')
}

// Close and Sync each run a headless claude that rewrites the session's notes.md, and
// either can be started from the card, the detail panel or the right-click menu. One
// run per notes.md at a time: the menu row is gone by the time a Close is confirmed,
// so disabling the clicked element alone left the other buttons live.
const notesInFlight = new Set()
function markNotesBusy(notes, attr, on) {
  document.querySelectorAll('[data-close-notes], [data-sync-notes]').forEach(el => {
    if (el.dataset.closeNotes !== notes && el.dataset.syncNotes !== notes) return
    el.disabled = on
    if (el.hasAttribute(attr)) el.classList.toggle('busy', on)
  })
}

// ── When each action applies ──
// Asked by BOTH the card's icon buttons and the right-click menu. Keeping the rule in
// one place is the point: a menu that re-derived "can I close this?" would drift.
const canClose = (s) => !!s.notesPath && s.state === 'stale'
const canArchive = (s) => !!s.notesPath && s.historyStatus === 'closed'
const canDelete = (s) => s.historyStatus === 'archived' && !!s.notesPath
const canPause = (s) => !!(window.liveTerminalKeyFor && window.liveTerminalKeyFor(s.sessionId, s.notesPath))

// Why an action does not apply to `s` right now, '' when it does: the reason a proposed
// action of Brutus's shows on its disabled button. Built on the same can* rules.
const COLLAB_WHY = 'A collab has no terminal: its agents run headless'
const BUSY_WHY = 'A close or a sync of this session is already running'
const whyNot = {
  close: (s) => !canClose(s) ? (s.state === 'active' ? 'Still running: pause it or let it finish first' : 'Only a stale session can be closed')
    : notesInFlight.has(s.notesPath) ? BUSY_WHY : '',
  archive: (s) => canArchive(s) ? '' : 'Only a closed session can be archived',
  pause: (s) => s.collab ? COLLAB_WHY : canPause(s) ? '' : 'Nothing to pause: no terminal is open for this session',
  sync: (s) => !(prLinksOf(s).length || ticketsOf(s).length) ? 'This session has no ticket and no pull request'
    : s.notesPath && notesInFlight.has(s.notesPath) ? BUSY_WHY : '',
  resume: (s) => s.collab ? COLLAB_WHY : canResume(s) ? '' : 'No conversation to resume: restart it from its notes instead',
  tell: (s) => s.collab ? COLLAB_WHY
    : pinTerminalKey(s) ? ''
    : window.isSessionLive && window.isSessionLive(s.sessionId) ? 'It runs in another terminal, which the app cannot type into'
    : canResume(s) ? '' : 'No conversation to resume: restart it from its notes first',
}

function closeBtn(s) {
  if (!canClose(s)) return ''
  return `<button class="close-btn" ${closeAttrs(s)}
           title="Close this session (move to Closed)" aria-label="Close this session"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21.801 10A10 10 0 1 1 17 3.335"/><path d="m9 11 3 3L22 4"/></svg></button>`
}

// Archive button — only on CLOSED sessions (not stale, not already archived). Stale
// sessions get the Close button instead (close them first). Click → confirm →
// archive_session (moves it to Archived).
function archiveBtn(s) {
  if (!canArchive(s)) return ''
  return `<button class="archive-btn" data-archive-notes="${escapeHtml(s.notesPath)}" data-archive-name="${escapeHtml(s.name || '')}"
           title="Archive this session" aria-label="Archive this session"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg></button>`
}

// Archived sessions get a Trash button — moves the whole session folder to the macOS
// Trash (recoverable from Finder), to declutter the disk. ONLY archived: running/closed
// work is never deletable from the app (see delete_session's archived guard in Rust).
function deleteBtn(s) {
  if (!canDelete(s)) return ''
  const id = s.sessionId || slugOf(s) || ''
  return `<button class="delete-btn" data-delete-notes="${escapeHtml(s.notesPath)}" data-delete-name="${escapeHtml(s.name || '')}" data-delete-id="${escapeHtml(id)}"
           title="Delete — move to the Trash" aria-label="Delete this session (move to Trash)"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/></svg></button>`
}


// Compact icon row (Jira ticket / PR / notes) shown on the list cards. Reuses
// the detail-panel pills, so a click opens the link/folder via the delegated handlers
// (which return early → the card isn't also selected). Visible in detailed + compact
// density, hidden in minimal (CSS). Returns '' when the session has none of the three.
// Codex and Copilot sessions carry their agent; a Claude Code session has none or 'claude'.
const AGENT_NAMES = { codex: 'Codex', copilot: 'Copilot' }
function agentOf(s) { return (s && AGENT_NAMES[s.agent]) ? s.agent : '' }
// The agent of a session known by id or notes path, from whatever list is on screen.
function agentFor(sid, notesPath) {
  // _terminalSession: a session just started from +New, before the poll has listed it.
  const all = [window._terminalSession, ...(window._lastSessions || []), ...(window._historicalForBrutus || []), ...Object.values(window._boardIndex || {})]
  const s = all.find(x => x && ((notesPath && x.notesPath === notesPath) || (sid && x.sessionId === sid)))
  return agentOf(s)
}
window.agentFor = agentFor
// Claude Code sessions stay unbadged, so today's cards look exactly as they did.
function agentChip(s) {
  if (s && s.collab) return `<span class="agent-chip collab" title="Two agents on one task: ${escapeHtml(s.collab)}">Collab</span>`
  const a = agentOf(s)
  return a ? `<span class="agent-chip ${a}" title="Runs in ${AGENT_NAMES[a]}">${AGENT_NAMES[a]}</span>` : ''
}
window.agentChip = agentChip

function cardIcons(s) {
  // Ticket as a number label (consistent with the board); PR + notes stay as icons.
  // (No space label anywhere — the list groups into space sections, PINNED floats
  // above them all, and the board filters by space.)
  const icons = [agentChip(s), omChip(s), ticketChip(s), prPill(s), notesPill(s.notesPath)].filter(Boolean).join('')
  return icons ? `<div class="card-icons">${icons}</div>` : ''
}

// Status-derived render bits for the list cards: 'waiting' → a WAIT badge
// (the one state needing action — busy/idle rely on the coloured dot alone, Tufte: no
// redundant ink); closed/archived/idle(no live pid) → greyed-white name via .historical.
// No "stale" text badge — age (ageBadge) carries that signal instead, everywhere.
function statusBits(s) {
  const stale = s.state === 'stale'
  const historical = s.state === 'closed' || s.state === 'archived'
  return {
    // Closed/archived/idle sessions have no live status → grey 'historical' dot, not the
    // green 'idle' default (they aren't running).
    dotClass: stale ? 'stale' : historical ? 'historical' : (s.status || 'idle'),
    historical: historical ? 'historical' : '',
    badge: s.status === 'waiting' ? `<span class="list-card-badge waiting">WAIT</span>` : '',
  }
}

// Compact "⏱ 3d" age pill — how long since this session was last active. Shown on every
// card (active, idle/stale, closed, archived) in the bottom icon row; replaces the old
// "stale" text badge with a neutral, always-present signal (no anxious wording).
function ageBadge(s) {
  // Only on grey (non-active) cards — stale/idle, closed, archived. Active sessions
  // (green busy / orange waiting / the live idle dot) never show it: the dot + live
  // status already say everything for those; age only matters once work has paused.
  if (s.state === 'active') return ''
  const t = sessionTime(s)
  if (!t) return ''
  const age = formatAge(t)
  if (!age) return ''
  const abs = formatDateTime(t)
  return `<span class="age-pill" title="Last activity: ${escapeHtml(abs)}">${svgIcon('<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>')}${escapeHtml(age)}</span>`
}

function renderListCard(s, selectedKey, changed) {
  // Session summary (from /save-session or /close-session), hidden when there's none.
  // Full text — CSS (ellipsis) clips to the panel width, so widening the panel reveals more.
  const preview = escapeHtml(s.lastSummary || '')
  const next = firstNextStep(s.nextSteps)
  const { dotClass, historical, badge } = statusBits(s)
  // Selection is keyed on sessionKey (unique per notes.md) — sessionId can be
  // null or duplicated across historical notes, which would select two cards at once.
  return `
    <div class="list-card ${dotClass} ${historical} ${sessionKey(s) === selectedKey ? 'selected' : ''} ${changed ? 'just-updated' : ''} ${isPinnedSession(s) ? 'pinned' : ''}"
         data-key="${escapeHtml(sessionKey(s))}">
      <div class="list-card-header">
        <span class="status-dot ${dotClass}"></span>
        <span class="list-card-name" title="${escapeHtml(s.name)}">${escapeHtml(displayName(s))}</span>
        ${closeBtn(s)}
        ${archiveBtn(s)}
        ${deleteBtn(s)}
        ${pinBtn(s)}
      </div>
      ${preview ? `<div class="list-card-preview">${preview}</div>` : ''}
      ${next ? `<div class="list-card-next" title="Next: ${escapeHtml(next)}">↪ ${escapeHtml(truncate(next, 70))}</div>` : ''}
      ${(() => { const icons = cardIcons(s); const age = ageBadge(s)
         return (icons || badge || age) ? `<div class="list-card-foot">${icons}${age}${badge}</div>` : '' })()}
    </div>
  `
}

function groupBlock(category, g, byKey, selectedKey, changedKeys) {
  const gid = escapeHtml(g.id)
  // Colour the group by its category's colour (like the board colours its groups),
  // falling back to the app accent when the category has none.
  // The group's own colour first, then its category's, then the app accent. Without the
  // first, every group in the list came out the same colour — which is no signal at all.
  const cm = (window.CSM_CONFIG && window.CSM_CONFIG.colorMap) || {}
  const own = /^#[0-9a-fA-F]{6}$/.test(g.color || '') ? g.color : ''
  const col = own || (/^#[0-9a-fA-F]{6}$/.test(cm[category] || '') ? cm[category] : '')
  const accentStyle = col ? ` style="--accent:${col};--accent-rgb:${hexToRgbTriplet(col)}"` : ''
  const memberCards = g.members.map(k => {
    const s = byKey.get(k); if (!s) return ''
    return `<div class="list-drag-item" data-drag-kind="session" data-drag-id="${escapeHtml(k)}">${renderListCard(s, selectedKey, changedKeys.has(k))}</div>`
  }).join('')
  return `
    <div class="list-group" data-drag-kind="group" data-drag-id="${gid}"${accentStyle}>
      <div class="list-group-head" data-group="${gid}" data-cat="${escapeHtml(category)}" data-group-collapse title="Expand / collapse">
        <span class="list-group-chev ${g.collapsed ? 'collapsed' : ''}" data-group-collapse data-nodrag title="Expand / collapse"></span>
        <span class="list-group-name" data-group-collapse data-nodrag title="Expand / collapse">${escapeHtml(g.name)}</span>
        <span class="list-group-count">${g.members.length}</span>
        <button type="button" class="list-group-color" data-group-color title="Group colour" aria-label="Group colour"
                style="--swatch:${col || 'var(--accent)'}"><span class="list-group-swatch"></span></button>
        <button type="button" class="list-group-edit" data-group-rename title="Rename group" aria-label="Rename group"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>
        <button type="button" class="list-group-x" data-group-delete title="Delete group (keep sessions)" aria-label="Delete group">✕</button>
      </div>
      <div class="list-group-body ${g.collapsed ? 'collapsed' : ''}" data-drop-key="grp:${escapeHtml(category)}:${gid}" data-drop-accept="session">
        ${memberCards}
      </div>
    </div>`
}

function renderCategoryGroup(category, sessions, selectedKey, changedKeys, space) {
  const collapsed = collapsedCategories.has(category)
  const active = hasBusy(sessions)
  // Each tab, and each space when there are several, keeps its own bucket: the same
  // category name holds different sessions there, and one shared bucket rendered the
  // other's groups as empty headers.
  let body, dragAttrs = '', dropAttrs = ''
  if (listReorgActive()) {
    const bucket = orgBucket(category, space)
    const st = window.CSMListOrg.load()
    const byKey = new Map(sessions.map(s => [sessionKey(s), s]))
    const liveKeys = sessions.slice().sort((a, b) => rankOf(a) - rankOf(b)).map(sessionKey)  // activity fallback order
    // The drop handler folds this exact order into the model, so a drop lands where it shows.
    ;(window._listLiveKeys = window._listLiveKeys || {})[bucket] = liveKeys
    const sort = window.getListSort ? window.getListSort() : 'manual'
    const timeOf = window.CSMFormatters.sessionTime
    const items = window.CSMSort.sortItems(window.CSMListOrg.orderedItems(st, bucket, liveKeys), byKey, sort, timeOf)
    body = items.map(it => {
      if (it.kind === 'session') {
        const s = byKey.get(it.key); if (!s) return ''
        return `<div class="list-drag-item" data-drag-kind="session" data-drag-id="${escapeHtml(it.key)}">${renderListCard(s, selectedKey, changedKeys.has(it.key))}</div>`
      }
      if (it.kind === 'group') return groupBlock(bucket, it, byKey, selectedKey, changedKeys)
      return ''
    }).join('')
    dragAttrs = ` data-drag-kind="category" data-drag-id="${escapeHtml(category)}"`
    // Sorted, the order is not yours to drop into: a drop would be undone on the next render.
    if (sort === 'manual') dropAttrs = ` data-drop-key="cat:${escapeHtml(bucket)}" data-drop-accept="session"`
  } else {
    const sort = window.getListSort ? window.getListSort() : 'manual'
    body = window.CSMSort.sortSessions(sessions, sort, window.CSMFormatters.sessionTime)
      .map(s => renderListCard(s, selectedKey, changedKeys.has(sessionKey(s)))).join('')
  }
  return `
    <div class="category-group"${dragAttrs}>
      <div class="category-header ${active ? 'has-active' : ''}" data-category="${escapeHtml(category)}">
        <span class="category-chevron ${collapsed ? 'collapsed' : ''}">›</span>
        <span class="category-name" data-cat="${escapeHtml(category)}">${escapeHtml(category)}</span>
        <span class="category-count">${sessions.length}</span>
      </div>
      <div class="category-sessions ${collapsed ? 'collapsed' : ''}"${dropAttrs}>
        ${body}
      </div>
    </div>
  `
}

// A space section: an expandable header wrapping that space's category groups. No
// per-card space labels — the section header is the only space marker. Sessions with no
// space fall under "—". Pinned sessions are NOT in here: they float above every space
// (see renderPanelList), so the pinned block is one list at the top of the column
// rather than one per space.
function renderSpaceSection(space, sessions, selectedKey, changedKeys) {
  const collapsed = collapsedSpaces.has(space)
  const active = hasBusy(sessions)
  const inner = groupByCategory(sessions)
    .map(([cat, sess]) => renderCategoryGroup(cat, sess, selectedKey, changedKeys, space))
    .join('')
  return `
    <div class="space-group">
      <div class="space-header ${active ? 'has-active' : ''}" data-space="${escapeHtml(space)}">
        <span class="space-chevron ${collapsed ? 'collapsed' : ''}">›</span>
        <span class="space-name">${escapeHtml(space)}</span>
        <span class="space-count">${sessions.length}</span>
      </div>
      <div class="space-sessions ${collapsed ? 'collapsed' : ''}">${inner}</div>
    </div>
  `
}

// Group sessions by space, ordered by the config's roots order ("—" for un-spaced last).
function groupBySpace(sessions) {
  const groups = {}
  for (const s of sessions) {
    const sp = s.root || '—'
    ;(groups[sp] = groups[sp] || []).push(s)
  }
  const order = ((window.CSM_CONFIG && window.CSM_CONFIG.roots) || []).map(r => r.name)
  return Object.entries(groups).sort(([a], [b]) => {
    const ai = order.indexOf(a), bi = order.indexOf(b)
    if (ai === -1 && bi === -1) return a.localeCompare(b)
    if (ai === -1) return 1
    if (bi === -1) return -1
    return ai - bi
  })
}

// Empty / loading state for the session list. Distinguishes
// "still loading the first fetch" from genuinely empty, and a no-search-match.
function emptyListMessage() {
  if (!window._sessionsLoaded) return `<div class="list-empty">Loading sessions…</div>`
  const q = (typeof searchQuery === 'string' ? searchQuery : '').trim()
  if (q) return `<div class="list-empty">No sessions match “<strong>${escapeHtml(q)}</strong>”.</div>`
  const label = activeTab === 'running' ? 'No running or stale sessions.'
    : activeTab === 'archived' ? 'No archived sessions.'
    : 'No closed sessions yet.'
  // The second line only on Running, and only while there is genuinely nothing here: this
  // is where someone who skipped first-run setup ends up, and Settings → First-run setup is
  // otherwise the only way back to the import.
  const bring = activeTab === 'running'
    ? `<button type="button" class="list-empty-link" data-open-onboarding>or bring in the sessions you already have</button>`
    : ''
  return `<div class="list-empty">${label}<span class="list-empty-hint">Start one with ＋ New</span>${bring}</div>`
}

// Flash detection: keys whose activity advanced since the last render. Shared by the
// list cards so they light up on change. Skips the very first render.
function computeChangedKeys(sessions) {
  const changed = new Set()
  const firstRender = prevActivity.size === 0
  for (const s of sessions) {
    const key = sessionKey(s)
    const now = sessionTime(s)
    const before = prevActivity.get(key)
    if (!firstRender && before !== undefined && now > before) changed.add(key)
    prevActivity.set(key, now)
  }
  // Prune sessions that vanished, so the Map can't grow unbounded over a long run.
  if (prevActivity.size > sessions.length) {
    const live = new Set(sessions.map(sessionKey))
    for (const k of prevActivity.keys()) if (!live.has(k)) prevActivity.delete(k)
  }
  return changed
}

// Per-tab count badges + a red "waiting" dot on Running. Counts come from
// window._tabCounts (filled per tab on visit); the current tab is always fresh.
function updateTabBadges() {
  const counts = window._tabCounts || {}
  const labels = { running: 'Running', closed: 'Closed', archived: 'Archived' }
  const waiting = window._waitingCount || 0
  document.querySelectorAll('.tab-btn[data-tab]').forEach(btn => {
    const tab = btn.dataset.tab
    // Built once, then updated in place. Rewriting the button's innerHTML whenever a count
    // changed destroyed the node under the pointer; between mouse-down and mouse-up that
    // made WebKit (the app's engine) drop the click, so switching tabs took two clicks.
    if (!btn._badge) {
      const label = document.createElement('span')
      label.className = 'tab-label'
      label.textContent = labels[tab] || tab
      const count = document.createElement('span')
      count.className = 'tab-count'
      const dot = document.createElement('span')
      dot.className = 'tab-wait-dot'
      btn.replaceChildren(label, count, dot)
      btn._badge = { count, dot }
    }
    const n = counts[tab]
    btn._badge.count.hidden = n == null
    if (n != null && btn._badge.count.textContent !== String(n)) btn._badge.count.textContent = String(n)
    const showDot = tab === 'running' && waiting > 0
    btn._badge.dot.hidden = !showDot
    btn._badge.dot.title = showDot ? `${waiting} waiting for you` : ''
  })
}

// The pinned block is cross-space and cross-category, so it has no real category to
// key its manual order against. It gets a reserved one. The name starts with "__" so it
// can never collide with a user category, and app.js must feed it to prune() — see the
// PINNED_CAT branch there, without which the order is wiped on the next poll.
const PINNED_CAT = '__pinned__'
window.PINNED_CAT = PINNED_CAT

// Same machinery as a category group (manual order, groups, drag), minus the header:
// the filled bookmark is the marker, and a heading here would re-create the section
// that floating the pins was meant to avoid.
function renderPinnedBlock(pinned, selectedKey, changedKeys) {
  if (!listReorgActive() || activeTab !== 'running') {
    return `<div class="list-pinned">${pinned.map(s => renderListCard(s, selectedKey, changedKeys.has(sessionKey(s)))).join('')}</div>`
  }
  const st = window.CSMListOrg.load()
  const byKey = new Map(pinned.map(s => [sessionKey(s), s]))
  const liveKeys = pinned.slice().sort((a, b) => rankOf(a) - rankOf(b)).map(sessionKey)
  ;(window._listLiveKeys = window._listLiveKeys || {})[PINNED_CAT] = liveKeys
  const body = window.CSMListOrg.orderedItems(st, PINNED_CAT, liveKeys).map(it => {
    if (it.kind === 'session') {
      const s = byKey.get(it.key); if (!s) return ''
      return `<div class="list-drag-item" data-drag-kind="session" data-drag-id="${escapeHtml(it.key)}">${renderListCard(s, selectedKey, changedKeys.has(it.key))}</div>`
    }
    if (it.kind === 'group') return groupBlock(PINNED_CAT, it, byKey, selectedKey, changedKeys)
    return ''
  }).join('')
  return `<div class="list-pinned" data-drop-key="cat:${PINNED_CAT}" data-drop-accept="session">${body}</div>`
}

function renderPanelList(sessions, selectedKey, changedKeys) {
  if (!sessions.length) { setHtml(document.getElementById('panel-list'), emptyListMessage()); return }

  // Two blocks float above everything, cross-space, in this order:
  //   1. "⚡ Needs you" (waiting sessions) — blocked work must never be buried, so it
  //      outranks even a pin. A waiting session that's also pinned appears HERE only,
  //      never twice.
  //   2. PINNED — at the top of the whole column, not per space and not per category:
  //      pins are the "these are my current threads" shortlist, and scattering them
  //      under their own section defeated that. No header and no category/space label
  //      on the cards — the filled bookmark is the marker. Order and groups inside the
  //      block are yours (drag), kept under the reserved PINNED_CAT bucket.
  const multi = window.multiSpace && window.multiSpace()
  const waiting = sessions.filter(s => s.status === 'waiting')
  const notWaiting = sessions.filter(s => s.status !== 'waiting')
  const pinned = notWaiting.filter(isPinnedSession).sort((a, b) => rankOf(a) - rankOf(b))
  const therest = notWaiting.filter(s => !isPinnedSession(s))
  let html = ''
  if (waiting.length) {
    waiting.sort((a, b) => rankOf(a) - rankOf(b))
    // Sticky (style.css .needs-you-sticky): stays in view while the rest of the list scrolls.
    html += `<div class="needs-you-sticky">${renderCategoryGroup('⚡ Needs you', waiting, selectedKey, changedKeys)}</div>`
  }
  if (pinned.length) html += renderPinnedBlock(pinned, selectedKey, changedKeys)
  if (multi) {
    html += groupBySpace(therest).map(([space, sess]) =>
      renderSpaceSection(space, sess, selectedKey, changedKeys)
    ).join('')
  } else {
    // Single space → no sections, just the category groups (pins already floated).
    const grouped = groupByCategory(therest)
    if (listReorgActive()) {
      // Running (no search): draggable category blocks in a top-level drop container.
      window._listRenderedCats = grouped.map(([c]) => c)
      const catBlocks = grouped.map(([cat, sess]) => renderCategoryGroup(cat, sess, selectedKey, changedKeys))
      html += `<div class="list-blocks" data-drop-key="__toplevel__" data-drop-accept="category">${catBlocks.join('')}</div>`
    } else {
      // Closed/Archived, or Running during a search: plain category groups, no reorg wrapper.
      html += grouped.map(([cat, sess]) => renderCategoryGroup(cat, sess, selectedKey, changedKeys)).join('')
    }
  }
  // Skip DOM rewrite when unchanged — preserves hover/cursor between idle polls.
  setHtml(document.getElementById('panel-list'), html)
}

// ── Right panel: session detail ──

// Actions are an icon toolbar: a service logo where there is one (Jira/GitHub,
// vendored under renderer/icons/), a clean line-icon otherwise, each with a hover
// tooltip (data-tip) + aria-label. The delegated handlers key on the data-* attrs
// (and .pill / .terminal-toggle-btn classes), so those are preserved verbatim.
const svgIcon = (inner) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`

// Place a fixed-position popover under its anchor, but flip ABOVE when it would
// overflow the bottom of the window; clamp into the viewport (with scroll via the
// element's overflow) if it fits neither way. Used by all the action popovers so
// none gets cropped near a window edge. `el` must already be in the DOM (measured).
// A context menu belongs at the pointer, not under the element — that is what every
// native menu on this machine does, and anchoring a full-width card put ours far from
// where the click happened.
function positionPopoverAtPoint(el, x, y, gap = 2) {
  const vw = window.innerWidth, vh = window.innerHeight
  el.style.maxHeight = `${vh - 16}px`
  const ew = el.offsetWidth, eh = el.offsetHeight
  const left = Math.max(8, Math.min(x + gap, vw - ew - 8))
  // Flip above the pointer when there isn't room below, like a native menu.
  const top = (y + gap + eh <= vh) ? y + gap : Math.max(8, Math.min(y - gap - eh, vh - eh - 8))
  el.style.top = `${Math.round(top)}px`
  el.style.left = `${Math.round(left)}px`
}

function positionPopover(el, anchor, gap = 6) {
  const r = anchor.getBoundingClientRect()
  const vw = window.innerWidth, vh = window.innerHeight
  el.style.maxHeight = `${vh - 16}px`     // never taller than the window (then scrolls)
  const ew = el.offsetWidth, eh = el.offsetHeight
  let top
  if (r.bottom + gap + eh <= vh) top = r.bottom + gap            // below (fits)
  else if (r.top - gap - eh >= 8) top = r.top - gap - eh         // above (fits)
  else top = Math.max(8, vh - eh - 8)                            // clamp to viewport
  const left = Math.max(8, Math.min(r.left, vw - ew - 8))
  el.style.top = `${Math.round(top)}px`
  el.style.left = `${Math.round(left)}px`
}

// The session folder slug (for /restart), derived from notesPath.
function slugOf(s) {
  if (!s.notesPath) return ''
  return s.notesPath.replace(/\/notes\.md$/, '').split('/').pop() || ''
}

// Tracker-neutral tag glyph (currentColor → adapts to theme). Works for any
// issue tracker — the link is just <ticketBaseUrl> + <ticket>.
const ICON_TICKET = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.414 2.414 0 0 0 3.414 0l6.586-6.586a2.414 2.414 0 0 0 0-3.414z"/><circle cx="7.5" cy="7.5" r="1.2"/></svg>`
// GitHub mark as currentColor (not a fixed-white asset) → legible on both light & dark themes.
const ICON_GITHUB = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"/></svg>`

// ── Link lists (PRs / tickets) ──
// A session can reference SEVERAL PRs and tickets — one task split across two PRs, or
// an epic plus its sub-task. The backend sends the whole ordered list (prLinks /
// tickets) plus the primary as prLink / ticket; these read the list and fall back to
// the primary so an older payload still renders.
// One definition, in the model the search box also reads — two copies is how the
// matcher drifted out of step with the renderer in the first place.
const { linksOf, prLinksOf, ticketsOf } = window.CSMSearch
// Explicit exports — a top-level `const` in a classic script is NOT a window property,
// and board.js renders the same link chips.
window.prLinksOf = prLinksOf
window.ticketsOf = ticketsOf

// `owner/repo#123` from a PR URL — the label in the picker popover. Parsed locally
// (no API call), so it works offline and without a GitHub token; falls back to the
// raw URL if the shape is unexpected.
function prLabel(url) {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url || '')
  return m ? `${m[1]}/${m[2]}#${m[3]}` : (url || '')
}

// Just `#5107` — for lists that already sit inside one session, where the repo adds
// nothing and the width is better spent on the state.
function prNumber(url) {
  const m = /\/pull\/(\d+)/.exec(url || '')
  return m ? `#${m[1]}` : prLabel(url)
}

const ticketUrl = (t) => {
  const base = (window.CSM_CONFIG && window.CSM_CONFIG.ticketBaseUrl) || ''
  return base ? base + t : ''
}

// The picker button carries only (kind, session key) — the menu's contents are derived
// from the live session at CLICK time, never stashed at render time. That matters
// because setHtml skips the DOM rewrite when the markup is unchanged: any render-time
// registry would keep growing on each poll while the DOM held ids from an older render.
function linkMenuAttrs(kind, s) {
  return `data-linkmenu="${kind}" data-linkmenu-key="${escapeHtml(sessionKey(s))}"`
}

// Resolve a picker button back to its menu payload: the session's links, labelled.
function linkMenuFor(s, kind) {
  if (!s) return null
  if (kind === 'ticket') {
    const tickets = ticketsOf(s)
    // The row carries the tracker's own words ("In Review"), because folding them into
    // three of our own would lose the distinction the project actually works with.
    return { kind, head: `Tickets · ${tickets.length}`, notesPath: s.notesPath || '',
      items: tickets.map(t => ({
        label: t, url: ticketUrl(t),
        state: ticketFamilyOf(s, t), word: ticketStatusOf(s, t),
      })) }
  }
  const prs = prLinksOf(s)
  // The number alone, not owner/repo#number: inside a session's own picker the repo is
  // never in question, and the full URL just pushed the state chip off the row.
  return { kind, head: `Pull requests · ${prs.length}`, notesPath: s.notesPath || '',
    items: prs.map(u => ({ label: prNumber(u), url: u, state: prStateOf(u) })) }
}

function ticketPill(s) {
  const tickets = ticketsOf(s)
  // Only show the icon when it can actually open something — i.e. a tracker base URL
  // is configured (Jira, Linear, GitHub Issues, Azure DevOps…). Without one, a dead
  // icon just confuses; the ticket id still shows in the detail meta row.
  if (!tickets.length || !ticketUrl(tickets[0])) return ''
  // The picker for one ticket too — same reason as prPill: its last row is the editor,
  // which is now the only way in.
  const count = tickets.length > 1 ? `<span class="multi-count">${tickets.length}</span>` : ''
  // No status known → the icon stays exactly as it was. Unlike a PR, where `unknown`
  // means "you have not synced", a ticket with no status simply predates the skills
  // writing one — greying every ticket icon to say that would be noise, not information.
  // The state is carried by the ICON'S OWN COLOUR, not by a mark beside it. A second
  // glyph in a button sized for one pushed the icon off centre, and a row of them read
  // as misaligned — which is what it was. `currentColor` in the svg does the rest.
  const fam = ticketFamilyOfSession(s)
  const known = showsState(fam)
  const status = ticketStatusOf(s, tickets[0])
  return `<button class="act pill${tickets.length > 1 ? ' multi' : ''}${known ? ` pr-${fam}` : ''}" ${linkMenuAttrs('ticket', s)} aria-label="${tickets.length} ticket${tickets.length > 1 ? 's' : ''}" data-tip="${tickets.length > 1 ? `${tickets.length} tickets · pick one` : `${escapeHtml(tickets[0])}${status ? ` · ${escapeHtml(status)}` : ''}`}">${ICON_TICKET}${count}</button>`
}

// Ticket as a NUMBER label (e.g. FEAT-1842) for list + card views — the id reads at a
// glance, matching the board's chip. Extra tickets show as a `+N` suffix and turn the
// chip into a picker. Clickable when a tracker URL is configured, a plain label
// otherwise (the detail toolbar uses the compact icon, ticketPill).
function ticketChip(s) {
  const tickets = ticketsOf(s)
  if (!tickets.length) return ''
  const label = escapeHtml(tickets[0])
  const extra = tickets.length > 1 ? `<span class="multi-suffix">+${tickets.length - 1}</span>` : ''
  if (!ticketUrl(tickets[0])) return `<span class="ticket-tag" title="${label}">${label}${extra}</span>`
  if (tickets.length === 1) {
    return `<button class="ticket-tag ticket-chip" data-url="${escapeHtml(ticketUrl(tickets[0]))}" data-tip="${label} · open ticket">${label}</button>`
  }
  return `<button class="ticket-tag ticket-chip multi" ${linkMenuAttrs('ticket', s)} data-tip="${tickets.length} tickets · pick one">${label}${extra}</button>`
}

// ── Pull-request state ──
// Filled by getPrStatus() at startup and by every Sync. Absent = never synced, which
// renders as `unknown` on purpose: showing nothing would read as "this PR has no state",
// when the truth is "we have not asked".
window._prStatus = window._prStatus || {}

// Read through a getter, never captured at load time. A top-level `window.CSMPrState.X`
// here throws when the script tags are ordered wrong, and since this file defines the
// whole renderer, that one TypeError empties the entire window — which is exactly what
// it did. A missing module now costs the PR marks, not the app.
const PR_FALLBACK = {
  GLYPH: {
    open: '<circle cx="12" cy="12" r="4.5" fill="currentColor" stroke="none"/>',
    draft: '<circle cx="12" cy="12" r="5.5"/>',
    merged: '<path d="M6.5 12.5 10.5 16.5 17.5 8"/>',
    closed: '<path d="M7.5 7.5 16.5 16.5"/><path d="M16.5 7.5 7.5 16.5"/>',
    unknown: '<circle cx="12" cy="12" r="5.5" stroke-dasharray="2.4 2.6"/>',
  },
  WORD: { open: 'open', draft: 'draft', merged: 'merged', closed: 'closed', unknown: 'not synced' },
  stateOf: () => 'unknown',
  summaryState: () => 'unknown',
  summaryOf: () => 'unknown',
  ticketStateMap: () => ({}),
  ticketFamily: () => 'unknown',
}
const prState = () => window.CSMPrState || PR_FALLBACK
const PR_GLYPH = PR_FALLBACK.GLYPH
const PR_WORD = PR_FALLBACK.WORD
const prStateOf = (url) => prState().stateOf(window._prStatus, url)
const prStateOfSession = (s) => prState().summaryState(window._prStatus, prLinksOf(s))

// One icon can only speak for a set that agrees. `mixed` and `unknown` both mean
// "say nothing" — no tint, no glyph, no state in the tooltip.
const showsState = (state) => state !== 'mixed' && state !== 'unknown'

// Ticket statuses come from the notes.md frontmatter, written by the session skills —
// the app holds no tracker credentials. The raw status is what gets shown (a project's
// own words); only its colour is folded into the PR families.
const ticketStatusOf = (s, id) => (prState().ticketStateMap(s.ticketStates)[id] || '')
const ticketFamilyOf = (s, id) => prState().ticketFamily(ticketStatusOf(s, id))
function ticketFamilyOfSession(s) {
  return prState().summaryOf(ticketsOf(s).map(t => ticketFamilyOf(s, t)))
}

// The GitHub icon for a session's PRs, tinted by state (mock A): one link opens straight
// away, several show a count badge and open the picker.
function prPill(s) {
  const prs = prLinksOf(s)
  if (!prs.length) return ''
  const state = prStateOfSession(s)
  const speaks = showsState(state)
  // The state is the icon's colour, not a mark beside it — see ticketPill above.
  // `unknown` keeps a signal of its own by being dimmed rather than ringed: a plain
  // icon cannot say whether it has never been synced or whether the PRs disagree.
  // `mixed` stays at the default colour — there the picker is the honest answer.
  const tone = speaks ? ` pr-${state}` : (state === 'unknown' ? ' pr-unknown' : '')
  const count = prs.length > 1 ? `<span class="multi-count">${prs.length}</span>` : ''
  // Always the picker, even for a single PR. It costs one click to reach the link, and
  // buys the row that opens the editor — which is what lets the toolbar drop its own
  // Edit button instead of carrying a second way to do the same thing.
  const what = prs.length > 1 ? `${prs.length} PRs` : escapeHtml(prNumber(prs[0]))
  // The dotted ring used to say "never synced"; with it gone the words have to.
  const tip = speaks ? `${what} · ${PR_WORD[state]}`
    : state === 'unknown' ? `${what} · not synced yet`
    : `${what} · pick one`
  return `<button class="act pill${prs.length > 1 ? ' multi' : ''}${tone}" ${linkMenuAttrs('pr', s)} aria-label="${prs.length} pull request${prs.length > 1 ? 's' : ''}${speaks ? `, ${PR_WORD[state]}` : ''}" data-tip="${tip}">${ICON_GITHUB}${count}</button>`
}


// A session can only be resumed if it has a real session id (UUID-ish, no spaces).
// Placeholders like "to fill" or null mean there's no Claude session to attach to.
function isResumable(sessionId) {
  return !!sessionId && /^[A-Za-z0-9_-]+$/.test(sessionId)
}

// Can we `--resume` this session? Needs a real sessionId AND (for historical
// sessions) an existing transcript — get_historical_sessions sets resumable:false
// when the .jsonl is gone, so resume would fail. Running sessions omit the flag
// (always live → resumable). When false, only Restart (rebuild from notes) works.
function canResume(s) {
  return isResumable(s.sessionId) && s.resumable !== false
}

function notesPill(notesPath) {
  if (!notesPath) return ''
  const folder = notesPath.replace(/\/notes\.md$/, '')
  return `<button class="act pill" aria-label="Open notes folder" data-tip="Open notes folder"
           data-folder="${escapeHtml(folder)}">${svgIcon('<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M16 13H8"/><path d="M16 17H8"/><path d="M10 9H8"/>')}</button>`
}

// Info (ⓘ) button — only shown in the header when the embedded terminal covers the
// info pane. Click pops the session's meta rows over the terminal (terminal stays up).
function infoPill() {
  return `<button class="act" data-info-pop aria-label="Session details" data-tip="Session details">${svgIcon('<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="16" y2="12"/><line x1="12" x2="12.01" y1="8" y2="8"/>')}</button>`
}

// Popover showing the selected session's meta rows (over the embedded terminal).
function closeInfoPopover() {
  const m = document.getElementById('info-pop')
  if (m) m.remove()
  document.removeEventListener('click', infoPopOutside, true)
  document.removeEventListener('keydown', infoPopEsc, true)
}
function infoPopOutside(e) {
  if (!e.target.closest('#info-pop') && !e.target.closest('[data-info-pop]')) closeInfoPopover()
}
function infoPopEsc(e) { if (e.key === 'Escape') closeInfoPopover() }
function openInfoPopover(anchor) {
  closeInfoPopover()
  // The ⓘ button lives in the header shown OVER the embedded terminal, where the
  // selection may have fallen back to the terminal session (selectedKey cleared).
  // Resolve by selectedKey first, then that fallback — else the button does nothing.
  let sel = sessionByKey(window._lastSelectedKey)
  if (!sel && window._terminalSession) sel = window._terminalSession
  if (!sel) return
  const rows = buildMetaRows(sel, activeTab !== 'running')
  const pop = document.createElement('div')
  pop.className = 'info-pop'
  pop.id = 'info-pop'
  pop.innerHTML = `<div class="info-pop-head">Session details</div>` +
    (rows ? `<div class="detail-meta">${rows}</div>` : `<div class="info-pop-empty">No details available</div>`)
  document.body.appendChild(pop)
  positionPopover(pop, anchor)
  setTimeout(() => {
    document.addEventListener('click', infoPopOutside, true)
    document.addEventListener('keydown', infoPopEsc, true)
  }, 0)
}

// ── Link picker popover ──
// Shown when a session has SEVERAL PRs / tickets: pick which one to open. Reuses the
// board menu's geometry + dismiss pattern. The last row opens the editor, so the
// popover is also the way in to attaching another link.
function closeLinkMenu() {
  const m = document.getElementById('link-menu')
  if (m) m.remove()
  document.removeEventListener('click', linkMenuOutside, true)
  document.removeEventListener('keydown', linkMenuEsc, true)
}
function linkMenuOutside(e) {
  if (!e.target.closest('#link-menu') && !e.target.closest('[data-linkmenu]')) closeLinkMenu()
}
function linkMenuEsc(e) { if (e.key === 'Escape') closeLinkMenu() }
function openLinkMenu(anchor, menu) {
  closeLinkMenu()
  const pop = document.createElement('div')
  pop.className = 'board-menu link-menu'
  pop.id = 'link-menu'
  const editLabel = menu.kind === 'pr' ? 'Add / edit PRs…' : 'Add / edit tickets…'
  pop.innerHTML =
    `<div class="board-menu-head">${escapeHtml(menu.head)}</div>` +
    // Each row leads with the same mark the toolbar shows — the source icon tinted by
    // state, with its glyph. One vocabulary in both places, so the picker confirms what
    // the pill already said instead of restating it in words.
    menu.items.map((it, i) =>
      `<button class="board-menu-item" data-link-open="${i}"${it.url ? '' : ' disabled'}>` +
      // No state known → the plain mark, no glyph. A ◌ on every row would announce
      // "unknown" over and over, which is noise rather than information.
      // In a picker each row is one link, so `unknown` is worth stating there too — it
      // is per-PR, not a summary that had to give up.
      ((showsState(it.state) || it.state === 'unknown')
        ? `<span class="menu-mark pr-${it.state}" title="${escapeHtml(it.word || PR_WORD[it.state])}">` +
          `${menu.kind === 'pr' ? ICON_GITHUB : ICON_TICKET}<span class="pr-glyph">${svgIcon(PR_GLYPH[it.state])}</span></span>`
        : `<span class="menu-mark">${menu.kind === 'pr' ? ICON_GITHUB : ICON_TICKET}</span>`) +
      `<span class="board-menu-name">${escapeHtml(it.label)}</span>` +
      // A ticket shows its tracker's own status word; a PR's state is already in the mark.
      (it.word ? `<span class="menu-status">${escapeHtml(it.word)}</span>` : '') +
      `</button>`
    ).join('') +
    // Editing needs a writable notes.md — an unmanaged session has none.
    (menu.notesPath
      ? `<div class="board-menu-sep"></div><button class="board-menu-item link-menu-edit">${editLabel}</button>`
      : '')
  document.body.appendChild(pop)
  positionPopover(pop, anchor)
  pop.querySelectorAll('[data-link-open]').forEach(btn => {
    btn.addEventListener('click', () => {
      const it = menu.items[Number(btn.dataset.linkOpen)]
      if (it && it.url) window.api.openExternal(it.url)
      closeLinkMenu()
    })
  })
  const edit = pop.querySelector('.link-menu-edit')
  if (edit) {
    edit.addEventListener('click', () => {
      closeLinkMenu()
      openEditRefs(menu.notesPath)
    })
  }
  setTimeout(() => {
    document.addEventListener('click', linkMenuOutside, true)
    document.addEventListener('keydown', linkMenuEsc, true)
  }, 0)
}

// ── Inline link editor ──
// One entry per line → window.api.setPrLinks / setTickets (which rewrite the notes.md
// frontmatter). A textarea rather than N inputs: it makes "paste the second PR on a new
// line" the whole interaction, and reordering (the first line is the primary shown on
// the card) is just editing text. Empty box = clear them all. Reuses the outside-click /
// Esc dismiss pattern.
// Editing a session's references. One dialog for every editable field, opened by the
// single ✎ in the detail toolbar — previously each field had its own ✎ + popover, which
// turned that row into a wall of buttons. Values are one per line; the first is the
// primary shown on the card, and an empty box clears the field.
const LINK_EDITORS = {
  pr: {
    invalid: (v) => (typeof isPrUrl === 'function' && !isPrUrl(v)) ? `Not a GitHub PR URL: ${v}` : '',
    save: (notesPath, values) => window.api.setPrLinks(notesPath, values),
    current: (s) => prLinksOf(s),
  },
  ticket: {
    invalid: (v) => /^[A-Za-z][A-Za-z0-9]*-[0-9]+$/.test(v) ? '' : `Not a ticket id: ${v}`,
    save: (notesPath, values) => window.api.setTickets(notesPath, values),
    current: (s) => ticketsOf(s),
  },
}

const editRefsModal = () => document.getElementById('edit-refs-modal')
let editRefsNotes = ''

// Resolve the session being edited from its notes.md — the same path the button carries.
function sessionForNotes(notesPath) {
  const pool = window._lastSessions || []
  return pool.find(x => (x.notesPath || '') === notesPath) || sessionByKey(notesPath)
}

function openEditRefs(notesPath) {
  const dlg = editRefsModal()
  if (!dlg) return
  editRefsNotes = notesPath
  const s = sessionForNotes(notesPath) || {}
  document.getElementById('edit-tickets').value = LINK_EDITORS.ticket.current(s).join('\n')
  document.getElementById('edit-prs').value = LINK_EDITORS.pr.current(s).join('\n')
  const err = document.getElementById('edit-refs-error')
  if (err) err.hidden = true
  dlg.showModal()
}

// Split a textarea into trimmed, non-empty lines.
const editRefsLines = (v) => String(v || '').split('\n').map(x => x.trim()).filter(Boolean)

async function saveEditRefs() {
  const err = document.getElementById('edit-refs-error')
  const tickets = editRefsLines(document.getElementById('edit-tickets').value)
  const prs = editRefsLines(document.getElementById('edit-prs').value)
  // Validate everything before writing anything — a half-applied save would leave the
  // notes.md disagreeing with what the box showed.
  const bad = [...tickets.map(v => LINK_EDITORS.ticket.invalid(v)),
               ...prs.map(v => LINK_EDITORS.pr.invalid(v))].find(Boolean)
  if (bad) { if (err) { err.textContent = bad; err.hidden = false } return }
  // Sequential, NOT Promise.all: both commands read-modify-write the same notes.md, so
  // running them together made the second one start from the pre-edit content and drop
  // the first one's change. The ticket write must see the PR write already applied.
  const results = [await LINK_EDITORS.ticket.save(editRefsNotes, tickets)]
  results.push(await LINK_EDITORS.pr.save(editRefsNotes, prs))
  const failed = results.find(r => r && r.ok === false)
  if (failed) { if (err) { err.textContent = failed.error || 'Could not save.'; err.hidden = false } return }
  editRefsModal().close()
  if (window.refreshSessions) window.refreshSessions()
}

document.addEventListener('DOMContentLoaded', () => {
  const cancel = document.getElementById('edit-refs-cancel')
  const save = document.getElementById('edit-refs-save')
  if (cancel) cancel.addEventListener('click', () => editRefsModal().close())
  if (save) save.addEventListener('click', saveEditRefs)
})

// Opens a small menu to pick which board column the session goes in (or to remove
// it). Lives in the detail Actions toolbar; accent-filled when already on the board.
function boardPill(s) {
  const key = sessionKey(s)
  if (!key) return ''
  const placed = !!(window.CSMBoard && CSMBoard.load().placements[key])
  return `<button class="act ${placed ? 'act-primary' : ''}" data-board-menu="${escapeHtml(key)}"
           aria-label="${placed ? 'On the board' : 'Add to board'}" data-tip="${placed ? 'On the board — click to move or remove' : 'Add to a board column'}">${svgIcon('<path d="M6 5v11"/><path d="M12 5v6"/><path d="M18 5v14"/>')}</button>`
}

// Popover menu anchored under the board button: lists the visible columns (current
// one checked) and, when placed, a Remove item. Picking one places/moves/removes the
// session, then refreshes the detail pill and the board if it's open.
function closeBoardMenu() {
  const m = document.getElementById('board-menu')
  if (m) m.remove()
  document.removeEventListener('click', boardMenuOutside, true)
  document.removeEventListener('keydown', boardMenuEsc, true)
}
function boardMenuOutside(e) {
  if (!e.target.closest('#board-menu') && !e.target.closest('[data-board-menu]')) closeBoardMenu()
}
function boardMenuEsc(e) { if (e.key === 'Escape') closeBoardMenu() }
// Places, moves (columnId) or removes (null) a session on the board, then refreshes the
// detail pill and the board if it is open.
function moveOnBoard(key, columnId) {
  if (!window.CSMBoard) return
  const s = CSMBoard.load()
  CSMBoard.save(columnId ? CSMBoard.placeSession(s, key, columnId) : CSMBoard.unplaceSession(s, key))
  const sel = sessionByKey(window._lastSelectedKey)
  if (sel && window.renderDetailPanel) renderDetailPanel(sel, activeTab)
  if (window.viewMode === 'board' && window.renderBoard) window.renderBoard()
}
function openBoardMenu(anchor, key) {
  closeBoardMenu()
  if (!window.CSMBoard) return
  const st = CSMBoard.load()
  const current = st.placements[key] || null
  const cols = st.columns.filter(c => !c.hidden)
  const items = cols.map(c => {
    const on = c.id === current
    const tint = /^#[0-9a-fA-F]{6}$/.test(c.color || '') ? ` style="color:${c.color}"` : ''
    return `<button class="board-menu-item${on ? ' active' : ''}" data-col="${escapeHtml(c.id)}">
      <span class="board-menu-check">${on ? '✓' : ''}</span>
      <span class="board-menu-name"${tint}>${escapeHtml(c.name)}</span></button>`
  }).join('')
  const remove = current
    ? `<div class="board-menu-sep"></div><button class="board-menu-item board-menu-remove" data-remove="1">Remove from board</button>`
    : ''
  const menu = document.createElement('div')
  menu.className = 'board-menu'
  menu.id = 'board-menu'
  menu.innerHTML = `<div class="board-menu-head">${current ? 'Move to column' : 'Add to column'}</div>${items}${remove}`
  document.body.appendChild(menu)
  positionPopover(menu, anchor)
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('.board-menu-item'); if (!item) return
    closeBoardMenu()
    moveOnBoard(key, item.dataset.remove ? null : item.dataset.col)
  })
  // Defer the dismiss listeners so the opening click doesn't immediately close it.
  setTimeout(() => {
    document.addEventListener('click', boardMenuOutside, true)
    document.addEventListener('keydown', boardMenuEsc, true)
  }, 0)
}

// ── Open actions (Option A): destination toggle + Resume/Restart verbs ──
// The toggle is a sticky pref (window.getOpenIn); both verbs honour it. Resume only
// when the transcript is present; Restart whenever a notes slug exists.
function destinationToggle() {
  const dest = (window.getOpenIn && window.getOpenIn()) || 'embedded'
  const kbd = svgIcon('<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>')
  const ext = svgIcon('<path d="M21 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6"/><path d="m21 3-9 9"/><path d="M15 3h6v6"/>')
  const seg = (val, label, glyph) =>
    `<button type="button" class="open-dest ${dest === val ? 'active' : ''}" data-open-dest="${val}" data-tip="Open sessions in ${label}">${glyph}${label}</button>`
  return `<span class="open-toggle">${seg('embedded', 'Embedded', kbd)}${seg('terminal', 'Terminal', ext)}</span>`
}
function resumeBtn(s) {
  if (!canResume(s)) return ''
  return `<button class="act-verb primary" data-open-resume data-session="${escapeHtml(s.sessionId)}" data-cwd="${escapeHtml(s.cwd || '')}" data-notes="${escapeHtml(s.notesPath || '')}"
           data-tip="Resume this session">${svgIcon('<polygon points="6 3 20 12 6 21 6 3"/>')}Resume</button>`
}
// Restart rebuilds the session from its notes instead of its transcript. It is only
// offered when Resume is NOT possible (no session id, or the .jsonl is gone) — where
// Resume works it is strictly better, and a compaction already resets the context, so
// two buttons only made the choice harder.
// Close as a labelled verb, for the detail panel's Actions row. The list card carries the
// same action as a hover icon; here it sits next to Resume, which is where you look after
// deciding a stale session is done.
function closeVerb(s) {
  if (!s.notesPath || s.state !== 'stale') return ''
  return `<button class="act-verb" ${closeAttrs(s)}
           data-tip="Wrap it up and move it to Closed">${svgIcon('<path d="M21.801 10A10 10 0 1 1 17 3.335"/><path d="m9 11 3 3L22 4"/>')}Close</button>`
}

function restartBtn(s) {
  if (canResume(s) || s.collab) return ''
  const slug = slugOf(s)
  if (!slug) return ''
  return `<button class="act-verb" data-open-restart data-restore-slug="${escapeHtml(slug)}" data-restore-sid="${escapeHtml(s.sessionId || '')}" data-cwd="${escapeHtml(s.cwd || '')}" data-notes="${escapeHtml(s.notesPath || '')}"
           data-tip="Restart from notes">${svgIcon('<path d="M3 12a9 9 0 1 0 9-9 9 9 0 0 0-6.36 2.64L3 8"/><path d="M3 3v5h5"/>')}Restart</button>`
}

// The thread of a collab 0.21.0 ran (the headless collab is gone): one entry per turn, a
// review's findings under it. Read-only; these sessions are all closed.
function collabSection(s) {
  if (!s.collab) return ''
  const items = []
  for (const line of String(s.collabThread || '').split('\n')) {
    const top = /^- (.*)$/.exec(line)
    const sub = /^\s+- (.*)$/.exec(line)
    if (top) items.push({ text: top[1], findings: [] })
    else if (sub && items.length) items[items.length - 1].findings.push(sub[1])
  }
  const rows = items.map(it => `<li class="collab-turn"><div>${escapeHtml(it.text)}</div>${it.findings.length ? `<ul class="collab-findings">${it.findings.map(f => `<li>${escapeHtml(f)}</li>`).join('')}</ul>` : ''}</li>`).join('')
  const empty = !rows ? '<div class="detail-activity">No turn was recorded.</div>' : ''
  return detailSection('Collab thread', `${empty}<ol class="collab-thread">${rows}</ol>`)
}

function renderDetailPanel(s, tab = 'running') {
  const headerEl   = document.getElementById('detail-header')
  const infoEl     = document.getElementById('detail-info-pane')

  if (!s) {
    setHtml(headerEl, '')
    setHtml(infoEl, '<div class="detail-empty">← Select a session</div>')
    return
  }

  // A stale (idle) session lives in the Running tab but has no live pid — render it like
  // a historical record (Restart/Resume/Archive, "Started" meta) with an IDLE badge (the
  // ageBadge pill carries the "how long" signal elsewhere; no anxious "STALE" wording).
  const stale = s.state === 'stale'
  const isHistorical = s.state ? s.state !== 'active' : (tab !== 'running')
  const statusStr = stale
    ? 'IDLE'
    : isHistorical
      ? (s.historyStatus === 'archived' ? 'ARCHIVED' : 'CLOSED')
      : statusLabel(s.status)
  const dotClass = stale ? 'stale' : (isHistorical ? 'historical' : (s.status || 'idle'))

  // Header: dot + name + (status badge only when it says something — IDLE is noise,
  // the dot colour already conveys it; busy/waiting + historical CLOSED/ARCHIVED stay).
  // The terminal toggle now lives in Actions as an icon.
  // While the embedded terminal covers the info pane, the reference actions (ticket /
  // PR / notes / board) ride on the title line; the name (flex:1) ellipsizes to make room.
  const showBadge = isHistorical || (!!s.status && s.status !== 'idle')
  const termOpen = window.getTerminalVisible && window.getTerminalVisible()
  // Edit is the fallback, not a second door: the ticket and PR pickers each end in
  // "Add / edit…", so the button only earns its place when NEITHER picker exists —
  // a session with nothing attached, which is exactly when you need to attach the first
  // one (a PR opened mid-session lands in notes.md only at the next /save-session).
  const hasPickers = !!(prPill(s) || ticketPill(s))
  const editBtn = (s.notesPath && !hasPickers)
    ? `<button class="act" data-edit-refs="${escapeHtml(s.notesPath)}" aria-label="Attach a PR or ticket" data-tip="Attach a PR or ticket">${svgIcon('<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>')}</button>`
    : ''
  const sync = syncBtn(s)
  const headerActions = termOpen
    ? [infoPill(), ticketPill(s), prPill(s), sync, notesPill(s.notesPath), boardPill(s), editBtn].filter(Boolean).join('')
    : ''
  setHtml(headerEl, `
    <div class="detail-header-row">
      <span class="detail-status-dot ${dotClass}"></span>
      <h1 class="detail-name" title="${escapeHtml(s.name)}">${escapeHtml(displayName(s))}</h1>
      ${showBadge ? `<span class="detail-status-badge ${isHistorical ? 'historical' : ''}">${statusStr}</span>` : ''}
      ${headerActions ? `<div class="header-actions">${headerActions}</div>` : ''}
      <button class="drawer-ctl drawer-detach" title="Detach into its own window"
              data-key="${escapeHtml(sessionKey(s))}">◳</button>
      <button class="drawer-ctl drawer-close" title="Close" onclick="window.closeDrawer()">✕</button>
    </div>
  `)

  // Info pane content
  const metaRows = buildMetaRows(s, isHistorical)

  const goalSection = s.goal ? detailSection('Goal', `<div class="detail-goal">${escapeHtml(s.goal)}</div>`) : ''

  // "Summary" = the latest Session-history summary (written by /save-session or
  // /close-session), for running and historical alike. Raw transcript output is no longer
  // shown; hidden entirely when there's no summary yet.
  const activitySection = s.lastSummary
    ? detailSection('Summary', `<div class="detail-activity">${escapeHtml(s.lastSummary)}</div>`)
    : ''

  const nextStepsSection = s.nextSteps
    ? detailSection('Next steps', `<div class="detail-next-steps">${renderMarkdown(s.nextSteps)}</div>`)
    : ''

  // Icon toolbar: embedded terminal (primary) first, then external terminal, then
  // ticket / PR / restart / notes — each only when relevant.
  // Launch actions grouped first (resume embedded · resume external · restart),
  // then the reference actions (ticket · PR · notes).
  // Launch cluster: destination toggle + Resume/Restart (Option A) — replaces the
  // old mixed icons (embedded/iterm × resume/restart). Then a separator, then the
  // reference actions (ticket / PR / notes / board).
  const resume = resumeBtn(s)
  const restart = restartBtn(s)
  const close = closeVerb(s)
  // Only show the destination toggle when there's at least one launch verb to apply it
  // to — Close is not one, it never opens a terminal.
  const launch = (resume || restart || close)
    ? [(resume || restart) ? destinationToggle() : '', resume, restart, close].filter(Boolean).join('')
    : ''
  // The ticket / PR icons belong here even though the meta rows list the same links:
  // those rows sit at the top of a pane you have usually scrolled past by the time you
  // reach this row, so dropping them from the toolbar simply lost the shortcut.
  const iv = inviteVerdict(s)
  const invite = iv.hidden ? '' : iv.why
    ? `<button type="button" class="act-verb" disabled data-tip="${escapeHtml(iv.why)}">Invite models</button>`
    : `<button type="button" class="act-verb" data-invite-models="${escapeHtml(s.notesPath)}" data-tip="Let other models read this session and advise its agent">Invite models</button>`
  const refs = [ticketPill(s), prPill(s), sync, notesPill(s.notesPath), boardPill(s), editBtn, invite].filter(Boolean).join('')
  // The pinned set closes the row: the user's own skills, after the app's fixed verbs.
  const pins = s.collab ? '' : pinSlotsHtml('session', pinCtxFor(s))
  const actions = launch + (launch && refs ? '<span class="act-sep"></span>' : '') + refs +
    (pins ? '<span class="act-sep"></span>' + pins : '')

  setHtml(infoEl, `
    ${metaRows ? `<div class="detail-meta">${metaRows}</div>` : ''}
    ${goalSection}
    ${otherModelsSection(s)}
    ${collabSection(s)}
    ${activitySection}
    ${nextStepsSection}
    ${actions ? detailSection('Actions', `<div class="acts">${actions}</div>`) : ''}
  `)
  fillOtherModels(s)
}

// ── Pinned skills ────────────────────────────────────────────────────────────────
// Three slots in the titlebar (global, headless from home) and three in a session's
// Actions row. Where a session one runs is decided by state, not by the user — see
// lib/skill-launch-model.js for why typing into a busy session is the failure to avoid.
const PIN_MAX = 5
const ICON_PIN_PLUS = svgIcon('<path d="M12 5v14"/><path d="M5 12h14"/>')

function pinnedSkills(scope) {
  const p = (window.CSM_CONFIG && window.CSM_CONFIG.pinnedSkills) || {}
  const list = Array.isArray(p[scope]) ? p[scope] : []
  // Dense and capped. Dropping blanks also migrates a config written by the earlier
  // fixed-slot version, which stored an unused slot as an empty string.
  return list.filter(n => typeof n === 'string' && n).slice(0, PIN_MAX)
}

// One slot. An empty one is a `+` that opens the picker; a filled one runs its skill and
// says, in its tooltip, where it will run before it runs.
function pinSlotHtml(scope, index, name, ctx) {
  const L = window.CSMSkillLaunch
  // The right-click menu is the only way to replace or unpin, so the tooltip has to
  // carry it — an affordance nobody can see needs to be said somewhere.
  const tip = name ? `${L.tooltip(name, ctx)} · right-click to replace or unpin` : L.tooltip(name, ctx)
  const blocked = !!name && L.decide(name, ctx).mode === 'blocked'
  const label = name ? `<span class="pin-label">${escapeHtml(L.clean(name))}</span>` : ICON_PIN_PLUS
  return `<button class="act pin-slot${name ? '' : ' empty'}${blocked ? ' blocked' : ''}"
    data-pin-run="${scope}" data-pin-index="${index}" data-pin-skill="${escapeHtml(name || '')}"
    ${blocked ? 'aria-disabled="true"' : ''} data-tip="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}">${label}</button>`
}

// The pinned skills, then a single empty slot to add the next one — never a row of
// identical "+" buttons. The invitation disappears once PIN_MAX are pinned; from there
// the right-click menu is how a slot is replaced or freed.
function pinSlotsHtml(scope, ctx) {
  const list = pinnedSkills(scope)
  const slots = list.map((n, i) => pinSlotHtml(scope, i, n, ctx))
  if (list.length < PIN_MAX) slots.push(pinSlotHtml(scope, list.length, '', ctx))
  return slots.join('')
}

// The titlebar set: no session, so every run is headless from home.
function renderGlobalPins() {
  const host = document.getElementById('pin-global')
  if (host) host.innerHTML = pinSlotsHtml('global', {})
}

// The terminal a session's pinned skills are typed into, or null. Found by notes.md
// first: a +New terminal is keyed by notesPath and a resumed one by an older sid, so a
// lookup by the current sessionId alone misses both.
function pinTerminalKey(s) {
  return (window.liveTerminalKeyFor && window.liveTerminalKeyFor(s.sessionId, s.notesPath)) || null
}

// The context a session's slots are judged against: an open terminal plus its live status.
function pinCtxFor(s) {
  return {
    hasTerminal: !!pinTerminalKey(s),
    status: s.state === 'active' ? (s.status || 'idle') : '',
    sessionId: s.sessionId || '',
  }
}

// Run one slot: type it into the session's terminal, or run it headless and report.
async function runPinnedSkill(btn) {
  const L = window.CSMSkillLaunch
  const scope = btn.dataset.pinRun
  const name = btn.dataset.pinSkill
  if (!name) return openSkillPicker(scope, Number(btn.dataset.pinIndex))
  const s = scope === 'session' ? sessionByKey(window._lastSelectedKey) : null
  if (s && s.collab) { if (window.showBanner) window.showBanner('Pinned skills run in a session with a terminal; a collab has none.'); return }
  if (agentOf(s)) { if (window.showBanner) window.showBanner(`Pinned skills run in Claude Code sessions only for now — this one runs in ${AGENT_NAMES[agentOf(s)]}.`); return }
  const ctx = scope === 'session' ? (s ? pinCtxFor(s) : {}) : {}
  const d = L.decide(name, ctx)
  if (d.mode === 'blocked') { if (window.showBanner) window.showBanner(d.reason); return }
  if (d.mode === 'terminal') {
    // The pane may be backgrounded; the pty takes the line either way, so say where it went
    // rather than yanking the view around behind the user.
    window.api.ptyInput(pinTerminalKey(s), d.input)
    if (window.showBanner) window.showBanner(`/${L.clean(name)} sent to ${s.name || 'the session'}'s terminal.`)
    return
  }
  if (btn.classList.contains('busy')) return          // a second click must not fire it twice
  btn.classList.add('busy')
  const cwd = (s && s.cwd) || ''
  try {
    const res = await window.api.runSkill(L.clean(name), cwd, d.resume)
    if (window.showBanner) window.showBanner(`/${L.clean(name)} — ${(res && res.summary) || 'done'}`)
  } catch (err) {
    if (window.showBanner) window.showBanner(`/${L.clean(name)} failed: ${err}`)
  } finally {
    btn.classList.remove('busy')
  }
}

// ── A group's colour ──
// Offered from the group header, between the count and the rename pencil. The app's look
// accents come first (looks.js); the palette under them is there because seven accents
// were too few to tell groups apart.
function closeGroupColorMenu() {
  const m = document.getElementById('group-color-menu')
  if (m) m.remove()
  document.removeEventListener('click', groupColorOutside, true)
  document.removeEventListener('keydown', groupColorEsc, true)
}
function groupColorOutside(e) { if (!e.target.closest('#group-color-menu')) closeGroupColorMenu() }
function groupColorEsc(e) { if (e.key === 'Escape') closeGroupColorMenu() }

function openGroupColorMenu(anchor, category, gid) {
  closeGroupColorMenu()
  const st = window.CSMListOrg.load()
  const g = ((st.categories[category] || {}).groups || {})[gid]
  if (!g) return
  const looks = window.CSM_LOOKS || []
  const swatch = (hex, label, on) =>
    `<button class="board-menu-item" data-set-color="${escapeHtml(hex)}">` +
    `<span class="board-menu-check">${on ? '✓' : ''}</span>` +
    `<span class="group-color-dot" style="--swatch:${hex || 'transparent'}"></span>` +
    `<span class="board-menu-name">${escapeHtml(label)}</span></button>`
  const cur = (g.color || '').toLowerCase()
  const rows = [swatch('', 'Inherit the category', !g.color)]
    .concat(looks.map(l => swatch(l.accent, l.name, cur === l.accent.toLowerCase())))
  const palette = (window.CSMBoard && window.CSMBoard.swatches ? window.CSMBoard.swatches() : [])
    .map(hex => `<button class="group-palette-swatch ${cur === hex ? 'on' : ''}" data-set-color="${hex}" style="--swatch:${hex}" title="${hex}" aria-label="Colour ${hex}"></button>`)
  if (palette.length) rows.push('<div class="board-menu-sep"></div>', `<div class="group-palette">${palette.join('')}</div>`)
  const menu = document.createElement('div')
  menu.className = 'board-menu'
  menu.id = 'group-color-menu'
  menu.innerHTML = `<div class="board-menu-head">${escapeHtml(truncate(g.name, 24))}</div>${rows.join('')}`
  document.body.appendChild(menu)
  positionPopover(menu, anchor)
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('[data-set-color]'); if (!item) return
    window.CSMListOrg.save(window.CSMListOrg.setGroupColor(window.CSMListOrg.load(), category, gid, item.dataset.setColor))
    closeGroupColorMenu()
    if (window.fetchAndRender) window.fetchAndRender(false)
  })
  setTimeout(() => {
    document.addEventListener('click', groupColorOutside, true)
    document.addEventListener('keydown', groupColorEsc, true)
  }, 0)
}

// ── A session's actions, on right-click ──
// The same actions the card and the detail panel already offer, as a menu. Each row
// carries the SAME class and data-* attributes as the button it mirrors, so the existing
// delegated handlers run it — the menu adds a surface, never a second implementation of
// close/archive/delete (which carry confirmations this must not bypass).
function closeSessionMenu() {
  const m = document.getElementById('session-menu')
  if (m) m.remove()
  document.removeEventListener('click', sessionMenuOutside, true)
  document.removeEventListener('keydown', sessionMenuEsc, true)
}
function sessionMenuOutside(e) { if (!e.target.closest('#session-menu')) closeSessionMenu() }
function sessionMenuEsc(e) { if (e.key === 'Escape') closeSessionMenu() }

function sessionMenuRows(s) {
  // `cls` is how the row reaches its handler: the delegated listeners key on these
  // classes and data-* attributes, so a row IS the button, rendered differently. The
  // borrowed appearance is reset in CSS (.board-menu .board-menu-item) — .pin-btn is
  // opacity:0 until its card is hovered, which made this row invisible.
  const row = (cls, attrs, label, why) =>
    `<button class="board-menu-item ${cls}" ${attrs}${why ? ` disabled title="${escapeHtml(why)}"` : ''}>${label}</button>`
  const sep = '<div class="board-menu-sep"></div>'
  const rows = []

  // Where the work happens
  if (s.collab) {
    // Its agents run headless: nothing to resume, restart, open or pause in a terminal.
    const why = 'A collab has no terminal: its agents run headless'
    rows.push(row('', '', 'Resume in terminal', why), row('', '', 'Open in external terminal', why), row('', '', 'Pause', why))
  } else if (canResume(s)) {
    rows.push(row('terminal-toggle-btn',
      `data-session="${escapeHtml(s.sessionId)}" data-cwd="${escapeHtml(s.cwd || '')}" data-notes="${escapeHtml(s.notesPath || '')}"`,
      'Resume in terminal'))
  } else {
    const slug = slugOf(s)
    rows.push(slug
      ? row('terminal-toggle-btn',
          `data-session="${escapeHtml(s.sessionId || slug)}" data-cwd="${escapeHtml(s.cwd || '')}" data-restart-slug="${escapeHtml(slug)}" data-notes="${escapeHtml(s.notesPath || '')}"`,
          'Restart from notes')
      : row('', '', 'Resume in terminal', 'No transcript and no notes folder to restart from'))
  }
  if (!s.collab) {
    // The external terminal runs `claude --resume`: only a resumable Claude Code session.
    rows.push(agentOf(s)
      ? row('', '', 'Open in external terminal', `${AGENT_NAMES[agentOf(s)]} sessions run in the app's terminal`)
      : !s.cwd
        ? row('', '', 'Open in external terminal', 'This session has no working directory')
        : canResume(s)
          ? row('pill', `data-cwd="${escapeHtml(s.cwd)}" data-session="${escapeHtml(s.sessionId)}" data-notes="${escapeHtml(s.notesPath || '')}"`, 'Open in external terminal')
          : row('', '', 'Open in external terminal', 'No conversation to resume in a terminal'))
    rows.push(canPause(s)
      ? row('pause-btn', `data-pause-sid="${escapeHtml(s.sessionId || '')}" data-pause-notes="${escapeHtml(s.notesPath || '')}"`, 'Pause')
      : row('', '', 'Pause', 'Nothing to pause — no terminal is open for this session'))
  }

  // Its references and its place in the list
  rows.push(sep)
  const prs = prLinksOf(s)
  rows.push((prs.length || ticketsOf(s).length)
    ? row('', `data-sync-prs="${escapeHtml(prs.join(' '))}" data-sync-notes="${escapeHtml(s.notesPath || '')}" data-sync-cwd="${escapeHtml(s.cwd || '')}"`,
        'Sync tickets and pull requests')
    : row('', '', 'Sync tickets and pull requests', 'This session has no ticket and no pull request'))
  rows.push(row('', `data-open-board="${escapeHtml(sessionKey(s))}"`, 'Add to board…'))
  if (canPin(s)) rows.push(row('pin-btn', `data-pin-key="${escapeHtml(sessionKey(s))}"`,
    isPinnedSession(s) ? 'Unpin from the top' : 'Pin to the top'))
  const iv = inviteVerdict(s)
  if (!iv.hidden) rows.push(iv.why ? row('', '', 'Invite models…', iv.why) : row('', `data-invite-models="${escapeHtml(s.notesPath)}"`, 'Invite models…'))
  if (!iv.hidden && advisorsOf(s).length) rows.push(row('', `data-dismiss-models="${escapeHtml(s.notesPath)}"`, 'Dismiss models'))

  // Where its files are
  rows.push(sep)
  if (s.cwd) rows.push(row('', `data-folder="${escapeHtml(s.cwd)}"`, 'Reveal the code folder'))
  if (s.notesPath) {
    rows.push(row('', `data-folder="${escapeHtml(s.notesPath.replace(/\/notes\.md$/, ''))}"`, 'Reveal the notes folder'))
  }

  // Lifecycle. Always listed, disabled with the reason when the state forbids it — an
  // action you cannot find is worse than one you can see is not available yet.
  rows.push(sep)
  rows.push(canClose(s)
    ? row('', closeAttrs(s), 'Close session')
    : row('', '', 'Close session', s.state === 'active' ? 'Still running — pause or let it finish first' : 'Only a stale session can be closed'))
  rows.push(canArchive(s)
    ? row('archive-btn', `data-archive-notes="${escapeHtml(s.notesPath)}" data-archive-name="${escapeHtml(s.name || '')}"`, 'Archive')
    : row('', '', 'Archive', 'Only a closed session can be archived'))
  rows.push(canDelete(s)
    ? row('delete-btn board-menu-remove',
        `data-delete-notes="${escapeHtml(s.notesPath)}" data-delete-name="${escapeHtml(s.name || '')}" data-delete-id="${escapeHtml(s.sessionId || slugOf(s) || '')}"`,
        'Delete — move to Trash')
    : row('', '', 'Delete — move to Trash', 'Only an archived session can be deleted'))
  return rows.join('')
}

// ── Other models ──
// A session's agent consults invited models read-only through ao_ask.py. The app writes who
// is invited (advisors_set), types the invitation into the session's terminal, and shows
// the thread of consultations (other_models).
const OM = () => window.CSMOtherModels
function advisorsOf(s) { return (s && Array.isArray(s.advisors)) ? s.advisors : [] }
function omChip(s) {
  const list = advisorsOf(s)
  const t = OM() ? OM().chip(list) : ''
  return t ? `<span class="om-chip" title="Other models invited: ${escapeHtml(list.map(a => a.label).join(', '))}">${escapeHtml(t)}</span>` : ''
}
window.omChip = omChip

// Whether the invitation can be typed into the session's terminal now: `{ key }` (its
// embedded terminal), `{ external: true }` (a terminal the app cannot type into), `{ why }`,
// or `{ hidden: true }` for a session that is not open — models are invited into a session
// that runs, never before it starts (her words, 2026-09-30: "ça n'a juste pas de sens").
// The same verdict pinned skills get: never type into a turn or an answer.
function inviteVerdict(s) {
  if (!s || !s.notesPath || s.collab || s.state !== 'active') return { hidden: true }
  const key = pinTerminalKey(s)
  if (key) {
    const d = window.CSMSkillLaunch.decide('invite', { hasTerminal: true, status: s.state === 'active' ? (s.status || 'idle') : '' })
    return d.mode === 'blocked' ? { why: d.reason } : { key }
  }
  return { external: true }
}

function sessionByNotes(notesPath) {
  return (window._lastSessions || []).find(x => x.notesPath === notesPath) || null
}

// Type `text` into a session's terminal as a paste, then Enter in a second write.
function typeIntoTerminal(key, text) {
  const [paste, enter] = OM().pasteThenEnter(text)
  window.api.ptyInput(key, paste)
  setTimeout(() => window.api.ptyInput(key, enter), 200)
}

const OM_SUGGEST = 'csm.inviteModels'
function omSuggestions() { try { return JSON.parse(localStorage.getItem(OM_SUGGEST) || '{}') || {} } catch { return {} } }
function omRemember(list) {
  const seen = omSuggestions()
  for (const i of list) {
    if (!i.model || i.cli === 'claude') continue
    seen[i.cli] = [i.model, ...(seen[i.cli] || []).filter(m => m !== i.model)].slice(0, 8)
  }
  try { localStorage.setItem(OM_SUGGEST, JSON.stringify(seen)) } catch { /* ignore */ }
}

function omRowHtml(cli, avail, n, cur, second) {
  const names = { claude: 'Claude', codex: 'GPT (Codex)', copilot: 'Copilot' }
  const usable = avail && avail.found && avail.supported
  const hint = avail && avail.found && !avail.supported ? avail.hint : (!avail || !avail.found ? `${cli} is not installed` : '')
  let model
  if (cli === 'claude') {
    const opts = (window.CLAUDE_MODELS || []).map(([id, label]) => `<option value="${escapeHtml(id)}"${cur && cur.model === id ? ' selected' : ''}>${escapeHtml(label || 'Default model')}</option>`).join('')
    model = `<select aria-label="Claude model" ${usable ? '' : 'disabled'}>${opts}</select>`
  } else {
    const list = `om-suggest-${cli}`
    const sug = (omSuggestions()[cli] || []).map(m => `<option value="${escapeHtml(m)}"></option>`).join('')
    model = `<input type="text" aria-label="${names[cli]} model" placeholder="${cli === 'copilot' ? 'auto' : 'default model'}" value="${escapeHtml((cur && cur.model) || '')}" list="${list}" spellcheck="false" autocomplete="off" ${usable ? '' : 'disabled'}><datalist id="${list}">${sug}</datalist>`
  }
  return `<div class="om-row" data-om-row="${cli}" data-om-n="${n}">
    <label class="om-pick"><input type="checkbox" ${usable ? '' : 'disabled'}${cur && usable ? ' checked' : ''}> ${names[cli]}${n > 1 ? ' (2)' : ''}</label>
    ${model}
    ${usable && n === 1 && cli !== 'claude' && !second ? `<button type="button" class="om-more" data-om-more="${cli}" title="Invite ${names[cli]} a second time, with another model">+</button>` : '<span class="om-more-gap"></span>'}
    ${hint ? `<small class="field-hint">${escapeHtml(hint)}</small>` : ''}
  </div>`
}

// The picked rows of a list built by omRowHtml, as invitees, or `{ error }`.
function omCollect(container) {
  const rows = [...container.querySelectorAll('.om-row')].filter(r => r.querySelector('input[type="checkbox"]').checked)
    .map(r => ({ cli: r.dataset.omRow, model: String((r.querySelector('select, input[type="text"]') || {}).value || '').trim() }))
  if (!rows.length) return { list: [] }
  const bad = rows.find(r => !OM().validModel(r.model))
  if (bad) return { error: `"${bad.model}" is not a model name: letters, digits and . _ : / [ ] - only, starting with a letter or digit.` }
  return { list: OM().withIds(rows, window.CLAUDE_MODELS) }
}

// One row per CLI (two when two of its models are invited), checked with the models
// already invited: inviting again edits the list, it does not silently replace it.
function omRowsHtml(avail, current) {
  const by = (cli) => (avail || []).find(a => a.agent === cli)
  return ['claude', 'codex', 'copilot'].map(c => {
    const cur = (current || []).filter(i => i.cli === c)
    return omRowHtml(c, by(c), 1, cur[0], !!cur[1]) + (cur[1] ? omRowHtml(c, by(c), 2, cur[1]) : '')
  }).join('')
}

function omWireMore(container, avail) {
  const by = (cli) => (avail || []).find(a => a.agent === cli)
  container.querySelectorAll('[data-om-more]').forEach(b => { b.onclick = () => {
    const cli = b.dataset.omMore
    b.closest('.om-row').insertAdjacentHTML('afterend', omRowHtml(cli, by(cli), 2))
    b.replaceWith(Object.assign(document.createElement('span'), { className: 'om-more-gap' }))
  } })
}

async function openInviteDialog(s) {
  const v = inviteVerdict(s)
  if (v.hidden) return
  if (v.why) { if (window.showBanner) window.showBanner(v.why); return }
  let dlg = document.getElementById('invite-models-modal')
  if (!dlg) {
    dlg = document.createElement('dialog')
    dlg.id = 'invite-models-modal'
    dlg.className = 'modal'
    document.body.appendChild(dlg)
  }
  const got = await window.api.agentsAvailable()
  const avail = Array.isArray(got) ? got : []
  dlg.innerHTML = `<form method="dialog" class="modal-form om-form">
    <h2 class="modal-title">Invite models</h2>
    <p class="modal-hint">Invited models read this session and advise its agent, who consults them when a second opinion helps or when you ask. They never write.</p>
    <div class="om-rows">${omRowsHtml(avail, advisorsOf(s))}</div>
    <p class="om-notice">The invited models read the recent part of this session's conversation (older turns past a size cap are left out), its folder and the code, and what they read is sent to their provider (OpenAI for Codex, GitHub for Copilot, Anthropic for Claude). Their answers come back to this session's agent as advice.</p>
    <p class="om-error" role="alert" hidden></p>
    <div class="om-external" hidden></div>
    <div class="modal-actions">
      <button type="button" class="modal-btn" data-om-cancel>Cancel</button>
      <button type="button" class="modal-btn primary" data-om-invite>Invite</button>
    </div>
  </form>`
  const err = (t) => { const e = dlg.querySelector('.om-error'); e.textContent = t; e.hidden = !t }
  dlg.querySelector('[data-om-cancel]').onclick = () => dlg.close()
  omWireMore(dlg, avail)
  dlg.querySelector('[data-om-invite]').onclick = async () => {
    const got = omCollect(dlg)
    if (got.error) { err(got.error); return }
    if (!got.list.length) { err(advisorsOf(s).length ? 'To stop inviting them all, use Dismiss models.' : 'Pick at least one model to invite.'); return }
    const list = got.list
    const res = await window.api.advisorsSet(s.notesPath, list)
    if (!res || !res.ok) { err('Could not invite them: ' + ((res && res.error) || 'unknown error')); return }
    omRemember(list)
    const line = OM().inviteLine(list, s.notesPath)
    const now = inviteVerdict(sessionByNotes(s.notesPath) || s)
    if (now.key) {
      typeIntoTerminal(now.key, line)
      dlg.close()
      if (window.showBanner) window.showBanner(`Invited ${list.map(i => i.label).join(', ')}: the invitation is in ${s.name || 'the session'}'s terminal.`)
    } else if (!now.external) {
      // It started working or waiting while the dialog was open: invited, but not typed now.
      dlg.close()
      if (window.showBanner) window.showBanner(`Invited, but not sent: ${now.why || "the session is no longer open."} Invite models again once it is idle to send the line.`)
    } else {
      // A terminal the app cannot type into: the line to paste there.
      const box = dlg.querySelector('.om-external')
      box.hidden = false
      box.innerHTML = `<p>Invited. This session runs in a terminal the app cannot type into: paste this line there.</p><pre class="om-line"></pre><button type="button" class="modal-btn" data-om-copy>Copy</button>`
      box.querySelector('.om-line').textContent = line
      box.querySelector('[data-om-copy]').onclick = () => navigator.clipboard.writeText(line).catch(() => {})
      dlg.querySelector('[data-om-invite]').hidden = true
      dlg.querySelector('[data-om-cancel]').textContent = 'Done'
    }
    if (window.refreshSessions) window.refreshSessions()
  }
  if (!dlg.open) dlg.showModal()
}

async function dismissModels(s) {
  if (!s || !s.notesPath) return
  const res = await window.api.advisorsSet(s.notesPath, [])
  if (!res || !res.ok) { if (window.showBanner) window.showBanner('Could not dismiss them: ' + ((res && res.error) || 'unknown error')); return }
  const t = await window.api.otherModels(s.notesPath)
  for (const j of (t && t.jobs) || []) if (j.state === 'running' || j.state === 'starting') window.api.advisorStop(s.notesPath, j.id)
  const v = inviteVerdict(s)
  if (v.key) typeIntoTerminal(v.key, OM().dismissLine())
  if (window.showBanner) window.showBanner('The other models are dismissed.')
  if (window.refreshSessions) window.refreshSessions()
}

function otherModelsSection(s) {
  const list = advisorsOf(s)
  if (!list.length && !s.advisorsUnreadable) return ''
  const who = list.map(a => `<span class="om-who-chip">${escapeHtml(a.label)}</span>`).join('')
  const unreadable = s.advisorsUnreadable ? '<div class="detail-activity">The invited models of this session could not be read from its notes.</div>' : ''
  return `<div class="om-section">${detailSection('Other models', `${unreadable}<div class="om-who">${who}
    <button type="button" class="act-verb om-dismiss" data-dismiss-models="${escapeHtml(s.notesPath)}">Dismiss</button></div>
    <div class="om-thread" data-om-thread="${escapeHtml(s.notesPath)}"><div class="detail-activity">No consultation yet.</div></div>`)}</div>`
}

const omRendered = new Map()   // notesPath → the thread html last drawn, so a poll does not flicker
function fillOtherModels(s) {
  if (!advisorsOf(s).length || !OM()) return
  const notes = s.notesPath
  window.api.otherModels(notes).then(t => {
    const el = document.querySelector(`[data-om-thread="${CSS.escape(notes)}"]`)
    if (!el) return
    const entries = OM().entriesForDisplay(t)
    const rows = entries.map(e => `<details class="om-entry${e.folded ? ' folded' : ''}"${e.folded ? '' : ' open'}>
        <summary>${escapeHtml(e.heading || e.invitee)}${e.state && e.state !== 'done' ? ` · ${escapeHtml(e.state)}` : ''}</summary>
        <div class="om-q"><span class="om-tag">Asked</span>${renderMarkdown(e.question || '')}</div>
        <div class="om-a"><span class="om-tag">Answer</span>${renderMarkdown(e.answer || '')}</div></details>`).join('')
    const jobs = ((t && t.jobs) || []).map(j => j.state === 'lost'
      ? `<div class="om-job lost">${escapeHtml(j.label || j.invitee)} — stopped without answering (its process is gone)</div>`
      : `<div class="om-job"><span class="collab-dot"></span>${escapeHtml(j.label || j.invitee)} thinking…${j.quietSecs > 300 ? ` <em>quiet for ${Math.round(j.quietSecs / 60)} min</em>` : ''}
          <button type="button" class="act-verb" data-om-stop="${escapeHtml(j.id)}" data-om-notes="${escapeHtml(notes)}">Stop</button></div>`).join('')
    const html = rows || jobs ? rows + jobs : '<div class="detail-activity">No consultation yet.</div>'
    if (omRendered.get(notes) === html && el.dataset.drawn === '1') return
    omRendered.set(notes, html)
    el.innerHTML = html
    el.dataset.drawn = '1'
  })
}

// A keyboard shortcut for one of these rows (app.js, SHORTCUT_ACTIONS): the row is built
// exactly as the menu builds it and clicked, so the delegated handler runs it with the
// same guards. `labels`: the texts the row may have. { ok } or { ok: false, why }.
function runSessionAction(s, labels) {
  const host = document.createElement('div')
  host.hidden = true
  host.innerHTML = sessionMenuRows(s) || ''
  const item = [...host.querySelectorAll('.board-menu-item')].find(b => labels.includes(b.textContent.trim()))
  if (!item) return { ok: false, why: 'not available for this session' }
  if (item.disabled) return { ok: false, why: item.title || 'not available right now' }
  if (item.dataset.openBoard) {
    // Its second menu anchors to the card, as it does from the right-click menu.
    const card = document.querySelector(`#panel-list .list-card[data-key="${CSS.escape(item.dataset.openBoard)}"]`)
    openBoardMenu(card || document.getElementById('detail-info-pane') || document.body, item.dataset.openBoard)
    return { ok: true }
  }
  document.body.appendChild(host)
  try { item.click() } finally { setTimeout(() => host.remove(), 0) }
  return { ok: true }
}
window.runSessionAction = runSessionAction

function openSessionMenu(card, s, x, y) {
  closeSessionMenu()
  const rows = sessionMenuRows(s)
  if (!rows) return
  const menu = document.createElement('div')
  menu.className = 'board-menu'
  menu.id = 'session-menu'
  menu.innerHTML = `<div class="board-menu-head">${escapeHtml(truncate(s.name || 'Session', 28))}</div>${rows}`
  document.body.appendChild(menu)
  positionPopoverAtPoint(menu, x, y)
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('.board-menu-item')
    if (!item) return
    // "Add to board" opens a second menu, so it cannot go through the delegated handler:
    // that one anchors to the clicked element, which this menu is about to remove.
    if (item.dataset.openBoard) {
      e.stopPropagation()
      closeSessionMenu()
      openBoardMenu(card, item.dataset.openBoard)
      return
    }
    // Everything else: dismiss AFTER the delegated handler has read the row's data-*.
    setTimeout(closeSessionMenu, 0)
  })
  setTimeout(() => {
    document.addEventListener('click', sessionMenuOutside, true)
    document.addEventListener('keydown', sessionMenuEsc, true)
  }, 0)
}

// ── Replace / unpin, on right-click ──
// A left click on a filled slot RUNS the skill — that is the whole point of the button —
// so changing one needs a second gesture. Right-click borrows the board menu's geometry
// and dismissal so it looks like the rest of the app rather than a new kind of popup.
function closePinMenu() {
  const m = document.getElementById('pin-menu')
  if (m) m.remove()
  document.removeEventListener('click', pinMenuOutside, true)
  document.removeEventListener('keydown', pinMenuEsc, true)
}
function pinMenuOutside(e) { if (!e.target.closest('#pin-menu')) closePinMenu() }
function pinMenuEsc(e) { if (e.key === 'Escape') closePinMenu() }

function openPinMenu(anchor, scope, index, name, x, y) {
  closePinMenu()
  const menu = document.createElement('div')
  menu.className = 'board-menu'
  menu.id = 'pin-menu'
  menu.innerHTML =
    `<div class="board-menu-head">${escapeHtml(window.CSMSkillLaunch.clean(name))}</div>` +
    `<button class="board-menu-item" data-pin-replace="1">Replace…</button>` +
    `<div class="board-menu-sep"></div>` +
    `<button class="board-menu-item board-menu-remove" data-pin-unpin="1">Unpin</button>`
  document.body.appendChild(menu)
  if (typeof x === 'number') positionPopoverAtPoint(menu, x, y); else positionPopover(menu, anchor)
  menu.addEventListener('click', (e) => {
    const item = e.target.closest('.board-menu-item'); if (!item) return
    closePinMenu()
    if (item.dataset.pinReplace) openSkillPicker(scope, index)
    else unpinSkill(scope, index)
  })
  // Deferred, so the gesture that opened it does not immediately dismiss it.
  setTimeout(() => {
    document.addEventListener('click', pinMenuOutside, true)
    document.addEventListener('keydown', pinMenuEsc, true)
  }, 0)
}

// ── The picker ──
let pickScope = 'global', pickIndex = 0, pickAll = null

async function openSkillPicker(scope, index) {
  pickScope = scope; pickIndex = index
  const dlg = document.getElementById('skill-pick-modal')
  if (!dlg) return
  const hint = document.getElementById('skill-pick-hint')
  if (hint) {
    hint.textContent = scope === 'global'
      ? 'Runs headless from your home folder — for skills that are not about one session.'
      : 'Runs in the selected session: typed into its terminal when that is open and idle, headless otherwise.'
  }
  const list = document.getElementById('skill-pick-list')
  if (list) list.innerHTML = '<div class="skill-pick-empty">Reading ~/.claude/skills…</div>'
  const search = document.getElementById('skill-pick-search')
  if (search) search.value = ''
  dlg.showModal()
  try { pickAll = await window.api.listSkills() } catch (_) { pickAll = [] }
  renderSkillPickList('')
  if (search) search.focus()
}

function renderSkillPickList(q) {
  const list = document.getElementById('skill-pick-list')
  if (!list) return
  const needle = (q || '').trim().toLowerCase()
  const rows = (pickAll || []).filter(x =>
    !needle || x.name.toLowerCase().includes(needle) || (x.description || '').toLowerCase().includes(needle))
  if (!rows.length) {
    list.innerHTML = `<div class="skill-pick-empty">${pickAll && pickAll.length ? 'No skill matches.' : 'No skills found under ~/.claude/skills.'}</div>`
    return
  }
  list.innerHTML = rows.map(x => `
    <button type="button" class="skill-pick-row" data-pin-choose="${escapeHtml(x.name)}">
      <span class="skill-pick-name">/${escapeHtml(x.name)}${x.app ? '<span class="skill-pick-app">app</span>' : ''}</span>
      <span class="skill-pick-desc">${escapeHtml(x.description || '')}</span>
    </button>`).join('')
}

// Persist one scope's list and repaint both surfaces. Shared by the picker and the
// right-click menu so there is a single place where pinnedSkills is written.
async function savePinnedList(scope, list) {
  const cfg = window.CSM_CONFIG || {}
  const pinned = { global: [], session: [], ...(cfg.pinnedSkills || {}) }
  pinned[scope] = list
  const next = { ...cfg, pinnedSkills: pinned }
  const res = await window.api.setConfig(next)
  if (res && res.ok === false) { if (window.showBanner) window.showBanner(`Could not save: ${res.error}`); return }
  window.CSM_CONFIG = next
  renderGlobalPins()
  const sel = sessionByKey(window._lastSelectedKey)
  if (sel) renderDetailPanel(sel, activeTab)
}

async function setPinnedSkill(name) {
  if (!name) return
  const list = pinnedSkills(pickScope)
  // pickIndex is a position in the dense list; the empty slot's index is its length.
  if (pickIndex < list.length) list[pickIndex] = name
  else if (list.length < PIN_MAX) list.push(name)
  else return
  await savePinnedList(pickScope, list)
}

async function unpinSkill(scope, index) {
  const list = pinnedSkills(scope)
  if (index < 0 || index >= list.length) return
  list.splice(index, 1)          // splice, not blank: a hole would render as a gap
  await savePinnedList(scope, list)
}

// ── Main render ──

function renderAll(sessions, selectedKey, tab = 'running', resort = false) {
  if (window._listDragging || window._listEditing) return   // never rebuild the DOM under an active drag or inline edit
  window._lastSessions = sessions
  // Rebuild the sort order only when explicitly asked (tab switch, search, manual
  // refresh, initial load). On the 5s poll, resort=false keeps the order frozen.
  if (resort || sortRank.size === 0) rebuildSortRank(sessions)
  const changedKeys = computeChangedKeys(sessions)   // keys whose activity advanced → flash
  // While an embedded terminal is open, keep its session's detail panel alive even
  // if that session left the current tab's list — resuming a Closed session moves
  // it to Running, so it vanishes from the Closed list for a poll or two. Falling
  // back to the remembered session keeps the header (and its close controls) and
  // the terminal pane rendered until the user closes it (also survives a manual
  // tab switch, which nulls selectedKey).
  const termOpen = window.getTerminalVisible && window.getTerminalVisible()
  // The remembered terminal session is only a snapshot taken when the terminal
  // opened — re-resolve it from the freshly-fetched list every render so its
  // status dot (busy/waiting/idle) tracks the 5s poll instead of freezing on the
  // value it had at open time. Keyed by sessionKey, with a sessionId fallback
  // (a `--resume`d session keeps its id but runs under a new pid). Resolved BEFORE
  // the list renders, so the highlight below can use the fresh key.
  if (window._terminalSession) {
    const pool = window._lastSessions || sessions
    const tKey = sessionKey(window._terminalSession)
    const tSid = window._terminalSession.sessionId
    const fresh = pool.find(s => sessionKey(s) === tKey) ||
                  (tSid ? pool.find(s => s.sessionId === tSid) : null)
    if (fresh) window._terminalSession = fresh
  }
  // The card highlighted in the LIST must be the same session shown in the DETAIL
  // panel. When nothing is explicitly selected but a terminal is open, both follow
  // the session whose terminal you are looking at — otherwise you sit inside a
  // session with no card marked as the one you are in, unable to find it in the list
  // (the detail panel already fell back this way; the list did not, so they diverged).
  const highlightKey = selectedKey ||
    (termOpen && window._terminalSession ? sessionKey(window._terminalSession) : null)
  renderPanelList(sessions, highlightKey, changedKeys)
  updateTabBadges()   // refresh the per-tab counts
  let selected = sessions.find(s => sessionKey(s) === highlightKey) || null
  if (!selected && termOpen && window._terminalSession) selected = window._terminalSession
  renderDetailPanel(selected, tab)
  // The detail panel is INLINE in the list view — the only slide-over drawer left is
  // the board's, and that one is opened directly by openBoardDetail (never a renderAll
  // path). So any renderAll closes it: that's exactly how closeDrawer dismisses it.
  document.getElementById('panel-detail').classList.remove('open')
  document.getElementById('scrim').classList.remove('open')
}

// One delegated click handler on <body>, installed once. Because containers'
// innerHTML is rebuilt only when changed, per-element listeners would either be
// lost or duplicated; delegation is immune to that and keeps hover/cursor stable.
let delegationInstalled = false
// Warn before resuming a session that's already live. Offers "Reveal window" ONLY
// when we can actually locate its terminal window (canRevealTerminal pre-check),
// else just Cancel / Open anyway. proceed() runs the original open on "Open anyway".
async function warnAlreadyRunning(sid, body, proceed) {
  if (!window.confirmAction) { proceed(); return }
  const pid = window.sessionPidFor ? window.sessionPidFor(sid) : 0
  const canReveal = pid && window.api.canRevealTerminal ? await window.api.canRevealTerminal(pid) : false
  const choice = await window.confirmAction({
    title: '🚨 Session already running',
    body,
    confirmLabel: 'Open anyway',
    extraLabel: canReveal ? 'Reveal window' : null,
  })
  if (choice === 'extra') window.api.revealTerminal(pid)
  else if (choice === 'confirm') proceed()
}

// ── Resume / Restart routing (verb × destination) ──
// Shared by the detail-panel Option-A buttons, the Enter key, and the hover quick-
// actions on cards — all route through these so the "already running" guard and the
// embedded-vs-external split stay in one place.
// Resuming archived work un-archives it: strip the ARCHIVED marker so the session rejoins
// the live lifecycle (it lands in Closed/stale when it stops, instead of snapping straight
// back to Archived the moment its terminal dies). No-op when there's no marker;
// fire-and-forget so a failure never blocks the resume. Called from every resume path.
function unarchiveOnResume(notesPath) {
  if (notesPath && window.api && window.api.unarchiveSession) window.api.unarchiveSession(notesPath)
}

function routeResume(sid, cwd, notesPath) {
  unarchiveOnResume(notesPath)
  // A Codex or Copilot session is only seen running in the app's own terminal.
  const dest = agentFor(sid, notesPath) ? 'embedded' : (window.getOpenIn ? window.getOpenIn() : 'embedded')
  const liveKey = window.liveTerminalKeyFor ? window.liveTerminalKeyFor(sid, notesPath) : null
  if (dest === 'terminal') {
    const open = () => window.api.openInTerminal(cwd, sid)
    const live = (window.isSessionLive && window.isSessionLive(sid)) || !!liveKey
    if (live) warnAlreadyRunning(sid, `"${window.sessionNameFor(sid)}" is already running — opening it in your terminal starts a second instance on the same session.`, open)
    else open()
  } else if (window.toggleEmbeddedTerminal) {
    // Already has a live embedded terminal? Re-reveal it — never warn "already running"
    // or start a 2nd instance. liveTerminalKeyFor matches by notes.md (stable across the
    // sid changes a resume causes), so a backgrounded terminal keyed by an older sid is
    // still found — this is what used to miss and trip the warning.
    if (liveKey && window.openTerminalPane) {
      toListForEmbedded()
      window.openTerminalPane(liveKey, cwd || '')
      return
    }
    // First open: pass notesPath so the new terminal is tagged for future re-finds.
    const go = () => { toListForEmbedded(); window.toggleEmbeddedTerminal(sid, cwd, '', notesPath) }
    if (window.isSessionLive && window.isSessionLive(sid)) {
      warnAlreadyRunning(sid, `"${window.sessionNameFor(sid)}" is already running — opening it in the embedded terminal starts a second instance on the same session.`, go)
    } else { go() }
  }
}

// The key of this session's live embedded terminal, or null. A managed session resumed
// twice gets a fresh sessionId each time, but its notes.md is constant — so the most
// robust match is by notesPath (terminalKeyForNotes scans the entries' recorded notesPath,
// finding the terminal even when its Map key is an OLDER sid). Falls back to direct
// sessionId / notesPath key hits. Shared by routeResume + restoreTerminalForSelected.
function liveTerminalKeyFor(sid, notesPath) {
  const has = window.hasLiveTerminal
  if (!has) return null
  const s = (window._lastSessions || []).find(x => x.sessionId === sid)
  const np = notesPath || (s && s.notesPath)
  // Primary, sid-stable: a terminal tagged with this notes.md (any Map key).
  if (np && window.terminalKeyForNotes) {
    const k = window.terminalKeyForNotes(np)
    if (k) return k
  }
  if (sid && has(sid)) return sid
  return np && has(np) ? np : null
}
window.liveTerminalKeyFor = liveTerminalKeyFor
// The embedded terminal lives in the List view's detail panel — not the cramped
// board slide-over. So before opening it, leave any other view for List.
// (External-terminal resumes never call this — they open their own window.)
function toListForEmbedded() {
  if (window.viewMode && window.viewMode !== 'list' && window.setViewMode) window.setViewMode('list')
}
function routeRestart(slug, sid, cwd, notesPath) {
  const dest = agentFor(sid, notesPath) ? 'embedded' : (window.getOpenIn ? window.getOpenIn() : 'embedded')
  if (dest === 'terminal') window.api.restoreSession(slug, sid)
  else if (window.toggleEmbeddedTerminal) {
    // Re-reveal an existing terminal for this notes.md if it's already live.
    const liveKey = window.liveTerminalKeyFor ? window.liveTerminalKeyFor(sid, notesPath) : null
    if (liveKey && window.openTerminalPane) { toListForEmbedded(); window.openTerminalPane(liveKey, cwd || ''); return }
    toListForEmbedded(); window.toggleEmbeddedTerminal(sid || slug, cwd, slug, notesPath)
  }
}
// Pick the right verb for a session (Resume when possible, else Restart from notes)
// and route per the destination pref. Used by Enter + hover quick-actions.
function openSessionDefault(s) {
  if (s.collab) return false
  if (canResume(s)) { routeResume(s.sessionId, s.cwd || '', s.notesPath || ''); return true }
  const slug = slugOf(s)
  if (slug) { routeRestart(slug, s.sessionId || '', s.cwd || '', s.notesPath || ''); return true }
  return false
}
window.routeResume = routeResume
window.routeRestart = routeRestart
window.openSessionDefault = openSessionDefault
window.destinationToggle = destinationToggle   // reused by the +New modal (app.js)

// ── The session actions, each the one code path its controls share ──
// The card icons, the detail panel's verbs and the right-click menu reach these through
// the delegated click handler below; Brutus's proposed buttons call them directly
// (window.CSMSessionActions). Every confirmation lives here, so no caller can skip it.

// Pause: kill the embedded pty directly (no wrap-up, no close marker). The session just
// goes idle (grey dot + age) and stays in Running, ready to Resume later.
function pauseSession(sid, notes) {
  const liveKey = window.liveTerminalKeyFor && window.liveTerminalKeyFor(sid, notes)
  if (liveKey && window.killTerminal) {
    window.killTerminal(liveKey)
    if (window.refreshSessions) window.refreshSessions()
  }
}

// Sync: the one place the app talks to the network, and only because you clicked. `el`,
// when the click came from a button, shows the run as busy.
function syncSession({ notes, cwd, known }, el) {
  if (notes && notesInFlight.has(notes)) return
  if (notes) { notesInFlight.add(notes); markNotesBusy(notes, 'data-sync-notes', true) }
  if (el) { el.disabled = true; el.classList.add('busy') }
  const fail = (res) => {
    if (window.confirmAction) {
      // A missing tool or a logged-out CLI is one thing to fix, so it is said once
      // and plainly rather than turning every reference into a silent "unknown".
      window.confirmAction({ title: 'Could not sync', body: (res && res.error) || 'unknown error', confirmLabel: 'OK' })
    }
  }
  const done = () => {
    if (el) { el.disabled = false; el.classList.remove('busy') }
    if (notes) { notesInFlight.delete(notes); markNotesBusy(notes, 'data-sync-notes', false) }
    if (window.refreshSessions) window.refreshSessions()
  }
  // Two passes, in order. First the agent realigns the frontmatter — ticket statuses
  // from the tracker, plus any PR opened since the last checkpoint. Only then is the
  // PR list complete enough to be worth asking gh for each state.
  const refreshStates = (urls) => {
    if (!urls.length || !window.api.syncPrStatus) { done(); return }
    window.api.syncPrStatus(urls).then(res => {
      if (res && res.ok) window._prStatus = res.status
      else fail(res)
      done()
    })
  }
  if (notes && window.api.syncRefs) {
    window.api.syncRefs(notes, cwd).then(res => {
      if (!res || !res.ok) { fail(res); done(); return }
      // The list comes back from the file the agent just rewrote, so a PR it discovered
      // gets its state in this same click.
      refreshStates(res.prs.length ? res.prs : known)
    })
  } else {
    refreshStates(known)
  }
}

// Close (stale → Closed). With a resumable session id, wrap_session resumes it headless
// so /wrap-session writes a real summary — that takes a while, hence the spinner.
// Without one (transcript gone), only the plain marker is possible.
function closeSessionFlow({ notes, name, sid, cwd, agent }) {
  name = name || 'this session'
  if (notesInFlight.has(notes)) return
  const canWrap = !!(sid && cwd && window.api.wrapSession)
  if (!window.confirmAction || !window.api.closeSession) return
  window.confirmAction({
    title: 'Close session',
    body: canWrap
      ? `Close "${name}"? It gets summarised into its notes first — that takes up to a minute — then moves to the Closed tab.`
      : agent
        ? `Close "${name}"? It moves to the Closed tab. ${AGENT_NAMES[agent]} sessions close without a summary for now; its notes stay as it left them.`
        : `Close "${name}"? Its transcript is gone, so it moves to the Closed tab without a summary.`,
    confirmLabel: 'Close',
  }).then(choice => {
    // A second Close confirmed while the first dialog was open must not start
    // a second headless resume of the same session.
    if (choice !== 'confirm' || notesInFlight.has(notes)) return
    notesInFlight.add(notes)
    markNotesBusy(notes, 'data-close-notes', true)
    const done = (res) => {
      notesInFlight.delete(notes)
      markNotesBusy(notes, 'data-close-notes', false)
      if (res && res.ok) {
        if (window.refreshSessions) window.refreshSessions()
      } else if (window.confirmAction) {
        window.confirmAction({ title: '⚠️ Close failed', body: (res && res.error) || 'unknown error', confirmLabel: 'OK' })
      }
    }
    if (canWrap) window.api.wrapSession(notes, sid, cwd).then(done)
    else window.api.closeSession(notes, Date.now()).then(done)
  })
}

// Archive: confirm, then archive_session (moves Closed → Archived).
function archiveSessionFlow(notes, name) {
  name = name || 'this session'
  if (!window.confirmAction) return
  window.confirmAction({
    title: 'Archive session',
    body: `Archive "${name}"? It moves to the Archived tab — you can bring it back later with Restart.`,
    confirmLabel: 'Archive',
  }).then(choice => {
    if (choice !== 'confirm') return
    window.api.archiveSession(notes).then(res => {
      if (res && res.ok) {
        if (window.refreshSessions) window.refreshSessions()
      } else if (window.confirmAction) {
        window.confirmAction({ title: '⚠️ Archive failed', body: (res && res.error) || 'unknown error', confirmLabel: 'OK' })
      }
    })
  })
}

// Send a message Brutus proposed to a session, once the user has confirmed it. A session
// with no terminal open is resumed in the app's own terminal first. The message is typed
// only when the session is free: never inside a turn, never as the answer to a question it
// is waiting on, and not in the first seconds of a terminal, before claude reads input.
// `say` reports the outcome in Brutus's chat.
const TELL_SETTLE_MS = 8000
const TELL_GIVE_UP_MS = 30 * 60 * 1000
const tellsPending = new Set()
function tellSession(s, message, say) {
  const name = s.name || 'this session'
  const id = s.notesPath || s.sessionId || ''
  const note = say || (() => {})
  if (tellsPending.has(id)) return note(`A message to ${name} is already waiting to be sent.`)
  if (!window.confirmAction) return
  window.confirmAction({
    title: 'Send to session',
    body: `Send this to "${name}"?\n\n${message}`,
    confirmLabel: 'Send',
  }).then(choice => {
    if (choice !== 'confirm') return
    const open = pinTerminalKey(s)
    if (!open) {
      unarchiveOnResume(s.notesPath || '')
      toListForEmbedded()
      window.toggleEmbeddedTerminal(s.sessionId, s.cwd || '', '', s.notesPath || '')
    }
    tellsPending.add(id)
    const started = Date.now()
    let seen = open ? started - TELL_SETTLE_MS : 0
    const tick = () => {
      const cur = (window._lastSessions || []).find(x => (s.notesPath && x.notesPath === s.notesPath) || x.sessionId === s.sessionId) || s
      const key = pinTerminalKey(cur)
      if (key && !seen) seen = Date.now()
      const status = cur.state === 'active' ? (cur.status || 'idle') : ''
      if (key && Date.now() - seen >= TELL_SETTLE_MS && status !== 'busy' && status !== 'waiting') {
        tellsPending.delete(id)
        typeIntoTerminal(key, message)
        return note(`Sent to ${name}.`)
      }
      if (Date.now() - started > TELL_GIVE_UP_MS) {
        tellsPending.delete(id)
        return note(`Not sent to ${name}: it was not free within 30 minutes.`)
      }
      setTimeout(tick, 2000)
    }
    const now = s.state === 'active' ? (s.status || 'idle') : ''
    if (open && (now === 'busy' || now === 'waiting')) note(`${name} is busy or waiting on you: the message goes as soon as it is free.`)
    tick()
  })
}

window.CSMSessionActions = {
  why: whyNot,
  run: {
    archive: (s) => archiveSessionFlow(s.notesPath, s.name || ''),
    close: (s) => closeSessionFlow(closeArgs(s)),
    pause: (s) => pauseSession(s.sessionId || '', s.notesPath || ''),
    sync: (s) => syncSession({ notes: s.notesPath || '', cwd: s.cwd || '', known: prLinksOf(s) }),
    resume: (s) => routeResume(s.sessionId, s.cwd || '', s.notesPath || ''),
    board: (s, columnId) => moveOnBoard(sessionKey(s), columnId),
    tell: (s, message, say) => tellSession(s, message, say),
  },
}

function installDelegatedHandlers() {
  if (delegationInstalled) return
  delegationInstalled = true

  // Right-click a FILLED pinned slot to replace or unpin it. Empty slots fall through to
  // the OS menu: there is nothing to act on yet, and left-click already opens the picker.
  document.body.addEventListener('contextmenu', e => {
    const slot = e.target.closest('[data-pin-run]')
    if (slot && slot.dataset.pinSkill) {
      e.preventDefault()
      openPinMenu(slot, slot.dataset.pinRun, Number(slot.dataset.pinIndex), slot.dataset.pinSkill, e.clientX, e.clientY)
      return
    }
    // A list card: the actions that apply to THIS session, in one gesture, without
    // selecting it first.
    const card = e.target.closest('.list-card[data-key]')
    if (card) {
      const s = sessionByKey(card.dataset.key)
      if (!s) return
      e.preventDefault()
      openSessionMenu(card, s, e.clientX, e.clientY)
    }
  })

  document.body.addEventListener('click', e => {
    // Anything carrying a data-url opens externally: the toolbar pills, the card's ticket
    // chip, and the reference links in the detail meta rows. Matching by class meant a new
    // link type silently did nothing when clicked, so match the attribute itself.
    const url = e.target.closest('[data-url]')
    if (url && url.dataset.url) {
      window.api.openExternal(url.dataset.url).then(res => {
        if (res && res.ok === false) console.warn(`could not open ${url.dataset.url}: ${res.error}`)
      })
      return
    }

    const infoBtn = e.target.closest('[data-info-pop]')
    if (infoBtn) {
      e.stopPropagation()
      if (document.getElementById('info-pop')) closeInfoPopover()   // re-click toggles closed
      else openInfoPopover(infoBtn)
      return
    }

    // Several PRs / tickets on one session → pick which to open (or edit the list).
    const linkMenuBtn = e.target.closest('[data-linkmenu]')
    if (linkMenuBtn) {
      e.stopPropagation()
      if (document.getElementById('link-menu')) { closeLinkMenu(); return }   // re-click toggles closed
      const s = sessionByKey(linkMenuBtn.dataset.linkmenuKey)
      const menu = linkMenuFor(s, linkMenuBtn.dataset.linkmenu)
      if (menu && menu.items.length) openLinkMenu(linkMenuBtn, menu)
      return
    }

    const gColor = e.target.closest('[data-group-color]')
    if (gColor) {
      e.stopPropagation()
      const head = gColor.closest('.list-group-head')
      if (head) openGroupColorMenu(gColor, head.dataset.cat, head.dataset.group)
      return
    }

    const pinBtn = e.target.closest('[data-pin-run]')
    if (pinBtn) { e.stopPropagation(); runPinnedSkill(pinBtn); return }


    const pinChoose = e.target.closest('[data-pin-choose]')
    if (pinChoose) {
      e.stopPropagation()
      const dlg = document.getElementById('skill-pick-modal')
      setPinnedSkill(pinChoose.dataset.pinChoose)
      if (dlg && dlg.open) dlg.close()
      return
    }

    const editRefs = e.target.closest('[data-edit-refs]')
    if (editRefs) {
      e.stopPropagation()
      openEditRefs(editRefs.dataset.editRefs)
      return
    }

    // ── Open actions (Option A) ──
    const destSeg = e.target.closest('[data-open-dest]')
    if (destSeg && window.setOpenIn) {
      window.setOpenIn(destSeg.dataset.openDest)
      // Reflect the pick on every visible destination toggle — the detail-panel one AND
      // the +New modal's (they share the csm.openIn pref).
      document.querySelectorAll('.open-dest').forEach(b =>
        b.classList.toggle('active', b.dataset.openDest === destSeg.dataset.openDest))
      const sel = sessionByKey(window._lastSelectedKey)
      if (sel && window.renderDetailPanel) renderDetailPanel(sel, activeTab)   // refresh active segment + routing
      return
    }
    const resumeEl = e.target.closest('[data-open-resume]')
    if (resumeEl) {
      e.stopPropagation()
      routeResume(resumeEl.dataset.session, resumeEl.dataset.cwd || '', resumeEl.dataset.notes || '')
      return
    }
    const restartEl = e.target.closest('[data-open-restart]')
    if (restartEl) {
      e.stopPropagation()
      routeRestart(restartEl.dataset.restoreSlug, restartEl.dataset.restoreSid || '', restartEl.dataset.cwd || '', restartEl.dataset.notes || '')
      return
    }

    const iterm = e.target.closest('.pill[data-cwd]')
    if (iterm) {
      const sid = iterm.dataset.session
      const open = () => {
        unarchiveOnResume(iterm.dataset.notes || '')
        window.api.openInTerminal(iterm.dataset.cwd, sid)
      }
      // Already live (running, or we already hold an embedded terminal)? Opening
      // another instance attaches a second process to the same session — warn first.
      const live = (window.isSessionLive && window.isSessionLive(sid)) ||
                   (window.hasLiveTerminal && window.hasLiveTerminal(sid))
      if (live) {
        warnAlreadyRunning(sid, `"${window.sessionNameFor(sid)}" is already running — you likely have it open in a terminal. Resuming opens a second instance on the same session, which can clash.`, open)
      } else { open() }
      return
    }

    const invite = e.target.closest('[data-invite-models]')
    if (invite) { openInviteDialog(sessionByNotes(invite.dataset.inviteModels)); return }
    const dismiss = e.target.closest('[data-dismiss-models]')
    if (dismiss) { dismissModels(sessionByNotes(dismiss.dataset.dismissModels)); return }
    const omStop = e.target.closest('[data-om-stop]')
    if (omStop) {
      omStop.disabled = true
      window.api.advisorStop(omStop.dataset.omNotes, omStop.dataset.omStop).then(r => {
        if (r && !r.ok && window.showBanner) window.showBanner('Could not stop it: ' + r.error)
        fillOtherModels(sessionByNotes(omStop.dataset.omNotes) || {})
      })
      return
    }

    const folder = e.target.closest('[data-folder]')
    if (folder) { window.api.openPath(folder.dataset.folder); return }

    const reopen = e.target.closest('.pill[data-restore-slug]')
    if (reopen) { window.api.restoreSession(reopen.dataset.restoreSlug, reopen.dataset.restoreSid || ''); return }

    const term = e.target.closest('.terminal-toggle-btn')
    if (term && window.toggleEmbeddedTerminal) {
      const sid = term.dataset.session
      const notes = term.dataset.notes || ''
      const liveKey = window.liveTerminalKeyFor && window.liveTerminalKeyFor(sid, notes)
      // Already hold a terminal for this session (any key)? Reveal it; no new process.
      if (liveKey && window.openTerminalPane) { window.openTerminalPane(liveKey, term.dataset.cwd || ''); return }
      const go = () => {
        unarchiveOnResume(notes)
        window.toggleEmbeddedTerminal(sid, term.dataset.cwd, term.dataset.restartSlug || '', notes)
      }
      // Only warn when it's live elsewhere (running, not ours).
      const alreadyEmbedded = !!liveKey
      if (!alreadyEmbedded && window.isSessionLive && window.isSessionLive(sid)) {
        warnAlreadyRunning(sid, `"${window.sessionNameFor(sid)}" is already running — you likely have it open in a terminal. Opening it in the embedded terminal starts a second instance on the same session, which can clash.`, go)
      } else { go() }
      return
    }

    const detach = e.target.closest('.drawer-detach[data-key]')
    if (detach && window.detachSession) { window.detachSession(detach.dataset.key); return }

    const pause = e.target.closest('.pause-btn[data-pause-sid], .pause-btn[data-pause-notes]')
    if (pause) {
      e.stopPropagation()
      pauseSession(pause.dataset.pauseSid || '', pause.dataset.pauseNotes || '')
      return
    }

    // Sync, Close and Archive must come before the card-select handler (they sit inside a
    // card); stopPropagation so the card isn't selected by the same click.
    const sync = e.target.closest('[data-sync-prs]')
    if (sync) {
      e.stopPropagation()
      syncSession({ notes: sync.dataset.syncNotes || '', cwd: sync.dataset.syncCwd || '', known: (sync.dataset.syncPrs || '').split(' ').filter(Boolean) }, sync)
      return
    }

    // Matched by attribute, not class: the list card renders a hover icon and the detail
    // panel a labelled verb, and both must reach this handler.
    const close = e.target.closest('[data-close-notes]')
    if (close) {
      e.stopPropagation()
      closeSessionFlow({ notes: close.dataset.closeNotes, name: close.dataset.closeName || '', sid: close.dataset.closeSid || '',
        cwd: close.dataset.closeCwd || '', agent: close.dataset.closeAgent || '' })
      return
    }

    const archive = e.target.closest('.archive-btn[data-archive-notes]')
    if (archive) {
      e.stopPropagation()
      archiveSessionFlow(archive.dataset.archiveNotes, archive.dataset.archiveName || '')
      return
    }

    // Delete (archived only) — confirm, then move the session folder to the macOS Trash.
    const del = e.target.closest('.delete-btn[data-delete-notes]')
    if (del) {
      e.stopPropagation()
      const notes = del.dataset.deleteNotes
      const name = del.dataset.deleteName || 'this session'
      const id = del.dataset.deleteId || ''
      if (window.confirmAction) {
        window.confirmAction({
          title: 'Move to Trash',
          body: `Move "${name}"${id ? ` (${id})` : ''} to the macOS Trash? This removes its session folder from disk — you can still restore it from the Finder.`,
          confirmLabel: 'Move to Trash',
        }).then(choice => {
          if (choice !== 'confirm') return
          window.api.deleteSession(notes).then(res => {
            if (res && res.ok) {
              if (window.refreshSessions) window.refreshSessions()
            } else if (window.confirmAction) {
              window.confirmAction({ title: '⚠️ Delete failed', body: (res && res.error) || 'unknown error', confirmLabel: 'OK' })
            }
          })
        })
      }
      return
    }

    // Open the board-column picker for the selected session (from the detail actions).
    const boardMenu = e.target.closest('[data-board-menu]')
    if (boardMenu && window.CSMBoard) {
      e.stopPropagation()
      if (document.getElementById('board-menu')) closeBoardMenu()   // re-click toggles closed
      else openBoardMenu(boardMenu, boardMenu.dataset.boardMenu)
      return
    }

    // Pin toggle — must come before the card-select handler (it's inside a card).
    const pin = e.target.closest('.pin-btn[data-pin-key]')
    if (pin && window.togglePin) { e.stopPropagation(); window.togglePin(pin.dataset.pinKey); return }

    const space = e.target.closest('.space-header[data-space]')
    if (space) {
      const sp = space.dataset.space
      const nowCollapsed = !collapsedSpaces.has(sp)
      if (nowCollapsed) collapsedSpaces.add(sp)
      else collapsedSpaces.delete(sp)
      const chevron = space.querySelector('.space-chevron')
      const sessionsEl = space.parentElement && space.parentElement.querySelector('.space-sessions')
      if (chevron) chevron.classList.toggle('collapsed', nowCollapsed)
      if (sessionsEl) sessionsEl.classList.toggle('collapsed', nowCollapsed)
      return
    }

    const cat = e.target.closest('.category-header[data-category]')
    if (cat) {
      const c = cat.dataset.category
      const nowCollapsed = !collapsedCategories.has(c)
      if (nowCollapsed) collapsedCategories.add(c)
      else collapsedCategories.delete(c)
      // Toggle the DOM directly instead of re-rendering: a re-render here would
      // redraw from the full (unfiltered) session list and flash a search/filter
      // mismatch. The Set keeps the next poll's full render in sync.
      const chevron = cat.querySelector('.category-chevron')
      const sessionsEl = cat.parentElement && cat.parentElement.querySelector('.category-sessions')
      if (chevron) chevron.classList.toggle('collapsed', nowCollapsed)
      if (sessionsEl) sessionsEl.classList.toggle('collapsed', nowCollapsed)
      return
    }

    const card = e.target.closest('.list-card[data-key]')
    if (card && window.selectSession) { window.selectSession(card.dataset.key); return }
  })
}

window.renderGlobalPins = renderGlobalPins
window.renderSkillPickList = renderSkillPickList
window.setPinnedSkill = setPinnedSkill
window.renderAll = renderAll
window.renderDetailPanel = renderDetailPanel
window.installDelegatedHandlers = installDelegatedHandlers
window.updateTabBadges = updateTabBadges
// Back-compat alias for the detached window
window.attachDetailEventListeners = installDelegatedHandlers

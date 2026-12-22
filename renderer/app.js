let sessions = []
// Brutus resolves the names in his answers against what the dashboard shows: the list on
// screen, and the live, stale and closed ones last read by seedTabCounts. For his chips,
// deduped by name, the list on screen first.
window.CSMBrutusSessions = () => {
  const seen = new Set()
  return [...sessions, ...(window._liveForBrutus || []), ...(window._historicalForBrutus || [])].filter(s => {
    if (!s || !s.name || seen.has(s.name)) return false
    seen.add(s.name); return true
  })
}
// For his proposed actions: every distinct session, deduped by its key (the same session
// listed twice is one), never by name, so two sessions sharing a name are both there and
// the button can refuse to guess. The ones seedTabCounts read first: they are re-read
// before his buttons are drawn and again on a click.
window.CSMBrutusActionSessions = () => {
  const seen = new Set()
  const key = (s) => s.notesPath || s.sessionId || s.name || ''
  return [...(window._liveForBrutus || []), ...(window._historicalForBrutus || []), ...sessions].filter(s => {
    if (!s || !s.name || seen.has(key(s))) return false
    seen.add(key(s)); return true
  })
}
let selectedKey = null   // unique session key (notesPath || sessionId || name), not raw sessionId
let activeTab = 'running'

let viewMode = 'list'    // 'list' | 'board'
let searchQuery = ''
const activeCatFilters = new Set()  // empty = show all categories
// Category order (config-driven, with fallback) is shared via renderer/lib/categories.js.
const filterCategories = () => window.CSMCategories.order()
const POLL_INTERVAL = 5000

// Root (space) names from config: v2 `roots` only. Exposed so ui.js/board.js can
// order their space sections.
function configRoots() {
  const cfg = window.CSM_CONFIG || {}
  if (Array.isArray(cfg.roots) && cfg.roots.length) {
    return cfg.roots.map(r => r && r.name).filter(Boolean)
  }
  return []
}
// More than one space configured ⇒ the list groups into space sections and the board
// shows its own space selector. A single space ⇒ no space chrome at all.
window.multiSpace = () => configRoots().length > 1
// Distinct category names for the filter popover (a name living in 2 spaces → one entry).
function rootCategoryNames() { return [...new Set(filterCategories())] }

// Active space filter — the ⚲ Filter popover's Spaces section (shown when >1 space).
// Empty = all spaces. The list also groups by space sections; the board (flat)
// relies on this filter for space scoping. window.passesSpaceFilter reads it (board).
const activeSpaceFilters = new Set()
window.passesSpaceFilter = (root) => activeSpaceFilters.size === 0 || root == null || activeSpaceFilters.has(root)

// Pinned sessions float to the top. Capped (lib/pins-model.js) and persisted
// locally — these are app prefs, not session state, so no ~/.claude writes.
let pinnedKeys = []
try { pinnedKeys = JSON.parse(localStorage.getItem('csm.pinnedKeys') || '[]') } catch { /* ignore */ }
function savePins() {
  try { localStorage.setItem('csm.pinnedKeys', JSON.stringify(pinnedKeys)) } catch { /* ignore */ }
}

function isPinned(key) { return pinnedKeys.includes(key) }
function togglePin(key) {
  const { keys, result } = window.CSMPins.toggle(pinnedKeys, key)
  if (result === 'full') {
    shortcutNote(`Max pinned sessions reached (${window.CSMPins.PIN_LIMIT}) — unpin one first`)
    return
  }
  pinnedKeys = keys
  savePins()
  renderAll(filterSessions(sessions, searchQuery), selectedKey, activeTab, true)
}
window.isPinned = isPinned
window.togglePin = togglePin

// Appearance (theme + accent) — display prefs in localStorage (like pins; no
// ~/.claude writes). The initial load runs in an inline <head> script (no flash);
// these power the Settings controls + live apply.
function hexToRgbTriplet(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '')
  if (!m) return '126, 147, 184'
  const n = parseInt(m[1], 16)
  return `${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}`
}
// Dark, Dusk, Mist, Light — darkest to lightest; anything else is Dark.
window.APP_THEMES = ['dark', 'dusk', 'mist', 'light']
window.applyTheme = (theme) => {
  const t = window.APP_THEMES.includes(theme) ? theme : 'dark'
  document.documentElement.dataset.theme = t
  try { localStorage.setItem('csm.theme', t) } catch { /* ignore */ }
  // Keep the native window background in sync so a resize doesn't flash white (dark theme)
  // — or dark (light theme) — at the growing edge before the webview repaints.
  if (window.api && window.api.setWindowBg) window.api.setWindowBg(t)
}
// Pick legible text (black vs white) for a solid accent-filled element, by perceived
// luminance. Lets a light accent (cyan, mauve…) keep readable CTA text without having
// to darken the accent itself — works in both themes.
function onAccentText(hex) {
  const n = parseInt(hex.slice(1), 16)
  const lum = 0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)
  return lum > 150 ? '#16171b' : '#ffffff'
}
window.applyAccent = (hex) => {
  const safe = /^#[0-9a-fA-F]{6}$/.test(hex) ? hex : window.CSM_COLORS.accent
  document.documentElement.style.setProperty('--accent', safe)
  document.documentElement.style.setProperty('--accent-rgb', hexToRgbTriplet(safe))
  document.documentElement.style.setProperty('--on-accent', onAccentText(safe))
  try { localStorage.setItem('csm.accent', safe) } catch { /* ignore */ }
}
window.getTheme = () => document.documentElement.dataset.theme || 'dark'
window.getAccent = () => { try { return localStorage.getItem('csm.accent') || window.CSM_COLORS.accent } catch { return window.CSM_COLORS.accent } }

// A "look" = the accent + a faint surface tint (warm/cool ambiance) washed over the
// window background. Neutral looks pass tint '0,0,0' @ 0 (no wash). Persisted so it
// re-applies before first paint (the inline head script reads csm.lookTint/-A).
window.applyLook = (accent, tintRgb, tintA, id) => {
  window.applyAccent(accent)
  const rgb = tintRgb || '0,0,0'
  const a = String(tintA == null ? 0 : tintA)
  document.documentElement.style.setProperty('--look-tint', rgb)
  document.documentElement.style.setProperty('--look-tint-a', a)
  try {
    localStorage.setItem('csm.look', id || 'custom')
    localStorage.setItem('csm.lookTint', rgb)
    localStorage.setItem('csm.lookTintA', a)
  } catch { /* ignore */ }
}
window.getLook = () => {
  try {
    return { id: localStorage.getItem('csm.look') || 'ardoise',
             tint: localStorage.getItem('csm.lookTint') || '0,0,0',
             tintA: localStorage.getItem('csm.lookTintA') || '0' }
  } catch { return { id: 'ardoise', tint: '0,0,0', tintA: '0' } }
}

// Card density (detailed | compact | minimal): how much each list card
// shows. Applied as a data-attr on <html> so CSS hides/shows elements — no re-render
// needed (the card markup always carries every element). 'detailed' = base CSS (no attr needed).
const DENSITIES = ['detailed', 'compact', 'minimal']
window.applyDensity = (d) => {
  const v = DENSITIES.includes(d) ? d : 'detailed'
  document.documentElement.dataset.density = v
  try { localStorage.setItem('csm.density', v) } catch { /* ignore */ }
}
window.getDensity = () => { try { return localStorage.getItem('csm.density') || 'detailed' } catch { return 'detailed' } }

// The density picker — three choices plus a live sample card that inherits the global
// data-density and so morphs as you click. Settings and first-run setup both need it, and a
// second hand-written copy would drift, so it lives in a <template> that every
// [data-density-slot] instantiates. Idempotent: mounting twice replaces, never appends.
window.mountDensityPickers = () => {
  const tpl = document.getElementById('tpl-density')
  if (!tpl) return
  document.querySelectorAll('[data-density-slot]').forEach(slot => {
    if (!slot.firstElementChild) slot.appendChild(tpl.content.cloneNode(true))
  })
  window.syncDensityChoices()
}
window.syncDensityChoices = () => {
  const d = window.getDensity()
  document.querySelectorAll('[data-density-choice]').forEach(b =>
    b.classList.toggle('active', b.dataset.densityChoice === d))
}
// Delegated, so a picker mounted later is wired without re-binding anything.
document.body.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-density-choice]')
  if (!btn) return
  e.preventDefault()
  window.applyDensity(btn.dataset.densityChoice)
  window.syncDensityChoices()
})

// Compact chrome: hide the text labels on the view switch + New button (icons only),
// for an Android-style pared-back UI. Applied as a class on <html> (so the head can
// set it pre-paint); CSS hides .btn-label under .compact-chrome.
window.applyCompactChrome = (on) => {
  document.documentElement.classList.toggle('compact-chrome', !!on)
  try { localStorage.setItem('csm.compactChrome', on ? '1' : '0') } catch { /* ignore */ }
}
window.getCompactChrome = () => { try { return localStorage.getItem('csm.compactChrome') === '1' } catch { return false } }

// Remappable keyboard shortcuts. Only the single-key "jump" actions are remappable;
// arrows / Enter / Esc stay fixed. Stored as { action: key } in localStorage.csm.keys.
// The models the app offers for the sessions it launches, and for Claude Code's own
// /advisor. '' is not "no model" — it means send no --model / leave the key alone, so the
// user's own settings.json decides. Kept here so Settings and first-run setup share one list.
// The bare names are Claude Code's aliases, which follow each family's newest model, so
// they are labelled as such rather than with a version they will outlive.
window.CLAUDE_MODELS = [
  ['', ''],
  ['opus[1m]', 'Opus — latest, 1M context'],
  ['opus', 'Opus — latest'],
  ['claude-opus-5-5[1m]', 'Opus 5.5 (1M context)'],
  ['claude-opus-5-5', 'Opus 5.5'],
  ['sonnet', 'Sonnet — latest'],
  ['claude-sonnet-5-5', 'Sonnet 5.5'],
  ['haiku', 'Haiku — latest'],
  ['fable', 'Fable — latest'],
  ['claude-fable-5-1', 'Fable 5.1'],
]
const DEFAULT_KEYS = { search: '/', viewToggle: 'v', board: 'b', tabRunning: '1', tabClosed: '2', tabArchived: '3' }
window.KEY_ACTIONS = [
  { id: 'search', label: 'Focus search' },
  { id: 'viewToggle', label: 'Toggle list / board' },
  { id: 'board', label: 'Open board' },
  { id: 'tabRunning', label: 'Tab: Running' },
  { id: 'tabClosed', label: 'Tab: Closed' },
  { id: 'tabArchived', label: 'Tab: Archived' },
]
window.getKeys = () => {
  let stored = {}
  try { stored = JSON.parse(localStorage.getItem('csm.keys') || '{}') } catch { stored = {} }
  return { ...DEFAULT_KEYS, ...(stored && typeof stored === 'object' ? stored : {}) }
}
window.setKey = (action, key) => {
  if (!(action in DEFAULT_KEYS) || !key) return
  const next = { ...window.getKeys(), [action]: key }
  try { localStorage.setItem('csm.keys', JSON.stringify(next)) } catch { /* ignore */ }
}
window.setKeys = (map) => { try { localStorage.setItem('csm.keys', JSON.stringify(map || {})) } catch { /* ignore */ } }
window.resetKeys = () => { try { localStorage.removeItem('csm.keys') } catch { /* ignore */ } }

// Shortcuts the user records on any of these actions (Settings → Shortcuts), stored as
// { action: combo } in localStorage.csm.shortcuts; none is set by default. A session
// action runs on the selected session through its right-click menu row (ui.js,
// runSessionAction), so it is refused for the same reasons the menu greys it out.
const IS_MAC_KEYS = /Mac/.test(navigator.platform || navigator.userAgent || '')
const clickEl = (id) => () => { const el = document.getElementById(id); if (el && !el.disabled) el.click() }
window.SHORTCUT_ACTIONS = [
  { id: 'newSession', label: 'New session', run: clickEl('new-session-btn') },
  { id: 'syncAll', label: 'Sync all', run: clickEl('sync-all-btn') },
  { id: 'settings', label: 'Settings', run: clickEl('settings-btn') },
  { id: 'assistant', label: 'Open the assistant', run: () => window.CSMBrutusUI && window.CSMBrutusUI.open() },
  { id: 'listView', label: 'List view', run: () => setViewMode('list') },
  { id: 'boardView', label: 'Board view', run: () => setViewMode('board') },
  { id: 'resume', label: 'Resume in terminal', session: ['Resume in terminal', 'Restart from notes'] },
  { id: 'pause', label: 'Pause', session: ['Pause'] },
  { id: 'sync', label: 'Sync tickets and pull requests', session: ['Sync tickets and pull requests'] },
  { id: 'addToBoard', label: 'Add to board…', session: ['Add to board…'] },
  { id: 'pin', label: 'Pin / unpin', session: ['Pin to the top', 'Unpin from the top'] },
  { id: 'revealCode', label: 'Reveal the code folder', session: ['Reveal the code folder'] },
  { id: 'revealNotes', label: 'Reveal the notes folder', session: ['Reveal the notes folder'] },
  { id: 'close', label: 'Close session', session: ['Close session'] },
  { id: 'archive', label: 'Archive', session: ['Archive'] },
  { id: 'inviteModels', label: 'Invite models…', session: ['Invite models…'] },
  { id: 'dismissModels', label: 'Dismiss models', session: ['Dismiss models'] },
]
window.getShortcuts = () => {
  try { return window.CSMKeymap.clean(JSON.parse(localStorage.getItem('csm.shortcuts') || '{}')) } catch { return {} }
}
window.setShortcut = (action, combo) => {
  const next = { ...window.getShortcuts() }
  if (combo) next[action] = combo; else delete next[action]
  try { localStorage.setItem('csm.shortcuts', JSON.stringify(next)) } catch { /* ignore */ }
}
window.resetShortcuts = () => { try { localStorage.removeItem('csm.shortcuts') } catch { /* ignore */ } }

function shortcutNote(text) {
  document.querySelector('.shortcut-note')?.remove()
  const t = document.createElement('div')
  t.className = 'bru-toast shortcut-note'; t.setAttribute('role', 'status')
  t.textContent = text
  document.body.appendChild(t)
  setTimeout(() => t.remove(), 3500)
}

// Capture phase, so a combo reaches its action before the terminal or a text field takes it.
// ⌥⌘P: ten seconds of frame timings while you scroll, said in one line and copied, for a
// report on smoothness measured in the real app (lib/frame-probe.js).
let frameProbeRunning = false
document.addEventListener('keydown', async (e) => {
  if (e.repeat || !window.CSMKeymap || !window.CSMFrameProbe) return
  if (window.CSMKeymap.fromEvent(e, IS_MAC_KEYS) !== 'Mod+Alt+P' || frameProbeRunning) return
  e.preventDefault(); e.stopPropagation()
  frameProbeRunning = true
  shortcutNote('Measuring for 10 s — scroll now')
  const F = window.CSMFrameProbe
  const times = await F.record(10000)
  frameProbeRunning = false
  const line = F.summary(F.stats(times), { terminals: document.querySelectorAll('.terminal-session-div').length })
  // The result stays until closed, with a Copy button: WKWebView refuses a clipboard write
  // ten seconds after the key press (no user gesture left), so only a click can copy it.
  document.querySelector('.shortcut-note')?.remove()
  const t = document.createElement('div')
  t.className = 'bru-toast shortcut-note frame-probe-result'; t.setAttribute('role', 'status')
  t.innerHTML = '<span></span><a data-a="copy">Copy</a><a data-a="close">Close</a>'
  t.querySelector('span').textContent = line
  t.querySelector('[data-a=copy]').onclick = async (ev) => {
    try { await navigator.clipboard.writeText(line); ev.target.textContent = 'Copied' } catch { ev.target.textContent = 'Could not copy' }
  }
  t.querySelector('[data-a=close]').onclick = () => t.remove()
  document.body.appendChild(t)
}, true)

document.addEventListener('keydown', (e) => {
  if (e.repeat || !window.CSMKeymap) return
  const combo = window.CSMKeymap.fromEvent(e, IS_MAC_KEYS)
  if (!combo) return
  const map = window.getShortcuts()
  const action = window.SHORTCUT_ACTIONS.find(a => map[a.id] === combo)
  if (!action) return
  // Settings records shortcuts; any other dialog is in charge of the keyboard.
  if (document.querySelector('dialog[open]')) return
  // Ctrl and ⌥ combos belong to the shell in the embedded terminal; only ⌘ ones are ours there.
  if (!combo.startsWith('Mod+') && e.target && e.target.closest && e.target.closest('.xterm')) return
  e.preventDefault(); e.stopPropagation()
  if (!action.session) { action.run(); return }
  const s = selectedKey && sessions.find(x => sessionKey(x) === selectedKey)
  if (!s) { shortcutNote(`${action.label}: select a session first`); return }
  const r = window.runSessionAction ? window.runSessionAction(s, action.session) : { ok: false, why: '' }
  if (!r.ok) shortcutNote(`${action.label}: ${r.why || 'not available for this session'}`)
}, true)

// Does a session match a free-text query across its name/ticket/category/goal/path/branch?
// Delegated to the tested model: this used to read `s.ticket` only — the primary — and
// nothing about pull requests, so a session's PR was unsearchable and its second ticket
// invisible. See renderer/lib/search-model.js.
function matchesSearch(s, query) {
  return window.CSMSearch.matchesSearch(s, query)
}
function filterSessions(list, query) {
  let out = list
  if (activeSpaceFilters.size > 0) out = out.filter(s => window.passesSpaceFilter(s.root))
  if (activeCatFilters.size > 0) out = out.filter(s => activeCatFilters.has(s.category || 'OTHER'))
  if (query) out = out.filter(s => matchesSearch(s, query))
  return out
}
// Predicates exposed for the board renderer (which filters its cards directly rather
// than going through filterSessions). Empty filter / empty query = everything passes.
window.passesCatFilter = (cat) => activeCatFilters.size === 0 || activeCatFilters.has(cat || 'OTHER')
window.passesSearch = (s) => matchesSearch(s, searchQuery)
// Free-text match for arbitrary strings (board notes) against the current query.
window.queryMatches = (text) => matchesSearch({ name: text || '' }, searchQuery)

// Filter — a single "⚲ Filter" button per view bar that opens a checkbox popover
// (Spaces + Categories). Replaces the old chip row + the board space selector.
// activeCatFilters / activeSpaceFilters are the source of truth (filterSessions + board).
// How sessions are ordered inside each category of the List: 'manual' (the order you
// drag, the default) or one of CSMSort's modes. Kept per viewer in localStorage.
let listSort = (() => { try { return window.CSMSort.normalizeMode(localStorage.getItem('csm.listSort')) } catch { return 'manual' } })()
window.getListSort = () => listSort
function setListSort(mode) {
  listSort = window.CSMSort.normalizeMode(mode)
  try { localStorage.setItem('csm.listSort', listSort) } catch { /* per-viewer convenience only */ }
  renderCategoryFilters()
  renderAll(filterSessions(sessions, searchQuery), selectedKey, activeTab, true)
}

function renderCategoryFilters() {
  const n = activeCatFilters.size + activeSpaceFilters.size
  const btn = `<button class="filter-btn ${n ? 'active' : ''}" data-filter-open aria-label="Filter" title="Filter by space or category">⚲ <span class="btn-label">Filter</span>${n ? ` <span class="filter-count">${n}</span>` : ''}</button>`
  const mode = (window.CSMSort.MODES.find(m => m.id === listSort) || {}).label || 'Manual'
  const sortBtn = `<button class="filter-btn ${listSort !== 'manual' ? 'active' : ''}" data-sort-open aria-label="Sort" title="Order inside each category">⇅ <span class="btn-label">${listSort === 'manual' ? 'Sort' : escapeAttr(mode)}</span></button>`
  const listEl = document.getElementById('cat-filter-list')
  if (listEl) listEl.innerHTML = btn + sortBtn
  const boardEl = document.getElementById('cat-filter-board')
  if (boardEl) boardEl.innerHTML = btn
}

function closeSortMenu() {
  const m = document.getElementById('sort-menu')
  if (m) m.remove()
  document.removeEventListener('mousedown', onSortOutside, true)
  document.removeEventListener('keydown', onSortEsc, true)
}
function onSortOutside(e) { if (!e.target.closest('#sort-menu') && !e.target.closest('[data-sort-open]')) closeSortMenu() }
function onSortEsc(e) { if (e.key === 'Escape') { e.preventDefault(); closeSortMenu() } }
function openSortMenu(anchor) {
  if (document.getElementById('sort-menu')) { closeSortMenu(); return }
  const rows = window.CSMSort.MODES.map(m =>
    `<button class="filter-opt ${m.id === listSort ? 'on' : ''}" data-sort="${m.id}"><span class="filter-box"></span><span class="filter-opt-name">${m.label}</span></button>`).join('')
  const menu = document.createElement('div')
  menu.id = 'sort-menu'
  menu.className = 'filter-menu'
  menu.innerHTML = `<div class="filter-menu-head">Order inside each category</div><div class="filter-menu-list">${rows}</div>` +
    `<div class="filter-menu-hint">Manual is the order you drag. Sorted, the List does not take drops.</div>`
  document.body.appendChild(menu)
  const r = anchor.getBoundingClientRect()
  menu.style.top = `${Math.round(r.bottom + 4)}px`
  menu.style.left = `${Math.round(Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)))}px`
  setTimeout(() => {
    document.addEventListener('mousedown', onSortOutside, true)
    document.addEventListener('keydown', onSortEsc, true)
  }, 0)
}

function closeFilterMenu() {
  const m = document.getElementById('filter-menu')
  if (m) m.remove()
  document.removeEventListener('mousedown', onFilterOutside, true)
  document.removeEventListener('keydown', onFilterEsc, true)
}
function onFilterOutside(e) {
  if (!e.target.closest('#filter-menu') && !e.target.closest('[data-filter-open]')) closeFilterMenu()
}
function onFilterEsc(e) { if (e.key === 'Escape') { e.preventDefault(); closeFilterMenu() } }

// Build the filter popover anchored under the clicked button. A Spaces section (when
// >1 space) + a Categories section (deduped — a name in 2 spaces → one row). Toggling
// updates activeSpaceFilters / activeCatFilters live.
function openFilterMenu(anchor) {
  if (document.getElementById('filter-menu')) { closeFilterMenu(); return }
  const opt = (on, attr, label) =>
    `<button class="filter-opt ${on ? 'on' : ''}" ${attr}><span class="filter-box"></span><span class="filter-opt-name">${label}</span></button>`
  let spaceSection = ''
  if (window.multiSpace && window.multiSpace()) {
    const spaceRows = configRoots()
      .map(sp => opt(activeSpaceFilters.has(sp), `data-filter-space="${escapeAttr(sp)}"`, sp)).join('')
    spaceSection = `<div class="filter-menu-head">Spaces</div><div class="filter-menu-list">${spaceRows}</div>`
  }
  const catRows = rootCategoryNames()
    .map(cat => opt(activeCatFilters.has(cat), `data-filter-cat="${escapeAttr(cat)}"`, cat)).join('')
  const total = activeCatFilters.size + activeSpaceFilters.size
  const clear = total
    ? `<button class="filter-opt filter-clear" data-filter-clear>Clear (${total})</button>` : ''
  const menu = document.createElement('div')
  menu.id = 'filter-menu'
  menu.className = 'filter-menu'
  menu.innerHTML = `${spaceSection}<div class="filter-menu-head">Categories</div><div class="filter-menu-list">${catRows}</div>${clear}`
  document.body.appendChild(menu)
  const r = anchor.getBoundingClientRect()
  menu.style.top = `${Math.round(r.bottom + 4)}px`
  menu.style.left = `${Math.round(Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)))}px`
  setTimeout(() => {
    document.addEventListener('mousedown', onFilterOutside, true)
    document.addEventListener('keydown', onFilterEsc, true)
  }, 0)
}
// Escapes a value for an HTML attribute or text. Space names are free text (quotes,
// accents, spaces), so every name interpolated into markup goes through this.
function escapeAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') }

// +New: the selected space (a config root name). Both the category list AND the space
// the session launches under derive from it.
let nsRoot = ''
// Distinct category names that live in a given space.
function categoriesForRoot(rootName) {
  const cats = (window.CSM_CONFIG && window.CSM_CONFIG.categories) || []
  const names = cats
    .filter(c => c.root === rootName)
    .map(c => c.name)
  return names.length ? [...new Set(names)] : filterCategories()
}

// Fill the +New modal's category dropdown from config, escaping every name. Shows the Space <select> only when >1 space exists, and filters the
// categories to the selected space.
function populateNewSessionCategories() {
  const sel = document.getElementById('ns-category')
  if (!sel) return
  const spaces = configRoots()
  const multi = spaces.length > 1
  const field = document.getElementById('ns-space-field')
  const spaceSel = document.getElementById('ns-space')
  if (field) field.hidden = !multi
  if (multi && spaceSel) {
    if (!spaces.includes(nsRoot)) nsRoot = spaces[0]
    spaceSel.innerHTML = spaces.map(s => `<option value="${escapeAttr(s)}">${escapeAttr(s)}</option>`).join('')
    spaceSel.value = nsRoot
  }
  const list = multi ? categoriesForRoot(nsRoot) : filterCategories()
  sel.innerHTML = list.map(cat => `<option value="${escapeAttr(cat)}">${escapeAttr(cat)}</option>`).join('')
  syncPrField()   // selected category may have changed → toggle the PR field
}

function applyFilterChange() {
  selectedKey = null
  window._lastSelectedKey = null
  renderCategoryFilters()
  if (viewMode === 'board') { if (window.renderBoard) window.renderBoard() }
  else renderAll(filterSessions(sessions, searchQuery), selectedKey, activeTab, true)
}
function toggleCategoryFilter(cat) {
  if (activeCatFilters.has(cat)) activeCatFilters.delete(cat); else activeCatFilters.add(cat)
  applyFilterChange()
}
function toggleSpaceFilter(space) {
  if (activeSpaceFilters.has(space)) activeSpaceFilters.delete(space); else activeSpaceFilters.add(space)
  applyFilterChange()
}

let fetchInFlight = false
async function fetchAndRender(resort = false) {
  fetchInFlight = true
  // Capture the tab this fetch is FOR. switchTab() flips activeTab and fires its own
  // fetch without waiting for an in-flight one, so activeTab can change during the
  // awaits below. Keying everything off `tab` (not the live activeTab) keeps this
  // fetch self-consistent, and we bail before clobbering shared state if the user has
  // since moved on.
  const tab = activeTab
  try {
    let fetched
    if (tab === 'running') {
      // Running = active (live pid) ∪ stale (terminal gone, not /closed yet).
      const [active, stale] = await Promise.all([
        window.api.getSessions(),
        window.api.getHistoricalSessions('stale'),
      ])
      noteLiveSessions(active)
      applyDockStatus(active)
      fetched = [...active, ...stale]
    } else {
      fetched = await window.api.getHistoricalSessions(tab)
    }
    // Per-tab badge count — keyed by the fetched tab, so it's valid to record even if
    // we've since switched away (current tab updates each poll; others fill on visit).
    window._tabCounts = window._tabCounts || {}
    window._tabCounts[tab] = fetched.length
    // Stale result: the user switched tabs mid-flight (their switch started its own
    // fetch). This data is for a tab that's no longer showing — don't paint it over the
    // current view or clobber the shared session list.
    if (tab !== activeTab) return
    sessions = fetched
    // Closed, archived or vanished sessions give their pin back (lib/pins-model.js).
    if (tab === 'running') {
      const kept = window.CSMPins.keepRunning(pinnedKeys, fetched.map(s => s.notesPath || s.sessionId || s.name || ''))
      if (kept.length !== pinnedKeys.length) { pinnedKeys = kept; savePins() }
    }
    window._lastSessions = sessions
    window._lastSelectedKey = selectedKey
    window._sessionsLoaded = true   // first fetch done → empty list shows "empty", not "Loading…"
    if (tab === 'running') window._waitingCount = sessions.filter(s => s.status === 'waiting').length
    // Prune list-org of sessions no longer present (moved to Closed/Archived, etc.).
    // Each tab prunes only its own buckets: another tab's keys are not in this session set.
    if (['running', 'closed', 'archived'].includes(tab)) {
      const Org = window.CSMListOrg
      const multi = !!(window.multiSpace && window.multiSpace())
      const liveByCat = {}
      // The pinned block keeps its manual order under a reserved bucket (ui.js
      // PINNED_CAT). It is not a real category, so nothing would list its keys as live
      // and prune would empty it on the very next poll — feed it explicitly.
      const pinnedCat = window.PINNED_CAT || '__pinned__'
      if (tab === 'running') liveByCat[pinnedCat] = new Set()
      let st = Org.load()
      for (const s of sessions) {
        const key = s.notesPath || s.sessionId || s.name || ''
        const c = s.category || (s.entrypoint === 'claude-desktop' ? 'Claude Desktop' : 'OTHER')
        const bucket = Org.bucketName(tab, s.root || '—', c, multi)
        // A category split per space starts from what the shared bucket held.
        if (tab === 'running' && bucket !== c) st = Org.adopt(st, bucket, c)
        ;(liveByCat[bucket] = liveByCat[bucket] || new Set()).add(key)
        if (tab === 'running' && isPinned(key)) liveByCat[pinnedCat].add(key)
      }
      Org.save(Org.prune(st, liveByCat, (name) => Org.bucketTab(name) === tab))
    }
    renderAll(filterSessions(sessions, searchQuery), selectedKey, tab, resort)
  } catch (err) {
    console.error('Failed to fetch sessions:', err)
  } finally {
    fetchInFlight = false
  }
}

// Open a session's detail in the slide-over drawer WITHOUT leaving the board (UX:
// the board is the cockpit — see + act in context instead of redirecting to the list).
window.openBoardDetail = (key) => {
  const s = (window._boardIndex || {})[key]
  if (!s) return
  selectedKey = key
  window._lastSelectedKey = key
  const tab = (s.state === 'closed' || s.state === 'archived') ? s.state : 'running'
  if (window.renderDetailPanel) window.renderDetailPanel(s, tab)
  document.getElementById('panel-detail').classList.add('open')
  document.getElementById('scrim').classList.add('open')
  if (window.refreshUsage) window.refreshUsage()
}

// The board is GLOBAL — it resolves placed sessions across all states. Cache the
// combined lists by sessionKey so board cards render without per-card fetches.
window._boardIndex = {}
// Session ids with a live claude process, as of the last get_sessions() answer.
let liveSessionIds = new Set()
function noteLiveSessions(active) {
  liveSessionIds = new Set((active || []).filter(s => s.state === 'active').map(s => s.sessionId).filter(Boolean))
}
async function buildBoardIndex() {
  try {
    const [running, hist] = await Promise.all([
      window.api.getSessions(),
      window.api.getHistoricalAll(),   // {stale, closed, archived} in one scan
    ])
    noteLiveSessions(running)
    applyDockStatus(running)
    const idx = {}
    for (const s of [...running, ...hist.stale, ...hist.closed, ...hist.archived]) idx[sessionKey(s)] = s
    window._boardIndex = idx
  } catch (err) { console.error('board index fetch failed:', err) }
}
window.refreshBoard = async () => {
  await buildBoardIndex()
  if (viewMode === 'board' && window.renderBoard) window.renderBoard()
}

function selectSession(key) {
  const changing = key !== selectedKey
  selectedKey = key === selectedKey ? null : key
  window._lastSelectedKey = selectedKey
  // Switching sessions must NOT kill the embedded terminal — keep the pty alive
  // so sessions run in parallel. If the newly selected session already has a live
  // terminal, reveal it; otherwise just hide the pane (the previous pty keeps
  // running in the background). Only "Close session ✕" kills.
  if (changing) {
    const sel = selectedKey && sessions.find(s => sessionKey(s) === selectedKey)
    // A session has at most one live embedded pty. liveTerminalKeyFor finds it by notes.md
    // (stable across resume sid-changes) then by sessionId — so a backgrounded terminal is
    // re-revealed whether it was a +New (notesPath key) or a resumed one (older sid key).
    const tkey = sel && window.liveTerminalKeyFor ? window.liveTerminalKeyFor(sel.sessionId, sel.notesPath) : null
    if (tkey) {
      window.openTerminalPane(tkey, sel.cwd || '')
    } else if (window.getTerminalVisible && window.getTerminalVisible()) {
      window.hideTerminalPane()
    }
  }
  // resort=false → selecting must never reorder the list under the cursor
  renderAll(filterSessions(sessions, searchQuery), selectedKey, activeTab, false)
  if (window.refreshUsage) window.refreshUsage()
}

// Reveal the selected card in the list, the way an editor reveals the open file: its
// collapsed group opens, and the card is centred when it is out of view — a card already
// visible is left where it is, so a click never makes the list jump.
function revealSelected() {
  if (!selectedKey || (window.viewMode && window.viewMode !== 'list')) return
  const find = () => document.querySelector(`#panel-list .list-card[data-key="${CSS.escape(selectedKey)}"]`)
  let card = find()
  if (!card) return
  const folded = card.closest('.list-group-body.collapsed')
  if (folded) {
    const head = folded.parentElement && folded.parentElement.querySelector('.list-group-head[data-group-collapse]')
    if (head) head.click()
    card = find()
    if (!card) return
  }
  const list = document.getElementById('panel-list')
  const l = list.getBoundingClientRect(), c = card.getBoundingClientRect()
  if (c.top >= l.top && c.bottom <= l.bottom) return
  card.scrollIntoView({ block: 'center', behavior: 'smooth' })
}
window.revealSelected = revealSelected
// A click anywhere in the session's panel — its details or its terminal — reveals it.
document.getElementById('panel-detail')?.addEventListener('mousedown', () => revealSelected())

// From the board → reveal a session in the List view: switch to its tab (Running /
// Closed / Archived), load it, then select + scroll to it. The tab is inferred from
// the session shape (running sessions carry a live `status`; historical ones a
// `historyStatus`).
window.goToSession = async (key) => {
  // Brutus names sessions from any tab: the index is built for the board, so build it here
  // when the session is not in it yet.
  if (!(window._boardIndex || {})[key]) await buildBoardIndex()
  const s = (window._boardIndex || {})[key]
  if (!s) return
  // active + stale both live in the Running tab; closed/archived in their own.
  const tab = (s.state === 'closed' || s.state === 'archived') ? s.state : 'running'
  if (activeTab !== tab) {
    activeTab = tab
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab))
    await fetchAndRender(true)
  }
  setViewMode('list')
  selectedKey = null   // selectSession toggles — clear first so this always selects
  selectSession(key)
  revealSelected()
}

function switchTab(tab) {
  activeTab = tab
  selectedKey = null
  window._lastSelectedKey = null
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.tab === tab)
  })
  fetchAndRender(true)  // tab switch → fresh sort
}

function cycleTab(dir) {
  const tabs = ['running', 'closed', 'archived']
  const i = tabs.indexOf(activeTab)
  switchTab(tabs[(i + dir + tabs.length) % tabs.length])
}

// Re-reveal a backgrounded embedded terminal for the still-selected session — used
// when arriving at the List view (e.g. from Board, which hides the terminal pane).
// Idempotent: bails if a terminal is already showing or nothing live is selected.
function restoreTerminalForSelected() {
  if (window.getTerminalVisible && window.getTerminalVisible()) return
  if (!selectedKey) return
  const sel = sessions.find(s => sessionKey(s) === selectedKey)
  if (!sel || !window.openTerminalPane) return
  // Find the live terminal by notes.md (stable across resume sid-changes) then sessionId.
  const tkey = window.liveTerminalKeyFor ? window.liveTerminalKeyFor(sel.sessionId, sel.notesPath) : null
  if (tkey) window.openTerminalPane(tkey, sel.cwd || '')
}

function setViewMode(mode) {
  const prevMode = viewMode
  viewMode = mode
  window.viewMode = mode   // exposed for settings.js (refresh board after column edits)
  document.body.classList.toggle('mode-list', mode === 'list')
  document.body.classList.toggle('mode-board', mode === 'board')
  document.querySelectorAll('.view-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === mode)
  })
  if (mode === 'board') {
    // Board is global; the terminal pane belongs to the detail panel (hidden here).
    if (window.getTerminalVisible && window.getTerminalVisible()) window.hideTerminalPane()
    const bs = document.getElementById('board-search')   // reflect any active search
    if (bs && bs.value !== searchQuery) bs.value = searchQuery
    if (window.renderBoard) window.renderBoard()     // columns now (don't wait on the fetch)
    if (window.refreshBoard) window.refreshBoard()   // then refresh card data from sessions
    return
  }
  renderAll(filterSessions(sessions, searchQuery), selectedKey, activeTab, false)
  // Arriving at List from another view (Board hides the terminal pane on the way
  // out) → bring the selected session's live terminal back into view.
  if (mode === 'list' && prevMode !== 'list') restoreTerminalForSelected()
}

// Close the board's slide-over drawer
function closeDrawer() {
  // Dismissing the drawer only hides the terminal (pty stays alive); "Close session ✕" kills.
  if (window.getTerminalVisible && window.getTerminalVisible()) window.hideTerminalPane()
  selectedKey = null
  window._lastSelectedKey = null
  renderAll(filterSessions(sessions, searchQuery), selectedKey, activeTab, false)
}

// Search — both fields (sidebar + board filterbar) drive the same query
const SEARCH_FIELD_IDS = ['search-field', 'board-search']
function onSearchInput(e) {
  searchQuery = e.target.value.trim()
  selectedKey = null
  // keep both search fields (list / board) in sync
  for (const id of SEARCH_FIELD_IDS) {
    const el = document.getElementById(id)
    if (el && el !== e.target && el.value !== e.target.value) el.value = e.target.value
  }
  if (viewMode === 'board') { if (window.renderBoard) window.renderBoard() }
  else renderAll(filterSessions(sessions, searchQuery), selectedKey, activeTab, true)
}
SEARCH_FIELD_IDS.forEach(id => {
  const el = document.getElementById(id)
  if (el) el.addEventListener('input', onSearchInput)
})

// The empty state's way back into first-run setup — the same panel Settings opens.
document.body.addEventListener('click', (e) => {
  if (e.target.closest('[data-open-onboarding]') && window.openOnboarding) window.openOnboarding()
})

document.body.addEventListener('click', (e) => {
  // The whole title bar folds — not just the arrow and the name — except its own buttons.
  // The fold paints at once and the re-read follows: waiting for the re-read made a slow
  // one look like a missed click, and the second click undid the first.
  const chev = e.target.closest('[data-group-collapse]')
  if (chev && !e.target.closest('button')) {
    if (Date.now() - (window._listDragEndedAt || 0) < 300) return   // a drag's release, not a click
    const head = chev.closest('.list-group-head')
    const body = head && head.parentElement && head.parentElement.querySelector('.list-group-body')
    if (body) {
      const collapsed = !body.classList.contains('collapsed')
      body.classList.toggle('collapsed', collapsed)
      const arrow = head.querySelector('.list-group-chev')
      if (arrow) arrow.classList.toggle('collapsed', collapsed)
    }
    window.CSMListOrg.save(window.CSMListOrg.toggleGroupCollapsed(window.CSMListOrg.load(), head.dataset.cat, head.dataset.group))
    fetchAndRender(false)
    return
  }
  const del = e.target.closest('[data-group-delete]')
  if (del) {
    const head = del.closest('.list-group-head')
    window.CSMListOrg.save(window.CSMListOrg.deleteGroup(window.CSMListOrg.load(), head.dataset.cat, head.dataset.group))
    fetchAndRender(false)
    return
  }
})

document.body.addEventListener('click', (e) => {
  const trigger = e.target.closest('[data-group-rename]')
  if (!trigger) return
  const head = trigger.closest('.list-group-head')
  if (!head) return
  const nameEl = head.querySelector('.list-group-name')
  if (!nameEl || head.querySelector('.list-group-name-input')) return   // no name, or already editing
  const cat = head.dataset.cat, gid = head.dataset.group
  const input = document.createElement('input')
  input.className = 'list-group-name-input'
  input.value = nameEl.textContent.trim()
  nameEl.replaceWith(input)
  window._listEditing = true
  input.focus(); input.select()
  let settled = false
  const settle = (commit) => {
    if (settled) return; settled = true
    window._listEditing = false
    if (document.activeElement === input) input.blur()
    if (commit) {
      const v = input.value.trim()
      if (v) window.CSMListOrg.save(window.CSMListOrg.renameGroup(window.CSMListOrg.load(), cat, gid, v))
    }
    fetchAndRender(false)   // repaint (commit persisted, or revert on cancel)
  }
  input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); settle(true) }
    else if (ev.key === 'Escape') { ev.preventDefault(); settle(false) }
  })
  input.addEventListener('blur', () => settle(true))
})

// When an embedded terminal opens, it resumes the session — which makes a Closed
// session live. Remember the session (so renderAll keeps its panel + terminal
// alive across the Closed→Running migration) and flip the view to the Running tab,
// keeping the session selected. The selection key (notesPath) is stable across
// tabs, so once the resumed session registers in the running list it stays current.
window.onTerminalOpened = (key) => {
  // `key` is a sessionId (Resume/Restart) or a notesPath (embedded +New). Match either —
  // for a brand-new +New session not yet in the list, s is undefined and the synthetic
  // _terminalSession seeded at submit stays put until the poll discovers the real one.
  const s = sessions.find(x => x.sessionId === key || sessionKey(x) === key)
  if (s) window._terminalSession = s
  // Select the session regardless of which tab we're already on — this used to happen
  // only in the tab-switch branch below, so opening a terminal FROM the Running tab (the
  // common case: click Resume while already there) never highlighted anything. You'd end
  // up inside a session with no card marked as the one you're in.
  if (s) { selectedKey = sessionKey(s); window._lastSelectedKey = selectedKey }
  if (activeTab !== 'running') {
    activeTab = 'running'
    document.querySelectorAll('.tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === 'running')
    })
    fetchAndRender(true)
  } else {
    // Already on the running tab — re-render so the header picks up the icons
    // now that the terminal is visible, and the newly-selected card highlights.
    renderAll(filterSessions(sessions, searchQuery), selectedKey, activeTab, false)
  }
}
window.onTerminalClosed = () => {
  window._terminalSession = null
  // Terminal hidden → header drops its icons, info pane shows the full Actions row.
  renderAll(filterSessions(sessions, searchQuery), selectedKey, activeTab, false)
}

// True if this session's claude process is currently live. Read from the last
// get_sessions() answer, whichever view asked for it: the List's Running tab and the
// Board both fetch it on every poll. It used to read the List's own array, which is
// frozen on the Board and holds no running session on Closed/Archived, so a Board
// Resume skipped the "already running" warning. Stale sessions (dead pid, not
// /closed) are not live.
window.isSessionLive = (sid) => !!sid && liveSessionIds.has(sid)

window.sessionNameFor = (sid) => {
  const s = (window._lastSessions || []).find(x => x.sessionId === sid)
  return (s && s.name) || 'This session'
}

// Promise-based confirm dialog. Resolves 'confirm' | 'extra' | 'cancel'. The
// optional extra button (extraLabel) sits between Cancel and the primary action.
window.confirmAction = ({ title = 'Heads up', body = '', confirmLabel = 'Continue', extraLabel = null } = {}) =>
  new Promise((resolve) => {
    const modal = document.getElementById('confirm-modal')
    document.getElementById('confirm-title').textContent = title
    document.getElementById('confirm-body').textContent = body
    const okBtn = document.getElementById('confirm-ok')
    const cancelBtn = document.getElementById('confirm-cancel')
    const extraBtn = document.getElementById('confirm-extra')
    okBtn.textContent = confirmLabel
    if (extraLabel) { extraBtn.textContent = extraLabel; extraBtn.hidden = false } else { extraBtn.hidden = true }
    const done = (val) => {
      okBtn.removeEventListener('click', onOk)
      cancelBtn.removeEventListener('click', onCancel)
      extraBtn.removeEventListener('click', onExtra)
      modal.removeEventListener('cancel', onEsc)
      modal.close()
      resolve(val)
    }
    const onOk = () => done('confirm')
    const onCancel = () => done('cancel')
    const onExtra = () => done('extra')
    const onEsc = () => done('cancel') // Esc key
    okBtn.addEventListener('click', onOk)
    cancelBtn.addEventListener('click', onCancel)
    extraBtn.addEventListener('click', onExtra)
    modal.addEventListener('cancel', onEsc)
    modal.showModal()
  })

// Re-fetch + re-render the current tab (e.g. after archiving moves a session out).
// Called after every close, archive, sync or pause: the read Brutus keeps for 30 s is out
// of date from then on.
window.refreshSessions = () => { brutusReadAt = 0; return fetchAndRender(true) }

window.selectSession = selectSession
window.switchTab = switchTab
window.closeDrawer = closeDrawer
window.detachSession = (key) => {
  window.api.detachSession(key)
  closeDrawer()  // close the in-app drawer once it pops out to its own window
}

// View toggle buttons — only the titlebar ones (data-view). The theme/scope
// toggles reuse .view-btn but have their own handlers; don't wire setViewMode to them.
document.querySelectorAll('.view-btn[data-view]').forEach(btn => {
  btn.addEventListener('click', () => setViewMode(btn.dataset.view))
})

// New-session backoffice
const newSessionModal = document.getElementById('new-session-modal')
const nsError = document.getElementById('ns-error')
function showNsError(msg) { nsError.textContent = msg; nsError.hidden = false }
function hideNsError() { nsError.hidden = true; nsError.textContent = '' }

// GitHub PR URL — mirrors is_pr_url in lib.rs (Rust re-validates; this is fast UX).
const PR_URL_RE = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+([/#?].*)?$/
function isPrUrl(u) { return PR_URL_RE.test(u) }
// The "PR to review" field is REVIEW-only — show it only for that category.
function syncPrField() {
  const cat = document.getElementById('ns-category')
  const field = document.getElementById('ns-pr-field')
  if (cat && field) field.hidden = cat.value !== 'REVIEW'
}

// Sync all — the per-card Sync for every open session that has a ticket or a PR. The
// decisions live in lib/sync-all-model.js; this is the I/O in the order that model fixes:
// one gh batch over every known PR (fresh states within seconds), then `/sync-refs` one
// session at a time (a headless claude each — sequential, so one runs at a time on the
// machine and on the rate limit), then one more gh batch for what the agents discovered.
// One-line notice in the shared banner strip. Used by the pinned-skill buttons, which have
// no progress of their own to show: a headless run is invisible until it answers.
window.showBanner = (text) => {
  const el = document.getElementById('sync-banner')
  if (!el) return
  const safe = String(text).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))
  el.innerHTML = `<span class="sb-text">${safe}</span><button type="button" class="sb-dismiss" aria-label="Dismiss">\u00d7</button>`
  el.hidden = false
  el.querySelector('.sb-dismiss').addEventListener('click', () => { el.hidden = true; el.innerHTML = '' })
}

// Silent on the network until you press it, like the per-card button. No cancel: a
// headless agent already started cannot be recalled, so a button that promised to would lie.
let syncAllRunning = false
async function runSyncAll() {
  const M = window.CSMSyncAll
  const btn = document.getElementById('sync-all-btn')
  const el = document.getElementById('sync-banner')
  if (!M || !btn || !el || !window.api || syncAllRunning) return
  if (!window.api.syncRefs || !window.api.syncPrStatus) return
  syncAllRunning = true
  btn.disabled = true; btn.classList.add('busy')
  const show = (state) => {
    el.innerHTML = `<span class="sb-text">${M.line(state).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</span>` +
      (state.phase === 'done' || state.phase === 'fatal'
        ? '<button type="button" class="sb-dismiss" aria-label="Dismiss">×</button>' : '')
    el.hidden = false
    const x = el.querySelector('.sb-dismiss')
    if (x) x.addEventListener('click', () => { el.hidden = true; el.innerHTML = '' })
  }
  const finish = () => {
    syncAllRunning = false
    btn.disabled = false; btn.classList.remove('busy')
    if (window.refreshSessions) window.refreshSessions()
  }
  try {
    // Running = active ∪ stale, fetched here rather than read from the current tab's
    // list — Sync all means the open sessions whichever tab is showing.
    const [active, stale] = await Promise.all([
      window.api.getSessions(),
      window.api.getHistoricalSessions('stale'),
    ])
    const targets = M.plan([...(active || []), ...(stale || [])])
    let state = M.start(targets)
    if (!targets.length) {
      el.innerHTML = '<span class="sb-text">Nothing to sync — no open session has a ticket or a pull request yet.</span>' +
        '<button type="button" class="sb-dismiss" aria-label="Dismiss">×</button>'
      el.hidden = false
      el.querySelector('.sb-dismiss').addEventListener('click', () => { el.hidden = true; el.innerHTML = '' })
      finish(); return
    }
    show(state)
    const known = M.knownPrs(targets)
    if (known.length) {
      const res = await window.api.syncPrStatus(known)
      // gh missing or logged out fails the WHOLE call, by design: one thing to fix. Say it
      // once and stop — running N agents to then fail N times on gh helps nobody.
      if (!res || !res.ok) { state = M.reduce(state, { type: 'fatal', error: (res && res.error) || 'unknown error' }); show(state); finish(); return }
      window._prStatus = res.status
      if (window.refreshSessions) window.refreshSessions()
    }
    state = M.reduce(state, { type: 'states-done' })
    for (const t of targets) {
      state = M.reduce(state, { type: 'agent-start', name: t.name }); show(state)
      const res = await window.api.syncRefs(t.notesPath, t.cwd)
      state = (res && res.ok)
        ? M.reduce(state, { type: 'agent-done', name: t.name, prs: res.prs || [] })
        : M.reduce(state, { type: 'agent-failed', name: t.name, error: (res && res.error) || 'unknown error' })
      show(state)
    }
    const fresh = M.newPrs(known, state.discovered)
    if (fresh.length) {
      const res = await window.api.syncPrStatus(fresh)
      if (res && res.ok) window._prStatus = res.status
    }
    state = M.reduce(state, { type: 'restates-done' }); show(state)
  } catch (e) {
    // getSessions / getHistoricalSessions propagate by design (app.js:338 catches them the
    // same way): a failed listing is a real error, shown as such, not an empty run.
    show(M.reduce(M.start([]), { type: 'fatal', error: String(e && e.message || e) }))
  } finally {
    finish()
  }
}
window.runSyncAll = runSyncAll
document.getElementById('sync-all-btn').addEventListener('click', runSyncAll)

// Skill picker: filter as you type, clear a slot, dismiss.
const skillSearch = document.getElementById('skill-pick-search')
if (skillSearch) skillSearch.addEventListener('input', e => window.renderSkillPickList && window.renderSkillPickList(e.target.value))
const skillCancel = document.getElementById('skill-pick-cancel')
if (skillCancel) skillCancel.addEventListener('click', () => document.getElementById('skill-pick-modal').close())
const skillClear = document.getElementById('skill-pick-clear')
if (skillClear) skillClear.addEventListener('click', () => {
  if (window.setPinnedSkill) window.setPinnedSkill('')
  document.getElementById('skill-pick-modal').close()
})

// Which agent CLIs this machine has — asked once per app run (a login shell per CLI is
// not something to pay on every +New), then kept.
let agentsKnown = null
// The same probe, for Settings: asked once per run, shared with ＋New.
let agentsProbe = null
window.knownAgents = () => {
  if (agentsKnown) return Promise.resolve(agentsKnown)
  if (!window.api.agentsAvailable) return Promise.resolve([])
  if (!agentsProbe) agentsProbe = window.api.agentsAvailable().then(got => { if (Array.isArray(got) && got.length) agentsKnown = got; return got }).finally(() => { agentsProbe = null })
  return agentsProbe
}
async function fillAgentChoice() {
  const field = document.getElementById('ns-agent-field')
  const sel = document.getElementById('ns-agent')
  const hint = document.getElementById('ns-agent-hint')
  if (!field || !sel || !window.api.agentsAvailable) return
  if (!agentsKnown) {
    const got = await window.knownAgents()
    if (got && got.error) {
      // Said, not hidden: an empty list would read as "only Claude Code is installed".
      field.hidden = false
      sel.innerHTML = '<option value="claude">Claude Code</option>'
      hint.textContent = `${got.error}. Only Claude Code is offered; open ＋New again to retry.`
      hint.hidden = false
      return
    }
    if (!got || !got.length) return   // asked again at the next +New
    agentsKnown = got
  }
  const names = { claude: 'Claude Code', codex: 'Codex', copilot: 'Copilot' }
  const usable = agentsKnown.filter(a => a.found && a.supported).map(a => a.agent)
  const others = usable.filter(a => a !== 'claude')
  const notes = agentsKnown.filter(a => a.found && !a.supported && a.hint).map(a => a.hint)
  field.hidden = !others.length && !notes.length
  // Starts on the main agent from Settings; one not installed falls back to Claude Code.
  const main = (window.CSM_CONFIG || {}).mainAgent || 'claude'
  const list = usable.includes('claude') ? usable : ['claude', ...usable]
  const pick = list.includes(main) ? main : 'claude'
  sel.innerHTML = list.map(a => `<option value="${escapeAttr(a)}"${a === pick ? ' selected' : ''}>${names[a]}</option>`).join('')
  hint.textContent = notes.join(' ')
  hint.hidden = !notes.length
  describeAgent()
}
// The line at the top of +New says what Start will do, for the agent chosen.
const NS_INTRO_CLAUDE = document.getElementById('ns-intro') ? document.getElementById('ns-intro').innerHTML : ''
function describeAgent() {
  const intro = document.getElementById('ns-intro')
  const sel = document.getElementById('ns-agent')
  if (!intro) return
  const a = sel && !document.getElementById('ns-agent-field').hidden ? sel.value : 'claude'
  const name = { codex: 'Codex', copilot: 'Copilot' }[a]
  intro.innerHTML = name
    ? `Starts <code>${a}</code> in the app's terminal. The app writes the session's <code>notes.md</code>, and ${name} is asked to keep it current.`
    : NS_INTRO_CLAUDE
}
// The model picker of +New: the Settings list, with "" meaning "follow Settings" (labelled
// with what that is today). Greyed for Codex and Copilot, whose model Settings sets.
function fillNsModel() {
  const sel = document.getElementById('ns-model')
  if (!sel || !window.CLAUDE_MODELS) return
  const global = (window.CSM_CONFIG || {}).claudeModel || ''
  const known = window.CLAUDE_MODELS.find(([v]) => v === global)
  sel.textContent = ''
  for (const [v, label] of window.CLAUDE_MODELS) {
    const o = document.createElement('option')
    o.value = v
    o.textContent = v === ''
      ? (global ? `Settings default (${known ? known[1] : global})` : 'Follow my Claude Code setting')
      : label
    sel.appendChild(o)
  }
  sel.value = ''
}
function syncNsModel() {
  const sel = document.getElementById('ns-model')
  const agentSel = document.getElementById('ns-agent')
  if (!sel) return
  const a = agentSel && !document.getElementById('ns-agent-field').hidden ? agentSel.value : 'claude'
  sel.disabled = a !== 'claude'
  if (a !== 'claude') sel.value = ''
  sel.closest('.modal-field').classList.toggle('disabled', a !== 'claude')
  syncNsMode(a === 'claude')
}
// What each model mode does, shown under its picker in +New and in Settings.
const MODEL_MODE_HINTS = {
  max: 'Max: Opus for everything, subagents included. The strongest, and the most expensive.',
  balanced: 'Balanced: your session keeps the model you chose, and hands routine steps like pushing, opening a PR or searching the code to cheaper models.',
  eco: 'Eco: Sonnet runs the session and hands investigations and plans to Opus, routine steps to Haiku. Your usage lasts longest.',
}
window.MODEL_MODE_HINTS = MODEL_MODE_HINTS
function describeModelMode(sel) {
  const hint = sel && document.querySelector(`.model-mode-hint[data-for="${sel.id}"]`)
  if (hint) hint.textContent = sel.disabled ? '' : (MODEL_MODE_HINTS[sel.value] || '')
}
window.describeModelMode = describeModelMode
for (const sel of document.querySelectorAll('.model-mode-select')) {
  sel.addEventListener('change', () => describeModelMode(sel))
}
// Model mode picker of +New: starts at the Settings value, remembers the person's pick
// while the agent changes, and is greyed for agents other than Claude.
function syncNsMode(claude) {
  const sel = document.getElementById('ns-mode')
  if (!sel) return
  sel.disabled = !claude
  sel.value = sel.dataset.want || 'balanced'
  sel.closest('.modal-field').classList.toggle('disabled', !claude)
  describeModelMode(sel)
}
document.getElementById('ns-mode')?.addEventListener('change', (e) => { e.target.dataset.want = e.target.value })
document.getElementById('ns-agent')?.addEventListener('change', () => { describeAgent(); syncNsModel() })

let agentChoiceReady = Promise.resolve()
// Opens the +New dialog, empty. With `category`, that category is preselected (in the
// first space that has it); nothing starts until the person fills the dialog and confirms.
function openNewSession(category) {
  agentChoiceReady = fillAgentChoice().then(syncNsModel)
  fillNsModel()
  const modeSel = document.getElementById('ns-mode')
  if (modeSel) modeSel.dataset.want = (window.CSM_CONFIG || {}).modelMode || 'balanced'
  syncNsModel()
  for (const id of ['ns-name', 'ns-ticket', 'ns-startin', 'ns-branch', 'ns-pr']) {
    document.getElementById(id).value = ''
  }
  hideNsError()
  if (category && configRoots().length > 1 && !categoriesForRoot(nsRoot).includes(category)) {
    nsRoot = configRoots().find(r => categoriesForRoot(r).includes(category)) || nsRoot
  }
  populateNewSessionCategories()   // refresh (scope toggle + config may have changed)
  const sel = document.getElementById('ns-category')
  if (category && sel && [...sel.options].some(o => o.value === category)) { sel.value = category; syncPrField() }
  newSessionModal.showModal()
  document.getElementById('ns-name').focus()
}
window.openNewSession = openNewSession
// The categories the +New dialog offers, across every space.
window.newSessionCategories = () => [...new Set(configRoots().length > 1 ? configRoots().flatMap(categoriesForRoot) : filterCategories())]
document.getElementById('new-session-btn').addEventListener('click', () => openNewSession())
document.getElementById('ns-cancel').addEventListener('click', () => newSessionModal.close())
// Category change → show/hide the REVIEW-only PR field.
document.getElementById('ns-category').addEventListener('change', syncPrField)

// Space select: switch space → re-filter the category dropdown.
{
  const spaceSel = document.getElementById('ns-space')
  if (spaceSel) spaceSel.addEventListener('change', () => {
    nsRoot = spaceSel.value
    populateNewSessionCategories()
  })
}

// Browse → native folder picker for the optional launch folder (untouched on cancel).
newSessionModal.addEventListener('click', async (e) => {
  const browse = e.target.closest('.path-browse[data-browse]')
  if (!browse) return
  const target = document.getElementById(browse.dataset.browse)
  if (!target || !window.api.pickDirectory) return
  const picked = await window.api.pickDirectory()
  if (picked) target.value = picked
})

// Submit: validate, start (Rust pre-flights repo/branch), and ONLY close on
// success — failures (bad branch/repo) surface inline in the form.
document.getElementById('new-session-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  hideNsError()
  const category = document.getElementById('ns-category').value
  const name = document.getElementById('ns-name').value.trim()
  const ticket = document.getElementById('ns-ticket').value.trim()
  const startIn = document.getElementById('ns-startin').value.trim()
  const branch = document.getElementById('ns-branch').value.trim()
  const prLink = category === 'REVIEW' ? document.getElementById('ns-pr').value.trim() : ''
  if (!name) { showNsError('Title is required.'); return }
  if (branch && !startIn) { showNsError('Pick a folder for the branch to be checked out in.'); return }
  if (prLink && !isPrUrl(prLink)) { showNsError('PR link must be a GitHub PR URL (…/owner/repo/pull/123).'); return }
  // Space the session launches under — only meaningful when >1 space (the picker is
  // shown); empty otherwise, in which case start_session uses the category's own root.
  const root = (configRoots().length > 1) ? nsRoot : ''
  // The agent list may still be arriving (a login shell per CLI); the choice waits for it.
  // If it appears only now, the person has not seen it: let them pick before starting.
  const choiceWasShown = !document.getElementById('ns-agent-field').hidden
  await agentChoiceReady
  if (!choiceWasShown && !document.getElementById('ns-agent-field').hidden) {
    showNsError('Pick the agent for this session, then Start again.')
    return
  }
  const agentSel = document.getElementById('ns-agent')
  const agent = agentSel && !document.getElementById('ns-agent-field').hidden ? agentSel.value : 'claude'
  const modelSel = document.getElementById('ns-model')
  const model = agent === 'claude' && modelSel ? modelSel.value : ''
  const modeSel = document.getElementById('ns-mode')
  const mode = agent === 'claude' && modeSel ? modeSel.value : ''
  const res = await launchNewSession({ category, name, ticket, startIn, branch, prLink, root, agent, model, mode })
  if (!res || !res.ok) {
    showNsError('Could not start: ' + ((res && res.error) || 'unknown error'))
    return
  }
  newSessionModal.close()
})

// Starts a session and opens its terminal in the app. Shared by +New and by
// Brutus's Start button, so both go through the same backend checks.
async function launchNewSession({ category, name, ticket, startIn, branch, prLink, root, agent, model, mode }) {
  const res = await window.api.startSession({ category, name, ticket, startIn, branch, prLink, root, agent: agent === 'claude' ? null : agent, model, mode })
  if (!res || !res.ok) return res
  if (res.command && res.notesPath && window.openTerminalPane) {
    // Run it in the embedded terminal, keyed by the notesPath the skill WILL create — which
    // is the session's eventual sessionKey, so when the poll discovers it the card links to
    // this same pty (no re-key; pty_spawn's guard blocks a double-client). Seed a synthetic
    // _terminalSession so the panel survives until renderAll re-resolves it by key (notesPath).
    window._terminalSession = {
      notesPath: res.notesPath, name, category, root, agent: res.agent || '',
      cwd: '', status: 'busy', state: 'active',
      // safe-empty defaults: the synthetic feeds renderDetailPanel (which fills the visible
      // header) until the ~5s poll discovers the real session and renderAll re-resolves it
      // by key — so no field deref can throw in the gap.
      sessionId: '', ticket: '', prLink: '', branch: '', gitBranch: '',
      goal: '', lastActivity: '', lastActivityAt: '', updatedAt: '', startedAt: '', nextSteps: '',
    }
    if (window.setViewMode && window.viewMode !== 'list') window.setViewMode('list')   // embedded lives in List
    selectedKey = res.notesPath
    window._lastSelectedKey = res.notesPath
    // openTerminalPane → onTerminalOpened flips to the Running tab WITHOUT nulling the
    // selection (switchTab() would reset selectedKey, collapsing the panel — bug fixed).
    // cwd: where the CLI starts, which is how a new Codex session's rollout is found.
    window.openTerminalPane(res.notesPath, res.cwd || '', '', res.command, res.notesPath, res.agent || 'claude')
  }
  return res
}

// Brutus's Start button: starts the session he recapped, with no dialog. The space is the
// first one that has the category; the agent is Claude.
window.startSessionFromBrutus = async ({ category, name, ticket, prLink }) => {
  const root = configRoots().length > 1 ? (configRoots().find(r => categoriesForRoot(r).includes(category)) || '') : ''
  return launchNewSession({ category, name, ticket: ticket || '', startIn: '', branch: '', prLink: prLink || '', root, agent: 'claude' })
}

// Filter popover (delegated): open button, per-space + per-category toggle, clear-all.
document.addEventListener('click', e => {
  const open = e.target.closest('[data-filter-open]')
  if (open) { e.stopPropagation(); openFilterMenu(open); return }
  const sortOpen = e.target.closest('[data-sort-open]')
  if (sortOpen) { e.stopPropagation(); openSortMenu(sortOpen); return }
  const sortOpt = e.target.closest('#sort-menu [data-sort]')
  if (sortOpt) { closeSortMenu(); setListSort(sortOpt.dataset.sort); return }
  const sp = e.target.closest('[data-filter-space]')
  if (sp) { toggleSpaceFilter(sp.dataset.filterSpace); sp.classList.toggle('on'); return }
  const opt = e.target.closest('[data-filter-cat]')
  if (opt) { toggleCategoryFilter(opt.dataset.filterCat); opt.classList.toggle('on'); return }
  const clear = e.target.closest('[data-filter-clear]')
  if (clear) {
    activeCatFilters.clear(); activeSpaceFilters.clear()
    applyFilterChange(); closeFilterMenu()
  }
})

// Scrim click closes the drawer
document.getElementById('scrim').addEventListener('click', closeDrawer)
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return
  const drawerOpen = document.getElementById('panel-detail').classList.contains('open')
  if (viewMode === 'board' && drawerOpen) closeDrawer()
})

// ── Keyboard navigation (power-user / flow) ──
function isTypingTarget(el) {
  return !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable)
}
function clearSearch() {
  searchQuery = ''
  SEARCH_FIELD_IDS.forEach(id => { const el = document.getElementById(id); if (el) el.value = '' })
  if (viewMode === 'board') { if (window.renderBoard) window.renderBoard() }
  else renderAll(filterSessions(sessions, searchQuery), selectedKey, activeTab, true)
}
// The visible session keys, in DOM/render order (respects groups, sort, filter).
function visibleSessionKeys() {
  const sel = '#panel-list .list-card[data-key]'
  return [...document.querySelectorAll(sel)].map(el => el.dataset.key)
}
// Lightweight selection move for keyboard nav: toggle .selected in place + refresh
// the detail panel, WITHOUT rebuilding the whole list (full innerHTML replace caused
// a flicker) or revealing/hiding the embedded terminal (which flashed on every
// keypress in the Running tab). Mouse click still uses selectSession (full behavior).
function navSelect(key) {
  if (!key || key === selectedKey) return
  selectedKey = key
  window._lastSelectedKey = key
  document.querySelectorAll('#panel-list .list-card.selected').forEach(el => el.classList.remove('selected'))
  const card = document.querySelector(`#panel-list .list-card[data-key="${CSS.escape(key)}"]`)
  if (card) { card.classList.add('selected'); card.scrollIntoView({ block: 'nearest' }) }
  const s = sessions.find(x => sessionKey(x) === key)
  if (s && window.renderDetailPanel) window.renderDetailPanel(s, activeTab)
}
function moveSelection(delta) {
  const keys = visibleSessionKeys()
  if (!keys.length) return
  const i = keys.indexOf(selectedKey)
  const next = i === -1 ? (delta > 0 ? keys[0] : keys[keys.length - 1])
    : keys[Math.max(0, Math.min(keys.length - 1, i + delta))]
  navSelect(next)
}
document.addEventListener('keydown', (e) => {
  // An open dialog owns the keyboard: without this, Enter on its focused button also
  // resumed the list's selected session behind it, and the arrows moved the list.
  if (document.querySelector('dialog[open]')) return
  // A key another part of the page already handled is not a shortcut. Brutus's input
  // sends on Enter and re-renders, which drops the focus, so activeElement no longer
  // says someone was typing: Enter then opened the selected session.
  if (e.defaultPrevented) return
  // Leave modifier combos to the OS / the Cmd+K palette (added in P2).
  if (e.metaKey || e.ctrlKey || e.altKey) return
  const typing = isTypingTarget(document.activeElement)
  // Esc inside a search field clears + blurs it (otherwise let other handlers act).
  if (e.key === 'Escape') {
    const el = document.activeElement
    if (typing && (el.id === 'search-field' || el.id === 'board-search')) {
      clearSearch(); el.blur(); e.preventDefault()
    }
    return
  }
  if (typing) return
  // Remappable single-key actions (csm.keys). Case-insensitive for letters.
  const keys = window.getKeys ? window.getKeys() : DEFAULT_KEYS
  const km = (action) => {
    const key = keys[action]
    return key && (e.key === key || (e.key.length === 1 && key.length === 1 && e.key.toLowerCase() === key.toLowerCase()))
  }
  if (km('search')) {
    const el = document.getElementById(viewMode === 'board' ? 'board-search' : 'search-field')
    if (el) { el.focus(); el.select(); e.preventDefault() }
    return
  }
  if (km('tabRunning')) { switchTab('running'); e.preventDefault(); return }
  if (km('tabClosed')) { switchTab('closed'); e.preventDefault(); return }
  if (km('tabArchived')) { switchTab('archived'); e.preventDefault(); return }
  if (km('viewToggle')) { setViewMode(viewMode === 'board' ? 'list' : 'board'); e.preventDefault(); return }
  if (km('board')) { setViewMode('board'); e.preventDefault(); return }
  // Board: 2D arrow/hjkl navigation between cards & columns; Enter opens the slide-over.
  if (viewMode === 'board') {
    if (e.key === 'ArrowDown' || e.key === 'j') { window.boardNav && window.boardNav('down'); e.preventDefault(); return }
    if (e.key === 'ArrowUp' || e.key === 'k') { window.boardNav && window.boardNav('up'); e.preventDefault(); return }
    if (e.key === 'ArrowLeft' || e.key === 'h') { window.boardNav && window.boardNav('left'); e.preventDefault(); return }
    if (e.key === 'ArrowRight' || e.key === 'l') { window.boardNav && window.boardNav('right'); e.preventDefault(); return }
    if (e.key === 'Enter') { window.boardOpenFocused && window.boardOpenFocused(); e.preventDefault(); return }
    return
  }
  // ←/→ cycle the Running/Closed/Archived tab (list view — board owns ←/→).
  if (e.key === 'ArrowLeft') { cycleTab(-1); e.preventDefault(); return }
  if (e.key === 'ArrowRight') { cycleTab(1); e.preventDefault(); return }
  // Arrow / vim selection + Enter to launch — list view only (the board has its own 2D nav).
  if (viewMode === 'list') {
    if (e.key === 'ArrowDown' || e.key === 'j') { moveSelection(1); e.preventDefault(); return }
    if (e.key === 'ArrowUp' || e.key === 'k') { moveSelection(-1); e.preventDefault(); return }
    if (e.key === 'Enter' && selectedKey) {
      const s = sessions.find(x => sessionKey(x) === selectedKey)
      if (s && window.openSessionDefault) window.openSessionDefault(s)
      e.preventDefault()
    }
  }
})

// Wire up tab buttons
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab))
})

// Resizable panel
const resizeHandle = document.getElementById('resize-handle')
const panelLeft = document.getElementById('panel-left')
let isResizing = false
let startX = 0
let startWidth = 0

resizeHandle.addEventListener('mousedown', e => {
  isResizing = true
  startX = e.clientX
  startWidth = panelLeft.getBoundingClientRect().width
  resizeHandle.classList.add('dragging')
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
})

document.addEventListener('mousemove', e => {
  if (!isResizing) return
  const delta = e.clientX - startX
  const newWidth = Math.min(520, Math.max(180, startWidth + delta))
  panelLeft.style.width = `${newWidth}px`
  if (window.fitActiveTerminal) window.fitActiveTerminal()
})

document.addEventListener('mouseup', () => {
  if (!isResizing) return
  isResizing = false
  resizeHandle.classList.remove('dragging')
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
})

// Load the shared config first, then render everything from it.
// Seed every tab's count badge at launch (one-shot fetch of all three buckets), so
// the badges aren't empty until you visit each tab. The active tab then stays fresh
// via the poll; closed/archived counts refresh on visit (they change slowly).
async function seedTabCounts() {
  try {
    const [active, hist] = await Promise.all([
      window.api.getSessions(),
      window.api.getHistoricalAll(),   // {stale, closed, archived} in one scan
    ])
    noteLiveSessions(active)
    window._tabCounts = {
      running: active.length + hist.stale.length,
      closed: hist.closed.length,
      archived: hist.archived.length,
    }
    window._waitingCount = active.filter(s => s.status === 'waiting').length
    // Brutus resolves session names against these (brutus.js), whichever tab is showing.
    window._liveForBrutus = active
    window._historicalForBrutus = [...hist.stale, ...hist.closed]
    if (window.updateTabBadges) window.updateTabBadges()
    brutusReadAt = Date.now()
    return true
  } catch (e) { return false /* badges fall back to lazy per-visit fill */ }
}
// Brutus re-reads every session when his panel opens, when an answer lands and before
// running an action he proposed: seeded at launch only, these lists would draw and run his
// buttons against a state that has since changed. A redraw accepts a read younger than
// `maxAgeMs` (each read scans every historical session); a click passes 0 and always reads.
// Resolves to false when the read failed, and calls made meanwhile share the one in flight.
let brutusReadAt = 0, brutusRead = null
window.refreshBrutusSessions = (maxAgeMs = 0) => {
  if (maxAgeMs && Date.now() - brutusReadAt < maxAgeMs) return Promise.resolve(true)
  if (!brutusRead) brutusRead = seedTabCounts().finally(() => { brutusRead = null })
  return brutusRead
}

// First-launch nudge: if the bundled session skills aren't in ~/.claude/skills yet,
// offer a one-click install (non-force — a fresh install, never clobbering edits).
// Dismissible (persisted), and silent once the skills are present.
async function maybeShowSkillsBanner() {
  const el = document.getElementById('skills-banner')
  if (!el || !window.api || !window.api.skillsStatus) return
  let status
  try { status = await window.api.skillsStatus() } catch { return }
  if (!status) return
  // "Not installed" is a machine with none of the skills. One that has them but misses a
  // skill a newer release added gets it from the launch sync below, like any update.
  const none = !status.installed && !((status.present || []).length)
  if (none) {
    if (localStorage.getItem('csm.skillsBannerDismissed') === '1') return
    // First run owns this: the wizard's last step installs the skills and explains what
    // they are. Two prompts for the same thing on a fresh install is one too many — and
    // this one carries a permanent "dismiss", so the wizard could lose the argument.
    if (window.onboardingPending) return
    // The wizard may not have said yet that it opens: it asks the backend first, and that
    // answer can come after this one. Ask the same question rather than race it; the
    // wizard's close calls refreshSkillsBanner, which offers the install if still needed.
    if (window.api.needsOnboarding && await window.api.needsOnboarding()) return
    showInstallNudge(el)
    return
  }
  await syncSkillsOnLaunch(el)
  await maybeOfferAppUpdate(el)
  maybeOfferCheckoutUpdate(el)
}

// Called when the wizard closes: hide an install offer the wizard made stale, or make it
// if the wizard was left without installing.
window.refreshSkillsBanner = async () => {
  const el = document.getElementById('skills-banner')
  if (!el || !window.api || !window.api.skillsStatus) return
  let status
  try { status = await window.api.skillsStatus() } catch { return }
  if (!status) return
  const none = !status.installed && !((status.present || []).length)
  if (!none) {
    if (el.dataset.kind === 'install') { el.hidden = true; el.innerHTML = ''; delete el.dataset.kind }
    return
  }
  if (localStorage.getItem('csm.skillsBannerDismissed') === '1' || el.dataset.kind === 'install') return
  showInstallNudge(el)
}

function showInstallNudge(el) {
  el.dataset.kind = 'install'
  el.innerHTML =
    '<span class="sb-text">The session skills (<code>/start-session</code>…) aren\'t installed yet. ' +
    'Install them into <code>~/.claude/skills</code> to drive ＋New, Resume and Restart.</span>' +
    '<button type="button" class="sb-install">Install skills</button>' +
    '<button type="button" class="sb-dismiss" aria-label="Dismiss">×</button>'
  el.hidden = false
  const install = el.querySelector('.sb-install')
  install.addEventListener('click', async () => {
    install.disabled = true; install.textContent = 'Installing…'
    const res = await window.api.installSkills(false)
    if (res && res.ok) {
      el.hidden = true; el.innerHTML = ''; delete el.dataset.kind
      if (window.confirmAction) {
        const n = (res.installed || []).filter(s => s !== 'lib').length
        const extra = res.config_seeded ? ' A default config was created — set your spaces in Settings (⚙).' : ''
        window.confirmAction({ title: 'Session skills installed', body: `${n} skills are now in ~/.claude/skills.${extra} Open a fresh Claude Code session to use them.`, confirmLabel: 'OK' })
      }
    } else {
      install.disabled = false; install.textContent = 'Install skills'
      if (window.confirmAction) window.confirmAction({ title: 'Install failed', body: (res && res.error) || 'unknown error', confirmLabel: 'OK' })
    }
  })
  el.querySelector('.sb-dismiss').addEventListener('click', () => {
    localStorage.setItem('csm.skillsBannerDismissed', '1')
    el.hidden = true; el.innerHTML = ''; delete el.dataset.kind
  })
}

// Skills are installed → keep them at this build's versions, silently, the way an app
// maintains its own resources — nobody is asked whether File > Save may update. Safe by
// construction on both sides (src-tauri/src/skills.rs sync_into): the direction guard
// stands the sync down when the on-disk tree is already at or past this bundle's date
// (the developer case — install.sh ran after this app was built), and a skill edited
// outside the installers is restored and named — these skills are the app's, by
// decision; the files are read-only and the ao_skill_guard hook refuses an agent's edit,
// so a restore means someone forced it. No permission dialog — but visibility instead of
// silence: a passive, dismissible notice says what changed. Nothing shows when nothing
// changed, which is every launch but the first after an app update.
async function syncSkillsOnLaunch(el) {
  if (!window.api.syncSkills) return
  let res
  try { res = await window.api.syncSkills(false) } catch { return }
  if (!res || !res.ok || res.skipped_ahead) return
  const updated = res.updated || []
  const installed = (res.installed || []).filter(s => s !== 'lib')
  const restored = res.restored || []
  if (!updated.length && !installed.length) return
  // One line. "Updated to this app version" read as an instruction — people looked for
  // what to run. It is a receipt: the skills that changed in this version, done.
  const note = window.CSMSkillsUpdate.launchNoticeText({ installed, updated, restored })
  if (!note) return
  el.innerHTML =
    `<span class="sb-text">${note}</span>` +
    '<button type="button" class="sb-dismiss" aria-label="Dismiss">×</button>'
  el.hidden = false
  el.querySelector('.sb-dismiss').addEventListener('click', () => {
    el.hidden = true; el.innerHTML = ''
  })
}

// A newer release is published → offer it in place. The app checks at launch and at most
// every six hours when the window regains focus: a release is a weekly event, not a poll.
// Dismiss is per version, so the notice comes back for the NEXT release, not this one.
// A notice already on screen is checked again too: a release published while it is up
// replaces its version, which otherwise kept naming the older one until a restart.
let appUpdateCheckedAt = 0
async function maybeOfferAppUpdate(el) {
  if (!el || !window.api || !window.api.appUpdateCheck) return
  // Turned off in Settings → General: the app then makes no call of its own.
  try { if (localStorage.getItem('csm.updateCheck') === 'off') return } catch {}
  if (window.onboardingPending) return
  // The banner is shared: leave it alone while it shows another notice.
  const shown = () => el.querySelector('.sb-text[data-app-version]')
  if (!el.hidden && !shown()) return
  const now = Date.now()
  if (now - appUpdateCheckedAt < 6 * 3600 * 1000) return
  appUpdateCheckedAt = now
  const upd = await window.api.appUpdateCheck()
  // A check that failed (offline) asks again at the next focus instead of in six hours.
  if (upd === undefined) { appUpdateCheckedAt = 0; return }
  if (!upd || !upd.version) return
  if (!el.hidden) {
    const cur = shown()
    // Another notice took the banner meanwhile, or this version is already offered.
    if (!cur || cur.dataset.appVersion === upd.version) return
    // An install started from the older notice already fetches the newest release.
    if (el.querySelector('.sb-install:disabled')) return
  }
  let dismissed = null; try { dismissed = localStorage.getItem('csm.appUpdateDismissed') } catch {}
  if (dismissed === upd.version) return
  const esc = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  el.innerHTML =
    `<span class="sb-text" data-app-version="${esc(upd.version)}">Version <strong>${esc(upd.version)}</strong> is available — you have ${esc(upd.current)}.</span>` +
    '<button type="button" class="sb-install">Install and restart</button>' +
    '<button type="button" class="sb-dismiss" aria-label="Dismiss">×</button>'
  el.hidden = false
  const install = el.querySelector('.sb-install')
  install.addEventListener('click', async () => {
    // The restart ends every session running in an embedded terminal.
    const live = window.liveTerminalCount ? window.liveTerminalCount() : 0
    if (live > 0) {
      const choice = await window.confirmAction({
        title: 'Restart to update?',
        body: `Restarting stops ${live} session${live > 1 ? 's' : ''} running in the app, which can be resumed afterwards.`,
        confirmLabel: 'Install and restart',
      })
      if (choice !== 'confirm') return
    }
    install.disabled = true; install.textContent = 'Installing…'
    const res = await window.api.appUpdateInstall()
    if (res && !res.ok) {
      install.disabled = false; install.textContent = 'Install and restart'
      if (window.confirmAction) window.confirmAction({ title: 'Update failed', body: res.error || 'unknown error', confirmLabel: 'OK' })
    }
  })
  el.querySelector('.sb-dismiss').addEventListener('click', () => {
    try { localStorage.setItem('csm.appUpdateDismissed', upd.version) } catch {}
    el.hidden = true; el.innerHTML = ''
  })
}
window.addEventListener('focus', () => maybeOfferAppUpdate(document.getElementById('skills-banner')))

// After `git pull` in a clone, the repo's skills/ and hooks/ move and ~/.claude/skills does
// not — and nothing said so; the README could only ask people to remember `install.sh`.
// A build from a clone records that clone (build.rs bakes it in; an install.sh run
// overrides it), so the app can ask git whether the checkout is now ahead of what is
// installed and offer the one command that closes the gap. Checked at launch and whenever the window regains focus — a pull happens in a
// terminal, and coming back to the app is the moment to say it — never on the 5 s poll: a
// `git log` every five seconds for an event that happens once a week is the wrong trade.
// Dismiss is per checkout date, so the notice comes back for the NEXT pull, not this one.
let checkoutCheckedAt = 0
async function maybeOfferCheckoutUpdate(el) {
  if (!el || !window.api || !window.api.checkoutUpdate) return
  if (window.onboardingPending) return
  if (!el.hidden) return                       // another notice has the slot; next focus retries
  const now = Date.now()
  if (now - checkoutCheckedAt < 10000) return  // focus can flap; one git call per 10 s is plenty
  checkoutCheckedAt = now
  const upd = await window.api.checkoutUpdate()
  if (!upd || !upd.repo) return
  if (!el.hidden) return                       // something rendered while we awaited
  const stamp = String(upd.checkout_epoch || '')
  if (localStorage.getItem('csm.checkoutUpdateDismissed') === stamp) return
  const esc = (t) => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  el.innerHTML =
    `<span class="sb-text">Your checkout at <code>${esc(upd.repo)}</code> has newer skills or hooks than ` +
    '<code>~/.claude/skills</code> — a <code>git pull</code> updates the repo, not the copies Claude Code loads.</span>' +
    '<button type="button" class="sb-install">Update</button>' +
    '<button type="button" class="sb-dismiss" aria-label="Dismiss">×</button>'
  el.hidden = false
  const update = el.querySelector('.sb-install')
  update.addEventListener('click', async () => {
    update.disabled = true; update.textContent = 'Updating…'
    const res = await window.api.updateFromCheckout()
    if (res && res.ok) {
      // install.sh --all: this app's skills to the checkout's versions, a changed copy
      // archived first, hooks copied. Same rules as the launch sync, just from the clone.
      // The script lists what it restored as indented "/name" lines under one header.
      const restored = (res.report || '').split('\n')
        .filter(l => /^\s+\/[a-z0-9-]+\s*$/.test(l)).map(l => l.trim())
      el.innerHTML =
        `<span class="sb-text">Skills and hooks updated from <code>${esc(upd.repo)}</code> — nothing to do.` +
        (restored.length
          ? ` <code>${restored.map(esc).join('</code>, <code>')}</code> had been edited and ${restored.length === 1 ? 'was' : 'were'} restored — these skills are the app's.`
          : '') +
        '</span>' +
        '<button type="button" class="sb-dismiss" aria-label="Dismiss">×</button>'
      el.querySelector('.sb-dismiss').addEventListener('click', () => { el.hidden = true; el.innerHTML = '' })
    } else {
      update.disabled = false; update.textContent = 'Update'
      if (window.confirmAction) window.confirmAction({ title: 'Update failed', body: (res && res.error) || 'unknown error', confirmLabel: 'OK' })
    }
  })
  el.querySelector('.sb-dismiss').addEventListener('click', () => {
    localStorage.setItem('csm.checkoutUpdateDismissed', stamp)
    el.hidden = true; el.innerHTML = ''
  })
}
window.addEventListener('focus', () => maybeOfferCheckoutUpdate(document.getElementById('skills-banner')))

// Render the global usage status bar from ~/.claude/statusline-cache.json.
// Updates the model name + progress bars (5h, 7d, ctx). Hides the bar if cache is absent.
async function refreshUsage() {
  if (!window.api || !window.api.getUsage) return

  // The bar's context % + model reflect the SELECTED session (5h/7d stay global).
  const key = selectedKey || window._lastSelectedKey
  let sid = null
  if (key) {
    const pool = window._lastSessions || []
    const s = pool.find(x => (x.notesPath || x.sessionId || x.name || '') === key)
    sid = s ? s.sessionId
        : (window._terminalSession && (window._terminalSession.notesPath || window._terminalSession.sessionId || window._terminalSession.name || '') === key
           ? window._terminalSession.sessionId : null)
  }
  const usage = await window.api.getUsage(sid)
  const bar = document.getElementById('usage-bar')

  // Cache absent or error → hide the bar.
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    document.documentElement.classList.remove('has-usage')
    if (bar) bar.hidden = true
    return
  }

  const { model, fiveHourPct, sevenDayPct, contextPct, fiveHourResetsAt, sevenDayResetsAt, updatedAt } = usage

  // Show the bar only if we have at least one metric.
  const hasMetric = typeof fiveHourPct === 'number' || typeof sevenDayPct === 'number' || typeof contextPct === 'number'
  if (!hasMetric) {
    document.documentElement.classList.remove('has-usage')
    if (bar) bar.hidden = true
    return
  }

  if (!bar) return

  // Populate model name.
  const modelEl = document.getElementById('usage-model')
  if (modelEl) {
    modelEl.textContent = model || ''
    modelEl.hidden = !model
  }

  // Build the bars group.
  const barsGroup = document.getElementById('usage-bars-group')
  if (!barsGroup) return

  barsGroup.innerHTML = ''

  // Helper: create a single bar (5h, 7d, or ctx).
  const makeBar = (label, pct, resetsAt) => {
    if (typeof pct !== 'number' || pct < 0) return null
    // A window that has already reset says nothing about now: hide it, never freeze it.
    if (typeof resetsAt === 'number' && resetsAt <= Date.now()) return null

    const item = document.createElement('div')
    item.className = 'usage-bar-item'

    const labelEl = document.createElement('span')
    labelEl.className = 'usage-bar-label'
    labelEl.textContent = label

    const track = document.createElement('div')
    track.className = 'usage-bar-track'

    const fill = document.createElement('div')
    fill.className = 'usage-bar-fill'
    // Threshold: <70% idle-green, <90% busy-orange, >=90% waiting-red.
    if (pct < 70) {
      fill.classList.add('idle')
    } else if (pct < 90) {
      fill.classList.add('busy')
    } else {
      fill.classList.add('waiting')
    }
    fill.style.width = `${Math.min(100, pct)}%`

    track.appendChild(fill)

    const percentEl = document.createElement('span')
    percentEl.className = 'usage-bar-percent'
    percentEl.textContent = `${Math.round(pct)}%`

    item.appendChild(labelEl)
    item.appendChild(track)
    item.appendChild(percentEl)

    // Reset countdown sits next to the % (not below), with a slightly larger ↻ glyph
    // and a space before the time (e.g. "↻ 29m").
    if (typeof resetsAt === 'number' && window.CSMFormatters && window.CSMFormatters.formatResetIn) {
      const resetIn = window.CSMFormatters.formatResetIn(resetsAt)
      if (resetIn) {
        const resetEl = document.createElement('span')
        resetEl.className = 'usage-bar-reset'
        const icon = document.createElement('span')
        icon.className = 'usage-bar-reset-icon'
        icon.textContent = '↻'
        resetEl.appendChild(icon)
        resetEl.appendChild(document.createTextNode(' ' + resetIn))
        item.appendChild(resetEl)
      }
    }

    return item
  }

  // Add bars for each metric.
  if (typeof fiveHourPct === 'number') {
    const bar5h = makeBar('5h', fiveHourPct, fiveHourResetsAt)
    if (bar5h) barsGroup.appendChild(bar5h)
  }
  if (typeof sevenDayPct === 'number') {
    const bar7d = makeBar('7d', sevenDayPct, sevenDayResetsAt)
    if (bar7d) barsGroup.appendChild(bar7d)
  }
  if (typeof contextPct === 'number') {
    const barCtx = makeBar('ctx', contextPct)
    if (barCtx) barsGroup.appendChild(barCtx)
  }

  // Show the bar (and reserve its 26px in the layout via the has-usage class, so a user
  // without the piggyback cache leaves no empty gap at the bottom).
  bar.hidden = false
  document.documentElement.classList.add('has-usage')

  // Stale check: updatedAt > 15 min old → dim + add stale class.
  const isStale = typeof updatedAt === 'number' && Date.now() - updatedAt > 900000 // 15 min
  if (isStale) {
    bar.classList.add('stale')
  } else {
    bar.classList.remove('stale')
  }
}

// The Dock icon's status badge (src-tauri/src/dock.rs), decided from every live session, so
// it follows the Running list whatever tab or search is showing. Only this window runs it:
// detail.html does not load app.js. A call is made only when the badge changed.
let dockSent = null          // what the Dock icon was last told, as 'kind:count'
// Apply the badge from a live session list that a fetch already read (the unfiltered list).
function applyDockStatus(live) {
  if (!window.api || !window.api.setDockStatus || !window.CSMDockStatus) return
  let kind = 'none'
  let count = 0
  if ((window.CSM_CONFIG || {}).dockStatus === false) {
    // Turned off: restore the plain icon once if a badge is showing, then stay silent.
    if (dockSent === null || dockSent === 'none:0') return
  } else {
    ({ kind, count } = window.CSMDockStatus.decide(live))
  }
  const key = `${kind}:${count}`
  if (key === dockSent) return
  dockSent = key
  window.api.setDockStatus(kind, count)   // the wrapper never throws
}
// For the tabs that do not list the running sessions: one read of the live sessions.
async function refreshDockStatus() {
  if (!window.api || !window.api.getSessions) return
  if ((window.CSM_CONFIG || {}).dockStatus === false && (dockSent === null || dockSent === 'none:0')) return
  try {
    applyDockStatus(await window.api.getSessions())
  } catch (e) {
    console.warn('dock status: refresh failed', e)
  }
}

async function boot() {
  // Sync the native window background to the saved theme (the inline head script already
  // set dataset.theme before first paint) so a resize never flashes the wrong colour.
  if (window.api && window.api.setWindowBg && window.getTheme) window.api.setWindowBg(window.getTheme())
  try {
    window.CSM_CONFIG = await window.api.getConfig()
  if (window.renderGlobalPins) window.renderGlobalPins()
    if (window.applyCategoryColors) window.applyCategoryColors(window.CSM_CONFIG.colorMap)
  } catch (err) {
    console.error('config load failed, using fallbacks:', err)
  }
  // Whatever the last Sync learned, so PR marks are already coloured on first paint.
  // Purely a disk read — nothing reaches the network until Sync is pressed.
  if (window.api.getPrStatus) window.api.getPrStatus().then(st => { window._prStatus = st || {} })
  window.mountDensityPickers()                // fill every [data-density-slot] from the template
  window.installDelegatedHandlers()           // one delegated click handler on <body>
  renderCategoryFilters()                     // build the ⚲ Filter button (from config)
  populateNewSessionCategories()              // fill the +New dropdown (from config)
  fetchAndRender(true)                        // initial → sort
  seedTabCounts()                             // fill ALL tab badges at launch (not just on visit)
  maybeShowSkillsBanner()                     // first-launch install nudge, then silent per-launch sync
  refreshUsage()                              // initial usage bar render
  // First-run setup, offered only to an install with nothing in it (the marker file plus
  // an empty registry — see config::onboarding_needed). Last in boot so it opens over a
  // window that is already drawn rather than a blank one.
  if (window.maybeOpenOnboarding) window.maybeOpenOnboarding()
  window.CSMDragList.init({
    root: document.getElementById('panel-left'),
    onReorder: async ({ kind, id, action, targetId, containerKey, index }) => {
      if (kind === 'session' && action === 'merge') {
        const category = containerKey.replace(/^cat:/, '')
        const st = window.CSMListOrg.load()
        const existing = st.categories[category]
        // If the target is already in a group, add the dragged session to it; else make a new group of the two.
        let gid = null
        if (existing) for (const [id, g] of Object.entries(existing.groups)) if (g.members.includes(targetId)) { gid = id; break }
        if (gid) {
          window.CSMListOrg.save(window.CSMListOrg.addToGroup(st, category, gid, id))
        } else {
          const ngid = 'lg-' + Math.random().toString(36).slice(2, 9)
          window.CSMListOrg.save(window.CSMListOrg.createGroupWith(st, category, ngid, [targetId, id], undefined))
        }
        fetchAndRender(false); return
      }
      if (kind === 'session' && containerKey.startsWith('grp:')) {
        const gidIdx = containerKey.lastIndexOf(':')
        const category = containerKey.slice(4, gidIdx)
        const gid = containerKey.slice(gidIdx + 1)
        window.CSMListOrg.save(window.CSMListOrg.addToGroup(window.CSMListOrg.load(), category, gid, id, index))
        fetchAndRender(false); return
      }
      if (kind === 'group' && containerKey.startsWith('cat:')) {
        const category = containerKey.slice(4)
        window.CSMListOrg.save(window.CSMListOrg.moveGroupRef(window.CSMListOrg.load(), category, id, index, (window._listLiveKeys || {})[category]))
        fetchAndRender(false); return
      }
      if (kind === 'session' && containerKey.startsWith('cat:')) {
        const category = containerKey.slice(4)
        const st = window.CSMListOrg.load()
        window.CSMListOrg.save(window.CSMListOrg.moveSession(st, category, id, index, (window._listLiveKeys || {})[category]))
        fetchAndRender(false)
        return
      }
      if (containerKey === '__toplevel__' && kind === 'category') {
        // Reorder the top-level category blocks. The config derives `order` from the
        // `categories` array and ignores a written one, so the array itself is reordered.
        const cfg = window.CSM_CONFIG || {}
        const cats = (window._listRenderedCats || []).slice()
        const from = cats.indexOf(id)
        if (from < 0) return
        cats.splice(from, 1)
        cats.splice(index, 0, id)
        const configured = (cfg.order || window.CSMCategories.order())
        const merged = [...cats, ...configured.filter(c => !cats.includes(c))]
        const rank = (c) => { const i = merged.indexOf(c.name); return i < 0 ? Infinity : i }
        const current = cfg.categories || []
        const sorted = current.slice().sort((a, b) => rank(a) - rank(b))   // stable: same-name entries keep their order
        if (sorted.some((c, i) => c !== current[i])) {
          // Send only what the config file stores: scanDirs, order, colorMap and home are
          // derived by get_config on every read and must not be written back.
          const { scanDirs, order, colorMap, home, ...persisted } = cfg
          const w = await window.api.setConfig({ ...persisted, categories: sorted })
          if (w && w.ok && window.reloadConfig) await window.reloadConfig()
        }
        fetchAndRender(false)
      }
    }
  })
  // poll → keep order frozen; skip if the previous fetch is still running (no stacking)
  setInterval(() => {
    if (viewMode === 'board') window.refreshBoard()
    else if (!fetchInFlight) fetchAndRender(false)
    refreshUsage()                            // refresh usage bar on every poll
    // Dock badge: the Running fetches feed it; other tabs need their own read of the sessions.
    if (viewMode !== 'board' && activeTab !== 'running') refreshDockStatus()
  }, POLL_INTERVAL)
  refreshDockStatus()
}
window.reloadConfig = async () => {           // called by Settings after save
  window.CSM_CONFIG = await window.api.getConfig()
  if (window.applyCategoryColors) window.applyCategoryColors(window.CSM_CONFIG.colorMap)
  renderCategoryFilters()
  populateNewSessionCategories()
  fetchAndRender(true)   // refreshes the active tab + its badge
  seedTabCounts()        // re-seed ALL tab badges — roots/categories may have changed
  if (window.CSMBrutusUI) window.CSMBrutusUI.refresh()   // he may have been turned on or off
  refreshDockStatus()    // the Dock badge setting may have changed
}

// v1 → v2 migration notification (emitted by Rust on startup).
if (window.api && window.api.onEvent) {
  window.api.onEvent('config_migrated_v2', () => {
    if (window.confirmAction) {
      window.confirmAction({
        title: 'Config upgraded',
        body: 'Your configuration has been upgraded to v2. A backup was saved. Changes will take effect on the next refresh.',
        confirmLabel: 'OK'
      })
    }
  })
}

boot()

// Brutus in the app: a bubble (default home) or a docked side panel, and a ⌘K palette
// over either — one conversation shared by all three. The backend streams each run as
// 'brutus-event's; this file only renders them.
;(function () {
  if (!window.api || !window.api.brutusAsk) return
  const M = window.CSMBrutus
  const HOME_KEY = 'csm.brutusHome'
  const LOG_KEY = 'csm.brutusLog'
  // A question typed and not sent: kept across a fold, a re-render and a restart.
  const DRAFT_KEY = 'csm.brutusDraft'
  const store = {
    get(k, d) { try { return localStorage.getItem(k) ?? d } catch { return d } },
    set(k, v) { try { localStorage.setItem(k, v) } catch {} },
  }
  const state = {
    home: store.get(HOME_KEY, 'bubble') === 'side' ? 'side' : 'bubble',
    homeOpen: false, palette: false, running: false, stopping: false,
    log: (() => { try { return JSON.parse(store.get(LOG_KEY, '[]')) } catch { return [] } })(),
    steps: [], pendingText: '', memory: 0,
  }
  const name = () => ((window.CSM_CONFIG || {}).assistant || {}).name || 'Brutus'
  // Turned off in Settings: nothing of him is drawn, and ⌘K goes back to the page.
  const enabled = () => ((window.CSM_CONFIG || {}).assistant || {}).enabled !== false
  const sessions = () => (window.CSMBrutusSessions ? window.CSMBrutusSessions() : [])
  const ticketBase = () => (window.CSM_CONFIG && window.CSM_CONFIG.ticketBaseUrl) || ''
  const esc = window.CSMFormatters.escapeHtml
  const saveLog = () => store.set(LOG_KEY, JSON.stringify(state.log.slice(-60)))
  // The palette shortcut as this platform writes it (the handler takes Cmd or Ctrl). Read
  // at render time: settings/shortcuts.js, which sets modKeyLabel, loads after this file.
  const kbd = () => `${window.modKeyLabel || '⌘'}K`
  const say = (text) => { state.log.push({ role: 'error', text }); saveLog(); render() }

  // How big each home is, kept per viewer. Neither grows past half the window's width: he
  // sits beside the work, he does not cover it.
  const SIDE_KEY = 'csm.brutusSideW', BUBBLE_KEY = 'csm.brutusBubble', SPOT_KEY = 'csm.brutusSpot'
  const MIN_W = 320, MIN_H = 360
  const maxW = () => Math.max(MIN_W, Math.floor(window.innerWidth * 0.5))
  const maxH = () => Math.max(MIN_H, window.innerHeight - 100)
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(v)))
  const size = {
    side: Number(store.get(SIDE_KEY, 400)) || 400,
    bubble: (() => { try { return JSON.parse(store.get(BUBBLE_KEY, 'null')) || { w: 380, h: 560 } } catch { return { w: 380, h: 560 } } })(),
  }
  // Where the bubble sits, as its distance from the window's right and bottom edges. He can
  // be dragged anywhere, but always stays fully inside the window, even after it shrinks.
  const spot = (() => { try { return JSON.parse(store.get(SPOT_KEY, 'null')) || { r: 18, b: 36 } } catch { return { r: 18, b: 36 } } })()
  const fabAt = () => {
    const f = document.querySelector('.bru-fab'), w = f?.offsetWidth || 56, h = f?.offsetHeight || 56
    return { r: clamp(spot.r, 4, window.innerWidth - w - 4), b: clamp(spot.b, 4, window.innerHeight - h - 4) }
  }
  function placeFab(fab) {
    if (!fab) return
    const { r, b } = fabAt()
    fab.style.right = `${r}px`; fab.style.bottom = `${b}px`
  }
  // The open bubble opens just above him, and shifts to stay on screen when he is near an
  // edge, so its grips (left and top) are always reachable.
  function placeBubble(panel) {
    const { r, b } = fabAt(), w = panel.offsetWidth, h = panel.offsetHeight
    panel.style.right = `${clamp(r + 2, 8, Math.max(8, window.innerWidth - w - 8))}px`
    panel.style.bottom = `${clamp(b + 44, 8, Math.max(8, window.innerHeight - h - 8))}px`
  }
  function applySize(panel) {
    if (!panel) return
    if (panel.classList.contains('v-C')) {
      const w = clamp(size.side, MIN_W, maxW())
      panel.style.width = `${w}px`
      document.documentElement.style.setProperty('--bru-side-w', `${w}px`)
    } else if (panel.classList.contains('v-A')) {
      panel.style.width = `${clamp(size.bubble.w, MIN_W, maxW())}px`
      panel.style.height = `${clamp(size.bubble.h, MIN_H, maxH())}px`
      placeBubble(panel)
    }
  }
  // Drag a grip: the side panel grows leftwards; the bubble is anchored bottom-right, so
  // its left edge sets the width and its top edge the height. The panel is re-rendered
  // whenever his status refreshes, so the drag works on sizes, and applies them to
  // whichever panel is on screen at each move, never to the element the drag began on.
  const homePanel = () => document.querySelector('.bru-panel.v-A, .bru-panel.v-C')
  function startResize(e, dir) {
    const panel = homePanel()
    if (!panel) return
    e.preventDefault()
    const side = panel.classList.contains('v-C')
    const r = panel.getBoundingClientRect()
    const x0 = e.clientX, y0 = e.clientY
    document.body.classList.add('bru-resizing')
    const move = (ev) => {
      const dx = x0 - ev.clientX, dy = y0 - ev.clientY
      if (side) size.side = clamp(r.width + dx, MIN_W, maxW())
      else {
        if (dir.includes('w')) size.bubble.w = clamp(r.width + dx, MIN_W, maxW())
        if (dir.includes('n')) size.bubble.h = clamp(r.height + dy, MIN_H, maxH())
      }
      applySize(homePanel())
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      document.body.classList.remove('bru-resizing')
      store.set(SIDE_KEY, String(size.side))
      store.set(BUBBLE_KEY, JSON.stringify(size.bubble))
      if (window.fitActiveTerminal) window.fitActiveTerminal()
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  // Drag the bubble to move him. A press that moves less than 4px is still a click. His
  // status refresh re-renders the bubble mid-drag, so each move looks it up again.
  let justDragged = false
  function dragFab(e) {
    if (e.button !== 0) return
    const x0 = e.clientX, y0 = e.clientY, from = fabAt()
    let moved = false
    const move = (ev) => {
      const dx = ev.clientX - x0, dy = ev.clientY - y0
      if (!moved && Math.hypot(dx, dy) < 4) return
      if (!moved) { moved = true; document.body.classList.add('bru-moving') }
      spot.r = from.r - dx; spot.b = from.b - dy
      Object.assign(spot, fabAt())
      placeFab(document.querySelector('.bru-fab'))
      const panel = document.querySelector('.bru-panel.v-A')
      if (panel) placeBubble(panel)
    }
    const up = () => {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      if (!moved) return
      document.body.classList.remove('bru-moving')
      justDragged = true
      setTimeout(() => { justDragged = false }, 0)
      store.set(SPOT_KEY, JSON.stringify(spot))
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
  }

  const I = {
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
    send: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg>',
    stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>',
    side: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="M15 3v18"/></svg>',
    bubble: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="16" cy="16" r="2.6" fill="currentColor"/></svg>',
    eye: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>',
  }
  // His face: the companion picked in Settings → AI Companion, in the state he is in. The
  // small avatars beside each answer stay still, so only the live one moves.
  const pet = () => ((window.CSM_CONFIG || {}).assistant || {}).pet || 'blob'
  const waiting = () => window._waitingCount || 0
  const mood = () => state.running ? 'think' : (state.happyUntil > Date.now() ? 'happy' : (waiting() ? 'wait' : 'rest'))
  // The number of sessions waiting shows once, on the bubble; elsewhere he only looks it.
  const face = (still, badge = false) => window.CSMPets
    ? window.CSMPets.svg(pet(), still ? 'rest' : mood(), { count: badge ? waiting() : 0, still })
    : esc(M.initialOf(name()))
  const av = (cls = 'lg', still = false, badge = false) => `<span class="bru-pet ${cls}">${face(still, badge)}</span>`

  // What his proposed actions are checked against: the board's columns, the +New dialog's
  // categories, and the app's own rule for when each action applies.
  function actionCtx() {
    const board = window.CSMBoard ? window.CSMBoard.load() : { columns: [], placements: {} }
    return {
      sessions: window.CSMBrutusActionSessions ? window.CSMBrutusActionSessions() : [],
      columns: board.columns, placements: board.placements,
      categories: window.newSessionCategories ? window.newSessionCategories() : [],
      why: window.CSMSessionActions ? window.CSMSessionActions.why : {},
    }
  }
  function turnHTML(t, ctx) {
    if (t.role === 'user') return `<div class="bru-u">${esc(t.text)}</div>`
    if (t.role === 'error') return `<div class="bru-b">${av('', true)}<div class="bru-bt bru-err">${esc(t.text)}</div></div>`
    return `<div class="bru-b">${av('', true)}<div class="bru-bt">${t.steps ? `<div class="bru-steps">${I.eye}${esc(t.steps)}</div>` : ''}${M.renderAnswer(t.text, sessions(), ticketBase(), ctx)}</div></div>`
  }
  function liveHTML(ctx) {
    if (!state.running) return ''
    const last = state.steps[state.steps.length - 1]
    const label = state.stopping ? 'Stopping' : last ? M.stepLabel(last, sessions()) : 'Thinking'
    const text = state.pendingText ? M.renderAnswer(state.pendingText, sessions(), ticketBase(), ctx) : '<div class="bru-think"><i></i><i></i><i></i></div><div class="bru-skel" style="width:88%"></div><div class="bru-skel" style="width:64%"></div>'
    return `<div class="bru-b">${av()}<div class="bru-bt"><div class="bru-steps">${I.eye}${esc(label)}…</div>${text}</div></div>`
  }
  function emptyHTML() {
    const q = ["What's waiting on me?", 'What did I do yesterday?', 'Which sessions went stale?', 'What did I decide last week?']
    return `<div class="bru-empty">${av('xl')}<h4>Hi, I'm ${esc(name())}.</h4><p>I keep an eye on every session and remember what you tell me. Ask me anything about your work.</p><div class="bru-sugg">${q.map(x => `<button type="button">${esc(x)}</button>`).join('')}</div></div>`
  }
  function bodyHTML(palette) {
    if (!state.log.length && !state.running) return emptyHTML()
    let turns = state.log
    let lead = ''
    if (palette && turns.length > 2) { lead = `<div class="bru-earlier">↑ ${turns.length - 2} earlier messages</div>`; turns = turns.slice(-2) }
    const ctx = actionCtx()
    return lead + turns.map(t => turnHTML(t, ctx)).join('') + liveHTML(ctx)
  }
  const head = () => `<div class="bru-head">${av()}<div><div class="bru-title">${esc(name())}</div><div class="bru-sub">${state.memory === null ? 'Could not read his memory' : state.memory ? `Remembers <a data-bru="memory">${state.memory} thing${state.memory > 1 ? 's' : ''}</a> about your work` : 'Nothing remembered yet'}</div></div><span class="bru-sp"></span>${state.home === 'side' ? `<button class="bru-ib" data-bru="to-bubble" title="Back to the bubble">${I.bubble}</button>` : `<button class="bru-ib" data-bru="to-side" title="Move to the side panel">${I.side}</button>`}<button class="bru-ib" data-bru="reset" title="New conversation (keeps his memory)">${I.plus}</button><button class="bru-ib" data-bru="close" title="Close (Esc)">${I.x}</button></div>`
  const foot = (big) => `<div class="bru-foot"><div class="bru-in"><textarea rows="1" maxlength="8000" placeholder="${big ? `Ask ${esc(name())} anything about your sessions…` : `Ask ${esc(name())}…`}" ${state.running ? 'disabled' : ''}></textarea>${state.running ? `<button class="bru-send" data-bru="stop" title="Stop" ${state.stopping ? 'disabled' : ''}>${I.stop}</button>` : `<button class="bru-send" data-bru="send" title="Send">${I.send}</button>`}</div><div class="bru-hint"><span>Enter to send · Shift+Enter for a new line · Esc to close</span><span>Writes only his memory, his docs and the notes you ask for</span></div></div>`

  function render() {
    // A panel already on screen is re-rendered in place: only a panel that is opening
    // plays its entrance, or every answer would slide it in again.
    const wasHome = !!document.querySelector('.bru-panel.v-A, .bru-panel.v-C')
    const wasPalette = !!document.querySelector('.bru-panel.v-B')
    document.querySelectorAll('.bru-panel,.bru-scrim,.bru-fab').forEach(e => e.remove())
    const tb = document.getElementById('brutus-btn')
    if (!enabled()) {
      document.querySelectorAll('.bru-toast,.bru-menu').forEach(e => e.remove())
      if (tb) tb.hidden = true
      state.homeOpen = false; state.palette = false
      document.body.classList.remove('bru-docked')
      return
    }
    if (tb) {
      tb.hidden = state.home !== 'side'
      tb.classList.toggle('on', state.homeOpen)
      const tbFace = tb.querySelector('.bru-pet'); if (tbFace) tbFace.innerHTML = face(false, true)
      tb.querySelector('.bru-tb-name').textContent = name()
    }
    document.body.classList.toggle('bru-docked', state.home === 'side' && state.homeOpen)
    if (state.home === 'bubble') {
      const fab = document.createElement('button')
      fab.className = 'bru-fab'; fab.type = 'button'
      fab.title = `${name()} (${kbd()} to ask quickly). Drag to move, right-click for options`
      fab.setAttribute('aria-label', name())
      fab.innerHTML = av('xl', false, true)
      placeFab(fab)
      fab.onmousedown = dragFab
      fab.onclick = () => {
        if (justDragged) { justDragged = false; return }
        state.homeOpen = !state.homeOpen; render(); if (state.homeOpen) freshen()
      }
      fab.oncontextmenu = (e) => { e.preventDefault(); menu(e.clientX, e.clientY) }
      document.body.appendChild(fab)
    }
    if (state.homeOpen) {
      const grips = state.home === 'side' ? '<div class="bru-rs w"></div>' : '<div class="bru-rs nw"></div><div class="bru-rs n"></div><div class="bru-rs w"></div>'
      const panel = mount(`bru-panel ${state.home === 'side' ? 'v-C docked' : 'v-A'}`, grips + head() + `<div class="bru-body">${bodyHTML(false)}</div>` + foot(false))
      applySize(panel)
      if (wasHome) panel.classList.add('bru-still')
    }
    if (state.palette) {
      const sc = document.createElement('div'); sc.className = 'bru-scrim'
      sc.onclick = () => { state.palette = false; render() }
      document.body.appendChild(sc)
      const p = mount('bru-panel v-B', foot(true) + `<div class="bru-body">${bodyHTML(true)}${state.log.length ? `<div class="bru-cont" data-bru="continue">Continue in the ${state.home === 'side' ? 'side panel' : 'bubble'} ↗</div>` : ''}</div>`)
      if (wasPalette) p.classList.add('bru-still')
      p.querySelector('textarea')?.focus()
    }
  }
  function mount(cls, html) {
    const p = document.createElement('div')
    p.className = cls; p.innerHTML = html
    document.body.appendChild(p)
    const b = p.querySelector('.bru-body'); if (b) b.scrollTop = b.scrollHeight
    p.addEventListener('click', onClick)
    const inp = p.querySelector('textarea')
    if (inp) {
      // A long question wraps and the box grows with it, up to the height the stylesheet
      // allows; past that it scrolls.
      const fit = () => { inp.style.height = 'auto'; inp.style.height = `${inp.scrollHeight}px` }
      // Every render rebuilds the input, so it takes back what was typed.
      inp.value = store.get(DRAFT_KEY, '')
      fit()
      inp.addEventListener('input', () => { store.set(DRAFT_KEY, inp.value); fit() })
      // Enter sends; Shift+Enter is the new line.
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(inp.value) } })
    }
    return p
  }
  function onClick(e) {
    const chip = e.target.closest('[data-brutus-session]')
    if (chip) return goTo(chip.dataset.brutusSession)
    const refA = e.target.closest('[data-bru-url]')
    if (refA) {
      window.api.openExternal(refA.dataset.bruUrl).then(r => { if (r && r.ok === false) say(`Could not open ${refA.dataset.bruUrl}: ${r.error}`) })
      return
    }
    const act = e.target.closest('[data-bru-action]')
    if (act) return runAction(act.dataset)
    const doc = e.target.closest('[data-bru-doc]')
    if (doc) {
      window.api.brutusOpenDoc(doc.dataset.bruDoc).then(r => { if (r && !r.ok) say(`Could not open ${doc.dataset.bruDoc}: ${r.error}`) })
      return
    }
    const sugg = e.target.closest('.bru-sugg button')
    if (sugg) return send(sugg.textContent)
    const a = e.target.closest('[data-bru]'); if (!a) return
    const k = a.dataset.bru
    if (k === 'close') { state.homeOpen = false; render() }
    else if (k === 'send') send(a.closest('.bru-panel').querySelector('textarea').value)
    else if (k === 'stop') stop()
    else if (k === 'reset') reset()
    else if (k === 'memory') openMemory()
    else if (k === 'to-bubble') setHome('bubble')
    else if (k === 'to-side') setHome('side')
    else if (k === 'continue') { state.palette = false; state.homeOpen = true; render() }
  }
  async function send(text) {
    const t = String(text || '').trim()
    if (!t || state.running) return
    // A suggestion clicked while a question was half typed leaves that question in place.
    if (store.get(DRAFT_KEY, '').trim() === t) store.set(DRAFT_KEY, '')
    state.log.push({ role: 'user', text: t }); saveLog()
    state.running = true; state.stopping = false; state.steps = []; state.pendingText = ''
    render()
    try { await window.api.brutusAsk(t) }
    catch (e) { finish({ kind: 'error', message: String(e) }) }
  }
  // Stop is received even before claude has started (the backend is still preparing):
  // the run ends on "Stopped." as soon as it would spawn. Say so meanwhile.
  async function stop() {
    if (!state.running || state.stopping) return
    const ok = await window.api.brutusCancel()
    if (ok && state.running) { state.stopping = true; render() }
  }
  function finish(ev) {
    if (!state.running) return
    state.running = false; state.stopping = false
    // A moment of joy when an answer lands, then back to rest.
    if (ev.kind === 'done' && !ev.is_error) { state.happyUntil = Date.now() + 2400; setTimeout(render, 2500) }
    if (ev.kind === 'error' || (ev.kind === 'done' && ev.is_error)) {
      state.log.push({ role: 'error', text: ev.message || ev.result || 'Something went wrong.' })
    } else {
      const text = state.pendingText || ev.result || ''
      state.log.push({ role: 'brutus', text, steps: M.stepsLine(state.steps, sessions()) })
    }
    state.steps = []; state.pendingText = ''
    saveLog(); refresh(); freshen()
    // The reviews the user asked for start once, here, as the live answer lands: never from a
    // redraw or a restored log, where the same marker shows as a button instead.
    if (ev.kind === 'done' && !ev.is_error) {
      const asked = state.log.slice(0, -1).reverse().find(t => t.role === 'user')
      startReviews(state.log[state.log.length - 1].text, asked ? asked.text : '')
    }
  }
  // Only a pull request the user named, or one GitHub says waits on them, starts with no
  // click: a marker drawn from a note or a ticket stays the button it is on every redraw.
  // Each starts once per window, even before its session lists the link.
  const reviewsStarted = new Set()
  async function startReviews(text, asked) {
    for (const a of M.reviewsIn(text)) {
      if (reviewsStarted.has(a.arg)) continue
      const go = M.namedBy(asked, a.arg) || (window.api.prAwaitsMe ? await window.api.prAwaitsMe(a.arg) : false)
      if (!go) continue
      reviewsStarted.add(a.arg)
      await runAction({ bruAction: 'review', bruTarget: '', bruArg: a.arg })
    }
    render()
  }
  // The sessions his proposed actions are drawn against, read again (or a read younger
  // than 30 s reused), then redrawn.
  function freshen() {
    if (window.refreshBrutusSessions) window.refreshBrutusSessions(30_000).then(render, () => {})
  }
  window.api.onEvent('brutus-event', (ev) => {
    if (!ev || !state.running) return
    if (ev.kind === 'step') { state.steps.push(ev); render() }
    else if (ev.kind === 'text') { state.pendingText += (state.pendingText ? '\n\n' : '') + ev.text; render() }
    else if (ev.kind === 'done' || ev.kind === 'error') finish(ev)
  })
  // A reset that failed leaves the saved conversation in place, and the next message would
  // resume it: keep the chat, and say why.
  async function reset() {
    if (state.running) return
    const r = await window.api.brutusReset()
    if (!r || !r.ok) return say(`Could not start a new conversation: ${(r && r.error) || 'unknown error'}`)
    state.log = []; saveLog(); render()
  }
  async function openMemory() {
    const r = await window.api.brutusOpenMemory()
    if (!r || !r.ok) say(`Could not open his memory: ${(r && r.error) || 'unknown error'}`)
  }
  // A button for an action he proposed. Checked again against freshly read sessions, then
  // handed to the app's own action, which asks for confirmation where its control does.
  // An action that no longer applies says why instead of doing nothing.
  // A read that fails stops it: the last good list may be the state it was meant to avoid.
  // A second click while the first is still being checked is ignored.
  let acting = false
  async function runAction(d) {
    if (acting) return
    acting = true
    try { await act(d) } finally { acting = false }
  }
  async function act(d) {
    const a = { verb: d.bruAction || '', name: d.bruTarget || '', arg: d.bruArg || '' }
    if (a.verb !== 'new') {
      const read = window.refreshBrutusSessions ? await window.refreshBrutusSessions(0).catch(() => false) : false
      if (!read) return say('Could not read the sessions, nothing was done.')
    }
    const r = M.resolveAction(a, actionCtx())
    const A = window.CSMSessionActions
    if (!r.ok || (a.verb === 'new' ? !window.openNewSession : a.verb === 'review' ? false : !A)) {
      render()
      return say(`${r.label}: ${r.ok ? 'not available in this window' : r.why}.`)
    }
    if ((a.verb === 'new' || a.verb === 'review') && r.start) {
      if (!window.startSessionFromBrutus) return say(`${r.label}: not available in this window.`)
      const res = await window.startSessionFromBrutus(r.start)
      // Success shows as the session opening; only a failure needs words.
      if (!res || !res.ok) say(`Could not start ${r.start.name}: ${(res && res.error) || 'unknown error'}.`)
    } else if (a.verb === 'new') window.openNewSession(r.category)
    else if (a.verb === 'board') { A.run.board(r.session, r.column); render() }
    else if (a.verb === 'tell') A.run.tell(r.session, a.arg, say)
    else A.run[a.verb](r.session)
  }
  // A session chip opens that session, the way a click on its card does, and shows where
  // it is in the list. A name no session has falls back to finding the card by its text.
  async function goTo(n) {
    const s = sessions().find(x => (x.name || '') === n)
    const key = s ? (s.notesPath || s.sessionId || s.name) : ''
    // Its tab (Running, Closed, Archived) and the List view first, then selected.
    if (key && window.goToSession) await window.goToSession(key)
    const cards = [...document.querySelectorAll('#panel-list .list-card[data-key]')]
    const el = key ? cards.find(c => c.dataset.key === key) : cards.find(c => (c.textContent || '').includes(n))
    if (!el) return
    el.classList.add('bru-flash'); setTimeout(() => el.classList.remove('bru-flash'), 1300)
  }
  function menu(x, y) {
    document.querySelector('.bru-menu')?.remove()
    const m = document.createElement('div'); m.className = 'bru-menu'
    m.innerHTML = `<button type="button" data-a="side">Move ${esc(name())} to the side panel</button><div class="sep"></div><button type="button" data-a="set">${esc(name())} settings…</button>`
    document.body.appendChild(m)
    const r = m.getBoundingClientRect()
    m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px'
    m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px'
    const done = () => { m.remove(); removeEventListener('mousedown', out, true) }
    const out = (e) => { if (!m.contains(e.target)) done() }
    addEventListener('mousedown', out, true)
    m.querySelector('[data-a=side]').onclick = () => { done(); setHome('side'); toast() }
    m.querySelector('[data-a=set]').onclick = () => { done(); window.openSettingsTab && window.openSettingsTab('assistant') }
  }
  function toast() {
    document.querySelector('.bru-toast')?.remove()
    const t = document.createElement('div'); t.className = 'bru-toast'
    t.innerHTML = `<span>${esc(name())} now lives in the side panel.</span><a data-a="undo">Undo</a><a data-a="set">Settings</a>`
    document.body.appendChild(t)
    t.querySelector('[data-a=undo]').onclick = () => { t.remove(); setHome('bubble') }
    t.querySelector('[data-a=set]').onclick = () => { t.remove(); window.openSettingsTab && window.openSettingsTab('assistant') }
    setTimeout(() => t.remove(), 6000)
  }
  function setHome(h) {
    state.home = h === 'side' ? 'side' : 'bubble'
    store.set(HOME_KEY, state.home)
    state.homeOpen = true; render()
  }
  async function refresh() {
    if (!enabled()) {
      // Off means he does not run, including the answer he was in the middle of.
      if (state.running) window.api.brutusCancel()
      render(); return
    }
    const s = await window.api.brutusStatus()
    // null: the file exists but could not be read, which is not "nothing remembered".
    state.memory = s.memoryCount === null ? null : (s.memoryCount || 0)
    render()
  }
  document.getElementById('brutus-btn')?.addEventListener('click', () => { state.homeOpen = !state.homeOpen; render(); if (state.homeOpen) freshen() })
  // The bubble folds on a click anywhere else, like a popover. The side panel stays:
  // it is docked beside the work, not over it. The ⌘K palette has its own scrim.
  document.addEventListener('mousedown', (e) => {
    if (state.home !== 'bubble' || !state.homeOpen || state.palette) return
    if (document.body.classList.contains('bru-resizing')) return
    const t = e.target
    if (!t.closest || t.closest('.bru-panel, .bru-fab, .bru-menu, dialog, .bru-toast')) return
    state.homeOpen = false
    render()
  }, true)
  // One delegated listener: grips come and go with every render.
  document.addEventListener('mousedown', (e) => {
    const g = e.target.closest && e.target.closest('.bru-rs')
    if (g && e.button === 0) startResize(e, [...g.classList].find(c => c !== 'bru-rs') || '')
  })
  document.addEventListener('keydown', (e) => {
    if (!enabled()) return
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); state.palette = !state.palette; render(); if (state.palette) freshen(); return }
    if (e.key !== 'Escape') return
    if (state.palette) { state.palette = false; render() } else if (state.homeOpen && document.activeElement?.closest('.bru-panel')) { state.homeOpen = false; render() }
  })
  window.CSMBrutusUI = {
    open: () => { state.homeOpen = true; render(); freshen() }, close: () => { state.homeOpen = false; render() },
    palette: () => { state.palette = true; render() }, setHome, refresh,
  }
  refresh()
})()

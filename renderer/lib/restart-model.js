// When Restart is offered, and what it does. UMD, pure: no DOM, no IPC.
//
// Restart starts a FRESH Claude conversation that rebuilds its context from notes.md.
// On a session nobody is running it is always safe. On a running one it ends the
// conversation, so it is only offered where the app owns the terminal it must end, and
// it saves the notes first (see restartRunning in ui.js).
(function (root, factory) {
  const api = factory()
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.CSMRestart = api
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const EXTERNAL_WHY = 'It runs in another terminal, which the app cannot stop: close it there first, then restart it here'
  const AGENT_WHY = 'The app cannot save this session before restarting it: pause it first, then restart it'

  // `ctx`: { slug } the notes folder name, '' when unmanaged; { agent } 'codex' | 'copilot'
  // | ''; { termKey } the key of the session's live embedded terminal, or null.
  // Returns { show, enabled, running, why }. `running` = it must be saved and stopped first.
  function verdict(s, ctx) {
    const c = ctx || {}
    const hidden = { show: false, enabled: false, running: false, why: '' }
    // A collab has no terminal to restart in; with no notes folder there is nothing to rebuild from.
    if (!s || s.collab || !c.slug) return hidden
    // Closed, archived or paused (idle, no process): nothing to stop, so always offered,
    // whether or not the transcript still allows a Resume.
    if (s.state !== 'active') return { show: true, enabled: true, running: false, why: '' }
    if (c.agent) return { show: true, enabled: false, running: true, why: AGENT_WHY }
    if (!c.termKey) return { show: true, enabled: false, running: true, why: EXTERNAL_WHY }
    return { show: true, enabled: true, running: true, why: '' }
  }

  return { verdict, EXTERNAL_WHY, AGENT_WHY }
})

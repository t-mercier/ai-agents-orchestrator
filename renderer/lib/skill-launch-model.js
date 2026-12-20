// Where a pinned skill runs, and why. UMD, pure — no DOM, no IPC.
//
// A session can be reached two ways, and the wrong one is destructive rather than merely
// useless: writing into the pty of a session whose agent is mid-task inserts the command
// into that turn. So the state decides, never the user: an open, idle terminal gets the
// slash command typed in (visible, reviewable, in their own scrollback); no terminal means
// a headless `claude -p` run; anything in between is refused with the reason said out loud.
(function (root, factory) {
  const api = factory()
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.CSMSkillLaunch = api
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // A session id we can hand to `claude --resume`. Placeholders like "to fill" are what a
  // notes.md carries when it was never attached to a live session.
  const RESUMABLE = /^[A-Za-z0-9_-]+$/
  const resumeId = (sid) => (sid && RESUMABLE.test(sid) ? sid : null)
  const clean = (skill) => String(skill || '').trim().replace(/^\//, '')
  // The app's own skills ship in its Claude Code plugin, named `ao`, so a session runs them
  // as `/ao:<name>`. Kept in step with skills/ by a test.
  const APP_SKILLS = ['archive-session', 'ask-other-models', 'close-session', 'import-session', 'learn',
    'rename-category', 'restart-session', 'route', 'save-session', 'skill-propose', 'skills-curate',
    'skills-review', 'start-session', 'sync-refs', 'wrap-session']
  const slash = (name) => (APP_SKILLS.includes(name) ? '/ao:' : '/') + name

  function decide(skill, ctx) {
    const name = clean(skill)
    if (!name) return { mode: 'empty' }
    const c = ctx || {}
    if (c.hasTerminal) {
      const st = c.status || ''
      if (st === 'busy' || st === 'waiting') {
        return {
          mode: 'blocked',
          reason: st === 'busy'
            ? 'This session is working — typing into its terminal now would land inside the turn. Run it when the session is idle.'
            : 'This session is waiting on an answer — typing into its terminal now would answer for you. Reply first.',
        }
      }
      return { mode: 'terminal', input: slash(name) + '\r' }
    }
    return { mode: 'headless', prompt: slash(name), resume: resumeId(c.sessionId) }
  }

  function tooltip(skill, ctx) {
    const name = clean(skill)
    if (!name) return 'Pin a skill to this slot'
    const d = decide(name, ctx)
    if (d.mode === 'blocked') return d.reason
    if (d.mode === 'terminal') return `${slash(name)} — typed into this session's terminal`
    return `${slash(name)} — headless run${d.resume ? ', resuming this session' : ''}`
  }

  return { decide, tooltip, resumeId, clean, slash, APP_SKILLS }
})

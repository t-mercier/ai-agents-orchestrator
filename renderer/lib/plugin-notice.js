// The launch notice for prepare_plugin (src-tauri/src/legacy_install.rs). UMD:
// window.CSMPluginNotice in the renderer, require() in jest. Pure, no DOM.
//
// The first launch after the move to a plugin removes what older versions installed in
// ~/.claude. Nothing leaves that folder without the user being told, so this names every
// skill and hook that went, and where an edited copy was kept. Empty when nothing moved,
// which is every launch but that one.
(function (root, factory) {
  const api = factory()
  if (typeof module !== 'undefined' && module.exports) module.exports = api
  else root.CSMPluginNotice = api
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const list = (names) => names.map(n => `<code>${esc(n)}</code>`).join(', ')
  function esc(t) {
    return String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
  }

  function text(report) {
    const removed = (report && report.removed) || []
    const archived = (report && report.archived) || []
    const hooks = (report && report.hooks_removed) || []
    if (!removed.length && !archived.length && !hooks.length) return ''
    const bits = ['The app\'s commands now load only in the sessions it starts, as <code>/ao:&lt;name&gt;</code>.']
    if (removed.length) bits.push(`Removed the copies older versions put in <code>~/.claude/skills</code>: ${list(removed)}.`)
    if (archived.length) {
      bits.push(`You had edited ${list(archived)}: ${archived.length === 1 ? 'it was' : 'they were'} moved to <code>${esc(report.archive_dir || '~/.claude/skills/.ao-archive')}</code>.`)
    }
    if (hooks.length) bits.push(`Removed its hooks from <code>~/.claude/hooks</code>: ${list(hooks)}.`)
    return bits.join(' ')
  }

  return { text }
})

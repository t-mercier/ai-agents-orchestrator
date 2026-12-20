const N = require('../renderer/lib/plugin-notice')

describe('plugin notice', () => {
  it('says nothing when nothing moved', () => {
    expect(N.text({ removed: [], archived: [], hooks_removed: [] })).toBe('')
    expect(N.text(null)).toBe('')
  })

  it('names every skill and hook that left ~/.claude, and where an edited one went', () => {
    const t = N.text({
      removed: ['route', 'learn'],
      archived: ['save-session'],
      archive_dir: '/h/.claude/skills/.ao-archive/2026-12-20',
      hooks_removed: ['ao_autosave.py'],
    })
    expect(t).toContain('<code>route</code>, <code>learn</code>')
    expect(t).toContain('<code>save-session</code>: it was moved to <code>/h/.claude/skills/.ao-archive/2026-12-20</code>')
    expect(t).toContain('<code>ao_autosave.py</code>')
    expect(t).toContain('/ao:&lt;name&gt;')
  })

  it('escapes names', () => {
    expect(N.text({ removed: ['<b>'] })).toContain('&lt;b&gt;')
  })
})

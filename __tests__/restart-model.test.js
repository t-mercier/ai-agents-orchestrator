const { verdict, EXTERNAL_WHY } = require('../renderer/lib/restart-model')

const ctx = { slug: 'feat-x', agent: '', termKey: null }

describe('Restart visibility', () => {
  test.each(['closed', 'archived', 'stale', undefined])('is always offered on a %s session', (state) => {
    const v = verdict({ state }, ctx)
    expect(v).toEqual({ show: true, enabled: true, running: false, why: '' })
  })

  test('is offered on a closed session even when its transcript still allows Resume', () => {
    expect(verdict({ state: 'closed', sessionId: 'abc', resumable: true }, ctx).enabled).toBe(true)
  })

  test('on a running session in the app terminal it saves first', () => {
    expect(verdict({ state: 'active' }, { ...ctx, termKey: 'k' })).toEqual({ show: true, enabled: true, running: true, why: '' })
  })

  test('on a running session in an external terminal it is disabled and says why', () => {
    const v = verdict({ state: 'active' }, ctx)
    expect(v).toMatchObject({ show: true, enabled: false, running: true, why: EXTERNAL_WHY })
  })

  test('a running Codex or Copilot session cannot be saved from the app', () => {
    const v = verdict({ state: 'active' }, { ...ctx, agent: 'codex', termKey: 'k' })
    expect(v.enabled).toBe(false)
    expect(v.why).toMatch(/pause it first/)
  })

  test('a paused Codex session can be restarted', () => {
    expect(verdict({ state: 'stale' }, { ...ctx, agent: 'codex' }).enabled).toBe(true)
  })

  test('a collab or a session with no notes folder never shows it', () => {
    expect(verdict({ state: 'closed', collab: 'x' }, ctx).show).toBe(false)
    expect(verdict({ state: 'active', collab: 'x' }, { ...ctx, termKey: 'k' }).show).toBe(false)
    expect(verdict({ state: 'closed' }, { ...ctx, slug: '' }).show).toBe(false)
  })
})

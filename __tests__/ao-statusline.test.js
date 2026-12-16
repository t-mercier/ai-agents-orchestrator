// scripts/ao-statusline.sh must run the user's own statusline, whatever its shape.
// Shipped: the app passes the whole user command as ONE argument, and the wrapper ran
// `bash "$1"`, so `npx ccstatusline@latest` or `bash ~/x.sh` looked for a file of that
// name and the statusline vanished from every app-launched session.
// HOME points at a scratch dir so the cache write never touches the real ~/.claude.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')

const SCRIPT = path.join(__dirname, '..', 'scripts', 'ao-statusline.sh')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-statusline-'))
fs.mkdirSync(path.join(home, '.claude'))

const run = (...args) =>
  spawnSync('bash', [SCRIPT, ...args], {
    input: '{"session_id":"s1"}',
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  })

test('a command string with arguments runs, and sees the statusline input', () => {
  const r = run('echo hello from user statusline; cat')
  expect(r.stdout).toBe('hello from user statusline\n{"session_id":"s1"}')
  expect(r.status).toBe(0)
})

test('an interpreter plus a script path runs', () => {
  const script = path.join(home, 'real.sh')
  fs.writeFileSync(script, 'echo from real.sh\n')
  const r = run(`bash ${script}`)
  expect(r.stdout).toBe('from real.sh\n')
})

test('a ~/ path runs, with the tilde expanded', () => {
  fs.writeFileSync(path.join(home, 't.sh'), '#!/bin/sh\necho from tilde\n', { mode: 0o755 })
  expect(run('~/t.sh').stdout).toBe('from tilde\n')
})

test('a bare executable path still runs', () => {
  const script = path.join(home, 'exec.sh')
  fs.writeFileSync(script, '#!/bin/sh\necho from exec.sh\n', { mode: 0o755 })
  expect(run(script).stdout).toBe('from exec.sh\n')
})

test('a script path that is not executable still runs', () => {
  const script = path.join(home, 'plain.sh')
  fs.writeFileSync(script, 'echo from plain.sh\n', { mode: 0o644 })
  expect(run(script).stdout).toBe('from plain.sh\n')
})

test('no argument prints nothing', () => {
  const r = run()
  expect(r.stdout).toBe('')
  expect(r.status).toBe(0)
})

// Usage-based plans: Claude Code stopped sending rate_limits, and the wrapper kept the last
// 5h/7d figures for ever, so the bars froze at numbers that no longer meant anything.
describe('usage windows in the cache', () => {
  const cache = path.join(home, '.claude', 'statusline-cache.json')
  const feed = (obj) => spawnSync('bash', [SCRIPT], { input: JSON.stringify(obj), encoding: 'utf8', env: { ...process.env, HOME: home } })
  const global = () => JSON.parse(fs.readFileSync(cache, 'utf8')).global
  const now = Date.now()

  test('a window that has reset is dropped when no new figure arrives', () => {
    fs.writeFileSync(cache, JSON.stringify({ global: { fiveHourPct: 12, fiveHourResetsAt: now - 60_000, sevenDayPct: 34, sevenDayResetsAt: now + 3_600_000 } }))
    feed({ session_id: 's1' })
    const g = global()
    expect(g.fiveHourPct).toBeUndefined()
    expect(g.fiveHourResetsAt).toBeUndefined()
    // The 7-day window has not reset yet, so its last figure still holds.
    expect(g.sevenDayPct).toBe(34)
  })

  test('a fresh figure replaces the old one', () => {
    feed({ session_id: 's1', rate_limits: { five_hour: { used_percentage: 40, resets_at: Math.floor(now / 1000) + 3600 } } })
    expect(global().fiveHourPct).toBe(40)
  })
})

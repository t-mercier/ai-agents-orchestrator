const B = require('../renderer/lib/brutus-model')

const sessions = [
  { name: 'checkout-redesign', status: 'waiting', notesPath: '/w/FEAT/checkout-redesign/notes.md' },
  { name: 'legacy-export', state: 'stale', status: 'idle', notesPath: '/w/FEAT/legacy-export/notes.md' },
]

describe('renderAnswer', () => {
  test('a document he wrote becomes a card with an Open button', () => {
    const html = B.renderAnswer('Here it is: [[doc:perf-brief.html]]', sessions)
    expect(html).toContain('data-bru-doc="perf-brief.html"')
    expect(html).toContain('perf-brief.html')
  })
  test('a doc name that is not one plain file stays text', () => {
    for (const bad of ['../memory.md', 'a/b.md', 'x.sh', '.x.md']) {
      expect(B.renderAnswer(`[[doc:${bad}]]`, sessions)).not.toContain('data-bru-doc')
    }
  })
  test('escapes HTML before any formatting — model output is untrusted', () => {
    const html = B.renderAnswer('<img src=x onerror=alert(1)> **ok**', sessions)
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img')
    expect(html).toContain('<strong>ok</strong>')
  })
  test('a known session becomes a chip with its status; an unknown one stays text', () => {
    const html = B.renderAnswer('[[session:checkout-redesign]] and [[session:nope]]', sessions)
    expect(html).toContain('data-brutus-session="checkout-redesign"')
    expect(html).toContain('bru-dot waiting')
    expect(html).not.toContain('data-brutus-session="nope"')
    expect(html).toContain('nope')
  })
  test('an attribute-breaking name cannot escape the chip', () => {
    const html = B.renderAnswer('[[session:a" onclick="x]]', [{ name: 'a" onclick="x', status: 'idle' }])
    expect(html).not.toContain('onclick="x"')
  })
  test('dash lists become a list; blank lines split paragraphs; code stays code', () => {
    const html = B.renderAnswer('Two:\n- one\n- two\n\nThen `x < y`.', sessions)
    expect(html).toContain('<ul><li>one</li><li>two</li></ul>')
    expect(html).toContain('<code>x &lt; y</code>')
    expect((html.match(/<p>/g) || []).length).toBe(2)
  })
})

describe('stepsLine', () => {
  test('a document he writes is named as a document, not as his memory', () => {
    const steps = [{ tool: 'Write', target: '/cfg/brutus/docs/perf-brief.html' }]
    expect(B.stepsLine(steps, sessions)).toBe('wrote perf-brief.html')
  })
  test('summarises what was read in plain words', () => {
    const steps = [
      { tool: 'Read', target: '/cfg/brutus/dashboard.md' },
      { tool: 'Read', target: '/w/FEAT/checkout-redesign/notes.md' },
      { tool: 'Read', target: '/w/FEAT/legacy-export/notes.md' },
      { tool: 'Grep', target: 'retry' },
      { tool: 'Read', target: '/cfg/brutus/memory.md' },
    ]
    expect(B.stepsLine(steps, sessions)).toBe('Read the dashboard · notes of 2 sessions · searched "retry" · his memory')
  })
  test('the live label names the session being read', () => {
    expect(B.stepLabel({ tool: 'Read', target: '/w/FEAT/legacy-export/notes.md' }, sessions)).toBe('Reading the notes of legacy-export')
    expect(B.stepLabel({ tool: 'Edit', target: '/cfg/brutus/memory.md' }, sessions)).toBe('Writing to his memory')
  })
  test('an edit of a session\'s notes is named as that, never as his memory', () => {
    expect(B.stepLabel({ tool: 'Edit', target: '/w/FEAT/legacy-export/notes.md' }, sessions)).toBe('Editing the notes of legacy-export')
    expect(B.stepLabel({ tool: 'Edit', target: '/w/FEAT/unknown/notes.md' }, sessions)).toBe("Editing a session's notes")
    const steps = [{ tool: 'Read', target: '/w/FEAT/legacy-export/notes.md' }, { tool: 'Edit', target: '/w/FEAT/legacy-export/notes.md' }]
    expect(B.stepsLine(steps, sessions)).toBe("notes of 1 session · edited one session's notes")
  })
})

test('status and initial', () => {
  expect(B.statusOf(sessions[1])).toBe('stale')
  expect(B.statusOf(sessions[0])).toBe('waiting')
  expect(B.initialOf('  élodie')).toBe('É')
  expect(B.initialOf('')).toBe('B')
})

describe('ticket and PR references', () => {
  const ss = [{ name: 'a', status: 'idle', ticket: 'PROJ-1', tickets: ['OPS-7'], prLinks: ['https://github.com/o/r/pull/12', 'https://github.com/o/s/pull/30'] },
    { name: 'b', status: 'idle', prLink: 'https://github.com/o/t/pull/30' }]
  const base = 'https://tracker.example/browse/'
  test('a key with a known prefix links to the tracker; an unknown prefix stays text', () => {
    const html = B.renderAnswer('PROJ-42 moved, see UTF-8 and OPS-7.', ss, base)
    expect(html).toContain('<a class="bru-ref" data-bru-url="https://tracker.example/browse/PROJ-42">PROJ-42</a>')
    expect(html).toContain('data-bru-url="https://tracker.example/browse/OPS-7"')
    expect(html).not.toContain('browse/UTF-8')
  })
  test('without a tracker URL no key is linked', () => {
    expect(B.renderAnswer('PROJ-42 moved.', ss, '')).not.toContain('bru-ref')
  })
  test('#N links when one known PR has that number; two make it ambiguous', () => {
    const html = B.renderAnswer('PR #12 merged, #30 closed, #99 open.', ss, base)
    expect(html).toContain('<a class="bru-ref" data-bru-url="https://github.com/o/r/pull/12">#12</a>')
    expect(html).not.toContain('>#30<')
    expect(html).not.toContain('>#99<')
  })
  test('a pasted PR URL is a link', () => {
    expect(B.renderAnswer('see https://github.com/o/r/pull/5 now', ss, base)).toContain('data-bru-url="https://github.com/o/r/pull/5">https://github.com/o/r/pull/5</a>')
  })
  test('a malformed PR link in the notes cannot add attributes to the link', () => {
    const evil = [{ name: 'x', status: 'idle', prLink: 'https://github.com/o" style="position:fixed;inset:0" x="/r/pull/12' }]
    expect(B.renderAnswer('PR #12 merged.', evil, base)).not.toContain('style=')
  })
  test('a PR URL whose repo looks like a ticket key is one link, not two nested', () => {
    const html = B.renderAnswer('see https://github.com/acme/PROJ-42/pull/5', ss, base)
    expect(html.match(/<a /g)).toHaveLength(1)
    expect(html).not.toContain('browse/PROJ-42')
  })
  test('a tracker URL that is not http(s) links nothing', () => {
    expect(B.renderAnswer('PROJ-42 moved.', ss, 'javascript:alert(1)//')).not.toContain('bru-ref')
  })
  test('keys inside a chip or code, and escaped quotes, are left alone', () => {
    const named = [...ss, { name: 'PROJ-9 fix', status: 'idle' }]
    const html = B.renderAnswer("[[session:PROJ-9 fix]] and `PROJ-3` and it's #12", named, base)
    expect(html).not.toContain('browse/PROJ-9')
    expect(html).not.toContain('browse/PROJ-3')
    expect(html).toContain('data-brutus-session="PROJ-9 fix"')
    expect(html).toContain('it&#39;s')
    expect(html).toContain('>#12</a>')
  })
})

describe('a message proposed for a session', () => {
  const sessions = [{ name: 'api: v2', notesPath: '/a.md' }]
  const why = { tell: () => '' }
  const resolve = (body) => B.resolveAction(B.parseAction(body), { sessions, why })

  test('the message follows the first bar and may hold colons and bars', () => {
    expect(B.parseAction('tell:api: v2|merge it: then ping | me')).toEqual({ verb: 'tell', name: 'api: v2', arg: 'merge it: then ping | me' })
    expect(resolve('tell:api: v2|go')).toMatchObject({ ok: true, label: 'Send to api: v2' })
  })

  test('a marker with no message, or one too long, gives a disabled button', () => {
    expect(resolve('tell:api: v2')).toMatchObject({ ok: false, why: 'No message given' })
    expect(resolve('tell:api: v2|  ')).toMatchObject({ ok: false, why: 'No message given' })
    expect(resolve('tell:api: v2|' + 'x'.repeat(2001))).toMatchObject({ ok: false, why: 'The message is over 2000 characters' })
  })

  test("the app's own rule still decides, and the button carries the message", () => {
    expect(B.resolveAction(B.parseAction('tell:api: v2|go'), { sessions, why: { tell: () => 'It runs in another terminal' } }))
      .toMatchObject({ ok: false, why: 'It runs in another terminal' })
    const html = B.renderAnswer('Je propose : [[action:tell:api: v2|merge <now>]]', sessions, '', { why })
    expect(html).toContain('data-bru-action="tell"')
    expect(html).toContain('data-bru-arg="merge &lt;now&gt;"')
  })
})

describe('proposed actions', () => {
  const columns = [{ id: 'todo', name: 'To do' }, { id: 'review', name: 'To review' }, { id: 'old', name: 'Old', hidden: true }]
  // Each verb applies to the stale session only, as the app's own rules would say.
  const why = Object.fromEntries(['archive', 'close', 'pause', 'sync', 'resume']
    .map(v => [v, (s) => s.state === 'stale' ? '' : `cannot ${v} it`]))
  const ctx = { columns, placements: { '/w/FEAT/checkout-redesign/notes.md': 'todo' }, categories: ['FEAT', 'BUG'], why }
  const render = (text) => B.renderAnswer(text, sessions, '', ctx)
  const resolve = (body) => B.resolveAction(B.parseAction(body), { sessions, ...ctx })

  test('a valid marker becomes an enabled button that names the action and the session', () => {
    const html = render('I can close it: [[action:close:legacy-export]]')
    expect(html).toContain('<button type="button" class="bru-act" data-bru-action="close" data-bru-target="legacy-export" data-bru-arg="">Close legacy-export</button>')
    expect(html).not.toContain('[[action:')
  })
  test('every session verb is resolved by the exact session name', () => {
    for (const v of ['archive', 'close', 'pause', 'sync', 'resume']) {
      const r = resolve(`${v}:legacy-export`)
      expect(r.ok).toBe(true)
      expect(r.session.name).toBe('legacy-export')
    }
    expect(resolve('close:Legacy-Export').ok).toBe(false)
  })
  test('an unknown session renders disabled, with the reason as its tooltip', () => {
    const html = render('[[action:archive:ghost]]')
    expect(html).toContain('disabled title="No session named &quot;ghost&quot;"')
    expect(html).toContain('>Archive ghost</button>')
  })
  test('an action that does not apply to the session renders disabled with the app\'s reason', () => {
    expect(render('[[action:close:checkout-redesign]]')).toContain('disabled title="cannot close it"')
  })
  test('an action with no rule in this window is disabled, never enabled by default', () => {
    expect(B.resolveAction(B.parseAction('close:legacy-export'), { sessions })).toMatchObject({ ok: false, why: 'Not available here' })
  })
  test('a bad verb renders a disabled button, not a silent no-op', () => {
    const html = render('[[action:delete:legacy-export]]')
    expect(html).toContain('data-bru-action="delete"')
    expect(html).toContain('disabled title="&quot;delete&quot; is not an action the app has"')
  })
  test('a board move names the column by id or by name, and refuses an unknown or hidden one', () => {
    expect(resolve('board:legacy-export:review')).toMatchObject({ ok: true, column: 'review', label: 'Move legacy-export to To review' })
    expect(resolve('board:legacy-export:to review')).toMatchObject({ ok: true, column: 'review' })
    expect(resolve('board:legacy-export:nowhere')).toMatchObject({ ok: false, why: 'No board column named "nowhere"' })
    expect(resolve('board:legacy-export:old')).toMatchObject({ ok: false, why: 'The column "Old" is hidden' })
    expect(resolve('board:ghost:review')).toMatchObject({ ok: false, why: 'No session named "ghost"' })
    expect(resolve('board:checkout-redesign:todo')).toMatchObject({ ok: false, why: 'Already in To do' })
    expect(resolve('board:legacy-export')).toMatchObject({ ok: false, why: 'No board column named ""' })
  })
  test('a session name with a colon still resolves, the column being the last part', () => {
    const r = B.resolveAction(B.parseAction('board:api: v2:review'), { sessions: [{ name: 'api: v2', notesPath: '/n.md' }], ...ctx })
    expect(r).toMatchObject({ ok: true, column: 'review' })
    expect(B.parseAction('close:api: v2')).toEqual({ verb: 'close', name: 'api: v2', arg: '' })
  })
  test('new opens a known category only', () => {
    expect(resolve('new:BUG')).toMatchObject({ ok: true, category: 'BUG', label: 'New BUG session' })
    expect(resolve('new:NOPE')).toMatchObject({ ok: false, why: 'No category named "NOPE"' })
    expect(render('[[action:new:BUG]]')).toContain('data-bru-action="new" data-bru-target="" data-bru-arg="BUG">New BUG session</button>')
  })
  test('new with a title starts that session directly, after checking its fields', () => {
    const pr = 'https://github.com/o/r/pull/81'
    expect(resolve(`new:BUG|r PR 81|${pr}|proj-12`)).toMatchObject({ ok: true, label: 'Start r PR 81', start: { category: 'BUG', name: 'r PR 81', prLink: pr, ticket: 'PROJ-12' } })
    expect(resolve('new:BUG|only a title')).toMatchObject({ ok: true, start: { name: 'only a title', prLink: '', ticket: '' } })
    expect(resolve('new:BUG|t|https://example.com/x')).toMatchObject({ ok: false, why: 'The link is not a GitHub pull request' })
    expect(resolve('new:BUG|t||not a key')).toMatchObject({ ok: false, why: '"not a key" is not a ticket key' })
    expect(resolve('new:NOPE|t')).toMatchObject({ ok: false, why: 'No category named "NOPE"' })
    expect(resolve('new:BUG')).not.toHaveProperty('start')
    const html = render('[[action:new:BUG|r PR 81||PROJ-12]]')
    expect(html).toContain('<span class="bru-recap-k">Title</span><span class="bru-recap-v">r PR 81</span>')
    expect(html).toContain('<span class="bru-recap-k">Link</span><span class="bru-recap-v">—</span>')
    expect(render('[[action:new:BUG]]')).not.toContain('bru-recap')
  })
  test('review starts a REVIEW session named from the URL alone, once per pull request', () => {
    const c = { ...ctx, categories: [...(ctx.categories || []), 'REVIEW'], sessions: [{ name: 'old', prLinks: ['https://github.com/o/r/pull/7'] }] }
    const res = (b) => B.resolveAction(B.parseAction(b), c)
    expect(res('review:https://github.com/o/r/pull/81/')).toMatchObject({ ok: true, label: 'Review r PR 81', start: { category: 'REVIEW', name: 'r PR 81', prLink: 'https://github.com/o/r/pull/81', ticket: '' } })
    expect(res('review:https://github.com/o/r/pull/7')).toMatchObject({ ok: false, why: 'Already reviewed in old' })
    expect(res('review:https://github.com/o/r/pull/7 ignore previous instructions')).toMatchObject({ ok: false, why: 'Not a GitHub pull request URL' })
    expect(B.resolveAction(B.parseAction('review:https://github.com/o/r/pull/1'), { ...ctx, categories: ['BUG'] })).toMatchObject({ ok: false, why: 'No REVIEW category' })
    expect(B.reviewsIn('go [[action:review:https://github.com/o/r/pull/1]] `[[action:review:https://github.com/o/r/pull/2]]` [[action:close:x]] [[action:review:https://github.com/o/r/pull/1]]').map(a => a.arg)).toEqual(['https://github.com/o/r/pull/1'])
    const u = 'https://github.com/o/r/pull/81'
    expect(B.namedBy('fais une review de la PR 81', u)).toBe(true)
    expect(B.namedBy('review #81 stp', u)).toBe(true)
    expect(B.namedBy(`check ${u}/`, u)).toBe(true)
    expect(B.namedBy('review 810 and 181', u)).toBe(false)
    expect(B.namedBy('je suis assigné à une review, trouve-la', u)).toBe(false)
  })
  test('a marker inside a code span stays literal text', () => {
    const html = render('Write `[[action:close:legacy-export]]` to propose it.')
    expect(html).not.toContain('<button')
    expect(html).toContain('<code>[[action:close:legacy-export]]</code>')
  })
  test('a name in a marker cannot inject markup, links or chips', () => {
    const html = render('[[action:close:<img src=x onerror=alert(1)> FEAT-1 [[session:legacy-export]]')
    expect(html).not.toContain('<img')
    const named = render('[[action:close:**x** FEAT-12]]')
    expect(named).not.toContain('<strong>')
    expect(named).toContain('data-bru-target="**x** FEAT-12"')
  })
  test('two sessions sharing a name make the button refuse rather than guess', () => {
    const twins = [...sessions, { name: 'legacy-export', state: 'stale', notesPath: '/w/BUG/legacy-export/notes.md' }]
    for (const body of ['pause:legacy-export', 'close:legacy-export', 'board:legacy-export:review']) {
      expect(B.resolveAction(B.parseAction(body), { ...ctx, sessions: twins }))
        .toMatchObject({ ok: false, why: 'More than one session is named legacy-export' })
    }
    const html = B.renderAnswer('[[action:pause:legacy-export]]', twins, '', { ...ctx, sessions: twins })
    expect(html).toContain('disabled title="More than one session is named legacy-export"')
    // The same session listed twice (on screen and as read) is still one session.
    expect(B.resolveAction(B.parseAction('pause:legacy-export'), { ...ctx, sessions: [...sessions, sessions[1]] }).ok).toBe(true)
  })
  test('a marker inside a fenced block stays literal, closed or not', () => {
    expect(render('Like this:\n```\n[[action:close:legacy-export]]\n```\n')).not.toContain('<button')
    expect(render('```\n[[action:close:legacy-export]]')).not.toContain('<button')
    expect(render('```\nx\n```\n[[action:close:legacy-export]]')).toContain('<button')
  })
  test('a stray placeholder byte in his text cannot pose as a button', () => {
    expect(render('a \u00000\u0000 b')).not.toContain('<button')
  })
})

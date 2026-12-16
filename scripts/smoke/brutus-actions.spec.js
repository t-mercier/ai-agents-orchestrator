// An action Brutus proposes is a button; a click goes through the app's own control for it,
// confirmation included, and one that cannot apply is disabled with the reason.
const { test, expect } = require('@playwright/test')

async function answer(page, text) {
  await page.goto('/index.html')
  await page.waitForFunction(() => window.__SHOT_READY__ === true, { timeout: 15_000 })
  await page.evaluate((text) => {
    try { localStorage.removeItem('csm.brutusLog'); localStorage.removeItem('csm.kanban') } catch {}
    window.__BRUTUS_SCRIPT__ = { reads: [], text }
    window.CSMBrutusUI.setHome('bubble')
  }, text)
  await page.locator('.bru-panel.v-A textarea').fill('do it')
  await page.keyboard.press('Enter')
  await expect(page.locator('.bru-panel.v-A .bru-act').first()).toBeVisible()
}

test('a proposed close opens the same confirmation as the Close control, and Cancel does nothing', async ({ page }) => {
  await answer(page, 'I propose closing it: [[action:close:legacy-export]]')
  await page.evaluate(() => { window.__CLOSES__ = []; window.api.closeSession = async (...a) => { window.__CLOSES__.push(a); return { ok: true } }; window.api.wrapSession = async (...a) => { window.__CLOSES__.push(a); return { ok: true } } })
  await page.locator('.bru-act[data-bru-action="close"]').click()
  await expect(page.locator('#confirm-modal')).toBeVisible()
  await expect(page.locator('#confirm-title')).toHaveText('Close session')
  await page.locator('#confirm-cancel').click()
  expect(await page.evaluate(() => window.__CLOSES__.length)).toBe(0)
})

test('an unknown session, a bad verb and a session in the wrong state render disabled with the reason', async ({ page }) => {
  await answer(page, '[[action:archive:ghost]] [[action:delete:legacy-export]] [[action:archive:legacy-export]]')
  const b = page.locator('.bru-panel.v-A .bru-act')
  await expect(b).toHaveCount(3)
  await expect(b.nth(0)).toBeDisabled()
  await expect(b.nth(0)).toHaveAttribute('title', 'No session named "ghost"')
  await expect(b.nth(1)).toHaveAttribute('title', '"delete" is not an action the app has')
  await expect(b.nth(2)).toHaveAttribute('title', 'Only a closed session can be archived')
})

test('a proposed board move places the session in that column', async ({ page }) => {
  await answer(page, '[[action:board:legacy-export:review]]')
  await page.locator('.bru-act[data-bru-action="board"]').click()
  const col = await page.evaluate(() => {
    const s = window.CSMBrutusSessions().find(x => x.name === 'legacy-export')
    return window.CSMBoard.load().placements[s.notesPath || s.sessionId || s.name]
  })
  expect(col).toBe('review')
  await expect(page.locator('.bru-act[data-bru-action="board"]')).toHaveAttribute('title', 'Already in To review')
})

test('a proposed new session opens the dialog with its category chosen, and starts nothing', async ({ page }) => {
  await answer(page, '[[action:new:BUG]]')
  await page.evaluate(() => { window.__LAUNCHED__ = 0; window.api.startSession = async () => { window.__LAUNCHED__++; return { ok: true } } })
  await page.locator('.bru-act[data-bru-action="new"]').click()
  await expect(page.locator('#new-session-modal')).toBeVisible()
  await expect(page.locator('#ns-category')).toHaveValue('BUG')
  expect(await page.evaluate(() => window.__LAUNCHED__)).toBe(0)
})

test('a proposed session with a title starts on click, with no dialog', async ({ page }) => {
  await answer(page, 'Starting a session: [[action:new:BUG|r PR 81|https://github.com/o/r/pull/81|PROJ-12]]')
  await page.evaluate(() => { window.__STARTS__ = []; window.api.startSession = async (o) => { window.__STARTS__.push(o); return { ok: false, error: 'stubbed' } } })
  await page.locator('.bru-act[data-bru-action="new"]').click()
  await expect(page.locator('.bru-panel.v-A .bru-err').last()).toHaveText('Could not start r PR 81: stubbed.')
  await expect(page.locator('#new-session-modal')).toBeHidden()
  const starts = await page.evaluate(() => window.__STARTS__)
  expect(starts).toHaveLength(1)
  expect(starts[0]).toMatchObject({ category: 'BUG', name: 'r PR 81', prLink: 'https://github.com/o/r/pull/81', ticket: 'PROJ-12', startIn: '', branch: '' })
})

// A review the user asked for starts as his answer lands, once: a redraw shows the marker
// as a button and starts nothing.
test('a requested review starts once when the answer lands, not again on a redraw', async ({ page }) => {
  const setup = async () => {
    await page.waitForFunction(() => window.__SHOT_READY__ === true, { timeout: 15_000 })
    await page.evaluate(() => {
      window.__STARTS__ = []
      window.api.startSession = async (o) => { window.__STARTS__.push(o); return { ok: false, error: 'stubbed' } }
      const cats = window.newSessionCategories
      window.newSessionCategories = () => [...new Set([...cats(), 'REVIEW'])]
    })
  }
  await page.goto('/index.html')
  await setup()
  await page.evaluate(() => {
    try { localStorage.removeItem('csm.brutusLog') } catch {}
    window.__BRUTUS_SCRIPT__ = { reads: [], text: "I'm starting the review of #81. [[action:review:https://github.com/o/r/pull/81]]" }
    window.CSMBrutusUI.setHome('bubble')
  })
  await page.locator('.bru-panel.v-A textarea').fill('fais une review de o/r#81')
  await page.keyboard.press('Enter')
  await expect.poll(() => page.evaluate(() => window.__STARTS__.length)).toBe(1)
  expect(await page.evaluate(() => window.__STARTS__[0])).toMatchObject({ category: 'REVIEW', name: 'r PR 81', prLink: 'https://github.com/o/r/pull/81', ticket: '' })
  // Redrawn in another home: the marker is a button now, and nothing starts again.
  await page.evaluate(() => { window.CSMBrutusUI.setHome('side'); window.CSMBrutusUI.setHome('bubble') })
  await expect(page.locator('.bru-panel.v-A .bru-act[data-bru-action="review"]')).toHaveText('Review r PR 81')
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => window.__STARTS__.length)).toBe(1)
})

// A review the user did not name starts only when GitHub says it waits on them; otherwise
// it stays a button.
for (const awaits of [false, true]) {
  test(`an unnamed review ${awaits ? 'that waits on the user starts' : 'that does not wait on the user stays a button'}`, async ({ page }) => {
    await page.goto('/index.html')
    await page.waitForFunction(() => window.__SHOT_READY__ === true, { timeout: 15_000 })
    await page.evaluate((awaits) => {
      try { localStorage.removeItem('csm.brutusLog') } catch {}
      window.__STARTS__ = []
      window.api.startSession = async (o) => { window.__STARTS__.push(o); return { ok: false, error: 'stubbed' } }
      window.api.prAwaitsMe = async () => awaits
      const cats = window.newSessionCategories
      window.newSessionCategories = () => [...new Set([...cats(), 'REVIEW'])]
      window.__BRUTUS_SCRIPT__ = { reads: [], text: "I'm starting it. [[action:review:https://github.com/o/r/pull/6]]" }
      window.CSMBrutusUI.setHome('bubble')
    }, awaits)
    await page.locator('.bru-panel.v-A textarea').fill('trouve ma review et lance-la')
    await page.keyboard.press('Enter')
    await expect(page.locator('.bru-panel.v-A .bru-act[data-bru-action="review"]')).toHaveText('Review r PR 6')
    await page.waitForTimeout(500)
    expect(await page.evaluate(() => window.__STARTS__.length)).toBe(awaits ? 1 : 0)
  })
}

// The lists his buttons are checked against are read again after the app changes a
// session: one closed after launch can be archived from his next answer without a restart.
test('a session closed after launch is archivable from his next answer', async ({ page }) => {
  await page.goto('/index.html')
  await page.waitForFunction(() => window.__SHOT_READY__ === true, { timeout: 15_000 })
  await page.evaluate(() => {
    try { localStorage.removeItem('csm.brutusLog') } catch {}
    const all = window.api.getHistoricalAll, live = window.api.getSessions
    // legacy-export is stale at launch (the fixture lists it with the live ones); from now on
    // the backend reports it closed.
    const was = window.CSMBrutusSessions().find(s => s.name === 'legacy-export')
    window.api.getSessions = async () => (await live()).filter(s => s.name !== 'legacy-export')
    window.api.getHistoricalAll = async () => {
      const h = await all()
      return { ...h, closed: [{ ...was, state: 'closed', historyStatus: 'closed' }, ...h.closed] }
    }
    window.__BRUTUS_SCRIPT__ = { reads: [], text: '[[action:archive:legacy-export]]' }
    window.refreshSessions()   // what the app does once it has closed a session
    window.CSMBrutusUI.setHome('bubble')
  })
  await page.locator('.bru-panel.v-A textarea').fill('archive it')
  await page.keyboard.press('Enter')
  await expect(page.locator('.bru-act[data-bru-action="archive"]')).toBeEnabled()
  await page.locator('.bru-act[data-bru-action="archive"]').click()
  await expect(page.locator('#confirm-title')).toHaveText('Archive session')
  await page.locator('#confirm-cancel').click()
})

// A click re-reads the sessions; when that read fails it acts on nothing and says so.
test('a failed re-read on a click does nothing and says so', async ({ page }) => {
  await answer(page, '[[action:close:legacy-export]]')
  await page.evaluate(() => { window.api.getHistoricalAll = () => Promise.reject(new Error('scan failed')) })
  await page.locator('.bru-act[data-bru-action="close"]').click()
  await expect(page.locator('.bru-panel.v-A .bru-err').last()).toHaveText('Could not read the sessions, nothing was done.')
  await expect(page.locator('#confirm-modal')).toBeHidden()
})

// A message he proposes for a session is typed into its open terminal once the user confirms,
// as a paste then Enter; Cancel types nothing.
test('a proposed message is typed into the open terminal only after Send', async ({ page }) => {
  await answer(page, 'I propose: [[action:tell:legacy-export|merge it, then move the ticket to Done]]')
  await page.evaluate(() => {
    window.__TYPED__ = []
    window.liveTerminalKeyFor = () => 'term-legacy'
    window.api.ptyInput = (key, data) => { window.__TYPED__.push([key, data]) }
  })
  const btn = page.locator('.bru-act[data-bru-action="tell"]')
  await expect(btn).toHaveText('Send to legacy-export')
  await btn.click()
  await expect(page.locator('#confirm-title')).toHaveText('Send to session')
  await page.locator('#confirm-cancel').click()
  expect(await page.evaluate(() => window.__TYPED__.length)).toBe(0)

  await btn.click()
  await page.locator('#confirm-ok').click()
  await expect.poll(() => page.evaluate(() => window.__TYPED__.length)).toBe(2)
  const typed = await page.evaluate(() => window.__TYPED__)
  expect(typed.every(([k]) => k === 'term-legacy')).toBe(true)
  expect(typed[0][1]).toContain('merge it, then move the ticket to Done')
  await expect(page.locator('.bru-panel.v-A')).toContainText('Sent to legacy-export.')
})

test('a message for a session running in another terminal is disabled with the reason', async ({ page }) => {
  await page.goto('/index.html')
  await page.waitForFunction(() => window.__SHOT_READY__ === true, { timeout: 15_000 })
  await page.evaluate(() => {
    try { localStorage.removeItem('csm.brutusLog') } catch {}
    window.liveTerminalKeyFor = () => null
    window.isSessionLive = () => true
    window.__BRUTUS_SCRIPT__ = { reads: [], text: '[[action:tell:legacy-export|go]]' }
    window.CSMBrutusUI.setHome('bubble')
  })
  await page.locator('.bru-panel.v-A textarea').fill('tell it')
  await page.keyboard.press('Enter')
  await expect(page.locator('.bru-act[data-bru-action="tell"]')).toHaveAttribute('title', 'It runs in another terminal, which the app cannot type into')
})

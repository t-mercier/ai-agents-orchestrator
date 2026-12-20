// A usage window that has already reset is hidden, never shown frozen at its last figure.
// Usage-based plans stopped sending the 5h/7d figures, and the bar kept showing 12% after
// its window had reset.
const { test, expect } = require('@playwright/test')

test('a reset window is hidden, a live one is shown', async ({ page }) => {
  await page.goto('/index.html')
  await page.waitForFunction(() => window.__SHOT_READY__ === true, { timeout: 15_000 })
  await page.evaluate(async () => {
    const now = Date.now()
    window.api.getUsage = async () => ({ fiveHourPct: 12, fiveHourResetsAt: now - 60_000, sevenDayPct: 34, sevenDayResetsAt: now + 3_600_000, contextPct: 20 })
    await refreshUsage()
  })
  const labels = await page.locator('#usage-bars-group .usage-bar-label').allTextContents()
  expect(labels).not.toContain('5h')
  expect(labels).toContain('7d')
})

// The statusline cache no longer has the 5h/7d figures, so the bar now shows what the
// transcripts give: context size, this session's cost and today's.
test('spend figures show without the statusline cache, a large context turns red', async ({ page }) => {
  await page.goto('/index.html')
  await page.waitForFunction(() => window.__SHOT_READY__ === true, { timeout: 15_000 })
  await page.evaluate(async () => {
    window.api.getUsage = async () => null
    window.api.getSpend = async () => ({ contextTokens: 320_000, sessionUsd: 4.2, todayUsd: 18.75, unpriced: 0 })
    await refreshUsage()
  })
  await expect(page.locator('#usage-bar')).toBeVisible()
  const spend = page.locator('#usage-bars-group .usage-spend')
  await expect(spend).toHaveText(['320k tok', '$4.20', '$18.75 today'])
  await expect(spend.first()).toHaveClass(/waiting/)
  await expect(spend.first()).toHaveAttribute('title', /re-reads 320k tokens/)
})

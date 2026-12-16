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

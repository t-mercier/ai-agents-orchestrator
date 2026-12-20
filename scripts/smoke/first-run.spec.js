// With a banner up, scrolling moved the whole window, title bar included (a friend's first
// run, 2026-10-01). The banner now carries the plugin migration notice.
const { test, expect } = require('@playwright/test')

async function open(page) {
  await page.addInitScript(() => {
    let t
    Object.defineProperty(window, '__TAURI__', {
      configurable: true,
      get() { return t },
      set(v) {
        const orig = v.core.invoke
        v.core.invoke = (cmd, args) => {
          if (cmd === 'prepare_plugin') return Promise.resolve({ plugin_dir: '/p', removed: ['route'], archived: [], archive_dir: null, hooks_removed: [], config_seeded: false, dirs_created: [] })
          return orig(cmd, args)
        }
        t = v
      },
    })
  })
  await page.goto('/index.html')
  await page.waitForFunction(() => window.__SHOT_READY__ === true, { timeout: 15_000 })
}

test('with a banner up, the window does not scroll and the title bar stays on top', async ({ page }) => {
  await open(page)
  await expect(page.locator('#skills-banner')).toBeVisible()
  const r = await page.evaluate(() => {
    const se = document.scrollingElement
    se.scrollTop = 500; window.scrollTo(0, 500)
    return { extra: se.scrollHeight - window.innerHeight, top: document.querySelector('.titlebar').getBoundingClientRect().top,
             layoutBottom: document.querySelector('.layout').getBoundingClientRect().bottom, h: window.innerHeight }
  })
  expect(r.extra).toBeLessThanOrEqual(0)
  expect(r.top).toBe(0)
  expect(r.layoutBottom).toBeLessThanOrEqual(r.h)
})

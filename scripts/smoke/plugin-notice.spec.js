// The launch notice says what the plugin migration took out of ~/.claude, once, and stays
// silent on every launch that moved nothing.
const { test, expect } = require('@playwright/test')

async function open(page, report) {
  await page.addInitScript((report) => {
    let t
    Object.defineProperty(window, '__TAURI__', {
      configurable: true,
      get() { return t },
      set(v) {
        const orig = v.core.invoke
        v.core.invoke = (cmd, args) => {
          if (cmd === 'prepare_plugin') return report ? Promise.resolve(report) : Promise.reject('disk full')
          return orig(cmd, args)
        }
        t = v
      },
    })
  }, report)
  await page.goto('/index.html')
  await page.waitForFunction(() => window.__SHOT_READY__ === true, { timeout: 15_000 })
}

const EMPTY = { plugin_dir: '/p', removed: [], archived: [], archive_dir: null, hooks_removed: [], config_seeded: false, dirs_created: [] }

test('a migration that removed old copies names them and the /ao: commands', async ({ page }) => {
  await open(page, { ...EMPTY, removed: ['route', 'learn'] })
  await expect(page.locator('#skills-banner')).toContainText('/ao:')
  await expect(page.locator('#skills-banner')).toContainText('route')
  await expect.poll(() => page.evaluate(() => window.AO_PLUGIN_DIR)).toBe('/p')
})

test('a launch that moved nothing shows no notice', async ({ page }) => {
  await open(page, EMPTY)
  await page.waitForTimeout(300)
  await expect(page.locator('#skills-banner')).not.toContainText('/ao:')
})

test('a plugin that could not be written says so', async ({ page }) => {
  await open(page, null)
  await expect(page.locator('#skills-banner')).toContainText('could not write its commands')
})

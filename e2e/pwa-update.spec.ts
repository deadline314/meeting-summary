import { readFileSync, writeFileSync } from 'node:fs'
import { expect, test, type Page } from '@playwright/test'
import { login, shot } from './helpers'

// A new deploy changes the worker script on the server. Runs alone, after every other spec
// (project "pwa-update"), because the build on :5175 is shared.
const SW = 'dist/client/sw.js'
test.use({ baseURL: 'http://localhost:5175', serviceWorkers: 'allow' })

async function controlled(page: Page) {
  await page.goto('/')
  await page.evaluate(() => navigator.serviceWorker.ready)
  await page.reload()
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
}

test('pwa: update prompt waits for the user', async ({ page }, info) => {
  await login(page, `pwa-up-${info.project.name}`, '更新測試')
  await controlled(page)
  const before = await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())!.active!.scriptURL)
  const original = readFileSync(SW, 'utf8')
  try {
    writeFileSync(SW, `${original}
// next build ${Date.now()}
`)
    // The local server keeps the old ETag; without the cached copy the browser fetches the new bytes.
    await (await page.context().newCDPSession(page)).send('Network.clearBrowserCache')
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration())!.update())
    const prompt = page.getByRole('status').filter({ hasText: '有新版本' })
    await expect(prompt).toBeVisible({ timeout: 15_000 })
    // It never reloads on its own, so nothing being typed is lost.
    await page.waitForTimeout(1500)
    await expect(prompt).toBeVisible()
    await shot(page, info, 'MS-63', 'update')
    await Promise.all([page.waitForEvent('load'), prompt.getByRole('button', { name: '重新整理' }).click()])
    await expect(page.getByText('有新版本')).toHaveCount(0)
    // The new worker took over.
    await expect.poll(() => page.evaluate(async () => (await navigator.serviceWorker.getRegistration())!.waiting)).toBeNull()
    expect(await page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true)
    expect(before).toContain('/sw.js')
  } finally {
    writeFileSync(SW, original)
  }
})

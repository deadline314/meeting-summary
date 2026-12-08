import { expect, test, type Page } from '@playwright/test'
import { login, run, shot } from './helpers'

// Service workers only exist in production builds: these run against the build on :5175
// (scripts/e2e-preview.mjs), which has its own database.
const BASE = 'http://localhost:5175'
test.use({ baseURL: BASE, serviceWorkers: 'allow' })

async function controlled(page: Page) {
  await page.goto('/')
  await page.evaluate(() => navigator.serviceWorker.ready)
  // The first visit installs the worker; from the next load on it serves the page.
  await page.reload()
  await page.waitForFunction(() => !!navigator.serviceWorker.controller)
}

/** Rows in the per-user query cache (IndexedDB). */
const saved = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const req = indexedDB.open('ms-cache', 1)
        req.onupgradeneeded = () => req.result.createObjectStore('kv')
        req.onsuccess = () => {
          const get = req.result.transaction('kv').objectStore('kv').count()
          get.onsuccess = () => resolve(get.result)
        }
      }),
  )

test('pwa: installable, registered, keeps no API answers', async ({ page }, info) => {
  await login(page, `pwa-${info.project.name}`, '安裝測試')
  await controlled(page)

  const reg = await page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration()
    return { scope: r?.scope, script: r?.active?.scriptURL }
  })
  expect(reg.scope).toBe(`${BASE}/`)
  expect(reg.script).toBe(`${BASE}/sw.js`)

  const m = await (await page.request.get('/manifest.webmanifest')).json()
  expect(m.display).toBe('standalone')
  expect(m.icons.some((i: { sizes: string; purpose?: string }) => i.sizes === '512x512' && i.purpose === 'maskable')).toBe(true)
  expect(m.screenshots.map((s: { form_factor: string }) => s.form_factor).sort()).toEqual(['narrow', 'wide'])
  expect(m.shortcuts).toHaveLength(3)
  for (const src of [...m.icons, ...m.screenshots].map((i: { src: string }) => i.src)) expect((await page.request.get(src)).ok(), src).toBe(true)

  // Chrome's own install check (what DevTools → Application → Manifest reports).
  const cdp = await page.context().newCDPSession(page)
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors')
  expect(installabilityErrors).toEqual([])
  const { errors } = await cdp.send('Page.getAppManifest')
  expect(errors).toEqual([])

  // Browse a few pages, then: nothing from /api/ sits in any service-worker cache.
  for (const p of ['/notes', '/tasks', '/projects']) {
    await page.goto(p)
    await page.waitForLoadState('networkidle')
  }
  const cached = await page.evaluate(async () => {
    const urls: string[] = []
    for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) urls.push(r.url)
    return urls
  })
  expect(cached.length).toBeGreaterThan(5)
  expect(cached.filter((u) => u.includes('/api/'))).toEqual([])
})

test('pwa: offline fallback screen and offline page', async ({ page, context }, info) => {
  await login(page, `pwa-off-${info.project.name}`, '離線測試')
  await controlled(page)
  await expect.poll(() => saved(page), { timeout: 15_000 }).toBeGreaterThan(0)
  await context.setOffline(true)

  // An app page whose data was never loaded: the offline screen, not an error.
  await page.goto('/tasks')
  await expect(page.getByText('這個頁面還沒存到這台裝置')).toBeVisible()
  await expect(page.getByRole('button', { name: '等待連線' })).toBeDisabled()
  await expect(page.getByText('出了點問題')).toHaveCount(0)
  await shot(page, info, 'MS-63', 'offline')

  // Back online: it loads by itself.
  await context.setOffline(false)
  await expect(page.getByText('這個頁面還沒存到這台裝置')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '任務' })).toBeVisible()

  // A server page (download, sign-in) opened offline gets the offline page, not the browser's error.
  await context.setOffline(true)
  await page.goto('/files/not-cached')
  await expect(page.getByText('這個頁面需要網路')).toBeVisible()
  await context.setOffline(false)
})

test('pwa: install offer from the second visit, quiet after "later"', async ({ page }, info) => {
  await login(page, `pwa-in-${info.project.name}`, '安裝提示')
  await page.goto('/')
  const fakeInstall = () =>
    page.evaluate(() => {
      const e = Object.assign(new Event('beforeinstallprompt', { cancelable: true }), { prompt: async () => undefined, userChoice: Promise.resolve({ outcome: 'dismissed' }) })
      window.dispatchEvent(e)
    })
  // First visit: never offered.
  await fakeInstall()
  await page.waitForTimeout(400)
  await expect(page.getByText('安裝成 App')).toHaveCount(0)

  await page.evaluate(() => localStorage.setItem('ms.visits', '2'))
  await page.reload()
  await page.getByRole('heading').first().waitFor()
  await fakeInstall()
  const offer = page.getByRole('status').filter({ hasText: '安裝成 App' })
  await expect(offer).toBeVisible()
  await shot(page, info, 'MS-63', 'install')

  await offer.getByRole('button', { name: '稍後' }).click()
  await expect(offer).toHaveCount(0)
  await page.reload()
  await page.getByRole('heading').first().waitFor()
  await fakeInstall()
  await page.waitForTimeout(400)
  await expect(page.getByText('安裝成 App')).toHaveCount(0)
})

test('pwa: opens offline from the per-user cache, sign-out clears it', async ({ page, context }, info) => {
  await login(page, `pwa-out-${info.project.name}`, '登出測試')
  const title = `離線也能讀 ${run}-${info.project.name}`
  await page.request.post('/api/notes', { data: { title, startsAt: Date.now() } })
  await controlled(page)
  await page.goto('/notes')
  await expect(page.getByText(title)).toBeVisible()
  await expect.poll(() => saved(page), { timeout: 15_000 }).toBeGreaterThan(0)

  // No API answer is in the service worker, yet the app opens offline as this person, with their list.
  await context.setOffline(true)
  await page.goto('/notes')
  await expect(page.getByText(title)).toBeVisible()
  await expect(page.getByText('目前離線，內容會在連線後同步')).toBeVisible()
  await context.setOffline(false)

  await page.getByRole('button', { name: '帳號選單' }).click()
  await page.getByRole('menuitem', { name: '登出' }).click()
  await page.waitForURL(/\/login/)
  await expect.poll(() => saved(page)).toBe(0)
  // Offline after sign-out: nobody's data comes back.
  await context.setOffline(true)
  await page.goto('/notes')
  await expect(page.getByText(title)).toHaveCount(0)
  await expect(page.getByText('這個頁面還沒存到這台裝置')).toBeVisible()
  await context.setOffline(false)
})

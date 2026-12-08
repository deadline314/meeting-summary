import { readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, type Page } from '@playwright/test'
import { login, run, shot } from './helpers'

const KEYS: Record<string, string> = { 'desktop-light': 'A', 'desktop-dark': 'B', 'mobile-light': 'C', 'mobile-dark': 'D' }
const D = 86400_000

/** A project whose issues were finished over the past weeks, so the statistics have shape. */
async function seed(page: Page, key: string) {
  // Other workers write the same throwaway database: a request that meets their lock is retried.
  const call = async (method: 'get' | 'post' | 'patch', url: string, data?: unknown) => {
    for (let i = 0; ; i++) {
      const res = await page.request[method](url, data ? { data } : undefined)
      if (res.ok() || i === 5) return res.json()
      await new Promise((ok) => setTimeout(ok, 300))
    }
  }
  const r = {
    get: (url: string) => call('get', url),
    post: (url: string, o: { data: unknown }) => call('post', url, o.data),
    patch: (url: string, o: { data: unknown }) => call('patch', url, o.data),
  }
  await r.post('/api/projects', { data: { key, name: '動畫統計' } })
  const statuses = ['in_progress', 'in_review', 'done']
  for (let i = 0; i < 14; i++) {
    const issue = (await r.post(`/api/projects/${key}/issues`, { data: { title: `實驗 ${i + 1}` } })).issue
    for (const s of statuses.slice(0, i % 5 === 4 ? 1 : 3)) {
      const cur = (await r.get(`/api/issues/${issue.ref}`)).issue
      await r.patch(`/api/issues/${issue.ref}`, { data: { version: cur.version, status: s } })
    }
  }
  // Test-only: spread the history over the past weeks in the throwaway e2e database.
  const dir = `${process.env.E2E_STATE ?? '.wrangler/e2e'}/v3/d1/miniflare-D1DatabaseObject`
  const db = new DatabaseSync(`${dir}/${readdirSync(dir).find((f) => f.endsWith('.sqlite') && !f.startsWith('metadata'))!}`)
  db.exec('PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE')
  const pid = (db.prepare('select id from projects where key = ?').get(key) as { id: string }).id
  const rows = db.prepare('select id from issues where project_id = ? order by number').all(pid) as { id: string }[]
  const now = Date.now()
  rows.forEach((row, i) => {
    const base = now - (70 - i * 4.5) * D
    const step = (1 + (i % 4)) * D
    const acts = db.prepare('select id from activities where entity_id = ? order by created_at, rowid').all(row.id) as { id: string }[]
    acts.forEach((a, k) => db.prepare('update activities set created_at = ? where id = ?').run(base + k * step, a.id))
    const last = base + Math.max(0, acts.length - 1) * step
    db.prepare('update issues set created_at = ?, status_changed_at = ?, completed_at = case when completed_at is null then null else ? end where id = ?').run(base, last, last, row.id)
  })
  db.exec('COMMIT')
  db.close()
}

/** Every text a rolling number showed, recorded from the first frame. */
const recordNumbers = (page: Page) =>
  page.addInitScript(() => {
    const seen: string[] = []
    ;(window as unknown as { __rolls: string[] }).__rolls = seen
    // Height of the tallest weekly bar, every frame.
    const bars: number[] = []
    ;(window as unknown as { __bars: number[] }).__bars = bars
    const sample = () => {
      const els = Array.from(document.querySelectorAll('.chart-dim .origin-bottom'))
      if (els.length) bars.push(Math.max(...els.map((el) => new DOMMatrix(getComputedStyle(el).transform).d)))
      if (bars.length < 240) requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    new MutationObserver((list) => {
      for (const m of list) if ((m.target as Element).closest?.('[data-countup="lead"]')) seen.push((m.target as Element).textContent ?? '')
    }).observe(document, { subtree: true, childList: true, characterData: true })
  })
const tallest = (page: Page) => page.locator('.chart-dim .origin-bottom').evaluateAll((els) => Math.max(...els.map((el) => new DOMMatrix(getComputedStyle(el).transform).d)))

// One project per screen size and theme, shared by both tests (seeding writes the database directly).
test.describe.configure({ mode: 'serial' })
let key = ''

/** Opens the statistics; retried once if a parallel worker's direct database write made the local server drop the request. */
async function openStats(page: Page) {
  for (let i = 0; ; i++) {
    await page.goto(`/projects/${key}?view=stats`)
    try {
      await expect(page.locator('[data-countup="lead"]')).toBeVisible({ timeout: i ? 10_000 : 5000 })
      return
    } catch (e) {
      if (i === 2) throw e
    }
  }
}

const rolls = (page: Page) => page.evaluate(() => [...new Set((window as unknown as { __rolls: string[] }).__rolls)])

test('motion: statistics roll, grow and highlight', async ({ page }, info) => {
  test.setTimeout(120_000)
  // Project letter + this run's id as letters: unique even when the same database is reused.
  key = KEYS[info.project.name]! + [...run.slice(-5)].map((c) => String.fromCharCode(65 + (parseInt(c, 36) % 26))).join('')
  await login(page, `motion-${info.project.name}`, '動畫測試')
  await seed(page, key)
  await recordNumbers(page)
  await openStats(page)
  const lead = page.locator('[data-countup="lead"]')
  // The bars start empty and grow; the number rolls up through several values to its final one.
  await expect.poll(() => tallest(page), { timeout: 3000 }).toBeGreaterThan(0.99)
  const grew = await page.evaluate(() => (window as unknown as { __bars: number[] }).__bars)
  expect(Math.min(...grew)).toBeLessThan(0.5)
  expect(grew.filter((v) => v > 0.05 && v < 0.95).length).toBeGreaterThan(3) // several in-between frames
  await page.waitForTimeout(900)
  const seen = await rolls(page)
  expect(seen.length).toBeGreaterThan(3)
  expect(seen.at(-1)).toBe(await lead.textContent())
  expect(await lead.textContent()).toMatch(/天|小時/)

  await shot(page, info, 'MS-64', 'stats')

  // Hovering a week fades the others and explains the bar (tapping on phones shows the explanation).
  const weekly = page.locator('.chart-dim').last()
  await weekly.scrollIntoViewIfNeeded()
  const cols = weekly.locator('> *')
  const peak = cols.nth(await cols.evaluateAll((els) => els.findIndex((el) => el.querySelector('.origin-bottom') && new DOMMatrix(getComputedStyle(el.querySelector('.origin-bottom')!).transform).d > 0.99)))
  if (!info.project.name.startsWith('mobile')) {
    await peak.hover()
    await expect(page.getByRole('tooltip')).toContainText('那週')
    await expect.poll(() => cols.first().evaluate((el) => Number(getComputedStyle(el).opacity))).toBeLessThan(0.6)
    expect(await peak.evaluate((el) => Number(getComputedStyle(el).opacity))).toBe(1)
  }
  await shot(page, info, 'MS-64', 'weekly')
  await page.mouse.move(0, 0)

  // Smooth: the entrance keeps frames under the data viewer's 34 ms budget (90th percentile).
  await page.evaluate(() => {
    const w = window as unknown as { __frames: number[] }
    w.__frames = []
    let last = performance.now()
    const tick = (t: number) => {
      w.__frames.push(t - last)
      last = t
      if (w.__frames.length < 60) requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })
  const views = page.locator('[data-tour="pm-views"]')
  await views.getByRole('button', { name: '清單' }).click()
  await views.getByRole('button', { name: '統計' }).click()
  await page.waitForTimeout(1200)
  const frames = (await page.evaluate(() => (window as unknown as { __frames: number[] }).__frames)).slice(1).sort((a, b) => a - b)
  expect(frames[Math.floor(frames.length * 0.9)]!).toBeLessThanOrEqual(34)
})

test('motion: reduced motion shows the final state at once', async ({ page }, info) => {
  test.setTimeout(120_000)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await login(page, `motion-${info.project.name}`, '動畫測試')
  await recordNumbers(page)
  await openStats(page)
  const lead = page.locator('[data-countup="lead"]')
  const bars = page.locator('.chart-dim .origin-bottom')
  // Bars are already full length and the number never showed anything but its final value.
  const scales = await bars.evaluateAll((els) => els.map((el) => new DOMMatrix(getComputedStyle(el).transform).d))
  await page.waitForTimeout(800)
  expect(await bars.evaluateAll((els) => els.map((el) => new DOMMatrix(getComputedStyle(el).transform).d))).toEqual(scales)
  expect(Math.max(...scales)).toBe(1)
  expect(await rolls(page)).toEqual([await lead.textContent()])
  // Nothing keeps moving.
  expect(await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running').length)).toBe(0)
})

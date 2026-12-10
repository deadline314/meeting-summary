import { expect, test, type Page } from '@playwright/test'
import { isMobile, login, shot } from './helpers'

const TAGS: Record<string, string> = { 'desktop-light': 'DL', 'desktop-dark': 'DK', 'mobile-light': 'ML', 'mobile-dark': 'MK' }
const DESC = '描述（支援 Markdown，- [ ] 可勾選）'

/** Decodes an image in the page and returns its size and RGBA pixels (as a hash, to keep it small). */
async function pixels(page: Page, url: string) {
  return page.evaluate(async (u) => {
    const bmp = await createImageBitmap(await (await fetch(u)).blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' })
    const c = new OffscreenCanvas(bmp.width, bmp.height)
    const g = c.getContext('2d')!
    g.drawImage(bmp, 0, 0)
    const data = g.getImageData(0, 0, bmp.width, bmp.height).data
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
    return { w: bmp.width, h: bmp.height, hash: [...hash].join(',') }
  }, url)
}

/** Fires a paste carrying `bytes` as a PNG file on the focused element. */
async function pastePng(page: Page, selector: string, bytes: number[], name: string) {
  await page.evaluate(
    ({ selector, bytes, name }) => {
      const dt = new DataTransfer()
      dt.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/png' }))
      const el = document.querySelector<HTMLElement>(selector)!
      el.focus()
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    },
    { selector, bytes, name },
  )
}

const skipAnnotation = async (page: Page) => page.getByRole('button', { name: '略過，直接上傳' }).click()

test('images go into descriptions and comments by button, drag or paste; PNGs shrink losslessly', async ({ page }, info) => {
  await login(page, `img-${info.project.name}`, `圖片 ${info.project.name}`)
  const key = `IG${TAGS[info.project.name]}`
  await page.request.post('/api/projects', { data: { key, name: `圖片 ${info.project.name}` } })
  const issue = (await (await page.request.post(`/api/projects/${key}/issues`, { data: { title: '登入頁跑版' } })).json()).issue

  // A real screenshot as the test image: opaque UI pixels, like what people paste.
  await page.goto(`/projects/${key}`)
  await expect(page.getByText('登入頁跑版').first()).toBeVisible()
  const png = await page.screenshot()

  // 1) Button: issue description editor.
  await page.goto(`/projects/${key}/${issue.ref}`)
  await page.getByRole('button', { name: '新增描述…' }).click()
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: '插入圖片（也可拖曳或貼上）' }).first().click()
  await (await chooser).setFiles({ name: 'screen.png', mimeType: 'image/png', buffer: png })
  // The placeholder shows at once, and typing still works while the image is compressed.
  const desc = page.getByPlaceholder(DESC)
  await expect(desc).toHaveValue(/上傳圖片中…/)
  await skipAnnotation(page)
  await expect(desc).toHaveValue(/!\[screen\]\(\/files\/[\w-]+\)/, { timeout: 30_000 })
  await desc.press('End')
  await desc.pressSequentially('\n按下登入後畫面跑版')
  await page.getByRole('button', { name: '儲存', exact: true }).click()
  const shown = page.locator('.prose-md img[alt="screen"]')
  await expect(shown).toBeVisible()
  await expect(shown).toHaveAttribute('loading', 'lazy')

  // Lossless: same size, same pixels; stored as WebP and smaller than the PNG.
  const src = (await shown.getAttribute('src'))!
  const stored = await page.request.get(src)
  expect(stored.headers()['content-type']).toBe('image/webp')
  expect(stored.headers()['cache-control']).toContain('immutable')
  const storedBytes = (await stored.body()).length
  expect(storedBytes).toBeLessThan(png.length)
  const original = await page.evaluate((b) => URL.createObjectURL(new Blob([new Uint8Array(b)], { type: 'image/png' })), [...png])
  expect(await pixels(page, src)).toEqual(await pixels(page, original))
  console.log(`MS-70 ${info.project.name}: PNG ${png.length} B → WebP ${storedBytes} B (${Math.round((1 - storedBytes / png.length) * 100)}% smaller)`)

  // Second visit: the image comes from the browser cache, no transfer.
  await page.reload()
  await expect(shown).toBeVisible()
  const transfer = await page.evaluate((s) => performance.getEntriesByType('resource').find((r) => r.name.endsWith(s)) as PerformanceResourceTiming | undefined, src)
  expect(transfer?.transferSize ?? 0).toBe(0)

  // 2) Paste: a comment.
  await pastePng(page, 'textarea[placeholder^="留言…"]', [...png], 'pasted.png')
  await skipAnnotation(page)
  const comment = page.locator('textarea[placeholder^="留言…"]')
  await expect(comment).toHaveValue(/!\[pasted\]\(\/files\/[\w-]+\)/, { timeout: 30_000 })
  await comment.press('End')
  await comment.pressSequentially('\n貼上的截圖')
  await page.getByRole('button', { name: '送出' }).click()
  await expect(page.locator('.prose-md img[alt="pasted"]')).toBeVisible()

  // 3) Drag: the create-issue dialog (the issue has no id yet, images belong to the project).
  await page.goto(`/projects/${key}`)
  await expect(page.getByText('登入頁跑版').first()).toBeVisible()
  if (isMobile(info)) await page.locator('[data-tour="pm-new"]').click()
  else await page.keyboard.press('c')
  await page.getByPlaceholder('議題標題').fill('拖進來的圖')
  const dt = await page.evaluateHandle((bytes) => {
    const d = new DataTransfer()
    d.items.add(new File([new Uint8Array(bytes)], 'dragged.png', { type: 'image/png' }))
    return d
  }, [...png])
  const area = page.getByRole('dialog').getByPlaceholder(DESC)
  await area.dispatchEvent('dragover', { dataTransfer: dt })
  await expect(page.getByText('放開以插入圖片')).toBeVisible()
  await area.dispatchEvent('drop', { dataTransfer: dt })
  await skipAnnotation(page)
  await expect(area).toHaveValue(/!\[dragged\]\(\/files\/[\w-]+\)/, { timeout: 30_000 })
  await shot(page, info, 'MS-70', 'create')
  await page.getByRole('button', { name: '建立', exact: true }).click()
  await page.goto(`/projects/${key}/${key}-2`)
  await expect(page.locator('.prose-md img[alt="dragged"]')).toBeVisible()

  // The issue with both images, for the ticket.
  await page.goto(`/projects/${key}/${issue.ref}`)
  await expect(page.locator('.prose-md img[alt="pasted"]')).toBeVisible()
  await shot(page, info, 'MS-70', 'issue')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true)
})

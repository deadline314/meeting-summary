import { expect, test } from '@playwright/test'
import { isMobile, login, newUserPage, shot } from './helpers'

const NAMES: Record<string, [string, string]> = {
  'desktop-light': ['江明哲', '沈佳宜'],
  'desktop-dark': ['柯景騰', '胡家瑋'],
  'mobile-light': ['宋以朗', '邱妙津'],
  'mobile-dark': ['魏如萱', '田馥甄'],
}

test('a reader sees a steady page on a note where text was deleted', async ({ page, browser }, info) => {
  test.setTimeout(120_000)
  const [ownerName, guestName] = NAMES[info.project.name]!
  await login(page, `fl-o-${info.project.name}`, ownerName)
  const guest = await newUserPage(browser, info, `fl-g-${info.project.name}`, guestName)
  const note = (await (await page.request.post('/api/notes', { data: { title: `閱讀不閃爍 ${info.project.name}`, startsAt: Date.now() } })).json()).note as { id: string }
  // Someone edits: types a sentence, then deletes part of it.
  await page.goto(`/notes/${note.id}${isMobile(info) ? '?mode=edit' : ''}`)
  await page.locator('.cm-content').click()
  await page.keyboard.press('Control+Home')
  await page.keyboard.type('討論重點：先架好環境XXXX')
  for (let i = 0; i < 4; i++) await page.keyboard.press('Backspace')
  await page.keyboard.press('Enter')

  let sockets = 0
  guest.page.on('websocket', (ws) => ws.url().includes('/ws/doc') && sockets++)
  await guest.page.goto(`/notes/${note.id}`)
  await expect(guest.page.getByText('唯讀：你不在出席名單中')).toBeVisible()
  const text = guest.page.locator('.prose-md')
  await expect(text).toContainText('討論重點：先架好環境')
  // Watch the rendered text: from here on it must never blank out or be rebuilt.
  const blanks = await text.evaluate(async (el) => {
    let n = 0
    const obs = new MutationObserver((ms) => (n += ms.filter((m) => m.removedNodes.length).length))
    obs.observe(el, { childList: true, subtree: true })
    await new Promise((r) => setTimeout(r, 6000))
    obs.disconnect()
    return n
  })
  expect({ blanks, sockets }).toEqual({ blanks: 0, sockets: 1 })
  // Still live: what the owner writes next shows up.
  await page.keyboard.type('接著寫的一句話。')
  await expect(text).toContainText('接著寫的一句話。', { timeout: 5000 })
  await shot(guest.page, info, 'MS-72', 'reader')
  await guest.ctx.close()
})

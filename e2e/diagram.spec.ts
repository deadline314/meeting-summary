import { expect, test } from '@playwright/test'
import { becomeTeacher, isMobile, shot } from './helpers'

const FLOW = ['```mermaid', 'flowchart LR', '  A[下載資料] --> B{格式正確?}', '  B -- 是 --> C[訓練模型]', '  B -- 否 --> D[修正欄位]', '  D --> B', '  C --> E[(上傳結果)]', '```'].join('\n')

const SEQ = [
  '```mermaid',
  'sequenceDiagram',
  '  participant 學生',
  '  participant 平台',
  '  participant 評測機',
  '  participant 排行榜',
  '  學生->>平台: 上傳 solution.py',
  '  平台->>評測機: 排入評測佇列',
  '  Note over 評測機: 在沙盒執行測試',
  '  評測機-->>平台: 回傳分數與紀錄',
  '  平台->>排行榜: 更新最佳成績',
  '  平台-->>學生: 顯示通過與分數',
  '```',
].join('\n')

const BROKEN = ['```mermaid', 'flowchart LR', '  A --> (((', '```'].join('\n')

const DESCRIPTION = `## 流程\n\n${FLOW}\n\n## 評測順序\n\n${SEQ}\n\n## 寫錯的圖\n\n${BROKEN}\n`

const noPageScroll = () => document.documentElement.scrollWidth <= document.documentElement.clientWidth

test('task description draws Mermaid diagrams', async ({ page }, info) => {
  const tag = info.project.name
  await becomeTeacher(page, `mermaid-${tag}`, `繪圖老師 ${tag}`)

  // Pages without a diagram never download Mermaid.
  await page.goto('/tasks')
  await expect(page.getByRole('button', { name: '新增任務' }).first()).toBeVisible()
  expect(await page.evaluate(() => performance.getEntriesByType('resource').some((r) => /mermaid/i.test(r.name)))).toBe(false)

  const { task } = await (await page.request.post('/api/tasks', { data: { title: `資料流程圖 ${tag}`, description: DESCRIPTION } })).json()
  await page.goto(`/tasks/${task.id}?tab=overview`)

  const figures = page.locator('.prose-md .mermaid-figure')
  await expect(figures).toHaveCount(2, { timeout: 30_000 })
  await expect(figures.nth(0).locator('svg')).toBeVisible()
  await expect(figures.nth(0)).toContainText('格式正確?')
  await expect(figures.nth(1).locator('svg')).toBeVisible()
  await expect(figures.nth(1)).toContainText('排入評測佇列')
  // A syntax error shows a friendly message with the source; the rest of the page still works.
  const error = page.locator('.mermaid-error')
  await expect(error).toBeVisible()
  await expect(error).toContainText('圖表語法有誤')
  await expect(error.locator('pre')).toContainText('A --> (((')
  await expect(page.getByRole('heading', { name: '寫錯的圖' })).toBeVisible()

  // Wide diagrams scroll inside their box; the page itself never scrolls sideways.
  expect(await page.evaluate(noPageScroll)).toBe(true)
  if (isMobile(info)) expect(await figures.nth(1).evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)

  await figures.nth(1).scrollIntoViewIfNeeded()
  await page.evaluate(() => window.scrollTo(0, 0))
  await shot(page, info, 'MS-65', 'diagram')

  // Switching the theme redraws with the other palette.
  const before = await figures.nth(0).locator('svg').getAttribute('id')
  const fillBefore = await figures.nth(0).locator('.node rect, .node polygon').first().evaluate((el) => getComputedStyle(el).fill)
  await page.evaluate(() => (document.documentElement.dataset.mode = document.documentElement.dataset.mode === 'dark' ? 'light' : 'dark'))
  await expect(figures.nth(0).locator('svg')).not.toHaveAttribute('id', before!)
  const fillAfter = await figures.nth(0).locator('.node rect, .node polygon').first().evaluate((el) => getComputedStyle(el).fill)
  expect(fillAfter).not.toBe(fillBefore)

  // The editor preview draws too, and embedded HTML / scripts never run.
  await page.goto(`/tasks/${task.id}?tab=settings`)
  await page.getByLabel('說明（Markdown）').fill(['```mermaid', 'flowchart TD', '  X["<img src=x onerror=window.__pwned=1>"] --> Y["<script>window.__pwned=1</script>"]', '```'].join('\n'))
  const preview = page.locator('.prose-md .mermaid-figure svg')
  await expect(preview).toBeVisible({ timeout: 30_000 })
  expect(await page.locator('.prose-md [onerror], .prose-md .mermaid-figure script').count()).toBe(0)
  expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined()
  expect(await page.evaluate(noPageScroll)).toBe(true)

  // A ``` block without the language still draws when it starts like a diagram; other code stays code.
  await page.getByLabel('說明（Markdown）').fill(
    ['```', 'flowchart TD', '    A[Christmas] -->|Get money| B(Go shopping)', '    B --> C{Let me think}', '    C -->|One| D[Laptop]', '    C -->|Two| E[iPhone]', '```', '', '```', 'print("flowchart")', '```'].join('\n'),
  )
  await expect(page.locator('.prose-md .mermaid-figure')).toContainText('Let me think', { timeout: 30_000 })
  await expect(page.locator('.prose-md pre code').filter({ hasText: 'print("flowchart")' })).toBeVisible()
  await page.locator('.prose-md .mermaid-figure').first().scrollIntoViewIfNeeded()
  await shot(page, info, 'MS-65', 'untagged')
})

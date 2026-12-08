import { expect, test, type APIRequestContext } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { newUserPage, shot } from './helpers'

// MS-62: an issue links tasks and shows its owner's submission progress.

const CAST: Record<string, [string, string]> = {
  'desktop-light': ['邱品妍', '溫柏翰'],
  'desktop-dark': ['葉芷晴', '江宥辰'],
  'mobile-light': ['方語彤', '石睿恩'],
  'mobile-dark': ['廖書瑤', '潘冠廷'],
}

const letters = () => Array.from({ length: 4 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')

async function upload(req: APIRequestContext, path: string, fixture: string) {
  const r = await (path.includes('/submissions') ? req.post : req.put).call(req, path, {
    headers: { 'x-file-name': fixture, 'content-type': 'text/x-python' },
    data: readFileSync(`e2e/fixtures/${fixture}`),
  })
  expect(r.ok(), await r.text()).toBe(true)
  return (await r.json()) as { file: { id: string } }
}

/** Waits until every submission in the list has a final result. */
async function graded(req: APIRequestContext, path: string, n: number) {
  await expect
    .poll(async () => ((await (await req.get(path)).json()).items as { status: string }[]).filter((s) => s.status !== 'queued' && s.status !== 'running').length, { timeout: 150_000, intervals: [1000] })
    .toBe(n)
}

test('issues link tasks and show the owner progress (MS-62)', async ({ page, browser }, info) => {
  test.setTimeout(360_000)
  const tag = info.project.name
  const [aName, bName] = CAST[tag] ?? ['A', 'B']
  const title = `模型作業 ${tag}`

  // A published task (set up through the API: task authoring has its own spec).
  // The deployment's teacher list includes this account.
  await page.request.post('/auth/dev', { data: { email: 'teacher@example.com', name: '系統老師' } })
  const { task } = await (await page.request.post('/api/tasks', { data: { title, dailyLimit: 20 } })).json()
  const g = await upload(page.request, `/api/files?parentType=task&parentId=${task.id}`, 'grade-verbose.py')
  await page.request.patch(`/api/tasks/${task.id}`, { data: { version: task.version, graderFileId: g.file.id } })
  await upload(page.request, `/api/tasks/${task.id}/submissions?trial=1`, 'good.py')
  await graded(page.request, `/api/tasks/${task.id}/submissions?trial=1`, 1)
  const v = (await (await page.request.get(`/api/tasks/${task.id}`)).json()).task.version
  expect((await page.request.patch(`/api/tasks/${task.id}`, { data: { version: v, status: 'published' } })).ok()).toBe(true)

  // Student A submits a wrong answer, then a right one.
  const a = await newUserPage(browser, info, `it-a-${tag}`, aName)
  const b = await newUserPage(browser, info, `it-b-${tag}`, bName)
  await upload(a.page.request, `/api/tasks/${task.id}/submissions`, 'bad.py')
  await graded(a.page.request, `/api/tasks/${task.id}/submissions`, 1)
  await upload(a.page.request, `/api/tasks/${task.id}/submissions`, 'good.py')
  await graded(a.page.request, `/api/tasks/${task.id}/submissions`, 2)

  // A's project (B is a member) with an issue assigned to A.
  const key = `I${letters()}`
  await a.page.request.post('/api/projects', { data: { key, name: `作業追蹤 ${tag}` } })
  await a.page.request.post(`/api/projects/${key}/members`, { data: { userId: b.user.id } })
  const { issue } = await (await a.page.request.post(`/api/projects/${key}/issues`, { data: { title: '把模型分數做到滿分', assigneeIds: [a.user.id] } })).json()
  const issueUrl = `/projects/${key}/${issue.ref}`

  // Link it from the issue's own "relation / task" entry.
  await a.page.goto(issueUrl)
  await a.page.getByRole('button', { name: '關聯／任務' }).click()
  await a.page.getByLabel('建立關聯').selectOption({ label: '連結任務' })
  await a.page.getByLabel('搜尋任務名稱').fill(tag)
  await a.page.getByRole('button', { name: title }).click()
  await expect(a.page.getByText(`已連結「${title}」`)).toBeVisible()

  // The card: best score, latest result, rank, attempts, trend.
  const card = a.page.getByTestId('task-card')
  await expect(card.getByRole('link', { name: title })).toBeVisible()
  await expect(card.getByText('#1 / 1')).toBeVisible()
  await expect(card.locator('svg[role=img]')).toBeVisible()
  await expect(card.getByText('分數變化（最近 2 次）')).toBeVisible()
  // The log, on demand.
  await card.getByRole('button', { name: '評測細節與 log' }).click()
  await expect(card.getByTestId('task-log')).toContainText('score = 1.0')
  await expect(a.page.getByText(`已連結「${title}」`)).toBeHidden({ timeout: 15_000 })
  await card.getByRole('link', { name: '任務頁' }).scrollIntoViewIfNeeded()
  await shot(a.page, info, 'MS-62', 'card')

  // B (a member, not the owner) only sees the public rank and score.
  await b.page.goto(issueUrl)
  const other = b.page.getByTestId('task-card')
  await expect(other.getByText(`提交細節只有 ${aName} 本人和管理員看得到`)).toBeVisible()
  await expect(other.getByText('#1 / 1')).toBeVisible()
  await expect(other.getByRole('button', { name: '評測細節與 log' })).toHaveCount(0)
  await other.scrollIntoViewIfNeeded()
  await shot(b.page, info, 'MS-62', 'restricted')

  // The task page lists the issue.
  await a.page.goto(`/tasks/${task.id}`)
  await expect(a.page.getByRole('link', { name: new RegExp(issue.ref) })).toBeVisible()

  // Unlink: the card goes and the timeline records it.
  await a.page.goto(issueUrl)
  await a.page.getByTestId('task-card').getByRole('button', { name: '取消連結這個任務' }).click()
  await expect(a.page.getByTestId('task-card')).toHaveCount(0)
  await expect(a.page.getByText(`取消連結任務「${title}」`)).toBeVisible()

  await a.ctx.close()
  await b.ctx.close()
})

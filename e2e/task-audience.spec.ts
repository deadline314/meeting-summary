import { expect, test, type APIRequestContext } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { becomeTeacher, isMobile, newUserPage, shot } from './helpers'

// MS-68: tasks assigned to some people only; the list splits active and past-due tasks.

const CAST: Record<string, [string, string, string]> = {
  'desktop-light': ['孫語柔', '馬浩然', '施老師'],
  'desktop-dark': ['白若曦', '夏子軒', '韓教授'],
  'mobile-light': ['杜雨晴', '魏承佑', '戴老師'],
  'mobile-dark': ['余詩涵', '田家豪', '姚教授'],
}

async function upload(req: APIRequestContext, path: string, fixture: string) {
  const r = await (path.includes('/submissions') ? req.post : req.put).call(req, path, {
    headers: { 'x-file-name': fixture, 'content-type': 'text/x-python' },
    data: readFileSync(`e2e/fixtures/${fixture}`),
  })
  expect(r.ok(), await r.text()).toBe(true)
  return (await r.json()) as { file: { id: string } }
}

/** A published task through the API (authoring has its own spec). */
async function published(req: APIRequestContext, data: Record<string, unknown>) {
  const { task } = await (await req.post('/api/tasks', { data })).json()
  const g = await upload(req, `/api/files?parentType=task&parentId=${task.id}`, 'grade.py')
  await req.patch(`/api/tasks/${task.id}`, { data: { version: task.version, graderFileId: g.file.id } })
  await upload(req, `/api/tasks/${task.id}/submissions?trial=1`, 'good.py')
  await expect
    .poll(async () => (await (await req.get(`/api/tasks/${task.id}`)).json()).task.trialPassedAt, { timeout: 150_000, intervals: [1000] })
    .toBeTruthy()
  const v = (await (await req.get(`/api/tasks/${task.id}`)).json()).task.version
  expect((await req.patch(`/api/tasks/${task.id}`, { data: { version: v, status: 'published' } })).ok()).toBe(true)
  return task.id as string
}

test('assigned tasks reach only the picked students; active and past-due tasks are split (MS-68)', async ({ page, browser }, info) => {
  test.setTimeout(360_000)
  const tag = info.project.name
  const mobile = isMobile(info)
  const [aName, bName, tName] = CAST[tag] ?? ['A', 'B', 'T']
  const a = await newUserPage(browser, info, `au-a-${tag}`, aName)
  const b = await newUserPage(browser, info, `au-b-${tag}`, bName)
  await becomeTeacher(page, `au-t-${tag}`, tName)

  const title = `指定作業 ${tag}`
  const id = await published(page.request, { title, dueAt: Date.now() + 3 * 86400_000 })
  const endedTitle = `上週作業 ${tag}`
  await published(page.request, { title: endedTitle, dueAt: Date.now() + 2500 })

  // A project of the teacher's, so whole projects can be picked too.
  const key = `A${Array.from({ length: 4 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')}`
  expect((await page.request.post('/api/projects', { data: { key, name: `專題小組 ${tag}` } })).ok()).toBe(true)
  await page.request.post(`/api/projects/${key}/members`, { data: { userId: a.user.id } })

  // The teacher assigns the task to A in its settings.
  await page.goto(`/tasks/${id}?tab=settings`)
  // The settings' own "說明" section (the page has an overview tab of the same name).
  await page.getByRole('tab', { name: '說明' }).last().click()
  const field = page.getByTestId('audience-field')
  await field.getByRole('button', { name: '指定的人' }).click()
  await expect(field.getByText('至少選一位成員或一個專案才能儲存')).toBeVisible()
  await expect(page.getByRole('button', { name: '儲存' })).toBeDisabled()
  await field.getByRole('button', { name: '新增' }).click()
  await page.getByPlaceholder('搜尋').fill(aName)
  await page.getByRole('button', { name: aName }).click()
  await page.keyboard.press('Escape')
  await expect(field.getByLabel('加入專案…')).toContainText(`專題小組 ${tag}`)
  await page.getByRole('button', { name: '儲存' }).click()
  await expect(page.getByText('已儲存').first()).toBeVisible()
  await field.scrollIntoViewIfNeeded()
  await shot(page, info, 'MS-68', 'settings')

  // The task page says who it is for; hovering lists them.
  const badge = page.getByTestId('audience-badge')
  await expect(badge).toHaveText('指定 1 人')
  if (!mobile) {
    await badge.hover()
    await expect(page.getByRole('tooltip').getByText(aName)).toBeVisible()
    await shot(page, info, 'MS-68', 'badge')
  }

  // A sees it in the active section, and is told it is assigned to them.
  await a.page.goto('/tasks')
  const activeA = a.page.getByTestId('tasks-active')
  await expect(activeA.getByText(title)).toBeVisible()
  await expect(activeA.getByRole('link', { name: new RegExp(title) }).getByTestId('card-assigned')).toHaveText('指定給你')
  await shot(a.page, info, 'MS-68', 'student-a')
  await a.page.goto(`/tasks/${id}`)
  await expect(a.page.getByTestId('audience-badge')).toHaveText('指定給你')

  // B does not see it anywhere, not even by its address.
  await b.page.goto('/tasks')
  await expect(b.page.getByTestId('tasks-active')).toBeVisible()
  await expect(b.page.getByText(title)).toHaveCount(0)
  await b.page.goto(`/tasks/${id}`)
  await expect(b.page.getByText('找不到這個項目').first()).toBeVisible()
  await expect(b.page.getByText(title)).toHaveCount(0)

  // Past-due tasks sit in their own section, collapsed until opened.
  await expect.poll(async () => (await (await b.page.request.get('/api/tasks?phase=ended&limit=100')).json()).items.some((x: { title: string }) => x.title === endedTitle), { timeout: 20_000 }).toBe(true)
  await b.page.goto('/tasks')
  const ended = b.page.getByTestId('tasks-ended')
  const toggle = ended.getByRole('button', { name: /已到期/ })
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(ended.getByText(endedTitle)).toHaveCount(0)
  await toggle.click()
  await expect(ended.getByText(endedTitle)).toBeVisible()
  await expect(b.page.getByTestId('tasks-active').getByText(endedTitle)).toHaveCount(0)
  await ended.getByText(endedTitle).scrollIntoViewIfNeeded()
  await shot(b.page, info, 'MS-68', 'list-split')
  // No sideways scrolling on a phone.
  expect(await b.page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)

  for (const p of [a, b]) await p.ctx.close()
})

test('a task for a project shows the project in its settings and reaches only its members (MS-71)', async ({ page, browser }, info) => {
  test.setTimeout(360_000)
  const tag = info.project.name
  const [aName, bName, tName] = CAST[tag] ?? ['A', 'B', 'T']
  const a = await newUserPage(browser, info, `pj-a-${tag}`, aName)
  const b = await newUserPage(browser, info, `pj-b-${tag}`, bName)
  await becomeTeacher(page, `pj-t-${tag}`, tName)
  const key = `P${Array.from({ length: 4 }, () => String.fromCharCode(65 + Math.floor(Math.random() * 26))).join('')}`
  const project = (await (await page.request.post('/api/projects', { data: { key, name: `住房預測 ${tag}` } })).json()).project
  await page.request.post(`/api/projects/${key}/members`, { data: { userId: a.user.id } })
  const title = `專案作業 ${tag}`
  const id = await published(page.request, { title, dueAt: Date.now() + 3 * 86400_000, audience: { mode: 'assigned', projectIds: [project.id] } })

  // The teacher sees who it is for: the project, not a hidden setting.
  await page.goto(`/tasks/${id}?tab=settings`)
  await page.getByRole('tab', { name: '說明' }).last().click()
  const field = page.getByTestId('audience-field')
  await expect(field.getByRole('button', { name: '指定的人' })).toHaveAttribute('aria-pressed', 'true')
  await expect(field.getByText(`住房預測 ${tag}`)).toBeVisible()
  await field.scrollIntoViewIfNeeded()
  await shot(page, info, 'MS-71', 'settings')

  // A (in the project) has it; B (not in it) does not, in the list or by link.
  await a.page.goto('/tasks')
  await expect(a.page.getByText(title)).toBeVisible()
  await b.page.goto('/tasks')
  await expect(b.page.getByRole('heading').first()).toBeVisible()
  await expect(b.page.getByText(title)).toHaveCount(0)
  expect((await b.page.request.get(`/api/tasks/${id}`)).status()).toBe(404)
})

import { readFileSync } from 'node:fs'
import { expect, test, type APIRequestContext } from '@playwright/test'
import { becomeTeacher, isMobile, newUserPage, shot } from './helpers'

const CAST: Record<string, [string, string]> = {
  'desktop-light': ['柯老師', '葉小安'],
  'desktop-dark': ['孫教授', '馬可欣'],
  'mobile-light': ['龔老師', '戴子晴'],
  'mobile-dark': ['薛教授', '程宇軒'],
}

const SAMPLE = 'import pandas as pd\n\n\ndef predict(df: pd.DataFrame) -> list[int]:\n    """Return one label per row."""\n    return [0] * len(df)\n'
const TRAIN = 'id,age,income,label\n1,23,32000,0\n2,41,58000,1\n3,35,47000,1\n4,29,39000,0\n'
const file = (name: string, body: string, mimeType = 'text/plain') => ({ name, mimeType, buffer: Buffer.from(body) })

/** A published task (grader + passing trial), set up through the API so the test is about attachments. */
async function publishedTask(req: APIRequestContext, title: string) {
  let task = (await (await req.post('/api/tasks', { data: { title, description: '## 題目\n用 `sample.py` 當起點，預測每一列的 `label`。' } })).json()).task
  const upload = async (name: string, body: string) =>
    (await (await req.put(`/api/files?parentType=task&parentId=${task.id}`, { headers: { 'x-file-name': name, 'content-type': 'text/plain' }, data: body })).json()).file
  const grader = await upload('grade.py', readFileSync('e2e/fixtures/grade.py', 'utf8'))
  task = (await (await req.patch(`/api/tasks/${task.id}`, { data: { version: task.version, graderFileId: grader.id, accept: '.py' } })).json()).task
  await req.post(`/api/tasks/${task.id}/submissions?trial=1`, { headers: { 'x-file-name': 'good.py', 'content-type': 'text/plain' }, data: readFileSync('e2e/fixtures/good.py', 'utf8') })
  await expect
    .poll(async () => (await (await req.get(`/api/tasks/${task.id}`)).json()).task.trialPassedAt, { timeout: 120_000, intervals: [1000] })
    .toBeTruthy()
  task = (await (await req.get(`/api/tasks/${task.id}`)).json()).task
  expect((await req.patch(`/api/tasks/${task.id}`, { data: { version: task.version, status: 'published' } })).ok()).toBe(true)
  return { id: task.id as string, graderId: grader.id as string }
}

test('task attachments: managers upload and order, students preview and download', async ({ page, browser }, info) => {
  test.setTimeout(240_000)
  const tag = info.project.name
  const mobile = isMobile(info)
  const [teacherName, studentName] = CAST[tag] ?? ['T', 'S']
  await becomeTeacher(page, `tf-t-${tag}`, teacherName)
  const title = `期中專題：收入預測 ${tag}`
  const task = await publishedTask(page.request, title)

  // Empty: the overview tells the manager what the section is for and takes a drop right there.
  await page.goto(`/tasks/${task.id}`)
  await expect(page.getByText('上傳範例程式、資料或說明文件').first()).toBeVisible()
  await expect(page.getByText('拖放檔案到這裡，或')).toBeVisible()

  // Settings › Attachments: upload three files. Refused uploads (executables, size) are covered in
  // tests/task-files.test.ts: on the dev server a refused upload breaks the proxy connection.
  await page.goto(`/tasks/${task.id}?tab=settings`)
  await page.getByRole('tab', { name: '附件' }).click()
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: '選擇檔案' }).click()
  await (await chooser).setFiles([file('sample.py', SAMPLE), file('train.csv', TRAIN, 'text/csv'), file('README.md', '# 期中專題\n\n1. 讀 `train.csv`\n2. 改 `sample.py`\n')])
  const rows = page.locator('li', { has: page.getByRole('button', { name: '上移' }) })
  await expect(rows).toHaveCount(3)

  // README to the top; the order survives a reload.
  const readme = rows.filter({ hasText: 'README.md' })
  await readme.getByRole('button', { name: '上移' }).click()
  await readme.getByRole('button', { name: '上移' }).click()
  await expect(rows.first()).toContainText('README.md')
  await page.waitForLoadState('networkidle')
  await page.reload()
  await page.getByRole('tab', { name: '附件' }).click()
  await expect(rows).toHaveText([/README\.md/, /sample\.py/, /train\.csv/])
  await expect(rows.first().getByRole('button', { name: '上移' })).toBeDisabled()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)
  await shot(page, info, 'MS-66', 'settings')

  // Student: the list in the same order, preview, single download and ZIP; no managing controls.
  const s = await newUserPage(browser, info, `tf-s-${tag}`, studentName)
  await s.page.goto(`/tasks/${task.id}`)
  const card = s.page.locator('div', { has: s.page.getByRole('heading', { name: /附件/ }) }).last()
  await expect(card.getByRole('listitem')).toHaveText([/README\.md/, /sample\.py/, /train\.csv/])
  await expect(card.getByText('grade.py')).toHaveCount(0)
  await expect(s.page.getByRole('button', { name: '上移' })).toHaveCount(0)
  await expect(s.page.getByRole('button', { name: '刪除' })).toHaveCount(0)
  await expect(s.page.getByText('拖放檔案到這裡，或')).toHaveCount(0)
  expect(await s.page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(s.page.viewportSize()!.width)
  await shot(s.page, info, 'MS-66', 'overview')

  // Direct API calls are refused too (uploads: see tests/task-files.test.ts); the grader stays unreachable.
  const one = (await (await s.page.request.get(`/api/files?parentType=task_file&parentId=${task.id}`)).json()).items[0]
  expect((await s.page.request.delete(`/api/files/${one.id}`)).status()).toBe(404)
  expect((await s.page.request.put('/api/files/order', { data: { parentType: 'task_file', parentId: task.id, ids: [one.id] } })).status()).toBe(404)
  expect((await s.page.request.get(`/files/${task.graderId}?download=1`)).status()).toBe(404)

  await card.getByRole('button', { name: /sample\.py/ }).click()
  const dlg = s.page.getByRole('dialog')
  await expect(dlg.getByText('def predict')).toBeVisible()
  if (!mobile) await shot(s.page, info, 'MS-66', 'preview')
  await s.page.keyboard.press('Escape')
  await expect(dlg).toBeHidden()

  let dl = s.page.waitForEvent('download')
  await card.getByRole('listitem').filter({ hasText: 'train.csv' }).getByRole('button', { name: '下載' }).click()
  expect((await dl).suggestedFilename()).toBe('train.csv')
  dl = s.page.waitForEvent('download')
  await card.getByRole('button', { name: /全部下載（3 個，ZIP）/ }).click()
  const zip = await dl
  expect(zip.suggestedFilename()).toBe(`${title}.zip`)
  const bytes = readFileSync(await zip.path())
  for (const name of ['README.md', 'sample.py', 'train.csv']) expect(bytes.includes(Buffer.from(name))).toBe(true)

  await s.ctx.close()
})

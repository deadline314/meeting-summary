import { expect, test } from '@playwright/test'
import { becomeTeacher, isMobile, shot } from './helpers'

const CAST: Record<string, string> = {
  'desktop-light': '甘老師',
  'desktop-dark': '尹教授',
  'mobile-light': '温老師',
  'mobile-dark': '雷教授',
}

test('task trash: delete with a summary, undo, restore from the trash, delete forever', async ({ page }, info) => {
  test.setTimeout(120_000)
  const tag = info.project.name
  const mobile = isMobile(info)
  await becomeTeacher(page, `tt-t-${tag}`, CAST[tag] ?? 'T')
  const title = `第三週作業：線性迴歸 ${tag}`
  const res = await page.request.post('/api/tasks', { data: { title, description: '用 `train.csv` 擬合一條直線。' } })
  expect(res.status(), await res.text()).toBe(201)
  const task = (await res.json()).task
  for (const name of ['sample.py', 'train.csv'])
    await page.request.put(`/api/files?parentType=task_file&parentId=${task.id}`, { headers: { 'x-file-name': name, 'content-type': 'text/plain' }, data: 'x' })

  // From the task page's ⋯ menu: the dialog says what goes along.
  await page.goto(`/tasks/${task.id}?tab=overview`)
  await page.getByTestId('task-menu').click()
  await page.getByRole('menuitem', { name: '刪除任務' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByTestId('task-delete-impact')).toContainText('0 筆提交與評測結果（含排行榜）')
  await expect(dialog).toContainText('2 個附件')
  await expect(dialog).toContainText('30 天內可在任務列表的「已刪除」還原')
  await shot(page, info, 'MS-69', 'confirm')
  await dialog.getByRole('button', { name: '刪除', exact: true }).click()

  // Back on the list, the task is gone and the toast offers undo.
  await expect(page).toHaveURL(/\/tasks$/)
  const card = page.getByRole('link', { name: new RegExp(title) })
  await expect(page.getByText(`已刪除「${title}」`)).toBeVisible()
  await expect(card).toHaveCount(0)
  await page.getByRole('button', { name: '復原' }).click()
  await expect(card).toBeVisible()
  await expect(page.getByText(`已還原「${title}」`)).toBeVisible()

  // Delete again, from the list's right-click menu on desktop (the task page menu on phones).
  if (mobile) {
    await page.goto(`/tasks/${task.id}?tab=overview`)
    await page.getByTestId('task-menu').click()
    await page.getByRole('menuitem', { name: '刪除任務' }).click()
  } else {
    await card.click({ button: 'right' })
    await page.getByRole('menuitem', { name: '刪除任務' }).click()
  }
  await page.getByRole('dialog').getByRole('button', { name: '刪除', exact: true }).click()
  await expect(card).toHaveCount(0)

  // The trash: restore brings it back to the list.
  const trash = page.getByTestId('tasks-trash')
  await trash.getByRole('button', { name: /^已刪除/ }).click()
  const row = trash.getByTestId('trash-row').filter({ hasText: title })
  await expect(row).toContainText('30 天後永久刪除')
  await row.scrollIntoViewIfNeeded()
  await shot(page, info, 'MS-69', 'trash')
  await row.getByRole('button', { name: '還原' }).click()
  await expect(card).toBeVisible()
  await expect(row).toHaveCount(0)

  // Delete forever: confirmed, then gone from the trash and from the server.
  await page.request.delete(`/api/tasks/${task.id}`)
  await page.reload()
  await page.getByTestId('tasks-trash').getByRole('button', { name: /^已刪除/ }).click()
  await row.getByRole('button', { name: '永久刪除' }).click()
  const purge = page.getByRole('dialog')
  await expect(purge).toContainText('無法復原')
  await purge.getByRole('button', { name: '永久刪除' }).click()
  await expect(row).toHaveCount(0)
  await expect(page.getByText(`已永久刪除「${title}」`)).toBeVisible()
  expect((await page.request.post(`/api/tasks/${task.id}/restore`)).status()).toBe(404)

  // No horizontal scrolling on phones.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

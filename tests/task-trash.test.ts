import { env, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { getDb } from '../src/worker/db'
import { purgeExpiredTasks } from '../src/worker/services/tasks'
import { login, projectKey, uniq } from './helpers'

const BASE = 'http://localhost'
const RUNNER = { authorization: 'Bearer dev-runner-token', 'content-type': 'application/json' }

type Session = Awaited<ReturnType<typeof login>>

async function upload(cookie: string, path: string, name: string, body: string) {
  const r = await SELF.fetch(`${BASE}${path}`, {
    method: path.includes('/submissions') ? 'POST' : 'PUT',
    headers: { cookie, 'x-file-name': encodeURIComponent(name), 'content-type': 'text/plain', 'content-length': String(new TextEncoder().encode(body).length) },
    body,
  })
  return (await r.json()) as Record<string, { id: string }>
}

async function grade(id: string, result: Record<string, unknown>) {
  await SELF.fetch(`${BASE}/api/grader/claim`, { method: 'POST', headers: RUNNER, body: JSON.stringify({ job: id }) })
  await SELF.fetch(`${BASE}/api/grader/jobs/${id}/result`, { method: 'POST', headers: RUNNER, body: JSON.stringify(result) })
}

/**
 * A published task assigned to one student, with two attachments, one graded submission (so a
 * notification and a leaderboard row exist) and a link from that student's issue.
 */
async function fullTask(teacher: Session) {
  const student = await login(uniq('tt'))
  const studentId = (await student.call<{ user: { id: string } }>('/api/me')).body.user.id
  const { task } = (
    await teacher.call<{ task: { id: string; version: number } }>('/api/tasks', {
      method: 'POST',
      body: { title: `Trash ${uniq('t')}`, audience: { mode: 'assigned', userIds: [studentId], projectIds: [] } },
    })
  ).body
  const g = await upload(teacher.cookie, `/api/files?parentType=task&parentId=${task.id}`, 'grade.py', 'print(1)')
  await teacher.call(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: task.version, graderFileId: g.file!.id } })
  const trial = await upload(teacher.cookie, `/api/tasks/${task.id}/submissions?trial=1`, 's.py', 'x')
  await grade(trial.submission!.id, { status: 'passed', score: 1 })
  const v = (await teacher.call<{ task: { version: number } }>(`/api/tasks/${task.id}`)).body.task.version
  expect((await teacher.call(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: v, status: 'published' } })).status).toBe(200)
  const a1 = await upload(teacher.cookie, `/api/files?parentType=task_file&parentId=${task.id}`, 'sample.py', 'print("hi")')
  await upload(teacher.cookie, `/api/files?parentType=task_file&parentId=${task.id}`, 'train.csv', 'a,b\n1,2')
  const sub = await upload(student.cookie, `/api/tasks/${task.id}/submissions`, 'a.py', '1')
  await grade(sub.submission!.id, { status: 'passed', score: 0.9 })
  const k = projectKey('TT')
  await student.call('/api/projects', { method: 'POST', body: { key: k, name: 'Trash' } })
  const ref = (await student.call<{ issue: { ref: string } }>(`/api/projects/${k}/issues`, { method: 'POST', body: { title: 'Do it' } })).body.issue.ref
  expect((await student.call<{ linked: boolean }>(`/api/issues/${ref}/tasks`, { method: 'POST', body: { taskId: task.id } })).body.linked).toBe(true)
  return { id: task.id, student, ref, attachmentId: a1.file!.id }
}

type N = { items: { entityId: string; type: string }[]; unread: number }
const listed = async (s: Session, id: string) => (await s.call<{ items: { id: string }[] }>('/api/tasks?limit=100')).body.items.some((t) => t.id === id)

describe('task trash (MS-69)', () => {
  it('managers delete with a summary of what goes along; everything hides and comes back on restore', async () => {
    const teacher = await login('teacher@example.com')
    const { id, student, ref, attachmentId } = await fullTask(teacher)
    await expect.poll(async () => (await student.call<N>('/api/notifications')).body.items.some((n) => n.entityId === id)).toBe(true)

    // What the confirmation dialog shows.
    const impact = await teacher.call<{ submissions: number; attachments: number; issues: number; trashDays: number }>(`/api/tasks/${id}/impact`)
    expect(impact.body).toEqual({ submissions: 1, attachments: 2, issues: 1, trashDays: 30 })

    // Students can neither see the impact nor delete, restore or purge.
    expect((await student.call(`/api/tasks/${id}/impact`)).status).toBe(404)
    expect((await student.call(`/api/tasks/${id}`, { method: 'DELETE' })).status).toBe(404)
    expect((await student.call(`/api/tasks/${id}`)).status).toBe(200)

    const del = await teacher.call<{ submissions: number; purgeAt: number }>(`/api/tasks/${id}`, { method: 'DELETE' })
    expect([del.status, del.body.submissions]).toEqual([200, 1])
    // Deleting twice is a not-found, not a second trash entry.
    expect((await teacher.call(`/api/tasks/${id}`, { method: 'DELETE' })).status).toBe(404)

    // Gone for everyone, managers included: page, lists, leaderboard, submissions, attachments.
    for (const who of [teacher, student]) {
      expect((await who.call(`/api/tasks/${id}`)).status).toBe(404)
      expect(await listed(who, id)).toBe(false)
      expect((await who.call(`/api/tasks/${id}/leaderboard`)).status).toBe(404)
      expect((await who.call(`/api/tasks/${id}/submissions`)).status).toBe(404)
      expect((await SELF.fetch(`${BASE}/files/${attachmentId}?download=1`, { headers: { cookie: who.cookie } })).status).toBe(404)
    }
    expect((await student.call(`/api/tasks/${id}/restore`, { method: 'POST' })).status).toBe(404)
    expect((await student.call(`/api/tasks/${id}/purge`, { method: 'DELETE' })).status).toBe(404)
    expect((await student.call('/api/tasks/trash')).status).toBe(404)

    // The issue page still works and simply no longer shows the task.
    expect((await student.call(`/api/issues/${ref}`)).status).toBe(200)
    expect((await student.call<{ items: unknown[] }>(`/api/issues/${ref}/tasks`)).body.items).toEqual([])
    // Its notifications are out of the list.
    expect((await student.call<N>('/api/notifications')).body.items.some((n) => n.entityId === id)).toBe(false)

    // The trash lists it; restoring brings everything back.
    const trash = (await teacher.call<{ items: { id: string; purgeAt: number }[]; days: number }>('/api/tasks/trash')).body
    expect(trash.items.find((t) => t.id === id)?.purgeAt).toBe(del.body.purgeAt)
    const restored = await teacher.call<{ task: { id: string } }>(`/api/tasks/${id}/restore`, { method: 'POST' })
    expect([restored.status, restored.body.task.id]).toEqual([200, id])
    expect((await teacher.call(`/api/tasks/${id}/restore`, { method: 'POST' })).status).toBe(404)
    expect(await listed(student, id)).toBe(true)
    expect((await student.call<{ items: unknown[] }>(`/api/issues/${ref}/tasks`)).body.items).toHaveLength(1)
    expect((await student.call<{ total: number }>(`/api/tasks/${id}/leaderboard`)).body.total).toBe(1)
    expect((await student.call<N>('/api/notifications')).body.items.some((n) => n.entityId === id)).toBe(true)
    expect((await teacher.call<{ items: { id: string }[] }>('/api/tasks/trash')).body.items.some((t) => t.id === id)).toBe(false)

    const log = (await teacher.call<{ items: { entityId: string; action: string }[] }>('/api/admin/activity?type=task&limit=100')).body.items.filter((a) => a.entityId === id)
    expect(log.map((a) => a.action)).toEqual(expect.arrayContaining(['deleted', 'restored']))
  })

  it('purging removes every row and stored file, and the linked issue keeps working', async () => {
    const teacher = await login('teacher@example.com')
    const { id, student, ref } = await fullTask(teacher)
    const db = env.DB
    const subIds = (await db.prepare('select id from submissions where task_id = ?').bind(id).all<{ id: string }>()).results.map((r) => r.id)
    const fileSql = `select r2_key from files where (parent_type in ('task','task_asset','task_file') and parent_id = ?1) or (parent_type = 'submission' and parent_id in (select id from submissions where task_id = ?1))`
    const keys = (await db.prepare(fileSql).bind(id).all<{ r2_key: string }>()).results.map((r) => r.r2_key)
    // Grader, two attachments, a trial and a real submission.
    expect([subIds.length, keys.length]).toEqual([2, 5])
    for (const k of keys) expect(await env.FILES.head(k)).not.toBeNull()

    // Only from the trash.
    expect((await teacher.call(`/api/tasks/${id}/purge`, { method: 'DELETE' })).status).toBe(404)
    await teacher.call(`/api/tasks/${id}`, { method: 'DELETE' })
    expect((await teacher.call(`/api/tasks/${id}/purge`, { method: 'DELETE' })).status).toBe(200)

    for (const k of keys) expect(await env.FILES.head(k)).toBeNull()
    const count = async (sql: string, ...args: unknown[]) => (await db.prepare(sql).bind(...args).first<{ n: number }>())!.n
    expect(await count(`select count(*) n from (${fileSql})`, id)).toBe(0)
    expect(await count('select count(*) n from tasks where id = ?', id)).toBe(0)
    expect(await count('select count(*) n from submissions where task_id = ?', id)).toBe(0)
    expect(await count('select count(*) n from task_audience where task_id = ?', id)).toBe(0)
    expect(await count('select count(*) n from issue_tasks where task_id = ?', id)).toBe(0)
    expect(await count(`select count(*) n from notifications where entity_type = 'task' and entity_id = ?`, id)).toBe(0)

    expect((await student.call(`/api/issues/${ref}`)).status).toBe(200)
    expect((await student.call<{ items: unknown[] }>(`/api/issues/${ref}/tasks`)).body.items).toEqual([])
    expect((await teacher.call(`/api/tasks/${id}/restore`, { method: 'POST' })).status).toBe(404)
    const log = (await teacher.call<{ items: { entityId: string; action: string }[] }>('/api/admin/activity?type=task&limit=100')).body.items.filter((a) => a.entityId === id)
    expect(log.map((a) => a.action)).toContain('purged')
  })

  it('tasks in the trash past 30 days are purged by the sweep', async () => {
    const teacher = await login('teacher@example.com')
    const make = async () => (await teacher.call<{ task: { id: string } }>('/api/tasks', { method: 'POST', body: { title: `Old ${uniq('t')}` } })).body.task.id
    const [old, recent] = [await make(), await make()]
    await teacher.call(`/api/tasks/${old}`, { method: 'DELETE' })
    await teacher.call(`/api/tasks/${recent}`, { method: 'DELETE' })
    await env.DB.prepare('update tasks set deleted_at = ? where id = ?').bind(Date.now() - 31 * 86400_000, old).run()
    await purgeExpiredTasks(getDb(env.DB), env)
    const ids = (await teacher.call<{ items: { id: string }[] }>('/api/tasks/trash')).body.items.map((t) => t.id)
    expect([ids.includes(old), ids.includes(recent)]).toEqual([false, true])
    const log = (await teacher.call<{ items: { entityId: string; action: string }[] }>('/api/admin/activity?type=task&limit=100')).body.items
    expect(log.some((a) => a.entityId === old && a.action === 'purge_expired')).toBe(true)
  })
})

describe('MCP task_delete / task_restore (MS-69)', () => {
  async function rpc(key: string, name: string, args: Record<string, unknown>) {
    const r = await SELF.fetch(`${BASE}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const res = ((await r.json()) as { result: { content: { text: string }[]; isError?: boolean } }).result
    return res.isError ? { error: res.content[0]!.text } : { ok: JSON.parse(res.content[0]!.text) as Record<string, unknown> }
  }
  const keyFor = async (who: Session, scope: 'write' | 'manage') => (await who.call<{ secret: string }>('/api/me/api-keys', { method: 'POST', body: { name: scope, scope } })).body.secret

  it('deletes with counts, restores, purges with a manage key; students are refused', async () => {
    const teacher = await login('teacher@example.com')
    const { id, student } = await fullTask(teacher)
    const sk = await keyFor(student, 'write')
    const tk = await keyFor(teacher, 'write')

    expect((await rpc(sk, 'task_delete', { taskId: id })).error).toBeDefined()
    expect((await rpc(tk, 'task_get', { taskId: id })).ok).toBeDefined()

    const del = await rpc(tk, 'task_delete', { taskId: id })
    expect(del.ok).toMatchObject({ deleted: true, submissions: 1, attachments: 2, issues: 1 })
    expect((await rpc(tk, 'task_get', { taskId: id })).error).toBeDefined()
    expect((await rpc(sk, 'task_restore', { taskId: id })).error).toBeDefined()

    expect((await rpc(tk, 'task_restore', { taskId: id })).ok).toMatchObject({ id })
    expect((await rpc(tk, 'task_get', { taskId: id })).ok).toBeDefined()

    // Permanent delete: only from the trash, and only with a manage key.
    await rpc(tk, 'task_delete', { taskId: id })
    expect((await rpc(tk, 'task_delete', { taskId: id, permanent: true })).error).toMatch(/manage/)
    const mk = await keyFor(teacher, 'manage')
    expect((await rpc(mk, 'task_delete', { taskId: id, permanent: true })).ok).toEqual({ purged: true })
    expect((await rpc(mk, 'task_restore', { taskId: id })).error).toBeDefined()
  })
})

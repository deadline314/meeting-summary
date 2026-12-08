import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { login, projectKey, uniq } from './helpers'

const BASE = 'http://localhost'
const RUNNER = { authorization: 'Bearer dev-runner-token', 'content-type': 'application/json' }
type Who = Awaited<ReturnType<typeof login>>

async function upload(cookie: string, path: string, name: string, body: string) {
  const r = await SELF.fetch(`${BASE}${path}`, {
    method: path.includes('/submissions') ? 'POST' : 'PUT',
    headers: { cookie, 'x-file-name': name, 'content-type': 'text/plain', 'content-length': String(new TextEncoder().encode(body).length) },
    body,
  })
  return { status: r.status, body: (await r.json()) as Record<string, { id: string }> }
}

async function grade(id: string, result: Record<string, unknown>) {
  await SELF.fetch(`${BASE}/api/grader/claim`, { method: 'POST', headers: RUNNER, body: JSON.stringify({ job: id }) })
  await SELF.fetch(`${BASE}/api/grader/jobs/${id}/result`, { method: 'POST', headers: RUNNER, body: JSON.stringify(result) })
}

async function mcp<T = unknown>(key: string, name: string, args: Record<string, unknown>) {
  const r = await SELF.fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const res = ((await r.json()) as { result: { content: { text: string }[]; isError?: boolean } }).result
  return res.isError ? { error: res.content[0]!.text } : { ok: JSON.parse(res.content[0]!.text) as T }
}

const keyFor = async (who: Who) => (await who.call<{ secret: string }>('/api/me/api-keys', { method: 'POST', body: { name: 'k', scope: 'write' } })).body.secret
const idOf = async (who: Who) => (await who.call<{ user: { id: string } }>('/api/me')).body.user.id

type T = { id: string; version: number; audience: string; assignees: { userIds: string[]; projects: { id: string }[]; memberIds: string[] } | null }

/** A published task with an attachment, made by the teacher. */
async function publishedTask(teacher: Who, body: Record<string, unknown> = {}) {
  const { task } = (await teacher.call<{ task: T }>('/api/tasks', { method: 'POST', body: { title: `Aud ${uniq('t')}`, ...body } })).body
  const g = await upload(teacher.cookie, `/api/files?parentType=task&parentId=${task.id}`, 'grade.py', 'print(1)')
  await upload(teacher.cookie, `/api/files?parentType=task_file&parentId=${task.id}`, 'sample.csv', 'a,b\n1,2')
  await teacher.call(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: task.version, graderFileId: g.body.file!.id } })
  const trial = await upload(teacher.cookie, `/api/tasks/${task.id}/submissions?trial=1`, 's.py', 'x')
  await grade(trial.body.submission!.id, { status: 'passed', score: 1 })
  const v = (await teacher.call<{ task: T }>(`/api/tasks/${task.id}`)).body.task.version
  return (await teacher.call<{ task: T }>(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: v, status: 'published' } })).body.task
}

const listed = async (who: Who, id: string) => {
  const [a, e] = await Promise.all(['active', 'ended'].map((p) => who.call<{ items: { id: string }[] }>(`/api/tasks?phase=${p}&limit=100`)))
  return [...a!.body.items, ...e!.body.items].some((x) => x.id === id)
}

describe('task audience (MS-68)', () => {
  it('only assigned students see, submit and hear about a task — on the site and over MCP', async () => {
    const teacher = await login('teacher@example.com')
    const a = await login(uniq('aa'))
    const b = await login(uniq('ab'))
    const [aId, bId] = await Promise.all([idOf(a), idOf(b)])
    const [ak, bk, tk] = await Promise.all([keyFor(a), keyFor(b), keyFor(teacher)])

    // Default: everyone, as before.
    const open = await publishedTask(teacher)
    expect([open.audience, open.assignees]).toEqual(['all', null])
    expect([await listed(a, open.id), await listed(b, open.id)]).toEqual([true, true])

    // Assigning nobody is refused; unknown people too.
    const task = await publishedTask(teacher)
    const empty = await teacher.call<{ error: { code: string } }>(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: task.version, audience: { mode: 'assigned', userIds: [], projectIds: [] } } })
    expect([empty.status, empty.body.error.code]).toEqual([400, 'validation'])
    expect((await teacher.call(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: task.version, audience: { mode: 'assigned', userIds: ['nope'] } } })).status).toBe(400)

    const set = await teacher.call<{ task: T }>(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: task.version, audience: { mode: 'assigned', userIds: [aId] } } })
    expect([set.status, set.body.task.audience, set.body.task.assignees?.userIds, set.body.task.assignees?.memberIds]).toEqual([200, 'assigned', [aId], [aId]])

    // A: sees, opens, submits, gets the assignment notice.
    expect(await listed(a, task.id)).toBe(true)
    const seenByA = (await a.call<{ task: T }>(`/api/tasks/${task.id}`)).body.task
    expect([seenByA.audience, seenByA.assignees]).toEqual(['assigned', null])
    expect((await upload(a.cookie, `/api/tasks/${task.id}/submissions`, 'a.py', '1')).status).toBe(201)
    type N = { items: { type: string; entityId: string }[] }
    await expect.poll(async () => (await a.call<N>('/api/notifications')).body.items.some((n) => n.type === 'task_assigned' && n.entityId === task.id)).toBe(true)

    // B: not in lists, the page, submissions, leaderboard, attachments, or notifications.
    expect(await listed(b, task.id)).toBe(false)
    expect((await b.call(`/api/tasks/${task.id}`)).status).toBe(404)
    expect((await upload(b.cookie, `/api/tasks/${task.id}/submissions`, 'b.py', '1')).status).toBe(404)
    expect((await b.call(`/api/tasks/${task.id}/leaderboard`)).status).toBe(404)
    expect((await b.call(`/api/tasks/${task.id}/submissions`)).status).toBe(404)
    expect((await b.call(`/api/files?parentType=task_file&parentId=${task.id}`)).status).toBe(404)
    expect((await b.call<N>('/api/notifications')).body.items.some((n) => n.entityId === task.id)).toBe(false)

    // Same over MCP.
    const attachments = (await mcp<{ id: string }[]>(ak, 'task_attachments', { taskId: task.id })).ok!
    expect(attachments).toHaveLength(1)
    expect((await mcp<{ items: { id: string }[] }>(ak, 'tasks_list', { limit: 100 })).ok!.items.some((x) => x.id === task.id)).toBe(true)
    expect((await mcp<{ items: { id: string }[] }>(bk, 'tasks_list', { limit: 100 })).ok!.items.some((x) => x.id === task.id)).toBe(false)
    for (const [tool, args] of [
      ['task_get', {}],
      ['task_leaderboard', {}],
      ['task_attachments', {}],
      ['task_attachment_read', { fileId: attachments[0]!.id }],
      ['task_my_submissions', {}],
    ] as const) {
      expect((await mcp(bk, tool, { taskId: task.id, ...args })).error, tool).toContain('not_found')
    }

    // Taking A off: their grading result no longer reaches them; the page is gone.
    const sub = (await teacher.call<{ items: { id: string }[] }>(`/api/tasks/${task.id}/submissions?all=1`)).body.items[0]!
    const v = (await teacher.call<{ task: T }>(`/api/tasks/${task.id}`)).body.task.version
    await teacher.call(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: v, audience: { mode: 'assigned', userIds: [bId] } } })
    await grade(sub.id, { status: 'passed', score: 0.5 })
    expect((await a.call(`/api/tasks/${task.id}`)).status).toBe(404)
    expect((await a.call<N>('/api/notifications')).body.items.some((n) => n.type === 'submission_result' && n.entityId === task.id)).toBe(false)
    expect((await b.call(`/api/tasks/${task.id}`)).status).toBe(200)

    // MCP can set it too, and back to everyone; both changes are in the activity log.
    const back = (await mcp<T>(tk, 'task_update', { taskId: task.id, audience: { mode: 'all' } })).ok!
    expect([back.audience, await listed(a, task.id)]).toEqual(['all', true])
    const acts = (await teacher.call<{ items: { entityId: string; action: string }[] }>('/api/admin/activity?type=task')).body.items.filter((x) => x.entityId === task.id).map((x) => x.action)
    expect(acts).toEqual(expect.arrayContaining(['assigned', 'assigned_all']))
  })

  it('assigns whole projects, and hides assigned-away tasks from issue progress', async () => {
    const teacher = await login('teacher@example.com')
    const a = await login(uniq('pa'))
    const b = await login(uniq('pb'))
    const c = await login(uniq('pc'))
    const [bId, cId] = await Promise.all([idOf(b), idOf(c)])
    const k = projectKey('AU')
    const projectId = (await a.call<{ project: { id: string } }>('/api/projects', { method: 'POST', body: { key: k, name: 'Group' } })).body.project.id
    await a.call(`/api/projects/${k}/members`, { method: 'POST', body: { userId: cId } })
    await a.call(`/api/projects/${k}/members`, { method: 'POST', body: { userId: bId, role: 'viewer' } })

    const task = await publishedTask(teacher)
    const issue = (await a.call<{ issue: { number: number } }>(`/api/projects/${k}/issues`, { method: 'POST', body: { title: 'Track' } })).body.issue
    const ref = `${k}-${issue.number}`
    expect((await a.call(`/api/issues/${ref}/tasks`, { method: 'POST', body: { taskId: task.id } })).status).toBeLessThan(300)

    // Project members (A, B, C) are in; an outsider is not.
    const set = await teacher.call<{ task: T }>(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: task.version, audience: { mode: 'assigned', projectIds: [projectId] } } })
    expect(set.body.task.assignees?.projects.map((p) => p.id)).toEqual([projectId])
    expect(set.body.task.assignees?.memberIds).toHaveLength(3)
    const out = await login(uniq('po'))
    expect([await listed(c, task.id), await listed(out, task.id)]).toEqual([true, false])

    // Narrowed to A only: B still sees the issue but not the task in its progress block, over REST and MCP.
    const v = (await teacher.call<{ task: T }>(`/api/tasks/${task.id}`)).body.task.version
    await teacher.call(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: v, audience: { mode: 'assigned', userIds: [await idOf(a)] } } })
    type P = { items: { task: { id: string } }[] }
    expect((await a.call<P>(`/api/issues/${ref}/tasks`)).body.items.map((x) => x.task.id)).toEqual([task.id])
    expect((await b.call<P>(`/api/issues/${ref}/tasks`)).body.items).toEqual([])
    expect((await mcp<P>(await keyFor(b), 'issue_tasks', { ref })).ok!.items).toEqual([])
  })

  it('splits lists into active and ended, soonest deadline first, one page at a time', async () => {
    const teacher = await login('teacher@example.com')
    const tag = uniq('ph')
    const now = Date.now()
    for (const [title, dueAt] of [
      [`${tag} later`, now + 5 * 86400_000],
      [`${tag} soon`, now + 86400_000],
      [`${tag} none`, null],
      [`${tag} past`, now - 86400_000],
      [`${tag} long ago`, now - 5 * 86400_000],
    ] as const) {
      await teacher.call('/api/tasks', { method: 'POST', body: { title, dueAt } })
    }
    type L = { items: { title: string }[]; total: number }
    const titles = async (phase: string) => (await teacher.call<L>(`/api/tasks?phase=${phase}&q=${encodeURIComponent(tag)}`)).body.items.map((x) => x.title.replace(`${tag} `, ''))
    expect(await titles('active')).toEqual(['soon', 'later', 'none'])
    expect(await titles('ended')).toEqual(['past', 'long ago'])
    const page = (await teacher.call<L>(`/api/tasks?phase=active&q=${encodeURIComponent(tag)}&limit=1&offset=1`)).body
    expect([page.items.map((x) => x.title), page.total]).toEqual([[`${tag} later`], 3])
    expect((await teacher.call('/api/tasks?limit=1000')).status).toBe(400)
  })
})

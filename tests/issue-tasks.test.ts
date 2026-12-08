import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { login, projectKey, uniq } from './helpers'

const BASE = 'http://localhost'
const RUNNER = { authorization: 'Bearer dev-runner-token', 'content-type': 'application/json' }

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

/** A published task (with or without a public leaderboard), made by the teacher. */
async function publishedTask(title: string, o: { leaderboard?: boolean; projectId?: string } = {}) {
  const owner = await login('teacher@example.com')
  const { task } = (await owner.call<{ task: { id: string; version: number } }>('/api/tasks', { method: 'POST', body: { title, dailyLimit: 20, ...o } })).body
  const g = await upload(owner.cookie, `/api/files?parentType=task&parentId=${task.id}`, 'grade.py', 'print(1)')
  await owner.call(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: task.version, graderFileId: g.file!.id } })
  const trial = await upload(owner.cookie, `/api/tasks/${task.id}/submissions?trial=1`, 's.py', 'x')
  await grade(trial.submission!.id, { status: 'passed', score: 1 })
  const v = (await owner.call<{ task: { version: number } }>(`/api/tasks/${task.id}`)).body.task.version
  await owner.call(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: v, status: 'published' } })
  return { owner, id: task.id }
}

type Card = {
  task: { id: string; title: string }
  access: 'full' | 'summary'
  rank: { rank: number; total: number; score: number | null } | null
  attempts: number | null
  latest: { id: string; status: string; score: number | null; message: string | null; hasLog: boolean } | null
  best: { score: number | null } | null
  history: { score: number }[]
}
type Progress = { subjectId: string; items: Card[] }

describe('issues ↔ tasks (MS-62)', () => {
  it('links tasks, shows the owner progress, and only what each viewer may see', async () => {
    const { owner, id: taskId } = await publishedTask(`Link ${uniq('t')}`)
    const a = await login(uniq('la'))
    const b = await login(uniq('lb'))
    const aId = (await a.call<{ user: { id: string } }>('/api/me')).body.user.id
    const bId = (await b.call<{ user: { id: string } }>('/api/me')).body.user.id

    // A submits twice (fail, then pass with a long log); B passes higher.
    const s1 = await upload(a.cookie, `/api/tasks/${taskId}/submissions`, 'a.py', '1')
    await grade(s1.submission!.id, { status: 'failed', score: 0.4, message: '準確率不足' })
    const longLog = 'x'.repeat(9000) + 'END'
    const s2 = await upload(a.cookie, `/api/tasks/${taskId}/submissions`, 'a.py', '2')
    await grade(s2.submission!.id, { status: 'passed', score: 0.8, message: 'ok', log: longLog })
    const sb = await upload(b.cookie, `/api/tasks/${taskId}/submissions`, 'b.py', '3')
    await grade(sb.submission!.id, { status: 'passed', score: 0.9 })

    const k = projectKey('LT')
    await a.call('/api/projects', { method: 'POST', body: { key: k, name: 'Links' } })
    await a.call(`/api/projects/${k}/members`, { method: 'POST', body: { userId: bId } })
    const ref = (await a.call<{ issue: { ref: string } }>(`/api/projects/${k}/issues`, { method: 'POST', body: { title: 'Do the task', assigneeIds: [aId] } })).body.issue.ref

    // Link (twice: the second is a no-op).
    expect((await a.call<{ linked: boolean }>(`/api/issues/${ref}/tasks`, { method: 'POST', body: { taskId } })).body.linked).toBe(true)
    expect((await a.call<{ linked: boolean }>(`/api/issues/${ref}/tasks`, { method: 'POST', body: { taskId } })).body.linked).toBe(false)

    // The owner (assignee A) sees everything.
    const mine = (await a.call<Progress>(`/api/issues/${ref}/tasks`)).body
    expect(mine.subjectId).toBe(aId)
    const card = mine.items[0]!
    expect(card.access).toBe('full')
    expect([card.attempts, card.best?.score, card.latest?.status, card.latest?.hasLog]).toEqual([2, 0.8, 'passed', true])
    expect(card.rank).toEqual({ rank: 2, total: 2, score: 0.8 })
    expect(card.history.map((h) => h.score)).toEqual([0.4, 0.8])

    // The log comes in pieces from the end.
    const tail = (await a.call<{ text: string; start: number; total: number }>(`/api/submissions/${card.latest!.id}/log`)).body
    expect([tail.total, tail.text.endsWith('END'), tail.start]).toEqual([9003, true, 1003])
    const head = (await a.call<{ text: string; start: number }>(`/api/submissions/${card.latest!.id}/log?end=${tail.start}`)).body
    expect([head.start, head.text.length]).toEqual([0, 1003])

    // Another member: rank and score only, no submissions, no log.
    const other = (await b.call<Progress>(`/api/issues/${ref}/tasks`)).body.items[0]!
    expect([other.access, other.latest, other.attempts, other.rank?.rank]).toEqual(['summary', null, null, 2])
    expect((await b.call(`/api/submissions/${card.latest!.id}/log`)).status).toBe(404)

    // Admins (the project is shared, so they can see it) get the full view.
    expect((await owner.call<Progress>(`/api/issues/${ref}/tasks`)).body.items[0]!.access).toBe('full')

    // The task page lists the issue.
    const t = (await b.call<{ linkedIssues: { ref: string; ownerId: string }[] }>(`/api/tasks/${taskId}`)).body
    expect(t.linkedIssues).toEqual([expect.objectContaining({ ref, ownerId: aId })])

    // Viewers cannot link; unlinking is recorded.
    const v = await login(uniq('lv'))
    const vId = (await v.call<{ user: { id: string } }>('/api/me')).body.user.id
    await a.call(`/api/projects/${k}/members`, { method: 'POST', body: { userId: vId, role: 'viewer' } })
    expect((await v.call(`/api/issues/${ref}/tasks`, { method: 'POST', body: { taskId } })).status).toBe(404)
    expect((await a.call<{ unlinked: boolean }>(`/api/issues/${ref}/tasks/${taskId}`, { method: 'DELETE' })).body.unlinked).toBe(true)
    expect((await a.call<Progress>(`/api/issues/${ref}/tasks`)).body.items).toEqual([])
    const tl = await a.call<{ items: { change?: { action: string } }[] }>(`/api/issues/${ref}/timeline?kind=changes`)
    expect(tl.body.items.map((i) => i.change!.action)).toEqual(expect.arrayContaining(['task_linked', 'task_unlinked']))
  })

  it('hides tasks the viewer cannot see, and private leaderboards', async () => {
    // A task scoped to a project only A is in; B is in the issue's project but not the task's.
    const a = await login(uniq('ha'))
    const b = await login(uniq('hb'))
    const bId = (await b.call<{ user: { id: string } }>('/api/me')).body.user.id
    const secret = projectKey('HS')
    const secretId = (await a.call<{ project: { id: string } }>('/api/projects', { method: 'POST', body: { key: secret, name: 'Secret' } })).body.project.id
    const { id: hidden } = await publishedTask(`Hidden ${uniq('t')}`, { projectId: secretId })
    const { id: noBoard } = await publishedTask(`NoBoard ${uniq('t')}`, { leaderboard: false })
    const s = await upload(a.cookie, `/api/tasks/${noBoard}/submissions`, 'a.py', '1')
    await grade(s.submission!.id, { status: 'passed', score: 0.5 })

    const k = projectKey('HI')
    await a.call('/api/projects', { method: 'POST', body: { key: k, name: 'Issues' } })
    await a.call(`/api/projects/${k}/members`, { method: 'POST', body: { userId: bId } })
    const ref = (await a.call<{ issue: { ref: string } }>(`/api/projects/${k}/issues`, { method: 'POST', body: { title: 'x' } })).body.issue.ref
    await a.call(`/api/issues/${ref}/tasks`, { method: 'POST', body: { taskId: hidden } })
    await a.call(`/api/issues/${ref}/tasks`, { method: 'POST', body: { taskId: noBoard } })

    // B cannot link a task it cannot see, and never learns the hidden one is there.
    expect((await b.call(`/api/issues/${ref}/tasks`, { method: 'POST', body: { taskId: hidden } })).status).toBe(404)
    const seen = (await b.call<Progress>(`/api/issues/${ref}/tasks`)).body.items
    expect(seen.map((c) => c.task.id)).toEqual([noBoard])
    // No public leaderboard: nothing about A's score.
    expect(seen[0]!.rank).toBeNull()
    // A (the creator, no assignee) sees both.
    expect((await a.call<Progress>(`/api/issues/${ref}/tasks`)).body.items).toHaveLength(2)
  })

  it('MCP links, reads and unlinks with the same rules', async () => {
    const { id: taskId } = await publishedTask(`Mcp ${uniq('t')}`)
    const a = await login(uniq('ma'))
    const k = projectKey('MT')
    await a.call('/api/projects', { method: 'POST', body: { key: k, name: 'Mcp' } })
    const ref = (await a.call<{ issue: { ref: string } }>(`/api/projects/${k}/issues`, { method: 'POST', body: { title: 'x' } })).body.issue.ref
    const secret = (await a.call<{ secret: string }>('/api/me/api-keys', { method: 'POST', body: { name: 'c', scope: 'write' } })).body.secret
    const call = async (name: string, args: unknown) => {
      const r = await SELF.fetch(`${BASE}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      return JSON.parse(((await r.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text)
    }
    expect((await call('issue_task_link', { ref, taskId })).linked).toBe(true)
    expect((await call('issue_tasks', { ref })).items[0].task.id).toBe(taskId)
    expect((await call('issue_task_unlink', { ref, taskId })).unlinked).toBe(true)
    const tl = await a.call<{ items: { change?: { action: string; source: string } }[] }>(`/api/issues/${ref}/timeline?kind=changes`)
    expect(tl.body.items.find((i) => i.change!.action === 'task_linked')!.change!.source).toBe('mcp')
  })
})

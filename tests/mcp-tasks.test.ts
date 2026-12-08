import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { login, uniq } from './helpers'

const BASE = 'http://localhost'
const RUNNER = { authorization: 'Bearer dev-runner-token', 'content-type': 'application/json' }

type Rpc = { result?: { content?: { text: string }[]; isError?: boolean; tools?: { name: string; description: string; inputSchema: { properties: Record<string, { description?: string }> } }[] } }

async function rpc(key: string, method: string, params?: unknown) {
  const r = await SELF.fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  return (await r.json()) as Rpc
}

/** Calls a tool; returns parsed JSON on success, or the error text. */
async function call<T = Record<string, unknown>>(key: string, name: string, args: Record<string, unknown>) {
  const r = (await rpc(key, 'tools/call', { name, arguments: args })).result!
  const text = r.content![0]!.text
  return r.isError ? { error: text } : { ok: JSON.parse(text) as T }
}

async function upload(cookie: string, path: string, name: string, body: string) {
  const r = await SELF.fetch(`${BASE}${path}`, {
    method: path.includes('/submissions') ? 'POST' : 'PUT',
    headers: { cookie, 'x-file-name': name, 'content-type': 'text/plain', 'content-length': String(new TextEncoder().encode(body).length) },
    body,
  })
  return ((await r.json()) as Record<string, { id: string }>)
}

async function grade(id: string, result: Record<string, unknown>) {
  await SELF.fetch(`${BASE}/api/grader/claim`, { method: 'POST', headers: RUNNER, body: JSON.stringify({ job: id }) })
  const r = await SELF.fetch(`${BASE}/api/grader/jobs/${id}/result`, { method: 'POST', headers: RUNNER, body: JSON.stringify(result) })
  expect(r.status).toBe(200)
}

async function keyFor(who: Awaited<ReturnType<typeof login>>, scope: 'read' | 'write') {
  return (await who.call<{ secret: string }>('/api/me/api-keys', { method: 'POST', body: { name: scope, scope } })).body.secret
}

describe('MCP task tools', () => {
  it('teachers create, edit and publish; students see only their own results; logs read in slices', async () => {
    const teacher = await login('teacher@example.com')
    const tk = await keyFor(teacher, 'write')
    const tr = await keyFor(teacher, 'read')
    const a = await login(uniq('mta'))
    const b = await login(uniq('mtb'))
    const ak = await keyFor(a, 'write')

    // Every new tool and every parameter of create/update is described for AI clients.
    const tools = (await rpc(tk, 'tools/list')).result!.tools!
    const names = ['task_get', 'task_create', 'task_update', 'task_leaderboard', 'task_submissions', 'task_overview', 'task_submission_log']
    for (const n of names) expect(tools.find((t) => t.name === n)?.description).toBeTruthy()
    for (const n of ['task_create', 'task_update', 'task_submission_log']) {
      const props = tools.find((t) => t.name === n)!.inputSchema.properties
      expect(Object.entries(props).filter(([, p]) => !p.description).map(([k]) => k)).toEqual([])
    }

    // Create: validated, write scope and teacher only.
    expect((await call(tk, 'task_create', { title: '' })).error).toContain('Invalid arguments')
    expect((await call(tk, 'task_create', { title: 'x', dueAt: 'tomorrow' })).error).toContain('dueAt')
    expect((await call(tr, 'task_create', { title: 'x' })).error).toContain('scope')
    expect((await call(ak, 'task_create', { title: 'x' })).error).toContain('not_found')
    const title = `MCP ${uniq('t')}`
    const made = await call<{ id: string; status: string; version: number; description: string }>(tk, 'task_create', { title, description: '```mermaid\ngraph TD; A-->B\n```', dailyLimit: 5 })
    const task = made.ok!
    expect([task.status, task.description.includes('mermaid')]).toEqual(['draft', true])
    const acts = (await teacher.call<{ items: { entityId: string; source: string; action: string }[] }>('/api/admin/activity?type=task')).body.items
    expect(acts.find((x) => x.entityId === task.id)).toMatchObject({ source: 'mcp', action: 'created' })
    // Students do not see drafts.
    expect((await call(ak, 'task_get', { taskId: task.id })).error).toContain('not_found')

    // Update: partial, stale versions refused, publishing needs a passing trial.
    const due = Date.now() + 86400_000
    const edited = (await call<{ title: string; dueAt: number; dailyLimit: number; version: number }>(tk, 'task_update', { taskId: task.id, title: `${title}!`, dueAt: due })).ok!
    expect([edited.title, edited.dueAt, edited.dailyLimit]).toEqual([`${title}!`, due, 5])
    expect((await call(tk, 'task_update', { taskId: task.id, version: task.version, title: 'old' })).error).toContain('conflict')
    expect((await call(ak, 'task_update', { taskId: task.id, title: 'hack' })).error).toContain('not_found')
    expect((await call(tk, 'task_update', { taskId: task.id, status: 'published' })).error).toContain('trial_required')
    const g = await upload(teacher.cookie, `/api/files?parentType=task&parentId=${task.id}`, 'grade.py', 'print(1)')
    await call(tk, 'task_update', { taskId: task.id, graderFileId: g.file!.id })
    const trial = await upload(teacher.cookie, `/api/tasks/${task.id}/submissions?trial=1`, 'sample.py', 'x=1')
    await grade(trial.submission!.id, { status: 'passed', score: 1, log: 'trial ok' })
    expect((await call<{ status: string }>(tk, 'task_update', { taskId: task.id, status: 'published' })).ok!.status).toBe('published')

    // Two students submit; A's log is long.
    const longLog = 'START' + 'x'.repeat(17_000) + 'END'
    const sa = await upload(a.cookie, `/api/tasks/${task.id}/submissions`, 'a.py', 'print(1)')
    await grade(sa.submission!.id, { status: 'failed', score: 0.4, message: 'too low', log: longLog })
    const sb = await upload(b.cookie, `/api/tasks/${task.id}/submissions`, 'b.py', 'print(2)')
    await grade(sb.submission!.id, { status: 'passed', score: 0.9, log: 'secret of b' })
    const bUser = (await b.call<{ user: { id: string } }>('/api/me')).body.user.id

    // Student view: no grader or hidden data, own best only.
    const seen = (await call<Record<string, unknown>>(ak, 'task_get', { taskId: task.id })).ok!
    expect([seen.graderFileId, seen.dataFileId, seen.requirements]).toEqual([undefined, undefined, undefined])
    expect([(seen.best as { score: number }).score, seen.attempts]).toEqual([0.4, 1])
    const own = (await call<{ total: number; items: Record<string, unknown>[] }>(ak, 'task_submissions', { taskId: task.id })).ok!
    expect([own.total, own.items[0]!.message, own.items[0]!.logLength, own.items[0]!.log]).toEqual([1, 'too low', longLog.length, undefined])
    expect((await call(ak, 'task_submissions', { taskId: task.id, userId: bUser })).error).toContain('not_found')
    expect((await call(ak, 'task_submissions', { taskId: task.id, all: true })).error).toContain('not_found')
    expect((await call(ak, 'task_submission_log', { submissionId: sb.submission!.id })).error).toContain('not_found')
    expect((await call(ak, 'task_overview', { taskId: task.id })).error).toContain('not_found')

    // Log slices: from the end backwards until start is 0, and the pieces rebuild the whole log.
    type Slice = { text: string; start: number; end: number; total: number }
    const slices: Slice[] = []
    let end: number | undefined
    do {
      const s: Slice = (await call<Slice>(ak, 'task_submission_log', { submissionId: sa.submission!.id, end })).ok!
      slices.push(s)
      end = s.start
    } while (end > 0)
    expect(slices.map((s) => [s.start, s.end])).toEqual([[9008, 17008], [1008, 9008], [0, 1008]])
    expect([slices.reverse().map((s) => s.text).join(''), slices[0]!.total]).toEqual([longLog, longLog.length])
    expect((await call(ak, 'task_submission_log', { submissionId: sa.submission!.id, end: -1 })).error).toContain('end')

    // Teacher view: a chosen student, everyone, trial runs, overview, any log.
    const one = (await call<{ total: number; items: { score: number; userId: string }[] }>(tk, 'task_submissions', { taskId: task.id, userId: bUser })).ok!
    expect([one.total, one.items[0]!.score]).toEqual([1, 0.9])
    expect((await call<{ total: number }>(tk, 'task_submissions', { taskId: task.id, all: true })).ok!.total).toBe(2)
    expect((await call<{ total: number }>(tk, 'task_submissions', { taskId: task.id, trial: true })).ok!.total).toBe(1)
    expect((await call<Slice>(tk, 'task_submission_log', { submissionId: sb.submission!.id })).ok!.text).toBe('secret of b')
    const ov = (await call<{ perUser: { best: Record<string, unknown> }[] }>(tk, 'task_overview', { taskId: task.id })).ok!
    expect(ov.perUser.map((p) => p.best.score).sort()).toEqual([0.4, 0.9])
    expect(ov.perUser.every((p) => !('log' in p.best))).toBe(true)

    // Leaderboard: paged with the caller's own row; hidden from students when turned off.
    const lb = (await call<{ items: { score: number }[]; total: number; mine: { rank: number } | null }>(ak, 'task_leaderboard', { taskId: task.id, limit: 1 })).ok!
    expect([lb.items.map((x) => x.score), lb.total, lb.mine]).toEqual([[0.9], 1, null])
    await call(tk, 'task_update', { taskId: task.id, leaderboard: false })
    expect((await call(ak, 'task_leaderboard', { taskId: task.id })).error).toContain('not_found')

    // Unpublish: students lose it again.
    await call(tk, 'task_update', { taskId: task.id, status: 'draft' })
    expect((await call(ak, 'task_get', { taskId: task.id })).error).toContain('not_found')
  }, 30_000)
})

import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { login, uniq } from './helpers'

const BASE = 'http://localhost'
const RUNNER = { authorization: 'Bearer dev-runner-token', 'content-type': 'application/json' }

type Session = Awaited<ReturnType<typeof login>>
type Row = { id: string; name: string }

async function put(s: Session, path: string, name: string, body: string) {
  const r = await SELF.fetch(`${BASE}${path}`, {
    method: path.includes('/submissions') ? 'POST' : 'PUT',
    headers: { cookie: s.cookie, 'x-file-name': encodeURIComponent(name), 'content-type': 'text/plain', 'content-length': String(new TextEncoder().encode(body).length) },
    body,
  })
  return { status: r.status, body: (await r.json()) as { file?: Row; submission?: Row; error?: { code: string } } }
}

const attach = (s: Session, taskId: string, name: string, body = `# ${name}`) => put(s, `/api/files?parentType=task_file&parentId=${taskId}`, name, body)
const list = async (s: Session, taskId: string) => s.call<{ items: Row[] }>(`/api/files?parentType=task_file&parentId=${taskId}`)

/** A published task with a grader and hidden test data, as in the real flow (trial must pass first). */
async function publishedTask(owner: Session) {
  const { task } = (await owner.call<{ task: { id: string; version: number } }>('/api/tasks', { method: 'POST', body: { title: `Files ${uniq('t')}` } })).body
  const grader = (await put(owner, `/api/files?parentType=task&parentId=${task.id}`, 'grade.py', 'print(1)')).body.file!
  const hidden = (await put(owner, `/api/files?parentType=task&parentId=${task.id}`, 'hidden.csv', 'id,y\n1,0')).body.file!
  await owner.call(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: task.version, graderFileId: grader.id, dataFileId: hidden.id } })
  const trial = (await put(owner, `/api/tasks/${task.id}/submissions?trial=1`, 'a.py', 'x=1')).body.submission!
  await SELF.fetch(`${BASE}/api/grader/claim`, { method: 'POST', headers: RUNNER, body: JSON.stringify({ job: trial.id }) })
  await SELF.fetch(`${BASE}/api/grader/jobs/${trial.id}/result`, { method: 'POST', headers: RUNNER, body: JSON.stringify({ status: 'passed', score: 1 }) })
  const v = (await owner.call<{ task: { version: number } }>(`/api/tasks/${task.id}`)).body.task.version
  expect((await owner.call(`/api/tasks/${task.id}`, { method: 'PATCH', body: { version: v, status: 'published' } })).status).toBe(200)
  return { taskId: task.id, hidden }
}

describe('task attachments', () => {
  it('managers upload and order them; students list and download, nothing more', async () => {
    const owner = await login('teacher@example.com')
    const { taskId, hidden } = await publishedTask(owner)
    const code = (await attach(owner, taskId, 'sample.py', 'print("hello")')).body.file!
    const data = (await attach(owner, taskId, 'train.csv', 'a,b\n1,2')).body.file!
    const pdf = (await attach(owner, taskId, 'guide.pdf')).body.file!

    // Executables are refused before anything is stored.
    const exe = await attach(owner, taskId, 'setup.exe')
    expect([exe.status, exe.body.error?.code]).toEqual([415, 'unsupported_type'])

    // Upload order, then the manual order sticks.
    expect((await list(owner, taskId)).body.items.map((f) => f.name)).toEqual(['sample.py', 'train.csv', 'guide.pdf'])
    expect((await owner.call('/api/files/order', { method: 'PUT', body: { parentType: 'task_file', parentId: taskId, ids: [pdf.id, code.id, data.id] } })).status).toBe(200)
    expect((await list(owner, taskId)).body.items.map((f) => f.name)).toEqual(['guide.pdf', 'sample.py', 'train.csv'])
    // A partial or foreign list is rejected rather than half-applied.
    expect((await owner.call('/api/files/order', { method: 'PUT', body: { parentType: 'task_file', parentId: taskId, ids: [pdf.id, hidden.id, data.id] } })).status).toBe(400)

    const student = await login(uniq('fs'))
    const seen = await list(student, taskId)
    expect(seen.body.items.map((f) => f.name)).toEqual(['guide.pdf', 'sample.py', 'train.csv'])
    const dl = await SELF.fetch(`${BASE}/files/${code.id}?download=1`, { headers: { cookie: student.cookie } })
    expect([dl.status, dl.headers.get('content-disposition')?.startsWith('attachment'), await dl.text()]).toEqual([200, true, 'print("hello")'])

    // Hidden test data stays out of the attachment list and cannot be fetched.
    expect(seen.body.items.some((f) => f.id === hidden.id)).toBe(false)
    expect((await SELF.fetch(`${BASE}/files/${hidden.id}?download=1`, { headers: { cookie: student.cookie } })).status).toBe(404)
    expect((await student.call(`/api/files?parentType=task&parentId=${taskId}`)).status).toBe(404)

    // Students cannot upload, delete or reorder.
    expect((await attach(student, taskId, 'mine.py')).status).toBe(404)
    expect((await student.call(`/api/files/${code.id}`, { method: 'DELETE' })).status).toBe(404)
    expect((await student.call('/api/files/order', { method: 'PUT', body: { parentType: 'task_file', parentId: taskId, ids: [code.id, pdf.id, data.id] } })).status).toBe(404)

    // Managers delete; the change is in the activity log.
    expect((await owner.call(`/api/files/${data.id}`, { method: 'DELETE' })).status).toBe(200)
    expect((await list(student, taskId)).body.items.map((f) => f.name)).toEqual(['guide.pdf', 'sample.py'])
    const log = (await owner.call<{ items: { entityId: string; action: string; data: { name: string } }[] }>('/api/admin/activity?type=task&limit=100')).body.items.filter((a) => a.entityId === taskId)
    expect(log.map((a) => `${a.action}:${a.data.name ?? ''}`)).toEqual(expect.arrayContaining(['file_added:sample.py', 'file_removed:train.csv']))
  })

  it('attachments of a task the user cannot see are not listed or served', async () => {
    const owner = await login('teacher@example.com')
    const { task } = (await owner.call<{ task: { id: string } }>('/api/tasks', { method: 'POST', body: { title: `Draft ${uniq('t')}` } })).body
    const f = (await attach(owner, task.id, 'draft.py')).body.file!
    const student = await login(uniq('fd'))
    expect((await list(student, task.id)).status).toBe(404)
    expect((await SELF.fetch(`${BASE}/files/${f.id}`, { headers: { cookie: student.cookie } })).status).toBe(404)
  })

  it('MCP lists attachments and reads text ones with the same access', async () => {
    const owner = await login('teacher@example.com')
    const { taskId, hidden } = await publishedTask(owner)
    const code = (await attach(owner, taskId, 'starter.py', 'def solve(): ...')).body.file!
    const student = await login(uniq('fm'))
    const key = (await student.call<{ secret: string }>('/api/me/api-keys', { method: 'POST', body: { name: 'agent', scope: 'read' } })).body.secret
    const call = async (name: string, args: unknown) => {
      const r = await SELF.fetch(`${BASE}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      const res = ((await r.json()) as { result: { content: { text: string }[]; isError?: boolean } }).result
      return { error: !!res.isError, value: res.isError ? null : JSON.parse(res.content[0]!.text) }
    }
    const listed = await call('task_attachments', { taskId })
    expect(listed.value.map((f: Row) => f.name)).toEqual(['starter.py'])
    expect((await call('task_attachment_read', { taskId, fileId: code.id })).value.text).toBe('def solve(): ...')
    expect((await call('task_attachment_read', { taskId, fileId: hidden.id })).error).toBe(true)
  })
})

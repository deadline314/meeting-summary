import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import { login, projectKey, uniq } from './helpers'

const BASE = 'http://localhost'
// 1×1 PNG.
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG = Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0))

type ToolResult = { result?: { content?: { text: string }[]; isError?: boolean } }
async function call(key: string, name: string, args: unknown) {
  const r = await SELF.fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const body = (await r.json()) as ToolResult
  const text = body.result!.content![0]!.text
  return { isError: !!body.result!.isError, text, json: () => JSON.parse(text) }
}

async function setup() {
  const owner = await login(uniq('img'))
  const key = projectKey('IM')
  await owner.call('/api/projects', { method: 'POST', body: { key, name: 'images' } })
  const issue = (await owner.call<{ issue: { ref: string } }>(`/api/projects/${key}/issues`, { method: 'POST', body: { title: 'with images' } })).body.issue
  const mint = async (scope: 'read' | 'write') => (await owner.call<{ secret: string; key: { id: string } }>('/api/me/api-keys', { method: 'POST', body: { name: scope, scope } })).body
  return { owner, key, issue, write: await mint('write'), read: await mint('read') }
}

describe('MCP images', () => {
  it('stores base64 images for an issue or a project and serves them with long caching', async () => {
    const { owner, key, issue, write } = await setup()
    const up = await call(write.secret, 'issue_image_upload', { to: issue.ref, name: 'shot.png', mime: 'image/png', data: PNG_B64, alt: 'login [page]' })
    expect(up.isError).toBe(false)
    const img = up.json()
    expect(img.markdown).toBe(`![login  page](/files/${img.id})`)
    // The bytes are stored untouched.
    const res = await SELF.fetch(`${BASE}/files/${img.id}`, { headers: { cookie: owner.cookie } })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('cache-control')).toContain('immutable')
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG)
    // A browser revalidating gets 304 without a body (no storage read).
    const again = await SELF.fetch(`${BASE}/files/${img.id}`, { headers: { cookie: owner.cookie, 'if-none-match': res.headers.get('etag')! } })
    expect(again.status).toBe(304)
    // Project key = an issue not written yet; the markdown then goes into issue_create.
    const early = (await call(write.secret, 'issue_image_upload', { to: key, name: 'early.png', mime: 'image/png', data: PNG_B64 })).json()
    const created = (await call(write.secret, 'issue_create', { key, title: 'made with an image', description: `see ${early.markdown}` })).json()
    expect(created.description).toContain(`/files/${early.id}`)
    expect((await SELF.fetch(`${BASE}/files/${early.id}`, { headers: { cookie: owner.cookie } })).status).toBe(200)
    // Outsiders cannot read it.
    const outsider = await login(uniq('img-out'))
    expect((await SELF.fetch(`${BASE}/files/${early.id}`, { headers: { cookie: outsider.cookie } })).status).toBe(404)
  })

  it('refuses read keys, non-members, other formats and content that is not the promised image', async () => {
    const { issue, write, read } = await setup()
    const ro = await call(read.secret, 'issue_image_upload', { to: issue.ref, name: 'a.png', mime: 'image/png', data: PNG_B64 })
    expect(ro.isError).toBe(true)
    expect(ro.text).toContain('scope')
    const svg = await call(write.secret, 'issue_image_upload', { to: issue.ref, name: 'a.svg', mime: 'image/svg+xml', data: btoa('<svg/>') })
    expect(svg.isError).toBe(true)
    const fake = await call(write.secret, 'issue_image_upload', { to: issue.ref, name: 'a.png', mime: 'image/png', data: btoa('not an image at all') })
    expect(fake.text).toContain('unsupported_type')
    const other = await login(uniq('img-other'))
    const otherKey = (await other.call<{ secret: string }>('/api/me/api-keys', { method: 'POST', body: { name: 'w', scope: 'write' } })).body.secret
    expect((await call(otherKey, 'issue_image_upload', { to: issue.ref, name: 'a.png', mime: 'image/png', data: PNG_B64 })).text).toContain('not_found')
    expect((await call(otherKey, 'issue_image_upload', { to: issue.ref, name: 'a.png', mime: 'image/png' })).text).toContain('not_found')
  })

  it('upload links take one PUT without credentials and stop working when tampered with or revoked', async () => {
    const { owner, issue, write } = await setup()
    const link = (await call(write.secret, 'issue_image_upload', { to: issue.ref, name: 'big.png', mime: 'image/png' })).json()
    expect(link.curl).toContain(link.uploadUrl)
    const put = (url: string, body: BodyInit) => SELF.fetch(url.replace(/^https?:\/\/[^/]+/, BASE), { method: 'PUT', body })
    const ok = await put(link.uploadUrl, PNG)
    expect(ok.status).toBe(201)
    const img = (await ok.json()) as { id: string; markdown: string }
    expect(img.markdown).toBe(`![big](/files/${img.id})`)
    const issueId = (await owner.call<{ issue: { id: string } }>(`/api/issues/${issue.ref}`)).body.issue.id
    const files = await owner.call<{ items: { id: string }[] }>(`/api/files?parentType=issue&parentId=${issueId}`)
    expect(files.body.items.map((f) => f.id)).toContain(img.id)
    // Not a PNG → refused, nothing stored.
    expect((await put(link.uploadUrl, new TextEncoder().encode('<html>hello</html>'))).status).toBe(415)
    expect((await owner.call<{ items: unknown[] }>(`/api/files?parentType=issue&parentId=${issueId}`)).body.items).toHaveLength(1)
    // Tampered payload or signature.
    const token = link.uploadUrl.split('/').pop()!
    const [body, sig] = token.split('.')
    const forged = JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')))
    forged.parentId = 'someone-else'
    const forgedBody = btoa(JSON.stringify(forged)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    expect((await put(link.uploadUrl.replace(body, forgedBody), PNG)).status).toBe(404)
    expect((await put(link.uploadUrl.replace(sig, `${sig.slice(0, -2)}AA`), PNG)).status).toBe(404)
    expect((await put(`${BASE}/api/files/upload/garbage`, PNG)).status).toBe(404)
    // Revoking the key voids its links.
    await owner.call(`/api/me/api-keys/${write.key.id}`, { method: 'DELETE' })
    expect((await put(link.uploadUrl, PNG)).status).toBe(404)
  })
})

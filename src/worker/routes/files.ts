import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../context'
import { body, ctxOf, parse } from '../context'
import { badRequest } from '../lib/errors'
import { deleteFile, getFile, linkDriveFile, listFiles, readFileText, reorderFiles, serveFile, uploadFile } from '../services/files'
import { openUploadLink, uploadViaLink } from '../services/images'

export const fileRoutes = new Hono<AppEnv>()

const parentType = z.enum(['note', 'issue', 'project', 'task', 'task_asset', 'task_file', 'avatar'])

fileRoutes.get('/files', async (c) => {
  const q = parse(z.object({ parentType, parentId: z.string() }), c.req.query())
  return c.json({ items: await listFiles(ctxOf(c), q.parentType, q.parentId) })
})

/** Raw body upload: `PUT /api/files?parentType=note&parentId=…` with `x-file-name` and a Content-Length. */
fileRoutes.put('/files', async (c) => {
  const q = parse(z.object({ parentType, parentId: z.string() }), c.req.query())
  const size = Number(c.req.header('content-length'))
  const body = c.req.raw.body
  if (!body || !Number.isFinite(size) || size <= 0) throw badRequest('Content-Length and a body are required')
  const name = decodeURIComponent(c.req.header('x-file-name') ?? 'file')
  const mime = (c.req.header('content-type') ?? 'application/octet-stream').split(';')[0]!
  // A refused upload (size, quota, permission) cancels the unread body so the client gets the
  // error promptly instead of a reset connection.
  const file = await uploadFile(ctxOf(c), { ...q, name, mime, size, body }).catch(async (err) => {
    await body.cancel().catch(() => undefined)
    throw err
  })
  return c.json({ file }, 201)
})

/** Upload link from the MCP `issue_image_upload` tool: the signed token is the credential. */
fileRoutes.put('/files/upload/:token', async (c) => {
  const body = c.req.raw.body
  const size = Number(c.req.header('content-length'))
  try {
    if (!body || !Number.isFinite(size) || size <= 0) throw badRequest('Content-Length and a body are required')
    const link = await openUploadLink(c.get('db'), c.req.param('token'))
    c.set('user', link.user)
    c.set('apiKey', link.grant)
    return c.json(await uploadViaLink(ctxOf(c), link.payload, size, body), 201)
  } catch (err) {
    await body?.cancel().catch(() => undefined)
    throw err
  }
})

fileRoutes.put('/files/order', async (c) => {
  const input = await body(c, z.object({ parentType, parentId: z.string(), ids: z.array(z.string()).max(500) }))
  await reorderFiles(ctxOf(c), input.parentType, input.parentId, input.ids)
  return c.json({ ok: true })
})

fileRoutes.post('/files/drive', async (c) => {
  const input = await body(
    c,
    z.object({
      parentType,
      parentId: z.string(),
      name: z.string().min(1).max(200),
      mime: z.string().max(100).default('application/vnd.google-apps.file'),
      url: z.url().refine((u) => /^https:\/\/(drive|docs)\.google\.com\//.test(u), 'Must be a Google Drive link'),
      owner: z.string().max(200).nullable().optional(),
    }),
  )
  return c.json({ file: await linkDriveFile(ctxOf(c), input) }, 201)
})

/** Text preview for code / notebooks (first 2 MB). */
fileRoutes.get('/files/:id/text', async (c) => {
  const ctx = ctxOf(c)
  const f = await getFile(ctx, c.req.param('id'))
  return c.text(await readFileText(ctx, f))
})

fileRoutes.delete('/files/:id', async (c) => {
  await deleteFile(ctxOf(c), c.req.param('id'))
  return c.json({ ok: true })
})

/** Mounted at /files/:id (not under /api) so Markdown image links stay short. */
export const rawFileRoute = new Hono<AppEnv>().get('/:id', async (c) => serveFile(ctxOf(c), c.req.param('id'), c.req.query('download') === '1', c.req.header('if-none-match')))

import type { Ctx } from '../context'
import { requireScope } from '../context'
import type { DB } from '../db'
import { AppError } from '../lib/errors'
import { openSigned, signForKey } from './api-keys'
import { assertParent, uploadFile, type FileRow } from './files'
import { getIssue } from './issues'
import { access } from './projects'

/*
 * Images placed into issue descriptions and comments by API clients (MCP). Small images come
 * inline as base64; larger ones get a short-lived upload link so the bytes never pass through
 * the model. Browsers use the regular file upload instead (they compress before sending).
 */

/** Formats every browser shows inline; anything else is refused. */
const SIGNATURES: Record<string, (b: Uint8Array) => boolean> = {
  'image/png': (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46,
  'image/webp': (b) => ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP',
  'image/avif': (b) => ascii(b, 4, 8) === 'ftyp' && /^avi[fs]$/.test(ascii(b, 8, 12)),
}
export const IMAGE_TYPES = Object.keys(SIGNATURES) as [string, ...string[]]
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.subarray(from, to))

const MB = 1024 * 1024
/** Inline base64 stays small: it travels inside the model's context. */
export const INLINE_MAX = 4 * MB
export const LINK_TTL = 15 * 60_000

type Target = { parentType: 'issue' | 'project'; parentId: string }
type Meta = { name: string; mime: string; alt?: string }
type LinkPayload = Target & { n: string; m: string; a: string }

/** `KEY-12` → that issue; `KEY` → its project (for an issue not created yet). */
async function resolveTarget(ctx: Ctx, to: string): Promise<Target> {
  if (/-\d+$/.test(to)) return { parentType: 'issue', parentId: (await getIssue(ctx, to)).issue.id }
  return { parentType: 'project', parentId: (await access(ctx, { key: to })).project.id }
}

function checkType(mime: string) {
  if (!SIGNATURES[mime]) throw new AppError('unsupported_type', 415, `Images only: ${IMAGE_TYPES.join(', ')}`)
}

const cleanAlt = (m: Meta) =>
  (m.alt ?? m.name.replace(/\.\w+$/, ''))
    .replace(/[[\]\n]/g, ' ')
    .trim()
    .slice(0, 120)

/** What a client needs to show the image: `markdown` goes straight into a description or comment. */
function imageResult(ctx: Ctx, f: FileRow, alt: string) {
  return { id: f.id, name: f.name, size: f.size, url: `${ctx.origin}/files/${f.id}`, markdown: `![${alt}](/files/${f.id})` }
}

export async function uploadImageData(ctx: Ctx, to: string, m: Meta & { data: string }) {
  requireScope(ctx, 'write')
  checkType(m.mime)
  let bytes: Uint8Array
  try {
    bytes = Uint8Array.from(atob(m.data.replace(/^data:[^,]*,/, '').replace(/\s/g, '')), (ch) => ch.charCodeAt(0))
  } catch {
    throw new AppError('bad_request', 400, 'data must be base64')
  }
  if (!bytes.length) throw new AppError('bad_request', 400, 'data is empty')
  if (bytes.length > INLINE_MAX) throw new AppError('payload_too_large', 413, 'Too large to send inline; call again without data to get an upload link', { limit: `${INLINE_MAX / MB} MB` })
  if (!SIGNATURES[m.mime]!(bytes)) throw new AppError('unsupported_type', 415, `data is not a ${m.mime} image`)
  const target = await resolveTarget(ctx, to)
  const f = await uploadFile(ctx, { ...target, name: m.name, mime: m.mime, size: bytes.length, body: new Response(bytes).body! })
  return imageResult(ctx, f, cleanAlt(m))
}

/** A PUT link (no auth header needed) that stores one image with this key's rights. */
export async function createUploadLink(ctx: Ctx, to: string, m: Meta) {
  requireScope(ctx, 'write')
  checkType(m.mime)
  if (!ctx.apiKey) throw new AppError('bad_request', 400, 'Upload links are for API keys; the website uploads directly')
  const target = await resolveTarget(ctx, to)
  await assertParent(ctx, target.parentType, target.parentId, 'write') // fail now, not after the upload
  const payload: LinkPayload = { ...target, n: m.name.slice(0, 200), m: m.mime, a: cleanAlt(m) }
  const { token, expiresAt } = await signForKey(ctx.db, ctx.apiKey, payload, LINK_TTL)
  const uploadUrl = `${ctx.origin}/api/files/upload/${token}`
  return {
    uploadUrl,
    method: 'PUT',
    expiresAt: new Date(expiresAt).toISOString(),
    curl: `curl -fsS -T "<path to ${m.name}>" "${uploadUrl}"`,
    next: 'The PUT response is JSON with `markdown`; paste it into issue_create / issue_update description or issue_comment body.',
  }
}

/** Who a link uploads as; the route turns this into the request's user. */
export async function openUploadLink(db: DB, token: string) {
  const { user, grant, payload } = await openSigned<LinkPayload>(db, token)
  return { user, grant, payload }
}

/** Streams the PUT body into storage, after checking its first bytes really are the promised image. */
export async function uploadViaLink(ctx: Ctx, p: LinkPayload, size: number, body: ReadableStream<Uint8Array>) {
  const { head, stream, cancel } = await peek(body, 12)
  if (!SIGNATURES[p.m]!(head)) {
    await cancel()
    throw new AppError('unsupported_type', 415, `The file is not a ${p.m} image`)
  }
  const f = await uploadFile(ctx, { parentType: p.parentType, parentId: p.parentId, name: p.n, mime: p.m, size, body: stream })
  return imageResult(ctx, f, p.a)
}

/** Reads at least `n` bytes off a stream and returns them with a stream that still yields everything. */
async function peek(body: ReadableStream<Uint8Array>, n: number) {
  const reader = body.getReader()
  let head = new Uint8Array(0)
  while (head.length < n) {
    const { done, value } = await reader.read()
    if (done) break
    const next = new Uint8Array(head.length + value.length)
    next.set(head)
    next.set(value, head.length)
    head = next
  }
  const stream = new ReadableStream<Uint8Array>({
    start: (c) => void (head.length && c.enqueue(head)),
    pull: async (c) => {
      const { done, value } = await reader.read()
      if (done) c.close()
      else c.enqueue(value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return { head, stream, cancel: () => reader.cancel().catch(() => undefined) }
}

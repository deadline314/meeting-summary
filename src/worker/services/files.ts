import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Ctx } from '../context'
import { isAdmin, requireScope } from '../context'
import { files, settings } from '../db/schema'
import { newId } from '../lib/crypto'
import { AppError, badRequest, notFound } from '../lib/errors'
import { activity } from './activity'
import { getNote } from './notes'

export type FileRow = typeof files.$inferSelect
export type ParentType = FileRow['parentType']

const MB = 1024 * 1024
export const DEFAULT_LIMITS = { maxFileBytes: 50 * MB, quotaBytes: 1024 * MB }

export async function limits(ctx: Pick<Ctx, 'db'>) {
  const row = await ctx.db.select().from(settings).where(eq(settings.key, 'file_limits')).get()
  return { ...DEFAULT_LIMITS, ...((row?.value as Partial<typeof DEFAULT_LIMITS>) ?? {}) }
}

export async function usedBytes(ctx: Pick<Ctx, 'db'>, userId: string) {
  const r = await ctx.db
    .select({ n: sql<number>`coalesce(sum(${files.size}), 0)` })
    .from(files)
    .where(and(eq(files.ownerId, userId), isNull(files.deletedAt)))
    .get()
  return r?.n ?? 0
}

type ParentCheck = (ctx: Ctx, parentId: string, mode: 'read' | 'write') => Promise<void>

/** Each module registers how to authorize files attached to its objects. */
export const parentChecks: Partial<Record<ParentType, ParentCheck>> = {
  // Anyone who can read a note can attach (comment screenshots); editors use the same path for the body.
  note: async (ctx, id) => void (await getNote(ctx, id)),
  avatar: async (ctx, id, mode) => {
    if (mode === 'write' && id !== ctx.user.id) throw notFound()
  },
}

/** Permission is delegated to the parent object. Throws 404 when not allowed. */
export async function assertParent(ctx: Ctx, parentType: ParentType, parentId: string, mode: 'read' | 'write') {
  const check = parentChecks[parentType]
  if (!check) throw notFound()
  await check(ctx, parentId, mode)
}

// Task attachments are downloaded by every student: no executables, and changes go to the activity log.
const EXECUTABLE = /\.(exe|msi|dll|scr|com|bat|cmd|vbs|lnk|apk|dmg)$/i
const fileActivity = (ctx: Ctx, f: Pick<FileRow, 'parentType' | 'parentId' | 'name'>, action: 'file_added' | 'file_removed') =>
  f.parentType === 'task_file' ? [activity(ctx, { entityType: 'task', entityId: f.parentId, action, data: { name: f.name } })] : []

const SAFE_INLINE = /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain|video\/(mp4|webm))$/

export async function uploadFile(
  ctx: Ctx,
  o: { parentType: ParentType; parentId: string; name: string; mime: string; size: number; body: ReadableStream },
) {
  requireScope(ctx, 'write')
  await assertParent(ctx, o.parentType, o.parentId, 'write')
  if (o.parentType === 'task_file' && EXECUTABLE.test(o.name)) throw new AppError('unsupported_type', 415, 'Executable files are not allowed')
  const lim = await limits(ctx)
  if (o.size > lim.maxFileBytes) throw new AppError('payload_too_large', 413, 'File too large', { limit: `${Math.round(lim.maxFileBytes / MB)} MB` })
  const used = await usedBytes(ctx, ctx.user.id)
  if (used + o.size > lim.quotaBytes && !isAdmin(ctx.user)) {
    throw new AppError('quota_exceeded', 413, 'Storage quota exceeded', { used: `${Math.round(used / MB)} MB`, total: `${Math.round(lim.quotaBytes / MB)} MB` })
  }
  const id = newId()
  const r2Key = `${o.parentType}/${o.parentId}/${id}`
  // Upload first, record after: an interrupted upload never leaves a dangling row.
  await ctx.env.FILES.put(r2Key, o.body.pipeThrough(new FixedLengthStream(o.size)), {
    httpMetadata: { contentType: o.mime },
    customMetadata: { name: o.name, owner: ctx.user.id },
  })
  const row: FileRow = {
    id,
    ownerId: ctx.user.id,
    r2Key,
    name: o.name.slice(0, 200),
    mime: o.mime,
    size: o.size,
    kind: o.mime.startsWith('image/') ? 'image' : 'file',
    parentType: o.parentType,
    parentId: o.parentId,
    driveUrl: null,
    driveOwner: null,
    status: 'ready',
    position: null,
    createdAt: Date.now(),
    deletedAt: null,
  }
  try {
    await ctx.db.batch([ctx.db.insert(files).values(row), ...fileActivity(ctx, row, 'file_added')])
  } catch (err) {
    await ctx.env.FILES.delete(r2Key).catch(() => undefined)
    throw err
  }
  return row
}

export async function linkDriveFile(ctx: Ctx, o: { parentType: ParentType; parentId: string; name: string; mime: string; url: string; owner?: string | null }) {
  requireScope(ctx, 'write')
  await assertParent(ctx, o.parentType, o.parentId, 'write')
  const row: FileRow = {
    id: newId(),
    ownerId: ctx.user.id,
    r2Key: '',
    name: o.name.slice(0, 200),
    mime: o.mime,
    size: 0,
    kind: 'drive',
    parentType: o.parentType,
    parentId: o.parentId,
    driveUrl: o.url,
    driveOwner: o.owner ?? null,
    status: 'ready',
    position: null,
    createdAt: Date.now(),
    deletedAt: null,
  }
  await ctx.db.batch([ctx.db.insert(files).values(row), ...fileActivity(ctx, row, 'file_added')])
  return row
}

export async function listFiles(ctx: Ctx, parentType: ParentType, parentId: string) {
  await assertParent(ctx, parentType, parentId, 'read')
  return ctx.db
    .select()
    .from(files)
    .where(and(eq(files.parentType, parentType), eq(files.parentId, parentId), isNull(files.deletedAt)))
    .orderBy(sql`${files.position} is null`, files.position, files.createdAt)
    .all()
}

/** Sets the manual order of a parent's files; `ids` must be exactly its current files. */
export async function reorderFiles(ctx: Ctx, parentType: ParentType, parentId: string, ids: string[]) {
  requireScope(ctx, 'write')
  await assertParent(ctx, parentType, parentId, 'write')
  const current = await ctx.db
    .select({ id: files.id })
    .from(files)
    .where(and(eq(files.parentType, parentType), eq(files.parentId, parentId), isNull(files.deletedAt)))
    .all()
  const known = new Set(current.map((f) => f.id))
  if (new Set(ids).size !== ids.length || ids.length !== known.size || !ids.every((id) => known.has(id))) throw badRequest('ids must list every file exactly once')
  if (!ids.length) return
  // One statement: position = index in `ids`.
  const pos = sql.join(ids.map((id, i) => sql`when ${id} then ${i}`), sql` `)
  await ctx.db.update(files).set({ position: sql`case ${files.id} ${pos} end` }).where(inArray(files.id, ids))
}

export async function getFile(ctx: Ctx, id: string) {
  const f = await ctx.db.select().from(files).where(eq(files.id, id)).get()
  if (!f || f.deletedAt) throw notFound()
  await assertParent(ctx, f.parentType, f.parentId, 'read')
  return f
}

/** Streams a stored object. Unsafe types are forced to download so they can't run as HTML on our origin. */
/**
 * Streams a stored object. Unsafe types are forced to download so they can't run as HTML on our origin.
 * Stored files never change (a new upload gets a new id), so browsers keep them for a year and a
 * revalidation is answered without touching storage: fewer requests and no repeat bandwidth.
 */
export async function serveFile(ctx: Ctx, id: string, download: boolean, ifNoneMatch?: string) {
  const f = await getFile(ctx, id)
  if (f.kind === 'drive') return Response.redirect(f.driveUrl!, 302)
  const etag = `"${f.id}"`
  const cache = { 'cache-control': 'private, max-age=31536000, immutable', etag }
  if (ifNoneMatch?.split(',').some((t) => t.trim().replace(/^W\//, '') === etag)) return new Response(null, { status: 304, headers: cache })
  const obj = await ctx.env.FILES.get(f.r2Key)
  if (!obj) throw notFound()
  const inline = !download && SAFE_INLINE.test(f.mime)
  return new Response(obj.body, {
    headers: {
      ...cache,
      'content-type': inline ? f.mime : 'application/octet-stream',
      'content-length': String(obj.size),
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    },
  })
}

export async function readFileText(ctx: Pick<Ctx, 'env'>, f: FileRow, maxBytes = 2 * MB) {
  const obj = await ctx.env.FILES.get(f.r2Key, { range: { offset: 0, length: maxBytes } })
  return obj ? await obj.text() : ''
}

export async function deleteFile(ctx: Ctx, id: string) {
  requireScope(ctx, 'write')
  const f = await getFile(ctx, id)
  if (f.ownerId !== ctx.user.id && !isAdmin(ctx.user)) throw notFound()
  await ctx.db.batch([ctx.db.update(files).set({ deletedAt: Date.now() }).where(eq(files.id, id)), ...fileActivity(ctx, f, 'file_removed')])
  // Drive links only drop our pointer; the user's Drive file is never touched.
  if (f.kind !== 'drive') ctx.waitUntil(ctx.env.FILES.delete(f.r2Key).catch(() => undefined))
}

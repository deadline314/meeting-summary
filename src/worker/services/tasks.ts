import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm'
import type { Ctx } from '../context'
import { isAdmin, requireScope } from '../context'
import { files, issues, issueTasks, notifications, projects, references, submissions, taskAudience, tasks, users, type ResultDetail } from '../db/schema'
import { newId } from '../lib/crypto'
import { AppError, badRequest, conflict, notFound } from '../lib/errors'
import { activity } from './activity'
import { parentChecks, uploadFile } from './files'
import { SYSTEM_ACTOR, notify } from './notify'
import { readSettings } from './site'
import { visibleProjectIds } from './projects'
import { dispatchGrading } from './grader'
import { errorFields, log } from '../lib/log'

export type Task = typeof tasks.$inferSelect
export type Submission = typeof submissions.$inferSelect

export type TaskInput = {
  title: string
  description?: string
  opensAt?: number | null
  dueAt?: number | null
  projectId?: string | null
  submitKind?: 'file' | 'code'
  accept?: string
  maxBytes?: number
  dailyLimit?: number
  leaderboard?: boolean
  higherIsBetter?: boolean
  image?: string
  requirements?: string
  timeoutSec?: number
  memoryMb?: number
  graderFileId?: string | null
  dataFileId?: string | null
  audience?: Audience
}

/** `all`, or only these users and the members of these projects (MS-68). */
export type Audience = { mode: 'all' | 'assigned'; userIds: string[]; projectIds: string[] }

/**
 * SQL condition on `tasks`: the task is for everyone, or `userId` is assigned to it directly or
 * through a project they belong to. Managers bypass it (they see every task).
 */
export const inAudience = (userId: string) =>
  sql`(${tasks.audience} = 'all' or exists (select 1 from task_audience a where a.task_id = ${tasks.id} and (
    (a.kind = 'user' and a.target_id = ${userId})
    or (a.kind = 'project' and a.target_id in (select m.project_id from project_members m where m.user_id = ${userId})))))`

/** Whether `userId` is in the task's audience (managers count as always in). */
async function assignedTo(ctx: Pick<Ctx, 'db'>, t: Pick<Task, 'id' | 'audience'>, user: Ctx['user']) {
  if (t.audience === 'all' || isAdmin(user)) return true
  return !!(await ctx.db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.id, t.id), inAudience(user.id))).get())
}

async function canSee(ctx: Ctx, t: Task) {
  return seeable(ctx, t, isAdmin(ctx.user) ? [] : await visibleProjectIds(ctx)) && (await assignedTo(ctx, t, ctx.user))
}

/** Same rule as `canSee` minus the audience, for many tasks at once: pair it with `inAudience` in the query. */
export function seeable(ctx: Pick<Ctx, 'user'>, t: Pick<Task, 'status' | 'projectId'>, visibleProjects: string[]) {
  if (isAdmin(ctx.user)) return true
  if (t.status !== 'published') return false
  return !t.projectId || visibleProjects.includes(t.projectId)
}

export async function getTask(ctx: Ctx, id: string) {
  const t = await ctx.db.select().from(tasks).where(eq(tasks.id, id)).get()
  // A task in the trash is gone for everyone, managers included, until it is restored.
  if (!t || t.deletedAt || !(await canSee(ctx, t))) throw notFound()
  return t
}

/** What students may see: no grader/data file ids. */
export function taskDto(ctx: Ctx, t: Task) {
  const admin = isAdmin(ctx.user)
  const now = Date.now()
  const open = t.status === 'published' && (!t.opensAt || t.opensAt <= now) && (!t.dueAt || t.dueAt > now)
  const base = { ...t, open, canManage: admin }
  if (admin) return base
  const { graderFileId: _g, dataFileId: _d, requirements: _r, ...pub } = base
  return pub
}

/** Everyone in an `assigned` task's audience: direct users plus project members, active only. */
async function audienceMembers(ctx: Pick<Ctx, 'db'>, taskId: string) {
  const rows = await ctx.db.all<{ id: string }>(sql`
    select u.id from users u where u.status = 'active' and u.id in (
      select a.target_id from task_audience a where a.task_id = ${taskId} and a.kind = 'user'
      union select m.user_id from project_members m join task_audience a on a.kind = 'project' and a.target_id = m.project_id where a.task_id = ${taskId})`)
  return rows.map((r) => r.id)
}

/**
 * A task with who it is for. Managers get the picked users and projects and everyone they add up
 * to; others only learn whether it is for everyone or assigned (to them, since they can see it).
 */
export async function taskDetail(ctx: Ctx, t: Task) {
  const dto = taskDto(ctx, t)
  if (!isAdmin(ctx.user) || t.audience === 'all') return { ...dto, assignees: null }
  const [picked, memberIds] = await Promise.all([
    ctx.db.select({ kind: taskAudience.kind, id: taskAudience.targetId }).from(taskAudience).where(eq(taskAudience.taskId, t.id)).all(),
    audienceMembers(ctx, t.id),
  ])
  const projectIds = picked.filter((p) => p.kind === 'project').map((p) => p.id)
  const named = projectIds.length ? await ctx.db.select({ id: projects.id, key: projects.key, name: projects.name }).from(projects).where(inArray(projects.id, projectIds)).all() : []
  return { ...dto, assignees: { userIds: picked.filter((p) => p.kind === 'user').map((p) => p.id), projects: named, memberIds } }
}

/** Checks the picked users and projects exist; returns the rows that replace the task's audience. */
async function audienceRows(ctx: Ctx, taskId: string, a: Audience) {
  if (a.mode === 'all') return []
  if (!a.userIds.length && !a.projectIds.length) throw new AppError('validation', 400, 'Pick at least one person or project', { field: 'audience' })
  const userIds = [...new Set(a.userIds)]
  const projectIds = [...new Set(a.projectIds)]
  const [u, p] = await Promise.all([
    userIds.length ? ctx.db.select({ id: users.id }).from(users).where(inArray(users.id, userIds)).all() : [],
    projectIds.length ? visibleProjectIds(ctx) : Promise.resolve([] as string[]),
  ])
  if (u.length !== userIds.length) throw badRequest('Unknown user in audience')
  if (projectIds.some((id) => !p.includes(id))) throw badRequest('Unknown project in audience')
  return [...userIds.map((targetId) => ({ taskId, kind: 'user' as const, targetId })), ...projectIds.map((targetId) => ({ taskId, kind: 'project' as const, targetId }))]
}

function audienceSwap(ctx: Ctx, taskId: string, rows: (typeof taskAudience.$inferInsert)[], when: SQL) {
  const values = sql.join(rows.map((r) => sql`(${r.taskId}, ${r.kind}, ${r.targetId})`), sql`, `)
  return [
    ctx.db.delete(taskAudience).where(and(eq(taskAudience.taskId, taskId), when)),
    ...(rows.length ? [ctx.db.insert(taskAudience).select(sql`select * from (values ${values}) where ${when}`)] : []),
  ]
}

function requireAdmin(ctx: Ctx) {
  if (!isAdmin(ctx.user)) throw notFound()
}

export async function createTask(ctx: Ctx, input: TaskInput) {
  requireScope(ctx, 'write')
  requireAdmin(ctx)
  const def = (await readSettings(ctx)).grading_defaults
  const now = Date.now()
  const id = newId()
  const picked = input.audience ? await audienceRows(ctx, id, input.audience) : []
  const t: Task = {
    id,
    title: input.title,
    description: input.description ?? '',
    status: 'draft',
    opensAt: input.opensAt ?? null,
    dueAt: input.dueAt ?? null,
    projectId: input.projectId ?? null,
    audience: picked.length ? 'assigned' : 'all',
    submitKind: input.submitKind ?? 'file',
    accept: input.accept ?? '',
    maxBytes: input.maxBytes ?? def.maxBytes,
    dailyLimit: input.dailyLimit ?? def.dailyLimit,
    leaderboard: input.leaderboard ?? true,
    higherIsBetter: input.higherIsBetter ?? true,
    graderFileId: input.graderFileId ?? null,
    dataFileId: input.dataFileId ?? null,
    image: input.image ?? 'python:3.12-slim',
    requirements: input.requirements ?? '',
    timeoutSec: input.timeoutSec ?? def.timeoutSec,
    memoryMb: input.memoryMb ?? def.memoryMb,
    trialPassedAt: null,
    deletedAt: null,
    createdBy: ctx.user.id,
    createdAt: now,
    updatedAt: now,
    version: 1,
  }
  await ctx.db.batch([
    ctx.db.insert(tasks).values(t),
    ...(picked.length ? [ctx.db.insert(taskAudience).values(picked)] : []),
    activity(ctx, { entityType: 'task', entityId: t.id, action: 'created', data: { title: t.title, audience: t.audience } }),
  ])
  return t
}

const GRADING_FIELDS = ['graderFileId', 'dataFileId', 'image', 'requirements', 'timeoutSec', 'memoryMb'] as const

export async function updateTask(ctx: Ctx, id: string, version: number, patch: Partial<TaskInput> & { status?: Task['status']; regradeAll?: boolean }) {
  requireScope(ctx, 'write')
  requireAdmin(ctx)
  const t = await getTask(ctx, id)
  const { regradeAll, audience, ...fields } = patch
  const picked = audience && (await audienceRows(ctx, id, audience))
  const old = picked ? await ctx.db.select().from(taskAudience).where(eq(taskAudience.taskId, id)).all() : []
  const key = (r: { kind: string; targetId: string }) => `${r.kind}:${r.targetId}`
  const audienceChanged = !!picked && (picked.length !== old.length || picked.some((r) => !old.some((o) => key(o) === key(r))))
  // Who already had the task (published and assigned), so only newcomers are notified.
  const hadIt = t.status === 'published' && t.audience === 'assigned' ? await audienceMembers(ctx, id) : []
  const gradingChanged = GRADING_FIELDS.some((k) => k in fields && fields[k] !== t[k])
  if (fields.status === 'published' && t.status !== 'published' && (!t.trialPassedAt || gradingChanged)) {
    throw new AppError('trial_required', 422, 'Run a passing trial submission first')
  }
  const next = {
    ...fields,
    ...(picked && { audience: picked.length ? ('assigned' as const) : ('all' as const) }),
    ...(gradingChanged && { trialPassedAt: null }),
    updatedAt: Date.now(),
    version: t.version + 1,
  }
  const res = await ctx.db.batch([
    ctx.db.update(tasks).set(next).where(and(eq(tasks.id, id), eq(tasks.version, version))),
    // The audience is only replaced when the update above went through (a conflicting save leaves it).
    ...(picked ? audienceSwap(ctx, id, picked, sql`exists (select 1 from tasks where id = ${id} and version = ${next.version} and updated_at = ${next.updatedAt})`) : []),
    activity(ctx, {
      entityType: 'task',
      entityId: id,
      action: fields.status === 'published' && t.status !== 'published' ? 'published' : 'updated',
      data: { title: fields.title ?? t.title },
    }),
    ...(audienceChanged
      ? [
          activity(ctx, {
            entityType: 'task',
            entityId: id,
            action: picked.length ? 'assigned' : 'assigned_all',
            data: { title: fields.title ?? t.title, users: picked.filter((r) => r.kind === 'user').length, projects: picked.filter((r) => r.kind === 'project').length },
          }),
        ]
      : []),
  ])
  if (res[0].meta.changes === 0) throw conflict()
  const updated = { ...t, ...next } as Task
  if (updated.status === 'published' && updated.audience === 'assigned' && (audienceChanged || t.status !== 'published')) notifyAssigned(ctx, updated, hadIt)
  if (regradeAll) await regrade(ctx, updated)
  return updated
}

/** Tells people newly assigned to a published task about it. Never fails the save. */
function notifyAssigned(ctx: Ctx, t: Task, except: string[]) {
  ctx.waitUntil(
    audienceMembers(ctx, t.id)
      .then((ids) => notify(ctx, ids.filter((x) => !except.includes(x)), { type: 'task_assigned', entityType: 'task', entityId: t.id, data: { title: t.title } }))
      .catch((err) => log('warn', 'task_assigned notify failed', { taskId: t.id, ...errorFields(err) })),
  )
}

async function regrade(ctx: Ctx, t: Task) {
  const rows = await ctx.db.select({ id: submissions.id }).from(submissions).where(and(eq(submissions.taskId, t.id), eq(submissions.isTrial, false))).all()
  if (!rows.length) return
  await ctx.db
    .update(submissions)
    .set({ status: 'queued', score: null, message: null, details: null, log: null, runId: null, startedAt: null, finishedAt: null })
    .where(inArray(submissions.id, rows.map((r) => r.id)))
  for (const r of rows) ctx.waitUntil(dispatchGrading(ctx.env, r.id, ctx.origin))
}

export type TaskListQuery = {
  /** `active`: no deadline or not yet due; `ended`: past due. Omitted: both, active order. */
  phase?: 'active' | 'ended'
  /** Title contains this (case-insensitive). */
  q?: string
  publishedOnly?: boolean
  offset?: number
  limit?: number
}

/** One page of the tasks the caller can see, soonest deadline first (latest first once ended), with their best result. */
export async function listTasks(ctx: Ctx, o: TaskListQuery = {}) {
  const admin = isAdmin(ctx.user)
  const now = Date.now()
  const limit = o.limit ?? 30
  const visible = admin ? [] : await visibleProjectIds(ctx)
  const where = and(
    isNull(tasks.deletedAt),
    admin && !o.publishedOnly ? sql`${tasks.status} != 'archived'` : eq(tasks.status, 'published'),
    admin ? undefined : or(isNull(tasks.projectId), visible.length ? inArray(tasks.projectId, visible) : sql`0`),
    admin ? undefined : inAudience(ctx.user.id),
    o.phase === 'active' ? or(isNull(tasks.dueAt), gt(tasks.dueAt, now)) : o.phase === 'ended' ? lte(tasks.dueAt, now) : undefined,
    o.q ? sql`instr(lower(${tasks.title}), ${o.q.toLowerCase()}) > 0` : undefined,
  )
  const order = o.phase === 'ended' ? [desc(tasks.dueAt), desc(tasks.createdAt)] : [sql`${tasks.dueAt} is null`, asc(tasks.dueAt), desc(tasks.createdAt)]
  const [rows, count] = await Promise.all([
    ctx.db.select().from(tasks).where(where).orderBy(...order).limit(limit).offset(o.offset ?? 0).all(),
    ctx.db.select({ n: sql<number>`count(*)` }).from(tasks).where(where).get(),
  ])
  const mine = rows.length
    ? await ctx.db
        .select({ taskId: submissions.taskId, status: submissions.status, score: submissions.score, createdAt: submissions.createdAt })
        .from(submissions)
        .where(and(eq(submissions.userId, ctx.user.id), eq(submissions.isTrial, false), inArray(submissions.taskId, rows.map((r) => r.id))))
        .all()
    : []
  return { items: rows.map((t) => ({ ...taskDto(ctx, t), best: bestOf(t, mine.filter((m) => m.taskId === t.id)) })), total: count?.n ?? 0 }
}

type Scored = { status: string; score: number | null; createdAt: number }

/** Best = passed with the best score (ties → earliest); else the latest attempt. */
export function bestOf(t: Pick<Task, 'higherIsBetter'>, rows: Scored[]) {
  if (!rows.length) return null
  const passed = rows.filter((r) => r.status === 'passed')
  if (passed.length) {
    return [...passed].sort((a, b) => {
      const d = (b.score ?? -Infinity) - (a.score ?? -Infinity)
      return (t.higherIsBetter ? d : -d) || a.createdAt - b.createdAt
    })[0]!
  }
  return [...rows].sort((a, b) => b.createdAt - a.createdAt)[0]!
}

/** The caller's best real submission for one task and how many they made. */
export async function myBest(ctx: Ctx, t: Task) {
  const mine = await ctx.db
    .select({ status: submissions.status, score: submissions.score, createdAt: submissions.createdAt })
    .from(submissions)
    .where(and(eq(submissions.taskId, t.id), eq(submissions.userId, ctx.user.id), eq(submissions.isTrial, false)))
    .all()
  return { best: bestOf(t, mine), attempts: mine.length }
}

// ---------- submissions ----------

const DAY = 86400_000

export async function submit(ctx: Ctx, taskId: string, o: { name: string; mime: string; size: number; body: ReadableStream; trial?: boolean }) {
  requireScope(ctx, 'write')
  const t = await getTask(ctx, taskId)
  const trial = !!o.trial
  if (trial) requireAdmin(ctx)
  const now = Date.now()
  if (!trial) {
    const open = t.status === 'published' && (!t.opensAt || t.opensAt <= now) && (!t.dueAt || t.dueAt > now)
    if (!open) throw new AppError('submission_closed', 422, 'Task is not accepting submissions')
    const since = now - DAY
    const recent = await ctx.db
      .select({ createdAt: submissions.createdAt })
      .from(submissions)
      .where(and(eq(submissions.taskId, taskId), eq(submissions.userId, ctx.user.id), eq(submissions.isTrial, false), gte(submissions.createdAt, since)))
      .orderBy(asc(submissions.createdAt))
      .all()
    if (recent.length >= t.dailyLimit) {
      const nextAt = recent[0]!.createdAt + DAY
      throw new AppError('daily_limit', 429, 'Daily submission limit reached', { time: new Date(nextAt).toISOString() })
    }
  }
  if (o.size > t.maxBytes) throw new AppError('payload_too_large', 413, 'File too large', { limit: `${Math.round(t.maxBytes / 1024 / 1024)} MB` })
  if (t.accept && !trial) {
    const ok = t.accept.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean).some((ext) => o.name.toLowerCase().endsWith(ext))
    if (!ok) throw new AppError('unsupported_type', 415, `Accepted: ${t.accept}`)
  }
  const id = newId()
  // The submission row exists (queued) before the file so the parent check can find it.
  await ctx.db.insert(submissions).values({ id, taskId, userId: ctx.user.id, fileId: '', isTrial: trial, status: 'queued', createdAt: now })
  try {
    const f = await uploadFile(ctx, { parentType: 'submission', parentId: id, name: o.name, mime: o.mime, size: o.size, body: o.body })
    await ctx.db.batch([
      ctx.db.update(submissions).set({ fileId: f.id }).where(eq(submissions.id, id)),
      activity(ctx, { entityType: 'submission', entityId: id, action: trial ? 'trial' : 'submitted', data: { taskId, title: t.title } }),
    ])
  } catch (err) {
    await ctx.db.delete(submissions).where(eq(submissions.id, id))
    throw err
  }
  ctx.waitUntil(dispatchGrading(ctx.env, id, ctx.origin))
  return (await ctx.db.select().from(submissions).where(eq(submissions.id, id)).get())!
}

/** Own submissions by default; `all` or another student's `userId` needs a task manager. */
export async function listSubmissions(ctx: Ctx, taskId: string, o: { all: boolean; userId?: string; trial?: boolean; limit?: number; offset?: number }) {
  const t = await getTask(ctx, taskId)
  const userId = o.all ? undefined : (o.userId ?? ctx.user.id)
  if (userId !== ctx.user.id) requireAdmin(ctx)
  const where = and(
    eq(submissions.taskId, taskId),
    userId ? eq(submissions.userId, userId) : undefined,
    o.trial === undefined ? undefined : eq(submissions.isTrial, o.trial),
  )
  const [rows, total] = await Promise.all([
    ctx.db.select().from(submissions).where(where).orderBy(desc(submissions.createdAt)).limit(o.limit ?? 50).offset(o.offset ?? 0).all(),
    ctx.db.select({ n: sql<number>`count(*)` }).from(submissions).where(where).get(),
  ])
  // File name and size, so the client can offer the data viewer for tables.
  const ids = rows.map((r) => r.fileId).filter(Boolean)
  const meta = ids.length ? await ctx.db.select({ id: files.id, name: files.name, size: files.size }).from(files).where(inArray(files.id, ids)).all() : []
  const by = new Map(meta.map((m) => [m.id, m]))
  return { task: t, items: rows.map((r) => ({ ...r, fileName: by.get(r.fileId)?.name ?? null, fileSize: by.get(r.fileId)?.size ?? null })), total: total?.n ?? 0 }
}

export async function leaderboard(ctx: Ctx, taskId: string, page: { offset: number; limit: number } = { offset: 0, limit: 50 }) {
  const t = await getTask(ctx, taskId)
  if (!t.leaderboard && !isAdmin(ctx.user)) throw notFound()
  const rows = await ctx.db
    .select({ userId: submissions.userId, status: submissions.status, score: submissions.score, createdAt: submissions.createdAt })
    .from(submissions)
    .where(and(eq(submissions.taskId, taskId), eq(submissions.isTrial, false), eq(submissions.status, 'passed')))
    .all()
  const ranked = ranking(t, rows)
  // One page, plus the caller's own row so it can be pinned when it falls outside the page.
  return { items: ranked.slice(page.offset, page.offset + page.limit), total: ranked.length, mine: ranked.find((r) => r.userId === ctx.user.id) ?? null }
}

/** Each user's best passed result, best first (ties → earliest), numbered from 1. */
export function ranking(t: Pick<Task, 'higherIsBetter'>, passed: (Scored & { userId: string })[]) {
  const by = new Map<string, Scored[]>()
  for (const r of passed) by.set(r.userId, [...(by.get(r.userId) ?? []), r])
  const entries = [...by].map(([userId, list]) => ({ userId, ...bestOf(t, list)!, attempts: list.length }))
  entries.sort((a, b) => {
    const d = (b.score ?? -Infinity) - (a.score ?? -Infinity)
    return (t.higherIsBetter ? d : -d) || a.createdAt - b.createdAt
  })
  return entries.map((e, i) => ({ rank: i + 1, ...e }))
}

export const LOG_CHUNK = 8000

/**
 * One piece of a submission's grading log, ending at character `end` (default: the end), so a long
 * log is read a piece at a time instead of whole. Only the submitter and admins may read it.
 */
export async function submissionLog(ctx: Ctx, id: string, end?: number) {
  const s = await ctx.db
    .select({ userId: submissions.userId, taskId: submissions.taskId, total: sql<number>`coalesce(length(${submissions.log}), 0)` })
    .from(submissions)
    .where(eq(submissions.id, id))
    .get()
  if (!s || (s.userId !== ctx.user.id && !isAdmin(ctx.user))) throw notFound()
  await getTask(ctx, s.taskId)
  const stop = Math.min(end ?? s.total, s.total)
  const start = Math.max(0, stop - LOG_CHUNK)
  const row = await ctx.db
    .select({ text: sql<string>`coalesce(substr(${submissions.log}, ${start + 1}, ${stop - start}), '')` })
    .from(submissions)
    .where(eq(submissions.id, id))
    .get()
  return { text: row?.text ?? '', start, end: stop, total: s.total }
}

/** Admin overview: per-student best, failure reasons, who hasn't submitted. */
export async function taskOverview(ctx: Ctx, taskId: string) {
  requireAdmin(ctx)
  const t = await getTask(ctx, taskId)
  const subs = await ctx.db.select().from(submissions).where(and(eq(submissions.taskId, taskId), eq(submissions.isTrial, false))).all()
  const assigned = t.audience === 'assigned' ? await audienceMembers(ctx, t.id) : null
  const students = (await ctx.db.select({ id: users.id }).from(users).where(and(eq(users.role, 'student'), eq(users.status, 'active'))).all()).filter((u) => !assigned || assigned.includes(u.id))
  const by = new Map<string, Submission[]>()
  for (const s of subs) by.set(s.userId, [...(by.get(s.userId) ?? []), s])
  const reasons = new Map<string, number>()
  for (const s of subs) if (s.status !== 'passed' && s.message) reasons.set(s.message, (reasons.get(s.message) ?? 0) + 1)
  return {
    perUser: [...by].map(([userId, list]) => ({ userId, best: bestOf(t, list), attempts: list.length })),
    notSubmitted: students.map((s) => s.id).filter((id) => !by.has(id)),
    reasons: [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([message, count]) => ({ message, count })),
  }
}

// ---------- grading results (called by the grader route) ----------

export type GradeResult = { status: 'passed' | 'failed' | 'error' | 'timeout'; score: number | null; message: string | null; details: ResultDetail[] | null; log: string | null }

export async function recordResult(ctx: Pick<Ctx, 'db' | 'env' | 'waitUntil'>, submissionId: string, r: GradeResult) {
  const s = await ctx.db.select().from(submissions).where(eq(submissions.id, submissionId)).get()
  if (!s) throw notFound()
  const now = Date.now()
  await ctx.db.batch([
    ctx.db
      .update(submissions)
      .set({ status: r.status, score: r.score, message: r.message?.slice(0, 2000) ?? null, details: r.details?.slice(0, 500) ?? null, log: r.log?.slice(-20_000) ?? null, finishedAt: now })
      .where(eq(submissions.id, submissionId)),
    ...(s.isTrial && r.status === 'passed' ? [ctx.db.update(tasks).set({ trialPassedAt: now }).where(eq(tasks.id, s.taskId))] : []),
  ])
  const t = await ctx.db.select({ id: tasks.id, title: tasks.title, audience: tasks.audience, deletedAt: tasks.deletedAt }).from(tasks).where(eq(tasks.id, s.taskId)).get()
  const user = await ctx.db.select().from(users).where(eq(users.id, s.userId)).get()
  if (user) {
    const sys = { db: ctx.db, env: ctx.env, user: { ...user, id: SYSTEM_ACTOR }, source: 'system' as const, requestId: '', origin: '', waitUntil: ctx.waitUntil }
    // Someone taken off the task since submitting no longer hears about it (MS-68).
    if (t && !t.deletedAt && (await assignedTo(ctx, t, user))) notify(sys, [s.userId], { type: 'submission_result', entityType: 'task', entityId: s.taskId, data: { submissionId, status: r.status, title: t?.title ?? '' } })
    await activity({ db: ctx.db, user, source: 'system' }, { entityType: 'submission', entityId: submissionId, action: r.status, data: { taskId: s.taskId, title: t?.title ?? '', score: r.score ?? '' } }).run()
  }
}

// ---------- trash (MS-69) ----------

const DAY_MS = 86400_000
export const TRASH_DAYS = 30

/** What deleting a task takes with it, for the confirmation dialog and the MCP result. */
export async function taskImpact(ctx: Ctx, id: string) {
  requireAdmin(ctx)
  return impactOf(ctx, await getTask(ctx, id))
}

async function impactOf(ctx: Ctx, t: Task) {
  const [s, f, i] = await Promise.all([
    ctx.db.select({ n: sql<number>`count(*)` }).from(submissions).where(and(eq(submissions.taskId, t.id), eq(submissions.isTrial, false))).get(),
    ctx.db.select({ n: sql<number>`count(*)` }).from(files).where(and(eq(files.parentType, 'task_file'), eq(files.parentId, t.id), isNull(files.deletedAt))).get(),
    ctx.db
      .select({ n: sql<number>`count(*)` })
      .from(issueTasks)
      .innerJoin(issues, eq(issues.id, issueTasks.issueId))
      .where(and(eq(issueTasks.taskId, t.id), isNull(issues.deletedAt)))
      .get(),
  ])
  return { submissions: s?.n ?? 0, attachments: f?.n ?? 0, issues: i?.n ?? 0, trashDays: TRASH_DAYS }
}

/** Moves a task to the trash: everything hanging off it is hidden, nothing is lost until it is purged. */
export async function deleteTask(ctx: Ctx, id: string) {
  requireScope(ctx, 'write')
  requireAdmin(ctx)
  const t = await getTask(ctx, id)
  const impact = await impactOf(ctx, t)
  const now = Date.now()
  const res = await ctx.db.batch([
    ctx.db.update(tasks).set({ deletedAt: now, updatedAt: now, version: sql`${tasks.version} + 1` }).where(and(eq(tasks.id, id), isNull(tasks.deletedAt))),
    activity(ctx, { entityType: 'task', entityId: id, action: 'deleted', data: { title: t.title, ...impact } }),
  ])
  if (res[0].meta.changes === 0) throw notFound()
  return { ...impact, purgeAt: now + TRASH_DAYS * DAY_MS }
}

async function trashed(ctx: Ctx, id: string) {
  requireAdmin(ctx)
  const t = await ctx.db.select().from(tasks).where(and(eq(tasks.id, id), isNotNull(tasks.deletedAt))).get()
  if (!t) throw notFound()
  return t
}

export async function restoreTask(ctx: Ctx, id: string) {
  requireScope(ctx, 'write')
  const t = await trashed(ctx, id)
  const next = { deletedAt: null, updatedAt: Date.now(), version: t.version + 1 }
  await ctx.db.batch([
    ctx.db.update(tasks).set(next).where(eq(tasks.id, id)),
    activity(ctx, { entityType: 'task', entityId: id, action: 'restored', data: { title: t.title } }),
  ])
  return { ...t, ...next }
}

/** The trash, newest first, with when each task will be purged on its own. */
export async function deletedTasks(ctx: Ctx) {
  requireAdmin(ctx)
  const rows = await ctx.db
    .select({ id: tasks.id, title: tasks.title, status: tasks.status, deletedAt: tasks.deletedAt })
    .from(tasks)
    .where(isNotNull(tasks.deletedAt))
    .orderBy(desc(tasks.deletedAt))
    .limit(100)
    .all()
  return rows.map((r) => ({ ...r, purgeAt: r.deletedAt! + TRASH_DAYS * DAY_MS }))
}

/** Permanent delete, only from the trash (like projects: archive first). */
export async function purgeTask(ctx: Ctx, id: string) {
  requireScope(ctx, 'manage')
  const t = await trashed(ctx, id)
  await purge(ctx, t, activity(ctx, { entityType: 'task', entityId: t.id, action: 'purged', data: { title: t.title } }))
}

/**
 * Removes a task and everything that hangs off it. Stored files go first, so a failure leaves rows
 * pointing at missing objects (still in the trash, purged again next time) rather than orphaned objects.
 */
async function purge(ctx: Pick<Ctx, 'db' | 'env'>, t: Pick<Task, 'id'>, record: ReturnType<typeof activity>) {
  const subs = ctx.db.select({ id: submissions.id }).from(submissions).where(eq(submissions.taskId, t.id))
  const owned = or(
    and(inArray(files.parentType, ['task', 'task_asset', 'task_file']), eq(files.parentId, t.id)),
    and(eq(files.parentType, 'submission'), inArray(files.parentId, subs)),
  )
  const keys = (await ctx.db.select({ key: files.r2Key, kind: files.kind }).from(files).where(owned).all()).filter((f) => f.kind !== 'drive' && f.key).map((f) => f.key)
  // R2 deletes at most 1000 keys per call.
  for (let i = 0; i < keys.length; i += 1000) await ctx.env.FILES.delete(keys.slice(i, i + 1000))
  await ctx.db.batch([
    ctx.db.delete(files).where(owned),
    ctx.db.delete(submissions).where(eq(submissions.taskId, t.id)),
    ctx.db.delete(taskAudience).where(eq(taskAudience.taskId, t.id)),
    ctx.db.delete(issueTasks).where(eq(issueTasks.taskId, t.id)),
    ctx.db.delete(notifications).where(and(eq(notifications.entityType, 'task'), eq(notifications.entityId, t.id))),
    ctx.db.delete(references).where(and(eq(references.targetType, 'task'), eq(references.targetId, t.id))),
    ctx.db.delete(tasks).where(eq(tasks.id, t.id)),
    record,
  ])
}

/** Sweep: purges tasks that have been in the trash past `TRASH_DAYS`, a few per run. */
export async function purgeExpiredTasks(db: Ctx['db'], env: Env) {
  const old = await db
    .select({ id: tasks.id, title: tasks.title })
    .from(tasks)
    .where(lt(tasks.deletedAt, Date.now() - TRASH_DAYS * DAY_MS))
    .limit(10)
    .all()
  const sys = { db, env, user: { id: SYSTEM_ACTOR } as Ctx['user'], source: 'system' as const }
  for (const t of old) {
    await purge(sys, t, activity(sys, { entityType: 'task', entityId: t.id, action: 'purge_expired', data: { title: t.title, days: TRASH_DAYS } })).catch((err) =>
      log('error', 'task purge failed', { taskId: t.id, ...errorFields(err) }),
    )
  }
}

// Files attached to tasks: grader and hidden test data (`task`) are managers-only.
parentChecks.task = async (ctx, id) => {
  requireAdmin(ctx)
  await getTask(ctx, id)
}
// Description images and downloadable attachments: anyone who sees the task reads, managers write.
parentChecks.task_asset = parentChecks.task_file = async (ctx, id, mode) => {
  if (mode === 'write') requireAdmin(ctx)
  await getTask(ctx, id)
}
parentChecks.submission = async (ctx, id, mode) => {
  const s = await ctx.db.select().from(submissions).where(eq(submissions.id, id)).get()
  if (!s) throw notFound()
  if (mode === 'write' ? s.userId !== ctx.user.id : s.userId !== ctx.user.id && !isAdmin(ctx.user)) throw notFound()
  await getTask(ctx, s.taskId)
}


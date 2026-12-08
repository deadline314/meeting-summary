import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv } from '../context'
import { body, ctxOf, parse } from '../context'
import { badRequest } from '../lib/errors'
import { authenticateRunner, claim, jobFile, submitResult } from '../services/grader'
import { notesMentioning } from '../services/notes'
import { issuesLinkedToTask } from '../services/issue-tasks'
import {
  createTask,
  deleteTask,
  deletedTasks,
  getTask,
  leaderboard,
  listSubmissions,
  listTasks,
  myBest,
  purgeTask,
  restoreTask,
  submissionLog,
  submit,
  taskDetail,
  taskImpact,
  taskOverview,
  TRASH_DAYS,
  updateTask,
} from '../services/tasks'
import { refResolvers, slices } from './home'

export const taskRoutes = new Hono<AppEnv>()

const MB = 1024 * 1024
/** Task fields, shared with the MCP task tools (descriptions are for AI clients). */
export const taskFields = {
  title: z.string().trim().min(1).max(120).describe('Task title'),
  description: z.string().max(100_000).optional().describe('Markdown; ```mermaid fences render as diagrams'),
  opensAt: z.number().int().nullable().optional().describe('Unix ms when submissions open; null = right away'),
  dueAt: z.number().int().nullable().optional().describe('Unix ms deadline; null = no deadline'),
  projectId: z.string().nullable().optional().describe('Project id (from project_get) to limit the task to its members; null = everyone'),
  submitKind: z.enum(['file', 'code']).optional().describe('Upload a file, or paste code'),
  accept: z.string().max(200).optional().describe('Allowed extensions, comma-separated, e.g. ".csv,.py"; empty = any'),
  maxBytes: z.number().int().min(1024).max(100 * MB).optional().describe('Largest submission in bytes'),
  dailyLimit: z.number().int().min(1).max(1000).optional().describe('Submissions per student per 24 h'),
  leaderboard: z.boolean().optional().describe('Show a leaderboard to students'),
  higherIsBetter: z.boolean().optional().describe('Rank higher scores first'),
  image: z.string().regex(/^[\w./:-]+$/, 'Docker image name').max(200).optional().describe('Docker image the grader runs in'),
  requirements: z.string().max(5000).optional().describe('pip requirements installed before grading'),
  timeoutSec: z.number().int().min(10).max(6 * 3600).optional().describe('Grading time limit in seconds'),
  memoryMb: z.number().int().min(128).max(16384).optional().describe('Grading memory limit in MB'),
  graderFileId: z.string().nullable().optional().describe('Id of an uploaded grader script (upload on the website)'),
  dataFileId: z.string().nullable().optional().describe('Id of an uploaded hidden test-data file'),
  audience: z
    .object({
      mode: z.enum(['all', 'assigned']).describe('all = every student; assigned = only the users and project members listed'),
      userIds: z.array(z.string()).max(500).default([]).describe('User ids (from users_list)'),
      projectIds: z.array(z.string()).max(50).default([]).describe('Project ids (from projects_list): every member is assigned'),
    })
    .optional()
    .describe('Who can see and submit the task; omitted keeps the current setting (new tasks: everyone)'),
}

/** Paging and the active/ended split for task lists, shared with the MCP `tasks_list` tool. */
export const taskListQuery = {
  phase: z.enum(['active', 'ended']).optional().describe('active = no deadline or not yet due; ended = past due; omit for both'),
  q: z.string().trim().max(100).optional().describe('Only tasks whose title contains this'),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(30),
}

taskRoutes.get('/tasks', async (c) => c.json(await listTasks(ctxOf(c), parse(z.object(taskListQuery), c.req.query()))))

taskRoutes.post('/tasks', async (c) => {
  const ctx = ctxOf(c)
  return c.json({ task: await taskDetail(ctx, await createTask(ctx, await body(c, z.object(taskFields)))) }, 201)
})

// Trash (MS-69). Registered before `/tasks/:id` so `trash` is not read as an id.
taskRoutes.get('/tasks/trash', async (c) => c.json({ items: await deletedTasks(ctxOf(c)), days: TRASH_DAYS }))
taskRoutes.get('/tasks/:id/impact', async (c) => c.json(await taskImpact(ctxOf(c), c.req.param('id'))))
taskRoutes.delete('/tasks/:id', async (c) => c.json(await deleteTask(ctxOf(c), c.req.param('id'))))
taskRoutes.post('/tasks/:id/restore', async (c) => {
  const ctx = ctxOf(c)
  return c.json({ task: await taskDetail(ctx, await restoreTask(ctx, c.req.param('id'))) })
})
taskRoutes.delete('/tasks/:id/purge', async (c) => {
  await purgeTask(ctxOf(c), c.req.param('id'))
  return c.json({ ok: true })
})

taskRoutes.get('/tasks/:id', async (c) => {
  const ctx = ctxOf(c)
  const task = await getTask(ctx, c.req.param('id'))
  const [mentionedIn, linkedIssues] = await Promise.all([notesMentioning(ctx, `#[task:${task.id}]`), issuesLinkedToTask(ctx, task.id)])
  return c.json({ task: await taskDetail(ctx, task), mentionedIn, linkedIssues })
})

taskRoutes.patch('/tasks/:id', async (c) => {
  const ctx = ctxOf(c)
  const partial = Object.fromEntries(Object.entries(taskFields).map(([k, v]) => [k, v.optional()]))
  const { version, ...patch } = await body(
    c,
    z.object({ version: z.number().int(), status: z.enum(['draft', 'published', 'archived']).optional(), regradeAll: z.boolean().optional(), ...partial }),
  )
  return c.json({ task: await taskDetail(ctx, await updateTask(ctx, c.req.param('id'), version as number, patch)) })
})

/** Raw-body submission (file) — or `?code=1` with the code as the body. */
taskRoutes.post('/tasks/:id/submissions', async (c) => {
  const ctx = ctxOf(c)
  const size = Number(c.req.header('content-length'))
  const stream = c.req.raw.body
  if (!stream || !Number.isFinite(size) || size <= 0) throw badRequest('Content-Length and a body are required')
  const name = decodeURIComponent(c.req.header('x-file-name') ?? 'submission')
  const mime = (c.req.header('content-type') ?? 'application/octet-stream').split(';')[0]!
  const s = await submit(ctx, c.req.param('id'), { name, mime, size, body: stream, trial: c.req.query('trial') === '1' })
  return c.json({ submission: s }, 201)
})

taskRoutes.get('/tasks/:id/submissions', async (c) => {
  const q = parse(z.object({ all: z.coerce.boolean().optional(), trial: z.enum(['0', '1']).optional(), limit: z.coerce.number().int().min(1).max(500).default(50) }), c.req.query())
  const r = await listSubmissions(ctxOf(c), c.req.param('id'), { all: !!q.all, trial: q.trial === undefined ? undefined : q.trial === '1', limit: q.limit })
  return c.json({ items: r.items, total: r.total })
})

/** A piece of a grading log, read backwards from `end` (MS-62). */
taskRoutes.get('/submissions/:id/log', async (c) => {
  const q = parse(z.object({ end: z.coerce.number().int().min(0).optional() }), c.req.query())
  return c.json(await submissionLog(ctxOf(c), c.req.param('id'), q.end))
})

taskRoutes.get('/tasks/:id/leaderboard', async (c) => {
  const page = parse(z.object({ offset: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(200).default(50) }), c.req.query())
  return c.json(await leaderboard(ctxOf(c), c.req.param('id'), page))
})
taskRoutes.get('/tasks/:id/overview', async (c) => c.json(await taskOverview(ctxOf(c), c.req.param('id'))))

/** CSV of every student's best result (admin). */
taskRoutes.get('/tasks/:id/export.csv', async (c) => {
  const ctx = ctxOf(c)
  const o = await taskOverview(ctx, c.req.param('id'))
  const names = new Map((await ctx.db.query.users.findMany({ columns: { id: true, name: true, email: true } })).map((u) => [u.id, u]))
  const esc = (v: unknown) => `"${String(v ?? '').replaceAll('"', '""')}"`
  const rows = [['name', 'email', 'best_status', 'best_score', 'attempts']]
  for (const p of o.perUser) rows.push([names.get(p.userId)?.name ?? '', names.get(p.userId)?.email ?? '', p.best?.status ?? '', String(p.best?.score ?? ''), String(p.attempts)])
  for (const id of o.notSubmitted) rows.push([names.get(id)?.name ?? '', names.get(id)?.email ?? '', 'not_submitted', '', '0'])
  return c.body('﻿' + rows.map((r) => r.map(esc).join(',')).join('\n'), 200, {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': 'attachment; filename="results.csv"',
  })
})

// ---------- runner protocol (no session; runner-authenticated) ----------

export const graderRoutes = new Hono<AppEnv>()

const result = z.object({
  status: z.enum(['passed', 'failed', 'error', 'timeout']),
  score: z.number().finite().nullable().default(null),
  message: z.string().max(4000).nullable().default(null),
  details: z
    .array(
      z.object({
        name: z.string().max(200),
        passed: z.boolean(),
        message: z.string().max(1000).optional(),
        row: z.number().int().positive().optional(),
        column: z.string().max(200).optional(),
        level: z.enum(['error', 'warning']).optional(),
      }),
    )
    .max(500)
    .nullable()
    .default(null),
  log: z.string().max(100_000).nullable().default(null),
})

graderRoutes.post('/claim', async (c) => {
  const who = await authenticateRunner(c.env, c.req.header('authorization'))
  const { job } = await body(c, z.object({ job: z.string().nullable().default(null) }))
  return c.json({ job: await claim(c.env, who, job) })
})

graderRoutes.get('/jobs/:id/:kind', async (c) => {
  const who = await authenticateRunner(c.env, c.req.header('authorization'))
  const kind = parse(z.enum(['grader', 'data', 'submission']), c.req.param('kind'))
  return jobFile(c.env, who, c.req.param('id'), kind)
})

graderRoutes.post('/jobs/:id/result', async (c) => {
  const who = await authenticateRunner(c.env, c.req.header('authorization'))
  await submitResult(c.env, who, c.req.param('id'), await body(c, result), (p) => c.executionCtx.waitUntil(p))
  return c.json({ ok: true })
})

// ---------- dashboard, search and #[task:id] pills ----------

slices.push({
  async home(ctx) {
    return { tasks: (await listTasks(ctx, { phase: 'active', publishedOnly: true, limit: 5 })).items }
  },
  async search(ctx, q) {
    return (await listTasks(ctx, { q, limit: 6 })).items.map((t) => ({ type: 'task' as const, id: t.id, title: t.title, href: `/tasks/${t.id}` }))
  },
})

refResolvers.task = async (ctx, id) => {
  const t = await getTask(ctx, id)
  const { best } = await myBest(ctx, t)
  return { title: t.title, href: `/tasks/${id}`, best: best ? { status: best.status, score: best.score } : null }
}

import { Hono } from 'hono'
import { z } from 'zod'
import type { AppEnv, C, Ctx } from '../context'
import { requireScope } from '../context'
import { ISSUE_PRIORITIES, ISSUE_STATUSES, users } from '../db/schema'
import { AppError, notFound } from '../lib/errors'
import { errorFields, log } from '../lib/log'
import { authenticateKey } from '../services/api-keys'
import { addIssueComment, batchUpdate, createIssue, duplicateIssue, getIssue, idempotent, issueDetail, listIssues, updateIssue } from '../services/issues'
import { createNote, getNote, listNotes, noteMarkdown } from '../services/notes'
import { access, addMembers, createProject, listProjects, projectDto, setProjectState } from '../services/projects'
import { directory } from '../services/users'
import { getFile, listFiles, readFileText } from '../services/files'
import { createUploadLink, IMAGE_TYPES, INLINE_MAX, LINK_TTL, uploadImageData } from '../services/images'
import { issueTaskProgress, linkTask, unlinkTask } from '../services/issue-tasks'
import {
  createTask,
  deleteTask,
  getTask,
  LOG_CHUNK,
  leaderboard,
  listSubmissions,
  listTasks,
  myBest,
  purgeTask,
  restoreTask,
  submissionLog,
  taskDetail,
  taskOverview,
  TRASH_DAYS,
  updateTask,
  type Submission,
} from '../services/tasks'
import { taskFields, taskListQuery } from './tasks'

/*
 * Model Context Protocol over Streamable HTTP, stateless: every POST is one JSON-RPC
 * request answered with JSON (no SSE). Tools call the same services as the web UI, so
 * permissions and activity logging are identical; writes are tagged source = "mcp".
 */

type Tool = { name: string; description: string; input: z.ZodObject; run(ctx: Ctx, args: never): Promise<unknown> }

const status = z.enum(ISSUE_STATUSES)
const priority = z.enum(ISSUE_PRIORITIES)
const taskId = z.string().describe('Task id, from tasks_list')
const operationId = z.string().max(100).optional().describe('Idempotency key: retries with the same id do not repeat the write')

const tool = <T extends z.ZodObject>(name: string, description: string, input: T, run: (ctx: Ctx, args: z.infer<T>) => Promise<unknown>): Tool => ({ name, description, input, run: run as Tool['run'] })

const TOOLS: Tool[] = [
  tool('users_list', 'List members of the site (id, name, role). Use ids for assignees and mentions.', z.object({}), async (ctx) => directory(ctx)),
  tool('projects_list', 'List projects you can see, with your role and open issue counts.', z.object({}), async (ctx) => listProjects(ctx)),
  tool('project_get', 'Get one project with its members.', z.object({ key: z.string().describe('Project key, e.g. CATS') }), async (ctx, a) => {
    const { project, role } = await access(ctx, { key: a.key })
    return projectDto(ctx, project, role)
  }),
  tool(
    'project_create',
    'Create a project (you become its owner). Needs a "manage" key.',
    z.object({ key: z.string().regex(/^[A-Za-z]{2,6}$/), name: z.string().min(1).max(80), description: z.string().max(5000).optional(), operationId }),
    async (ctx, a) => idempotent(ctx, a.operationId, () => createProject(ctx, a)),
  ),
  tool(
    'project_member_add',
    'Add a member to a project you own. Needs a "manage" key.',
    z.object({ key: z.string(), userId: z.string(), role: z.enum(['viewer', 'member', 'owner']).default('member') }),
    async (ctx, a) => addMembers(ctx, a.key, [a.userId], a.role),
  ),
  tool('project_close', 'Close (or reopen) a project.', z.object({ key: z.string(), reopen: z.boolean().default(false) }), async (ctx, a) => setProjectState(ctx, a.key, a.reopen ? 'reopen' : 'close')),
  tool(
    'issues_query',
    'Search issues. Give `key` for one project, or `mine: true` for issues assigned to you across projects. One status per call keeps paging exact.',
    z.object({
      key: z.string().optional(),
      mine: z.boolean().optional(),
      status: status.optional(),
      priority: priority.optional(),
      assigneeId: z.string().optional(),
      q: z.string().max(100).optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(30),
    }),
    async (ctx, a) => {
      const r = await listIssues(ctx, { key: a.key, mine: a.mine ?? !a.key }, { status: a.status, priority: a.priority, assigneeId: a.assigneeId, q: a.q, offset: a.offset, limit: a.limit })
      return { total: r.total, items: r.items.map(({ description: _d, ...i }) => i) }
    },
  ),
  tool('issue_get', 'Get an issue by its ref (e.g. CATS-12): description, relations, sub-issues.', z.object({ ref: z.string() }), async (ctx, a) => issueDetail(ctx, a.ref)),
  tool(
    'issue_create',
    'Create an issue in a project. The description is Markdown; add images with issue_image_upload first (to: the project key).',
    z.object({
      key: z.string(),
      title: z.string().min(1).max(300),
      description: z.string().max(100_000).optional(),
      status: status.optional(),
      priority: priority.optional(),
      assigneeIds: z.array(z.string()).max(20).optional(),
      labelIds: z.array(z.string()).max(20).optional(),
      parentRef: z.string().optional(),
      dueAt: z.number().int().optional().describe('Unix ms'),
      operationId,
    }),
    async (ctx, { key, operationId: op, ...input }) => idempotent(ctx, op, () => createIssue(ctx, key, input)),
  ),
  tool(
    'issue_update',
    'Update fields of an issue. Pass `version` from issue_get to avoid overwriting someone else; omitted means "latest".',
    z.object({
      ref: z.string(),
      version: z.number().int().optional(),
      title: z.string().min(1).max(300).optional(),
      description: z.string().max(100_000).optional(),
      status: status.optional(),
      priority: priority.optional(),
      assigneeIds: z.array(z.string()).max(20).optional(),
      labelIds: z.array(z.string()).max(20).optional(),
      parentRef: z.string().nullable().optional(),
      dueAt: z.number().int().nullable().optional(),
      operationId,
    }),
    async (ctx, { ref, version, operationId: op, ...patch }) =>
      idempotent(ctx, op, async () => updateIssue(ctx, ref, version ?? (await getIssue(ctx, ref)).issue.version, patch)),
  ),
  tool(
    'issue_batch_update',
    'Apply one change to 1–50 issues. Each issue succeeds or fails on its own.',
    z.object({
      refs: z.array(z.string()).min(1).max(50),
      status: status.optional(),
      priority: priority.optional(),
      assigneeIds: z.array(z.string()).max(20).optional(),
      operationId,
    }),
    async (ctx, { refs, operationId: op, ...patch }) =>
      idempotent(ctx, op, async () => batchUpdate(ctx, await Promise.all(refs.map(async (ref) => ({ ref, version: (await getIssue(ctx, ref)).issue.version }))), patch)),
  ),
  tool(
    'issue_comment',
    'Comment on an issue (Markdown). Mention people as @[user:<id>], reference issues as #[issue:KEY-N], add images with issue_image_upload.',
    z.object({ ref: z.string(), body: z.string().min(1).max(20_000), operationId }),
    async (ctx, a) => idempotent(ctx, a.operationId, () => addIssueComment(ctx, a.ref, a.body)),
  ),
  tool(
    'issue_image_upload',
    `Store an image for an issue description or comment, then paste the returned \`markdown\` into issue_create / issue_update (description) or issue_comment (body). \`to\` is the issue ref (KEY-12), or the project key (KEY) for an issue you have not created yet. Pass \`data\` (base64, up to ${INLINE_MAX / 1024 / 1024} MB) to store it now; omit \`data\` to get an \`uploadUrl\` valid ${LINK_TTL / 60_000} minutes that takes the raw file with one PUT (e.g. curl -T) — better for local or large files, since the bytes skip your context.`,
    z.object({
      to: z.string().describe('Issue ref (KEY-12) or project key (KEY)'),
      name: z.string().min(1).max(200).describe('File name, e.g. screenshot.png'),
      mime: z.enum(IMAGE_TYPES),
      data: z
        .string()
        .max(Math.ceil((INLINE_MAX * 4) / 3) + 100)
        .optional()
        .describe('Base64 image bytes; omit to get an upload link'),
      alt: z.string().max(120).optional().describe('Alt text; defaults to the file name'),
    }),
    async (ctx, a) => (a.data ? uploadImageData(ctx, a.to, { ...a, data: a.data }) : createUploadLink(ctx, a.to, a)),
  ),
  tool(
    'issue_duplicate',
    'Copy an issue into a project (same or another). Optionally copies the whole sub-tree, attachments, labels (matched by name) and assignees (only those who can see the target).',
    z.object({ ref: z.string(), key: z.string().describe('Target project key'), title: z.string().min(1).max(300).optional(), children: z.boolean().default(false), attachments: z.boolean().default(false), labels: z.boolean().default(true), assignees: z.boolean().default(false), operationId }),
    async (ctx, { ref, operationId: op, title, ...o }) => idempotent(ctx, op, async () => duplicateIssue(ctx, ref, { ...o, title: title ?? (await getIssue(ctx, ref)).issue.title })),
  ),
  tool(
    'notes_list',
    'List meeting notes (newest first), optionally searching title and text.',
    z.object({ q: z.string().max(100).optional(), from: z.number().int().optional(), to: z.number().int().optional(), offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(100).default(20) }),
    async (ctx, a) => listNotes(ctx, a),
  ),
  tool('note_get', 'Read a meeting note as Markdown (live content, including the info header).', z.object({ id: z.string() }), async (ctx, a) => {
    const n = await getNote(ctx, a.id)
    const names = new Map((await ctx.db.select({ id: users.id, name: users.name }).from(users).all()).map((u) => [u.id, u.name]))
    return { id: n.id, title: n.title, startsAt: n.startsAt, markdown: await noteMarkdown(ctx, n, names, 'zh') }
  }),
  tool(
    'note_create',
    'Create a meeting note from the default template.',
    z.object({ title: z.string().min(1).max(120), startsAt: z.number().int().describe('Unix ms'), endsAt: z.number().int().optional(), location: z.string().max(500).optional(), attendeeIds: z.array(z.string()).max(100).optional(), operationId }),
    async (ctx, { operationId: op, ...input }) => idempotent(ctx, op, () => createNote(ctx, input, 'zh')),
  ),
  tool(
    'issue_tasks',
    "Tasks linked to an issue, with the issue owner's (first assignee, else creator) best and latest score, status, rank and score history. Others' details are only shown to admins.",
    z.object({ ref: z.string() }),
    async (ctx, a) => issueTaskProgress(ctx, a.ref),
  ),
  tool('issue_task_link', "Link a task to an issue so the issue shows the owner's submission progress.", z.object({ ref: z.string(), taskId: z.string() }), async (ctx, a) => linkTask(ctx, a.ref, a.taskId)),
  tool('issue_task_unlink', 'Remove a task link from an issue.', z.object({ ref: z.string(), taskId: z.string() }), async (ctx, a) => unlinkTask(ctx, a.ref, a.taskId)),
  tool('tasks_list', 'List tasks you can see with your best result, soonest deadline first (ended: latest first). Paged: pass offset to read on.', z.object(taskListQuery), async (ctx, a) => {
    const r = await listTasks(ctx, a)
    return { total: r.total, items: r.items.map(({ description: _d, ...t }) => t) }
  }),
  tool('task_my_submissions', 'Your submissions for a task, with status, score and failure reason.', z.object({ taskId: z.string() }), async (ctx, a) =>
    (await listSubmissions(ctx, a.taskId, { all: false, trial: false })).items.map(({ log: _l, ...s }) => s),
  ),
  tool('task_attachments', 'Files the task provides to students (sample code, data, PDFs), in display order, with download links.', z.object({ taskId: z.string() }), async (ctx, a) =>
    (await listFiles(ctx, 'task_file', a.taskId)).map((f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size, url: f.driveUrl ?? `${ctx.origin}/files/${f.id}?download=1` })),
  ),
  tool('task_attachment_read', 'Read a text attachment of a task (code, CSV, notebook): the first 2 MB.', z.object({ taskId: z.string(), fileId: z.string() }), async (ctx, a) => {
    const f = await getFile(ctx, a.fileId)
    if (f.parentType !== 'task_file' || f.parentId !== a.taskId || f.kind === 'drive') throw notFound()
    return { name: f.name, text: await readFileText(ctx, f) }
  }),
  tool('task_get', 'Get one task: Markdown description, dates, submission rules, and your best result.', z.object({ taskId }), async (ctx, a) => {
    const t = await getTask(ctx, a.taskId)
    return { ...(await taskDetail(ctx, t)), ...(await myBest(ctx, t)) }
  }),
  tool(
    'task_create',
    'Create a task as a draft (teachers only). Publish it with task_update after a passing trial run on the website.',
    z.object({ ...taskFields, operationId }),
    async (ctx, { operationId: op, ...input }) => idempotent(ctx, op, async () => taskDetail(ctx, await createTask(ctx, input))),
  ),
  tool(
    'task_update',
    'Change some fields of a task (teachers only); omitted fields stay. status publishes, unpublishes (draft) or archives it.',
    z.object({
      taskId,
      version: z.number().int().optional().describe('From task_get, to avoid overwriting someone else; omitted means "latest"'),
      ...z.object(taskFields).partial().shape,
      status: z.enum(['draft', 'published', 'archived']).optional().describe('Publishing needs a passing trial run since the last grading change'),
      regradeAll: z.boolean().optional().describe('Re-grade every submission (after fixing the grader)'),
      operationId,
    }),
    async (ctx, { taskId: id, version, operationId: op, ...patch }) =>
      idempotent(ctx, op, async () => taskDetail(ctx, await updateTask(ctx, id, version ?? (await getTask(ctx, id)).version, patch))),
  ),
  tool(
    'task_delete',
    `Delete a task (teachers only). It moves to the trash with all its submissions, grading results, leaderboard, attachments, assignees and issue links hidden; task_restore brings everything back within ${TRASH_DAYS} days, after which it is deleted for good. Returns how many submissions, attachments and linked issues went with it. permanent: true deletes a task already in the trash for good right away (stored files included; cannot be undone; needs a "manage" key).`,
    z.object({ taskId, permanent: z.boolean().default(false).describe('Delete a task that is already in the trash for good') }),
    async (ctx, a) => {
      if (!a.permanent) return { deleted: true, ...(await deleteTask(ctx, a.taskId)) }
      await purgeTask(ctx, a.taskId)
      return { purged: true }
    },
  ),
  tool('task_restore', 'Bring a deleted task back from the trash with everything it had (teachers only).', z.object({ taskId }), async (ctx, a) => taskDetail(ctx, await restoreTask(ctx, a.taskId))),
  tool(
    'task_leaderboard',
    'Ranked best passing score per student (userId → users_list for names), plus your own row.',
    z.object({ taskId, offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(200).default(50) }),
    async (ctx, { taskId: id, ...page }) => leaderboard(ctx, id, page),
  ),
  tool(
    'task_submissions',
    'Submissions with status, score, failure reason and per-test results, newest first. Yours by default; teachers may pass userId or all.',
    z.object({
      taskId,
      userId: z.string().optional().describe("A student's id (teachers only); omit for your own"),
      all: z.boolean().default(false).describe("Every student's submissions (teachers only)"),
      trial: z.boolean().default(false).describe("Teachers' trial runs instead of real submissions"),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(100).default(30),
    }),
    async (ctx, { taskId: id, ...o }) => {
      const r = await listSubmissions(ctx, id, o)
      return { total: r.total, items: r.items.map(({ log, ...s }) => ({ ...s, logLength: log?.length ?? 0 })) }
    },
  ),
  tool('task_overview', "Teachers only: each student's best result and attempts, who has not submitted, and the commonest failure reasons.", z.object({ taskId }), async (ctx, a) => {
    const o = await taskOverview(ctx, a.taskId)
    // Best rows are whole submissions; drop logs so one call stays small.
    const pick = (b: Submission | null) => b && { submissionId: b.id, status: b.status, score: b.score, message: b.message, createdAt: b.createdAt }
    return { ...o, perUser: o.perUser.map((p) => ({ ...p, best: pick(p.best as Submission | null) })) }
  }),
  tool(
    'task_submission_log',
    `Read a submission's grading log (yours, or any if you are a teacher) in slices of up to ${LOG_CHUNK} characters, starting from the end where errors usually are. Pass the returned start as end to read the slice before it; start 0 means you have reached the beginning.`,
    z.object({
      submissionId: z.string().describe('From task_submissions'),
      end: z.number().int().min(0).optional().describe('Read the slice ending at this character; omit for the end of the log'),
    }),
    async (ctx, a) => ({ submissionId: a.submissionId, ...(await submissionLog(ctx, a.submissionId, a.end)) }),
  ),
]

const WRITE_TOOLS = new Set(['project_create', 'project_member_add', 'project_close', 'issue_create', 'issue_update', 'issue_batch_update', 'issue_comment', 'issue_image_upload', 'issue_duplicate', 'note_create', 'task_create', 'task_update', 'task_delete', 'task_restore'])
const MANAGE_TOOLS = new Set(['project_create', 'project_member_add', 'project_close'])

type Rpc = { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: Record<string, unknown> }

const ok = (id: Rpc['id'], result: unknown) => ({ jsonrpc: '2.0', id: id ?? null, result })
const fail = (id: Rpc['id'], code: number, message: string) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } })

async function handle(c: C, ctx: Ctx, msg: Rpc) {
  switch (msg.method) {
    case 'initialize':
      return ok(msg.id, {
        protocolVersion: typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'lab-notes', version: c.env.APP_VERSION },
        instructions: 'Lab Notes: meeting notes, tasks and Linear-style issues. Issue refs look like KEY-12. Your access matches the website exactly.',
      })
    case 'ping':
      return ok(msg.id, {})
    case 'tools/list':
      return ok(msg.id, {
        tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.input, { io: 'input' }) })),
      })
    case 'tools/call': {
      const name = String(msg.params?.name ?? '')
      const t = TOOLS.find((x) => x.name === name)
      if (!t) return fail(msg.id, -32602, `Unknown tool ${name}`)
      try {
        if (MANAGE_TOOLS.has(name)) requireScope(ctx, 'manage')
        else if (WRITE_TOOLS.has(name)) requireScope(ctx, 'write')
        const args = t.input.safeParse(msg.params?.arguments ?? {})
        if (!args.success) return ok(msg.id, { isError: true, content: [{ type: 'text', text: `Invalid arguments: ${args.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}` }] })
        const out = await t.run(ctx, args.data as never)
        return ok(msg.id, { content: [{ type: 'text', text: JSON.stringify(out ?? { ok: true }) }] })
      } catch (err) {
        const text = err instanceof AppError ? `${err.code}: ${err.message}` : 'internal error'
        if (!(err instanceof AppError)) log('error', 'mcp tool failed', { tool: name, requestId: ctx.requestId, ...errorFields(err) })
        return ok(msg.id, { isError: true, content: [{ type: 'text', text }] })
      }
    }
    default:
      return msg.id === undefined ? null : fail(msg.id, -32601, `Method not found: ${msg.method}`)
  }
}

export const mcpRoutes = new Hono<AppEnv>()

async function serve(c: C, secret: string | undefined) {
  const auth = secret ? await authenticateKey(c.get('db'), secret, (p) => c.executionCtx.waitUntil(p)) : null
  if (!auth) return c.json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Missing or invalid API key' } }, 401, { 'www-authenticate': 'Bearer' })
  const ctx: Ctx = {
    db: c.get('db'),
    env: c.env,
    user: auth.user,
    source: 'mcp',
    requestId: c.get('requestId'),
    origin: new URL(c.req.url).origin,
    apiKey: auth.grant,
    waitUntil: (p) => c.executionCtx.waitUntil(p),
  }
  let body: Rpc | Rpc[]
  try {
    body = await c.req.json()
  } catch {
    return c.json(fail(null, -32700, 'Parse error'), 400)
  }
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map((m) => handle(c, ctx, m)))).filter(Boolean)
    return out.length ? c.json(out) : c.body(null, 202)
  }
  const out = await handle(c, ctx, body)
  return out ? c.json(out) : c.body(null, 202)
}

const bearer = (c: C) => c.req.header('authorization')?.replace(/^Bearer\s+/i, '')
mcpRoutes.post('/', (c) => serve(c, bearer(c)))
/** URL-embedded key for clients that can only take a URL (keep it private, like a password). */
mcpRoutes.post('/k/:key', (c) => serve(c, c.req.param('key')))
mcpRoutes.get('/', (c) => c.body(null, 405, { allow: 'POST' }))
mcpRoutes.get('/k/:key', (c) => c.body(null, 405, { allow: 'POST' }))
mcpRoutes.delete('/', (c) => c.body(null, 405))

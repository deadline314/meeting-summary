import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Ctx } from '../context'
import { isAdmin, requireScope } from '../context'
import { files, issueAssignees, issueTasks, issues, projects, submissions, tasks } from '../db/schema'
import { AppError } from '../lib/errors'
import { activity } from './activity'
import { getIssue } from './issues'
import { need, requireActive, visibleProjectIds } from './projects'
import { bestOf, getTask, inAudience, ranking, seeable } from './tasks'

/*
 * Issues ↔ tasks (MS-62). An issue tracks tasks; its page shows how the issue's owner — the first
 * assignee, else the creator — is doing on each. Viewers only ever see what the task pages would
 * show them: hidden tasks are left out entirely, and someone else's submissions are reduced to the
 * leaderboard's public rank and score unless the viewer is that person or an admin.
 */

const MAX_LINKS = 20
const HISTORY = 30

export async function linkTask(ctx: Ctx, ref: string, taskId: string) {
  requireScope(ctx, 'write')
  const { issue, project, role } = await getIssue(ctx, ref)
  need(role, 'member')
  requireActive(project)
  const t = await getTask(ctx, taskId)
  const linked = await ctx.db.select({ taskId: issueTasks.taskId }).from(issueTasks).where(eq(issueTasks.issueId, issue.id)).all()
  if (linked.some((l) => l.taskId === t.id)) return { linked: false }
  if (linked.length >= MAX_LINKS) throw new AppError('limit_reached', 422, `At most ${MAX_LINKS} tasks per issue`, { limit: String(MAX_LINKS) })
  const now = Date.now()
  await ctx.db.batch([
    ctx.db.insert(issueTasks).values({ issueId: issue.id, taskId: t.id, createdBy: ctx.user.id, createdAt: now }).onConflictDoNothing(),
    activity(ctx, { entityType: 'issue', entityId: issue.id, action: 'task_linked', data: { ref, taskId: t.id, title: t.title }, projectId: project.id }, now),
  ])
  return { linked: true }
}

export async function unlinkTask(ctx: Ctx, ref: string, taskId: string) {
  requireScope(ctx, 'write')
  const { issue, project, role } = await getIssue(ctx, ref)
  need(role, 'member')
  requireActive(project)
  const res = await ctx.db.delete(issueTasks).where(and(eq(issueTasks.issueId, issue.id), eq(issueTasks.taskId, taskId)))
  if (res.meta.changes === 0) return { unlinked: false }
  // The title is only recorded when the caller may see the task.
  const title = (await getTask(ctx, taskId).catch(() => null))?.title ?? ''
  await activity(ctx, { entityType: 'issue', entityId: issue.id, action: 'task_unlinked', data: { ref, taskId, title }, projectId: project.id }).run()
  return { unlinked: true }
}

/** Progress of the issue's owner on every linked task the caller can see. */
export async function issueTaskProgress(ctx: Ctx, ref: string) {
  const { issue } = await getIssue(ctx, ref)
  const [rows, first, visible] = await Promise.all([
    ctx.db
      .select({ task: tasks })
      .from(issueTasks)
      .innerJoin(tasks, eq(tasks.id, issueTasks.taskId))
      // Tasks assigned to others are left out as if they did not exist (MS-68).
      // Tasks in the trash drop out too, and come back when restored (MS-69).
      .where(and(eq(issueTasks.issueId, issue.id), isNull(tasks.deletedAt), isAdmin(ctx.user) ? undefined : inAudience(ctx.user.id)))
      .orderBy(asc(issueTasks.createdAt))
      .all(),
    ctx.db.select({ userId: issueAssignees.userId }).from(issueAssignees).where(eq(issueAssignees.issueId, issue.id)).orderBy(asc(issueAssignees.position)).limit(1).get(),
    isAdmin(ctx.user) ? Promise.resolve([]) : visibleProjectIds(ctx),
  ])
  const subjectId = first?.userId ?? issue.createdBy
  const shown = rows.map((r) => r.task).filter((t) => seeable(ctx, t, visible))
  if (!shown.length) return { subjectId, items: [] }
  const full = subjectId === ctx.user.id || isAdmin(ctx.user)
  const ids = shown.map((t) => t.id)
  const [mine, passed] = await Promise.all([
    full
      ? ctx.db
          .select({
            id: submissions.id,
            taskId: submissions.taskId,
            status: submissions.status,
            score: submissions.score,
            message: submissions.message,
            details: submissions.details,
            fileId: submissions.fileId,
            hasLog: sql<number>`${submissions.log} is not null and length(${submissions.log}) > 0`,
            createdAt: submissions.createdAt,
            finishedAt: submissions.finishedAt,
          })
          .from(submissions)
          .where(and(inArray(submissions.taskId, ids), eq(submissions.userId, subjectId), eq(submissions.isTrial, false)))
          .orderBy(desc(submissions.createdAt))
          .all()
      : Promise.resolve([]),
    // Everyone's passed results, for the rank (the leaderboard is public when the task allows it).
    ctx.db
      .select({ taskId: submissions.taskId, userId: submissions.userId, status: submissions.status, score: submissions.score, createdAt: submissions.createdAt })
      .from(submissions)
      .where(and(inArray(submissions.taskId, ids), eq(submissions.isTrial, false), eq(submissions.status, 'passed')))
      .all(),
  ])
  const latestFiles = shown.map((t) => mine.find((s) => s.taskId === t.id)?.fileId).filter((x): x is string => !!x)
  const meta = latestFiles.length ? await ctx.db.select({ id: files.id, name: files.name, size: files.size }).from(files).where(inArray(files.id, latestFiles)).all() : []
  const items = shown.map((t) => {
    const task = { id: t.id, title: t.title, status: t.status, dueAt: t.dueAt, leaderboard: t.leaderboard, higherIsBetter: t.higherIsBetter }
    const board = t.leaderboard || isAdmin(ctx.user) ? ranking(t, passed.filter((p) => p.taskId === t.id)) : null
    const mineRank = board?.find((r) => r.userId === subjectId)
    const rank = board && mineRank ? { rank: mineRank.rank, total: board.length, score: mineRank.score } : null
    if (!full) return { task, access: 'summary' as const, rank, attempts: null, latest: null, best: null, history: [] }
    const subs = mine.filter((s) => s.taskId === t.id)
    const best = bestOf(t, subs) as (typeof subs)[number] | null
    const l = subs[0]
    const file = l && meta.find((m) => m.id === l.fileId)
    return {
      task,
      access: 'full' as const,
      rank,
      attempts: subs.length,
      latest: l ? { ...l, hasLog: !!l.hasLog, fileName: file?.name ?? null, fileSize: file?.size ?? null } : null,
      best: best ? { id: best.id, status: best.status, score: best.score, createdAt: best.createdAt } : null,
      history: subs
        .slice(0, HISTORY)
        .filter((s) => s.score !== null)
        .reverse()
        .map((s) => ({ id: s.id, score: s.score!, status: s.status, createdAt: s.createdAt })),
    }
  })
  return { subjectId, items }
}

/** Issues (in projects the caller can see) that track a task, for the task page. */
export async function issuesLinkedToTask(ctx: Ctx, taskId: string) {
  const visible = await visibleProjectIds(ctx)
  if (!visible.length) return []
  const rows = await ctx.db
    .select({
      number: issues.number,
      title: issues.title,
      status: issues.status,
      key: projects.key,
      ownerId: sql<string>`coalesce((select a.user_id from issue_assignees a where a.issue_id = ${issues.id} order by a.position limit 1), ${issues.createdBy})`,
    })
    .from(issueTasks)
    .innerJoin(issues, eq(issues.id, issueTasks.issueId))
    .innerJoin(projects, eq(projects.id, issues.projectId))
    .where(and(eq(issueTasks.taskId, taskId), isNull(issues.deletedAt), inArray(issues.projectId, visible)))
    .orderBy(desc(issueTasks.createdAt))
    .limit(50)
    .all()
  return rows.map((r) => ({ ref: `${r.key}-${r.number}`, title: r.title, status: r.status, ownerId: r.ownerId }))
}

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { useI18n, type MsgKey } from '../../lib/i18n'
import { confirm } from '../../ui/dialog'
import { toast, toastError } from '../../ui/toast'

export type Task = {
  id: string
  title: string
  description: string
  status: 'draft' | 'published' | 'archived'
  opensAt: number | null
  dueAt: number | null
  projectId: string | null
  /** `assigned`: only picked people and project members see it (MS-68). */
  audience: 'all' | 'assigned'
  /** Managers only, on a single task: who it is assigned to and everyone that adds up to. */
  assignees?: { userIds: string[]; projects: { id: string; key: string; name: string }[]; memberIds: string[] } | null
  submitKind: 'file' | 'code'
  accept: string
  maxBytes: number
  dailyLimit: number
  leaderboard: boolean
  higherIsBetter: boolean
  image: string
  timeoutSec: number
  memoryMb: number
  trialPassedAt: number | null
  createdBy: string
  createdAt: number
  updatedAt: number
  version: number
  open: boolean
  canManage: boolean
  // admin only
  graderFileId?: string | null
  dataFileId?: string | null
  requirements?: string
  best?: { status: string; score: number | null } | null
}

export type Submission = {
  id: string
  taskId: string
  userId: string
  fileId: string
  isTrial: boolean
  status: 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'timeout'
  score: number | null
  message: string | null
  details: { name: string; passed: boolean; message?: string; row?: number; column?: string; level?: 'error' | 'warning' }[] | null
  log: string | null
  fileName?: string | null
  fileSize?: number | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
}

export const pending = (s: Pick<Submission, 'status'>) => s.status === 'queued' || s.status === 'running'

export function useTask(id: string) {
  return useQuery({ queryKey: ['task', id], queryFn: async () => (await api<{ task: Task }>(`/api/tasks/${id}`)).task })
}

/** Polls every 2s while any submission is still being graded. */
/** Newest `limit` submissions plus the total (lists grow with "show more"). Polls while any is being graded. */
export function useSubmissions(taskId: string, o: { all?: boolean; trial?: boolean; limit?: number } = {}) {
  const qs = new URLSearchParams({ ...(o.all && { all: '1' }), ...(o.trial !== undefined && { trial: o.trial ? '1' : '0' }), limit: String(o.limit ?? 50) })
  return useQuery({
    queryKey: ['submissions', taskId, qs.toString()],
    queryFn: () => api<{ items: Submission[]; total: number }>(`/api/tasks/${taskId}/submissions?${qs}`),
    refetchInterval: (q) => (q.state.data?.items.some(pending) ? 2000 : false),
    placeholderData: (prev) => prev,
  })
}

/** Platform/runner messages are `@key[:n]`; teacher messages are shown as written. */
export function useResultMessage() {
  const { t } = useI18n()
  return (m: string | null) => {
    if (!m) return ''
    if (!m.startsWith('@')) return m
    const [key, n] = m.slice(1).split(':')
    return t(key as MsgKey, { n: n ?? '' })
  }
}

// ---------- trash (MS-69) ----------

type Impact = { submissions: number; attachments: number; issues: number; trashDays: number }

/** Lists, pages and pills that show tasks refresh after a delete or restore. */
function useRefreshTasks() {
  const qc = useQueryClient()
  return (id: string) => {
    qc.invalidateQueries({ queryKey: ['tasks'] })
    qc.invalidateQueries({ queryKey: ['task', id] })
    qc.invalidateQueries({ queryKey: ['home'] })
    qc.invalidateQueries({ queryKey: ['issue-tasks'] })
    qc.invalidateQueries({ queryKey: ['notifications'] })
  }
}

export function useRestoreTask() {
  const { t } = useI18n()
  const refresh = useRefreshTasks()
  return async (task: Pick<Task, 'id' | 'title'>) => {
    try {
      await api(`/api/tasks/${task.id}/restore`, { method: 'POST' })
      refresh(task.id)
      toast(t('tasks.restored', { title: task.title }))
      return true
    } catch (err) {
      toastError(err)
      return false
    }
  }
}

/** Confirms with what goes along, moves the task to the trash and offers undo. Resolves true once deleted. */
export function useDeleteTask() {
  const { t } = useI18n()
  const refresh = useRefreshTasks()
  const restore = useRestoreTask()
  return async (task: Pick<Task, 'id' | 'title'>) => {
    try {
      const n = await api<Impact>(`/api/tasks/${task.id}/impact`)
      const body = (
        <div data-testid="task-delete-impact">
          <p>{t('tasks.delete.with')}</p>
          <ul className="my-2 list-disc pl-5">
            <li>{t('tasks.delete.subs', { n: n.submissions })}</li>
            <li>{t('tasks.delete.files', { n: n.attachments })}</li>
            <li>{t('tasks.delete.issues', { n: n.issues })}</li>
          </ul>
          <p className="text-fg-3">{t('tasks.delete.restoreHint', { days: n.trashDays })}</p>
        </div>
      )
      if (!(await confirm({ title: t('tasks.delete.title', { title: task.title }), body, confirmLabel: t('common.delete'), danger: true }))) return false
      await api(`/api/tasks/${task.id}`, { method: 'DELETE' })
      refresh(task.id)
      toast(t('tasks.delete.done', { title: task.title }), 'success', undefined, { label: t('tasks.undo'), run: () => void restore(task) })
      return true
    } catch (err) {
      toastError(err)
      return false
    }
  }
}

import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { ChevronDown, Download, ExternalLink, History, Search, Table2, Trophy, Upload, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useDeferredValue, useState } from 'react'
import { api, queryClient } from '../../lib/api'
import { useI18n } from '../../lib/i18n'
import { useDirectory, useMe } from '../../lib/session'
import { fileUrl } from '../../lib/upload'
import { UserAvatar } from '../../ui/avatar'
import { Button, IconButton } from '../../ui/button'
import { cx } from '../../ui/cx'
import { Badge, Card, EmptyState, Spinner } from '../../ui/misc'
import { toast, toastError } from '../../ui/toast'
import { DataViewerDialog, findingsOf } from '../data/data-viewer'
import { isTable } from '../data/parse'
import { pending, useResultMessage, type Submission, type Task } from '../tasks/model'
import { SubmissionBadge } from '../tasks/status'
import { Details, Trend } from '../tasks/task-page'

/*
 * Tasks an issue tracks (MS-62): one card per task with the issue owner's progress. The server
 * already cut away what this viewer may not see; `access: 'summary'` means rank and score only.
 */

type Latest = Pick<Submission, 'id' | 'status' | 'score' | 'message' | 'details' | 'fileId' | 'createdAt' | 'finishedAt' | 'fileName' | 'fileSize'> & { hasLog: boolean }
export type TaskCardData = {
  task: { id: string; title: string; status: string; dueAt: number | null; leaderboard: boolean; higherIsBetter: boolean }
  access: 'full' | 'summary'
  rank: { rank: number; total: number; score: number | null } | null
  attempts: number | null
  latest: Latest | null
  best: { id: string; status: string; score: number | null; createdAt: number } | null
  history: { id: string; score: number; status: string; createdAt: number }[]
}
type Progress = { subjectId: string; items: TaskCardData[] }

export const issueTasksKey = (ref: string) => ['issue-tasks', ref] as const

export function useIssueTasks(ref: string) {
  return useQuery({
    queryKey: issueTasksKey(ref),
    queryFn: () => api<Progress>(`/api/issues/${ref}/tasks`),
    // Follow grading while a result is still coming.
    refetchInterval: (q) => (q.state.data?.items.some((c) => c.latest && pending(c.latest)) ? 3000 : false),
  })
}

const refresh = (ref: string) => {
  queryClient.invalidateQueries({ queryKey: issueTasksKey(ref) })
  queryClient.invalidateQueries({ queryKey: ['issue-timeline', ref] })
}

export async function linkTask(ref: string, task: { id: string; title: string }, t: ReturnType<typeof useI18n>['t']) {
  try {
    await api(`/api/issues/${ref}/tasks`, { method: 'POST', body: { taskId: task.id } })
    toast(t('issue.tasks.linked', { title: task.title }))
    refresh(ref)
    queryClient.invalidateQueries({ queryKey: ['task', task.id] })
    return true
  } catch (err) {
    toastError(err)
    return false
  }
}

const score = (n: number | null | undefined, fmt: ReturnType<typeof useI18n>['fmt']) => (n == null ? '—' : fmt.number(Math.round(n * 1000) / 1000))

/** The "Task progress" section of the issue page; absent until a task is linked. */
export function IssueTasks({ issueRef, editable }: { issueRef: string; editable: boolean }) {
  const { t } = useI18n()
  const q = useIssueTasks(issueRef)
  if (!q.data?.items.length) return null
  return (
    <section>
      <h2 className="mb-2 text-[13px] font-semibold text-fg-2">{t('issue.tasks')}</h2>
      <div className="flex flex-col gap-3">
        <AnimatePresence initial={false}>
          {q.data.items.map((c) => (
            <motion.div key={c.task.id} layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.2 }}>
              <TaskCard c={c} subjectId={q.data.subjectId} issueRef={issueRef} editable={editable} />
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </section>
  )
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-xl bg-surface-2 px-3 py-2">
      <span className="text-[11px] font-medium text-fg-4">{label}</span>
      <span className="flex min-h-5 items-center gap-1.5 truncate text-sm font-semibold text-fg">{children}</span>
    </div>
  )
}

function TaskCard({ c, subjectId, issueRef, editable }: { c: TaskCardData; subjectId: string; issueRef: string; editable: boolean }) {
  const { t, fmt } = useI18n()
  const me = useMe()
  const dir = useDirectory()
  const msg = useResultMessage()
  const [open, setOpen] = useState(false)
  // undefined = closed; a number = open at that row; null = open at the top.
  const [viewing, setViewing] = useState<number | null | undefined>(undefined)
  const name = dir.get(subjectId)?.name ?? '…'
  const mine = subjectId === me.id
  const l = c.latest
  const table = !!l?.fileId && !!l.fileName && isTable(l.fileName)
  const unlink = () =>
    api(`/api/issues/${issueRef}/tasks/${c.task.id}`, { method: 'DELETE' }).then(
      () => {
        toast(t('issue.tasks.unlinked', { title: c.task.title }))
        refresh(issueRef)
        queryClient.invalidateQueries({ queryKey: ['task', c.task.id] })
      },
      (e) => toastError(e),
    )
  const link = 'inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2 text-[13px] text-fg-3 hover:bg-surface-2 hover:text-fg max-md:min-h-11'
  return (
    <Card className="flex flex-col gap-3 p-4" data-testid="task-card">
      <div className="flex items-start gap-2">
        <Trophy className="mt-0.5 size-4 shrink-0 text-accent-text" />
        <div className="min-w-0 flex-1">
          <Link to="/tasks/$id" params={{ id: c.task.id }} className="block truncate text-sm font-semibold hover:text-accent-text">
            {c.task.title}
          </Link>
          <span className="flex items-center gap-1.5 text-xs text-fg-4">
            <UserAvatar id={subjectId} size="xs" />
            {t('issue.tasks.of', { name })}
          </span>
        </div>
        {editable && <IconButton label={t('issue.tasks.unlink')} icon={<X />} size="sm" className="max-md:size-11" onClick={unlink} />}
      </div>

      {c.access === 'summary' ? (
        <>
          <div className="grid grid-cols-2 gap-2">
            <Stat label={t('issue.tasks.best')}>{score(c.rank?.score, fmt)}</Stat>
            <Stat label={t('issue.tasks.rank')}>{c.rank ? t('issue.tasks.rankOf', { rank: c.rank.rank, total: c.rank.total }) : '—'}</Stat>
          </div>
          <p className="text-xs text-fg-4">{t('issue.tasks.restricted', { name })}</p>
        </>
      ) : !l ? (
        <EmptyState
          className="py-4"
          title={mine ? t('issue.tasks.noneMine') : t('issue.tasks.noneOther', { name })}
          action={
            mine && (
              <Button asChild size="sm" variant="primary" icon={<Upload className="size-3.5" />}>
                <Link to="/tasks/$id" params={{ id: c.task.id }} search={{ tab: 'submit' }}>
                  {t('issue.tasks.goSubmit')}
                </Link>
              </Button>
            )
          }
        />
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Stat label={t('issue.tasks.best')}>{score(c.best?.status === 'passed' ? c.best.score : null, fmt)}</Stat>
            <Stat label={t('issue.tasks.latest')}>
              <SubmissionBadge status={l.status} score={l.score} />
            </Stat>
            <Stat label={t('issue.tasks.rank')}>{c.rank ? t('issue.tasks.rankOf', { rank: c.rank.rank, total: c.rank.total }) : c.task.leaderboard ? <span className="font-normal text-fg-4">{t('issue.tasks.notRanked')}</span> : '—'}</Stat>
            <Stat label={t('issue.tasks.attempts')}>
              {fmt.number(c.attempts ?? 0)}
              <span className="truncate text-xs font-normal text-fg-4" title={fmt.dateTime(l.createdAt)}>
                · {fmt.relative(l.createdAt)}
              </span>
            </Stat>
          </div>
          {c.history.length > 1 && (
            <div>
              <div className="text-[11px] font-medium text-fg-4">{t('issue.tasks.trend', { n: c.history.length })}</div>
              <Trend values={c.history.map((h) => h.score)} higherIsBetter={c.task.higherIsBetter} />
            </div>
          )}
          {l.message && l.status !== 'passed' && !pending(l) && <div className="rounded-xl bg-danger-soft px-3 py-2 text-sm text-danger">{msg(l.message)}</div>}
          {(!!l.details?.length || l.hasLog) && (
            <div>
              <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-h-8 items-center gap-1.5 text-xs font-medium text-fg-3 hover:text-fg max-md:min-h-11">
                <ChevronDown className={cx('size-4 transition-transform', open && 'rotate-180')} />
                {t('issue.tasks.details')}
              </button>
              <AnimatePresence initial={false}>
                {open && (
                  <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }} className="overflow-hidden">
                    <div className="flex flex-col gap-3 pt-2">
                      {!!l.details?.length && <Details details={l.details} onOpenRow={table ? (row) => setViewing(row) : undefined} />}
                      {l.hasLog && <LogViewer submissionId={l.id} />}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          )}
        </>
      )}

      <div className="-mx-2 -mb-1 flex flex-wrap items-center gap-0.5 border-t border-line pt-2">
        <Link to="/tasks/$id" params={{ id: c.task.id }} className={link}>
          <ExternalLink className="size-3.5" />
          {t('issue.tasks.openTask')}
        </Link>
        {c.access === 'full' && (mine || me.role !== 'student') && (
          <Link to="/tasks/$id" params={{ id: c.task.id }} search={{ tab: mine ? 'submit' : 'manage' }} className={link}>
            <History className="size-3.5" />
            {t('issue.tasks.history')}
          </Link>
        )}
        {(c.task.leaderboard || me.role !== 'student') && (
          <Link to="/tasks/$id" params={{ id: c.task.id }} search={{ tab: 'leaderboard' }} className={link}>
            <Trophy className="size-3.5" />
            {t('issue.tasks.leaderboard')}
          </Link>
        )}
        {table && (
          <button onClick={() => setViewing(null)} className={link}>
            <Table2 className="size-3.5" />
            {t('data.view')}
          </button>
        )}
        {l?.fileId && (
          <a href={`${fileUrl(l.fileId)}?download=1`} className={link}>
            <Download className="size-3.5" />
            {t('issue.tasks.download')}
          </a>
        )}
      </div>
      {viewing !== undefined && l?.fileId && (
        <DataViewerDialog file={{ id: l.fileId, name: l.fileName ?? '', size: l.fileSize ?? undefined }} findings={findingsOf(l.details)} focusRow={viewing ?? undefined} onClose={() => setViewing(undefined)} />
      )}
    </Card>
  )
}

type LogPiece = { text: string; start: number; end: number; total: number }

/** A grading log read from the end, one piece at a time ("load earlier" fetches the piece before). */
function LogViewer({ submissionId }: { submissionId: string }) {
  const { t, fmt } = useI18n()
  const q = useInfiniteQuery({
    queryKey: ['submission-log', submissionId],
    queryFn: ({ pageParam }) => api<LogPiece>(`/api/submissions/${submissionId}/log${pageParam === null ? '' : `?end=${pageParam}`}`),
    initialPageParam: null as number | null,
    getNextPageParam: (p) => (p.start > 0 ? p.start : undefined),
  })
  if (q.isPending) return <Spinner />
  if (q.isError)
    return (
      <Button size="sm" variant="ghost" onClick={() => q.refetch()}>
        {t('error.network')} · {t('common.retry')}
      </Button>
    )
  const pages = q.data.pages
  const first = pages[pages.length - 1]!
  return (
    <div>
      <div className="mb-1 flex items-center gap-2 text-xs font-medium text-fg-3">{t('tasks.log')}</div>
      {q.hasNextPage && (
        <Button size="sm" variant="ghost" loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()} className="mb-1">
          {t('issue.tasks.logEarlier', { n: fmt.number(first.start) })}
        </Button>
      )}
      <pre className="max-h-72 overflow-auto rounded-lg bg-surface-2 p-2 font-mono text-xs whitespace-pre-wrap text-fg-2" data-testid="task-log">
        {[...pages].reverse().map((p) => p.text).join('')}
      </pre>
    </div>
  )
}

/** Searchable list of tasks the viewer can see, for linking one to an issue. */
export function TaskPicker({ issueRef, onDone, autoFocus = true }: { issueRef: string; onDone(): void; autoFocus?: boolean }) {
  const { t } = useI18n()
  const [q, setQ] = useState('')
  const needle = useDeferredValue(q.trim())
  // Searched on the server, one page: the list never loads every task.
  const tasks = useQuery({
    queryKey: ['tasks', 'pick', needle],
    queryFn: async () => (await api<{ items: Task[] }>(`/api/tasks?limit=30${needle ? `&q=${encodeURIComponent(needle)}` : ''}`)).items,
    placeholderData: keepPreviousData,
  })
  const linked = new Set(useIssueTasks(issueRef).data?.items.map((c) => c.task.id))
  const items = tasks.data ?? []
  return (
    <div className="flex w-full flex-col gap-1.5">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-fg-4" />
        <input
          autoFocus={autoFocus}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && onDone()}
          placeholder={t('issue.tasks.pick')}
          aria-label={t('issue.tasks.pick')}
          className="h-8 w-full rounded-lg border border-line bg-surface pr-2 pl-8 text-[13px] focus:border-accent focus:outline-none max-md:h-11"
        />
      </div>
      {tasks.isPending ? (
        <Spinner />
      ) : !items.length ? (
        <EmptyState className="py-4" title={needle ? t('common.noResults') : t('issue.tasks.empty')} hint={needle ? undefined : t('issue.tasks.emptyHint')} />
      ) : (
        <ul className="flex max-h-64 flex-col overflow-y-auto rounded-xl border border-line p-1">
          {items.map((x) => {
            const on = linked.has(x.id)
            return (
              <li key={x.id}>
                <button
                  disabled={on}
                  onClick={async () => (await linkTask(issueRef, x, t)) && onDone()}
                  className="flex min-h-9 w-full items-center gap-2 rounded-lg px-2 text-left text-sm hover:bg-surface-2 disabled:opacity-60 disabled:hover:bg-transparent max-md:min-h-11"
                >
                  <Trophy className="size-4 shrink-0 text-fg-4" />
                  <span className="min-w-0 flex-1 truncate">{x.title}</span>
                  {on ? <Badge>{t('issue.tasks.already')}</Badge> : x.best && <SubmissionBadge status={x.best.status} score={x.best.score} />}
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}

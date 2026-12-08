import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { useTour } from '../../app/tour'
import { Link, useNavigate } from '@tanstack/react-router'
import { CalendarClock, CheckSquare, ChevronRight, CircleDot, ExternalLink, History, Link2, Plus, RotateCcw, Settings2, Trash2, Trophy, Users } from 'lucide-react'
import { motion } from 'motion/react'
import { useActions } from '../../lib/actions'
import { api } from '../../lib/api'
import { useNow } from '../../lib/hooks'
import { useI18n } from '../../lib/i18n'
import { isAdminRole, useMe } from '../../lib/session'
import { Button } from '../../ui/button'
import { cx } from '../../ui/cx'
import { Badge, Card, EmptyState, PageHeader, Skeleton } from '../../ui/misc'
import { ContextMenu, CtxItem, CtxLabel, CtxSeparator, copyText, openInNewTab, siteLink } from '../../ui/context-menu'
import { confirm } from '../../ui/dialog'
import { toast, toastError } from '../../ui/toast'
import { useDeleteTask, useRestoreTask, type Task } from './model'
import { SubmissionBadge } from './status'

const PAGE = 24
type Phase = 'active' | 'ended'

/** One phase of the task list, a page at a time (MS-68). */
function useTaskPhase(phase: Phase) {
  return useInfiniteQuery({
    queryKey: ['tasks', phase],
    queryFn: ({ pageParam }) => api<{ items: Task[]; total: number }>(`/api/tasks?phase=${phase}&offset=${pageParam}&limit=${PAGE}`),
    initialPageParam: 0,
    getNextPageParam: (last, all) => {
      const n = all.reduce((a, p) => a + p.items.length, 0)
      return n < last.total ? n : undefined
    },
  })
}

export function TasksPage() {
  useTour('tasks')
  const { t } = useI18n()
  const me = useMe()
  const admin = isAdminRole(me.role)
  const navigate = useNavigate()
  const active = useTaskPhase('active')
  const ended = useTaskPhase('ended')
  const [showEnded, setShowEnded] = useState(false)
  const create = async () => {
    try {
      const r = await api<{ task: Task }>('/api/tasks', { method: 'POST', body: { title: t('tasks.new') } })
      navigate({ to: `/tasks/${r.task.id}`, search: { tab: 'settings' } })
    } catch (err) {
      toastError(err)
    }
  }
  useActions(admin ? [{ id: 'tasks-new', label: 'tasks.new', keys: 'c', icon: <Plus />, group: 'group.create', run: create }] : [])
  // A failed load is not an empty list (offline shows the offline screen).
  for (const q of [active, ended]) if (q.isError && !q.data) throw q.error
  const total = (q: typeof active) => q.data?.pages[0]?.total ?? 0
  const newButton = admin && (
    <Button variant="primary" icon={<Plus className="size-4" />} onClick={create}>
      {t('tasks.new')}
    </Button>
  )
  return (
    <div className="mx-auto max-w-5xl px-4 py-6 md:px-8 md:py-8">
      <PageHeader title={t('tasks.title')} subtitle={t('tasks.subtitle')} actions={newButton} />
      {active.isPending || ended.isPending ? (
        <div data-tour="tasks-list" className="grid gap-3 sm:grid-cols-2">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} className="h-32" />
          ))}
        </div>
      ) : !total(active) && !total(ended) ? (
        <Card>
          <EmptyState icon={<CheckSquare />} title={t('tasks.empty')} hint={admin ? t('tasks.emptyAdmin') : t('tasks.emptyHint')} action={newButton} />
        </Card>
      ) : (
        <div className="flex flex-col gap-8">
          <section data-testid="tasks-active" data-tour="tasks-list" aria-labelledby="tasks-active-h">
            <h2 id="tasks-active-h" className="mb-3 flex items-center gap-2 text-sm font-semibold text-fg-2">
              <CircleDot className="size-4 text-success" />
              {t('tasks.section.active')}
              <span className="font-normal text-fg-4">{total(active)}</span>
            </h2>
            <TaskGrid
              q={active}
              empty={<EmptyState icon={<CircleDot />} title={t('tasks.section.activeEmpty')} hint={admin ? t('tasks.section.activeEmptyAdmin') : t('tasks.section.activeEmptyHint')} action={newButton} />}
            />
          </section>
          <section data-testid="tasks-ended">
            <button
              type="button"
              aria-expanded={showEnded}
              onClick={() => setShowEnded((x) => !x)}
              className="mb-3 flex min-h-11 items-center gap-2 rounded-lg pr-2 text-sm font-semibold text-fg-2 hover:text-fg md:min-h-8"
            >
              <ChevronRight className={cx('size-4 text-fg-4 transition-transform duration-200 motion-reduce:transition-none', showEnded && 'rotate-90')} />
              <History className="size-4 text-fg-4" />
              {t('tasks.section.ended')}
              <span className="font-normal text-fg-4">{total(ended)}</span>
            </button>
            {showEnded && (
              <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }}>
                <TaskGrid q={ended} empty={<EmptyState icon={<History />} title={t('tasks.section.endedEmpty')} hint={t('tasks.section.endedEmptyHint')} />} />
              </motion.div>
            )}
          </section>
        </div>
      )}
      {admin && <Trash />}
    </div>
  )
}

function TaskGrid({ q, empty }: { q: ReturnType<typeof useTaskPhase>; empty: React.ReactNode }) {
  const { t } = useI18n()
  const items = q.data?.pages.flatMap((p) => p.items) ?? []
  if (!items.length) return <Card>{empty}</Card>
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        {items.map((task, i) => (
          <motion.div key={task.id} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: Math.min((i % PAGE) * 0.04, 0.2), duration: 0.2 }}>
            <TaskCard task={task} />
          </motion.div>
        ))}
      </div>
      {q.hasNextPage && (
        <Button className="mt-3 w-full sm:w-auto" loading={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>
          {t('tasks.loadMore')}
        </Button>
      )}
    </>
  )
}

/** Right-click on a task: open, link, leaderboard; staff also get its settings. */
function TaskContextMenu({ task, children }: { task: Task; children: React.ReactNode }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const path = `/tasks/${task.id}`
  const go = (tab?: 'leaderboard' | 'settings') => navigate({ to: path, search: tab ? { tab } : {} })
  const del = useDeleteTask()
  return (
    <ContextMenu
      menu={
        <>
          <CtxLabel>{task.title}</CtxLabel>
          <CtxItem icon={<ChevronRight />} onSelect={() => go()}>
            {t('ctx.open')}
          </CtxItem>
          <CtxItem icon={<ExternalLink />} onSelect={() => openInNewTab(path)}>
            {t('ctx.openNewTab')}
          </CtxItem>
          <CtxItem icon={<Link2 />} onSelect={() => copyText(siteLink(path), t('common.copied'))}>
            {t('pm.copyLink')}
          </CtxItem>
          {(task.leaderboard || task.canManage) && (
            <CtxItem icon={<Trophy />} onSelect={() => go('leaderboard')}>
              {t('tasks.tab.leaderboard')}
            </CtxItem>
          )}
          {task.canManage && (
            <>
              <CtxSeparator />
              <CtxItem icon={<Settings2 />} onSelect={() => go('settings')}>
                {t('ctx.editTask')}
              </CtxItem>
              <CtxItem icon={<Trash2 />} danger onSelect={() => void del(task)}>
                {t('tasks.delete')}
              </CtxItem>
            </>
          )}
        </>
      }
    >
      {children}
    </ContextMenu>
  )
}

type Trashed = { id: string; title: string; deletedAt: number; purgeAt: number }

/** Managers' trash (MS-69): deleted tasks, restorable until purged. Folded like "Past due". */
function Trash() {
  const { t, fmt } = useI18n()
  const [open, setOpen] = useState(false)
  const q = useQuery({ queryKey: ['tasks', 'trash'], queryFn: () => api<{ items: Trashed[]; days: number }>('/api/tasks/trash') })
  const restore = useRestoreTask()
  const now = useNow(60_000)
  const items = q.data?.items ?? []
  const purge = async (x: Trashed) => {
    if (!(await confirm({ title: t('tasks.trash.purgeTitle', { title: x.title }), body: t('tasks.trash.purgeBody'), confirmLabel: t('tasks.trash.purge'), danger: true }))) return
    try {
      await api(`/api/tasks/${x.id}/purge`, { method: 'DELETE' })
      toast(t('tasks.trash.purged', { title: x.title }))
      q.refetch()
    } catch (err) {
      toastError(err)
    }
  }
  return (
    <section data-testid="tasks-trash" className="mt-8">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((x) => !x)}
        className="mb-3 flex min-h-11 items-center gap-2 rounded-lg pr-2 text-sm font-semibold text-fg-2 hover:text-fg md:min-h-8"
      >
        <ChevronRight className={cx('size-4 text-fg-4 transition-transform duration-200 motion-reduce:transition-none', open && 'rotate-90')} />
        <Trash2 className="size-4 text-fg-4" />
        {t('tasks.trash.title')}
        <span className="font-normal text-fg-4">{items.length}</span>
      </button>
      {open && (
        <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }}>
          <Card>
            {q.isPending ? (
              <Skeleton className="m-4 h-10" />
            ) : !items.length ? (
              <EmptyState icon={<Trash2 />} title={t('tasks.trash.empty')} hint={t('tasks.trash.emptyHint', { days: q.data?.days ?? 30 })} />
            ) : (
              <ul className="divide-y divide-line">
                {items.map((x) => (
                  <li key={x.id} data-testid="trash-row" className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
                    <div className="min-w-0 flex-1 max-sm:basis-full">
                      <div className="truncate font-medium">{x.title}</div>
                      <div className="text-xs text-fg-4">{t('tasks.trash.when', { time: fmt.dateTime(x.deletedAt), days: Math.ceil((x.purgeAt - Math.max(now, x.deletedAt)) / 86400_000) })}</div>
                    </div>
                    <div className="flex gap-2">
                      <Button icon={<RotateCcw className="size-4" />} onClick={() => restore(x)}>
                        {t('tasks.trash.restore')}
                      </Button>
                      <Button variant="ghost" className="text-danger!" onClick={() => purge(x)}>
                        {t('tasks.trash.purge')}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </motion.div>
      )}
    </section>
  )
}

function TaskCard({ task }: { task: Task }) {
  const { t, fmt } = useI18n()
  const now = useNow(60_000)
  const notOpen = task.opensAt && task.opensAt > now
  const closed = task.dueAt && task.dueAt <= now
  const left = task.dueAt && task.dueAt > now ? task.dueAt - now : null
  return (
    <TaskContextMenu task={task}>
    <Link
      to={`/tasks/${task.id}`}
      className="group flex h-full flex-col gap-3 rounded-2xl border border-line bg-surface p-4 transition-[transform,border-color,box-shadow] duration-200 hover:-translate-y-0.5 hover:border-line-strong hover:shadow-card"
    >
      <div className="flex items-start gap-2">
        <h3 className="flex-1 font-semibold group-hover:text-accent-text">{task.title}</h3>
        {task.status !== 'published' ? (
          <Badge tone="neutral">{t(`tasks.status.${task.status}`)}</Badge>
        ) : notOpen ? (
          <Badge tone="info">{t('tasks.upcoming')}</Badge>
        ) : closed ? (
          <Badge>{t('tasks.closed')}</Badge>
        ) : (
          <Badge tone="success">{t('tasks.open')}</Badge>
        )}
      </div>
      <p className="line-clamp-2 text-sm text-fg-3">{task.description.replace(/[#*`>[\]()!-]/g, '').slice(0, 160)}</p>
      <div className="mt-auto flex items-center justify-between gap-2 text-xs text-fg-4">
        <span className="flex min-w-0 items-center gap-1.5">
          <CalendarClock className="size-3.5" />
          {task.dueAt ? (left && left < 3 * 86400_000 ? <span className="font-medium text-warning">{t('tasks.dueIn', { time: duration(left, fmt) })}</span> : t('tasks.due', { time: fmt.dateTime(task.dueAt) })) : t('tasks.noDue')}
        </span>
        <span className="flex items-center gap-1.5">
          {task.audience === 'assigned' && (
            <Badge tone="info" data-testid="card-assigned">
              <Users className="size-3" />
              {task.canManage ? t('tasks.audience.assigned') : t('tasks.audience.you')}
            </Badge>
          )}
          <SubmissionBadge status={task.best?.status ?? null} score={task.best?.score} />
        </span>
      </div>
    </Link>
    </TaskContextMenu>
  )
}

export function duration(ms: number, fmt: { number(n: number): string }) {
  const h = Math.floor(ms / 3600_000)
  if (h >= 24) return `${fmt.number(Math.floor(h / 24))}d ${h % 24}h`
  const m = Math.floor((ms % 3600_000) / 60_000)
  return h ? `${h}h ${m}m` : `${m}m`
}

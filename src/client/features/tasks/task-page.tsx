import { Link, useNavigate } from '@tanstack/react-router'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, BarChart3, CalendarClock, ChevronDown, Code2, Download, FileUp, ListChecks, Settings2, Table2, Trophy, Upload, Users, XCircle, CheckCircle2, FileText, Paperclip, MoreHorizontal, Trash2 } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useMemo, useRef, useState, type DragEvent } from 'react'
import { api } from '../../lib/api'
import { useNow } from '../../lib/hooks'
import { useI18n, useT } from '../../lib/i18n'
import { renderMarkdown } from '../../lib/markdown'
import { useMe } from '../../lib/session'
import { fileUrl } from '../../lib/upload'
import { UserAvatar, UserName } from '../../ui/avatar'
import { Button, IconButton } from '../../ui/button'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '../../ui/menu'
import { cx } from '../../ui/cx'
import { Bar, CountUp } from '../../ui/chart'
import { Badge, Card, EmptyState, Skeleton } from '../../ui/misc'
import { Segmented, TabBar } from '../../ui/tabs'
import { toast, toastError } from '../../ui/toast'
import { DataViewerDialog, findingsOf } from '../data/data-viewer'
import { isTable } from '../data/parse'
import { FilesPanel, useFiles } from '../files/files-panel'
import { Html } from '../notes/preview'
import { IssueStatusIcon } from '../projects/icons'
import { pending, useDeleteTask, useResultMessage, useSubmissions, useTask, type Submission, type Task } from './model'
import { SubmissionBadge } from './status'
import { AudienceBadge } from './audience'
import { TaskSettings } from './task-settings'
import { duration } from './tasks-page'

export type TaskTab = 'overview' | 'submit' | 'leaderboard' | 'manage' | 'settings'

export function TaskPage({ id, tab, onTab }: { id: string; tab?: TaskTab; onTab(t: TaskTab): void }) {
  const q = useTask(id)
  const { t, fmt } = useI18n()
  const now = useNow(60_000)
  if (q.isPending)
    return (
      <div className="mx-auto flex max-w-5xl flex-col gap-4 p-6">
        <Skeleton className="h-9 w-1/2" />
        <Skeleton className="h-64" />
      </div>
    )
  if (q.isError) throw q.error
  const task = q.data
  const active: TaskTab = tab ?? (task.canManage && task.status === 'draft' ? 'settings' : 'overview')
  const tabs: { value: TaskTab; label: string; icon: React.ReactNode }[] = [
    { value: 'overview', label: t('tasks.tab.overview'), icon: <ListChecks /> },
    { value: 'submit', label: t('tasks.tab.submit'), icon: <Upload /> },
    ...(task.leaderboard || task.canManage ? [{ value: 'leaderboard' as const, label: t('tasks.tab.leaderboard'), icon: <Trophy /> }] : []),
    ...(task.canManage
      ? [
          { value: 'manage' as const, label: t('tasks.tab.manage'), icon: <Users /> },
          { value: 'settings' as const, label: t('tasks.tab.settings'), icon: <Settings2 /> },
        ]
      : []),
  ]
  return (
    <div className="mx-auto max-w-5xl px-4 py-6 md:px-8 md:py-8">
      <div className="mb-4 flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-xl font-bold tracking-tight md:text-2xl">{task.title}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-3 text-sm text-fg-3">
            <Badge tone={task.status === 'published' ? (task.open ? 'success' : 'neutral') : 'warning'}>
              {task.status === 'published' ? (task.open ? t('tasks.open') : task.opensAt && task.opensAt > now ? t('tasks.notOpen') : t('tasks.closed')) : t(`tasks.status.${task.status}`)}
            </Badge>
            <span className="flex items-center gap-1.5">
              <CalendarClock className="size-4" />
              {task.dueAt ? `${t('tasks.due', { time: fmt.dateTime(task.dueAt) })}${task.dueAt > now ? ` · ${t('tasks.dueIn', { time: duration(task.dueAt - now, fmt) })}` : ''}` : t('tasks.noDue')}
            </span>
            <AudienceBadge task={task} />
          </div>
        </div>
        {task.canManage && <TaskMenu task={task} />}
      </div>
      <TabBar value={active} onChange={onTab} tabs={tabs} />
      <motion.div key={active} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18 }} className="mt-6">
        {active === 'overview' && <Overview task={task} />}
        {active === 'submit' && <SubmitTab task={task} />}
        {active === 'leaderboard' && <Leaderboard task={task} />}
        {active === 'manage' && task.canManage && <Manage task={task} />}
        {active === 'settings' && task.canManage && <TaskSettings task={task} />}
      </motion.div>
    </div>
  )
}

/** Managers' task actions (MS-69). */
function TaskMenu({ task }: { task: Task }) {
  const t = useT()
  const navigate = useNavigate()
  const del = useDeleteTask()
  return (
    <Menu>
      <MenuTrigger asChild>
        <IconButton label={t('common.more')} icon={<MoreHorizontal />} data-testid="task-menu" />
      </MenuTrigger>
      <MenuContent>
        <MenuItem icon={<Trash2 />} danger onSelect={async () => (await del(task)) && navigate({ to: '/tasks' })}>
          {t('tasks.delete')}
        </MenuItem>
      </MenuContent>
    </Menu>
  )
}

function Overview({ task }: { task: Task }) {
  const { t, fmt } = useI18n()
  const links = useQuery({
    queryKey: ['task', task.id, 'links'],
    queryFn: () =>
      api<{ mentionedIn: { id: string; title: string; startsAt: number }[]; linkedIssues: { ref: string; title: string; status: string; ownerId: string }[] }>(`/api/tasks/${task.id}`),
  })
  const mentions = { data: links.data?.mentionedIn }
  return (
    <div className="flex flex-col gap-4">
      <Card className="p-5 md:p-7">
        {task.description.trim() ? <Html html={renderMarkdown(task.description)} className="prose-md" /> : <EmptyState title={t('common.none')} />}
      </Card>
      <TaskAttachments task={task} />
      {!!mentions.data?.length && (
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">{t('tasks.mentionedIn')}</h2>
          {mentions.data.map((n) => (
            <Link key={n.id} to={`/notes/${n.id}`} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-surface-2">
              <FileText className="size-4 text-fg-4" />
              <span className="flex-1 truncate">{n.title}</span>
              <span className="text-xs text-fg-4">{fmt.date(n.startsAt)}</span>
            </Link>
          ))}
        </Card>
      )}
      {!!links.data?.linkedIssues.length && (
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">{t('tasks.linkedIssues')}</h2>
          {links.data.linkedIssues.map((i) => (
            <Link key={i.ref} to={`/projects/${i.ref.split('-')[0]}/${i.ref}`} className="flex min-h-9 items-center gap-2 rounded-lg px-2 text-sm hover:bg-surface-2 max-md:min-h-11">
              <IssueStatusIcon status={i.status} />
              <span className="font-mono text-xs text-fg-4">{i.ref}</span>
              <span className="min-w-0 flex-1 truncate">{i.title}</span>
              <UserAvatar id={i.ownerId} size="xs" />
            </Link>
          ))}
        </Card>
      )}
    </div>
  )
}

/** Files students download. Hidden from them while empty; managers get a drop zone and a hint instead. */
function TaskAttachments({ task }: { task: Task }) {
  const { t } = useI18n()
  const files = useFiles('task_file', task.id)
  if (!files.data || (!files.data.length && !task.canManage)) return null
  const empty = !files.data.length
  return (
    <Card>
      <h2 className="flex items-center gap-2 px-4 pt-4 text-sm font-semibold">
        <Paperclip className="size-4 text-fg-4" />
        {t('tasks.attachments')}
        {!empty && <span className="font-normal text-fg-4">{files.data.length}</span>}
      </h2>
      {empty && <p className="px-4 pt-1 text-sm text-fg-3">{t('tasks.attachmentsHint')}</p>}
      <FilesPanel parentType="task_file" parentId={task.id} canUpload={empty} zipName={task.title} />
    </Card>
  )
}

function SubmitTab({ task }: { task: Task }) {
  const { t } = useI18n()
  const qc = useQueryClient()
  const [subLimit, setSubLimit] = useState(50)
  const subs = useSubmissions(task.id, { trial: false, limit: subLimit })
  const [mode, setMode] = useState<'file' | 'code'>(task.submitKind)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [over, setOver] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const now = useNow(60_000)
  const today = (subs.data?.items ?? []).filter((s) => s.createdAt > now - 86400_000).length
  const left = Math.max(0, task.dailyLimit - today)
  const send = async (file: File) => {
    setBusy(true)
    try {
      await api(`/api/tasks/${task.id}/submissions`, {
        method: 'POST',
        raw: file,
        headers: { 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) },
      })
      toast(t('tasks.submit.sent'))
      setCode('')
      qc.invalidateQueries({ queryKey: ['submissions', task.id] })
      qc.invalidateQueries({ queryKey: ['tasks'] })
    } catch (err) {
      toastError(err)
    } finally {
      setBusy(false)
    }
  }
  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setOver(false)
    const f = e.dataTransfer.files[0]
    if (f) send(f)
  }
  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
      <Card className="flex flex-col gap-4 p-5">
        {!task.open ? (
          <EmptyState icon={<XCircle />} title={t('tasks.submit.closed')} />
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Segmented
                value={mode}
                onChange={setMode}
                options={[
                  { value: 'file', label: t('tasks.submit.file'), icon: <FileUp /> },
                  { value: 'code', label: t('tasks.submit.code'), icon: <Code2 /> },
                ]}
              />
              <span className="text-xs text-fg-4">{t('tasks.submit.limit', { n: left })}</span>
            </div>
            {mode === 'file' ? (
              <div
                onDragOver={(e) => (e.preventDefault(), setOver(true))}
                onDragLeave={() => setOver(false)}
                onDrop={onDrop}
                className={cx('flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed p-8 text-center text-sm transition-colors', over ? 'border-accent bg-accent-soft' : 'border-line text-fg-3')}
              >
                <Upload className="size-6 text-accent-text" />
                <span>
                  {t('tasks.submit.drop')}{' '}
                  <button className="font-semibold text-accent-text hover:underline" onClick={() => input.current?.click()} disabled={busy || left === 0}>
                    {t('files.browse')}
                  </button>
                </span>
                {task.accept && <span className="text-xs text-fg-4">{t('tasks.submit.accept', { accept: task.accept })}</span>}
                <input ref={input} type="file" hidden accept={task.accept || undefined} onChange={(e) => (e.target.files?.[0] && send(e.target.files[0]), (e.target.value = ''))} />
              </div>
            ) : (
              <>
                <textarea
                  value={code}
                  onChange={(e) => setCode(e.target.value)}
                  placeholder={t('tasks.submit.codePh')}
                  spellCheck={false}
                  className="min-h-64 w-full rounded-xl border border-line bg-canvas p-3 font-mono text-[13px] leading-relaxed focus:border-accent focus:outline-none"
                />
                <Button variant="primary" loading={busy} disabled={!code.trim() || left === 0} onClick={() => send(new File([code], 'main.py', { type: 'text/x-python' }))} className="self-end">
                  {t('tasks.submit.send')}
                </Button>
              </>
            )}
          </>
        )}
      </Card>
      <History subs={subs.data?.items} loading={subs.isPending} higherIsBetter={task.higherIsBetter} />
      {subs.data && subs.data.total > subs.data.items.length && (
        <Button className="self-center" onClick={() => setSubLimit((n) => n + 50)}>
          {t('common.loadMore')}
        </Button>
      )}
    </div>
  )
}

function History({ subs, loading, higherIsBetter }: { subs?: Submission[]; loading: boolean; higherIsBetter: boolean }) {
  const { t } = useI18n()
  if (loading) return <Skeleton className="h-64" />
  if (!subs?.length)
    return (
      <Card>
        <EmptyState icon={<BarChart3 />} title={t('tasks.historyEmpty')} />
      </Card>
    )
  const scored = [...subs].reverse().filter((s) => s.score !== null)
  return (
    <div className="flex flex-col gap-3">
      {scored.length > 1 && (
        <Card className="p-4">
          <div className="mb-2 text-[13px] font-medium text-fg-2">{t('tasks.trend')}</div>
          <Trend values={scored.map((s) => s.score!)} higherIsBetter={higherIsBetter} />
        </Card>
      )}
      <div className="text-[13px] font-medium text-fg-2">{t('tasks.history')}</div>
      <AnimatePresence initial={false}>
        {subs.map((s, i) => (
          <motion.div key={s.id} initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}>
            <SubmissionCard s={s} n={subs.length - i} prev={subs[i + 1]} defaultOpen={i === 0} />
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  )
}

export function SubmissionCard({ s, n, prev, defaultOpen, showUser }: { s: Submission; n?: number; prev?: Submission; defaultOpen?: boolean; showUser?: boolean }) {
  const { t, fmt } = useI18n()
  const msg = useResultMessage()
  // The newest card opens by itself once grading finishes; after a click the user decides.
  const [toggled, setOpen] = useState<boolean | null>(null)
  const open = toggled ?? (!!defaultOpen && !pending(s))
  const delta = prev && s.score !== null && prev.score !== null ? s.score - prev.score : null
  // undefined = closed; a number = open at that row; null = open at the top.
  const [viewing, setViewing] = useState<number | null | undefined>(undefined)
  const table = !!s.fileId && !!s.fileName && isTable(s.fileName)
  return (
    <Card className={cx('overflow-hidden transition-colors', pending(s) && 'border-info')}>
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-3 px-4 py-3 text-left">
        {showUser && <UserAvatar id={s.userId} size="sm" />}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-sm font-medium">
            {showUser ? <UserName id={s.userId} /> : n !== undefined && t('tasks.attempt', { n })}
            {delta !== null && delta !== 0 && <span className={cx('font-mono text-xs', delta > 0 ? 'text-success' : 'text-danger')}>{delta > 0 ? `+${delta.toFixed(3)}` : delta.toFixed(3)}</span>}
          </div>
          <div className="text-xs text-fg-4">{fmt.dateTime(s.createdAt)}</div>
        </div>
        <SubmissionBadge status={s.status} score={s.score} />
        <ChevronDown className={cx('size-4 text-fg-4 transition-transform', open && 'rotate-180')} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0 }} animate={{ height: 'auto' }} exit={{ height: 0 }} className="overflow-hidden">
            <div className="flex flex-col gap-3 border-t border-line px-4 py-3 text-sm">
              {s.message && <div className={cx('rounded-xl px-3 py-2', s.status === 'passed' ? 'bg-success-soft text-success' : 'bg-danger-soft text-danger')}>{msg(s.message)}</div>}
              {!!s.details?.length && <Details details={s.details} onOpenRow={table ? (row) => setViewing(row) : undefined} />}
              {table && (
                <Button size="sm" variant="soft" icon={<Table2 className="size-3.5" />} className="self-start" onClick={() => setViewing(null)}>
                  {t('data.view')}
                </Button>
              )}
              {s.log && (
                <details>
                  <summary className="cursor-pointer text-xs font-medium text-fg-3">{t('tasks.log')}</summary>
                  <pre className="mt-1.5 max-h-64 overflow-auto rounded-lg bg-surface-2 p-2 font-mono text-xs whitespace-pre-wrap text-fg-2">{s.log}</pre>
                </details>
              )}
              {showUser && s.fileId && (
                <Button size="sm" variant="ghost" icon={<Download className="size-3.5" />} className="self-start" onClick={() => (location.href = `${fileUrl(s.fileId)}?download=1`)}>
                  {t('tasks.manage.download')}
                </Button>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
      {viewing !== undefined && s.fileId && (
        <DataViewerDialog file={{ id: s.fileId, name: s.fileName ?? '', size: s.fileSize ?? undefined }} findings={findingsOf(s.details)} focusRow={viewing ?? undefined} onClose={() => setViewing(undefined)} />
      )}
    </Card>
  )
}

/** Grader checks; errors and warnings that point at a row are grouped, counted and clickable. */
export function Details({ details, onOpenRow }: { details: NonNullable<Submission['details']>; onOpenRow?: (row: number) => void }) {
  const { t } = useI18n()
  const [all, setAll] = useState(false)
  const level = (d: (typeof details)[number]) => d.level ?? (d.passed ? null : 'error')
  const errors = details.filter((d) => level(d) === 'error').length
  const warnings = details.filter((d) => level(d) === 'warning').length
  // Problems first (errors, then warnings), then the checks that passed.
  const rank = (d: (typeof details)[number]) => (level(d) === 'error' ? 0 : level(d) === 'warning' ? 1 : 2)
  const sorted = [...details].sort((a, b) => rank(a) - rank(b))
  const shown = all ? sorted : sorted.slice(0, 12)
  return (
    <div>
      <div className="mb-1.5 flex items-center gap-2 text-xs font-medium text-fg-3">
        {t('tasks.details')}
        {errors > 0 && <Badge tone="danger">{t('data.errorsN', { n: errors })}</Badge>}
        {warnings > 0 && <Badge tone="warning">{t('data.warningsN', { n: warnings })}</Badge>}
      </div>
      <ul className="flex flex-col gap-1">
        {shown.map((d, i) => {
          const lv = level(d)
          const where = d.row !== undefined ? [t('data.rowN', { n: d.row }), d.column].filter(Boolean).join(' · ') : null
          return (
            <li key={i} className="flex items-start gap-2 text-[13px]">
              {lv === 'error' ? <XCircle className="mt-0.5 size-4 shrink-0 text-danger" /> : lv === 'warning' ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" /> : <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />}
              <span className="min-w-0 flex-1">
                {where &&
                  (onOpenRow ? (
                    <button type="button" onClick={() => onOpenRow(d.row!)} className="mr-1.5 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-accent-text hover:bg-accent-soft">
                      {where}
                    </button>
                  ) : (
                    <span className="mr-1.5 rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-fg-3">{where}</span>
                  ))}
                <span className="font-mono">{d.name}</span>
                {d.message && <span className="text-fg-3"> — {d.message}</span>}
              </span>
            </li>
          )
        })}
      </ul>
      {sorted.length > 12 && (
        <Button size="sm" variant="ghost" className="mt-1" onClick={() => setAll((v) => !v)}>
          {all ? t('data.showLess') : t('data.showAllN', { n: sorted.length })}
        </Button>
      )}
    </div>
  )
}

export function Trend({ values, higherIsBetter }: { values: number[]; higherIsBetter: boolean }) {
  const t = useT()
  const reduce = useReducedMotion()
  const [hover, setHover] = useState<number | null>(null)
  const w = 320
  const h = 70
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min || 1
  const pts = values.map((v, i) => [(i / Math.max(values.length - 1, 1)) * (w - 12) + 6, h - 8 - ((v - min) / span) * (h - 16)] as const)
  const best = higherIsBetter ? max : min
  const line = pts.map((p) => p.join(',')).join(' ')
  // Line draws first, the area fades in under it, then each point pops in order; the best one keeps a soft pulse.
  // Reduced motion: everything is simply there, nothing pulses.
  const draw = 0.6
  const step = Math.min(0.05, draw / Math.max(values.length, 1))
  const hp = hover === null ? null : pts[hover]
  const label = hover === null ? '' : `${t('chart.attempt', { n: hover + 1 })} · ${values[hover]}`
  const tipW = label.length * 6.2 + 14
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-20 w-full overflow-visible" role="img" aria-label={t('tasks.trend')} onPointerLeave={() => setHover(null)}>
      <motion.polygon
        points={`${pts[0]![0]},${h} ${line} ${pts.at(-1)![0]},${h}`}
        fill="var(--t-accent-soft)"
        initial={reduce ? false : { opacity: 0 }}
        animate={{ opacity: 0.7 }}
        transition={{ duration: 0.4, delay: draw * 0.5 }}
      />
      {hp && <line x1={hp[0]} x2={hp[0]} y1={0} y2={h} stroke="var(--t-line-strong)" strokeDasharray="3 3" className="anim-fade" />}
      <motion.polyline
        key={values.length}
        points={line}
        fill="none"
        stroke="var(--t-accent)"
        strokeWidth="2.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        initial={reduce ? false : { pathLength: 0 }}
        animate={{ pathLength: 1 }}
        transition={{ duration: draw, ease: 'easeOut' }}
      />
      {pts.map(([x, y], i) => {
        const top = values[i] === best
        const r = (top ? 4.5 : 3) + (hover === i ? 2 : 0)
        return (
          <g key={i} onPointerEnter={() => setHover(i)} onClick={() => setHover(i)}>
            {top && !reduce && (
              <motion.circle
                cx={x}
                cy={y}
                fill="var(--t-success)"
                initial={{ r: 4.5, opacity: 0 }}
                animate={{ r: [4.5, 11], opacity: [0.35, 0] }}
                transition={{ duration: 1.6, repeat: Infinity, delay: draw, ease: 'easeOut' }}
              />
            )}
            <motion.circle
              cx={x}
              cy={y}
              fill={top ? 'var(--t-success)' : 'var(--t-surface)'}
              stroke="var(--t-accent)"
              strokeWidth="2"
              initial={reduce ? false : { r: 0 }}
              animate={{ r }}
              transition={hover === null ? { type: 'spring', stiffness: 500, damping: 18, delay: draw * ((i + 1) / pts.length) + i * step * 0.2 } : { duration: 0.12 }}
            />
            {/* Wider invisible target so a point is easy to hover or tap. */}
            <circle cx={x} cy={y} r={12} fill="transparent" className="cursor-pointer" />
          </g>
        )
      })}
      {hp && (
        // Outer group places the label (SVG attribute); the inner one animates (CSS transform).
        <g className="pointer-events-none" transform={`translate(${Math.min(Math.max(hp[0] - tipW / 2, 0), w - tipW)} ${hp[1] > 30 ? hp[1] - 30 : hp[1] + 10})`}>
          <g key={hover} className="anim-fade">
            <rect width={tipW} height={20} rx={6} fill="var(--t-surface)" stroke="var(--t-line)" />
            <text x={tipW / 2} y={14} textAnchor="middle" fontSize="11" fontWeight="600" fill="var(--t-fg)">
              {label}
            </text>
          </g>
        </g>
      )}
    </svg>
  )
}

/** Rolling score shown with the precision of the final one, so 0.912 never flickers as 0.91234. */
const score = (n: number, final: number) => (n === final ? String(final) : n.toFixed(Math.min(6, (String(final).split('.')[1] ?? '').length)))

type LbRow = { rank: number; userId: string; score: number | null; createdAt: number; attempts: number }

function Leaderboard({ task }: { task: Task }) {
  const { t, fmt } = useI18n()
  const me = useMe()
  const [limit, setLimit] = useState(50)
  const q = useQuery({
    queryKey: ['leaderboard', task.id, limit],
    queryFn: () => api<{ items: LbRow[]; total: number; mine: LbRow | null }>(`/api/tasks/${task.id}/leaderboard?limit=${limit}`),
    refetchInterval: 15_000,
    placeholderData: (prev) => prev,
  })
  if (!task.leaderboard && !task.canManage) return <EmptyState title={t('tasks.lb.off')} />
  if (q.isPending) return <Skeleton className="h-48" />
  if (!q.data?.items.length)
    return (
      <Card>
        <EmptyState icon={<Trophy />} title={t('tasks.lb.empty')} />
      </Card>
    )
  return (
    <Card className="overflow-hidden">
      <table className="w-full text-sm">
        <thead className="border-b border-line bg-surface-2 text-left text-xs text-fg-3">
          <tr>
            <th className="w-16 px-4 py-2.5 font-medium">{t('tasks.lb.rank')}</th>
            <th className="px-2 py-2.5 font-medium">{t('tasks.lb.member')}</th>
            <th className="px-2 py-2.5 text-right font-medium">{t('tasks.lb.score')}</th>
            <th className="hidden px-2 py-2.5 text-right font-medium sm:table-cell">{t('tasks.lb.attempts')}</th>
            <th className="hidden px-4 py-2.5 text-right font-medium sm:table-cell">{t('tasks.lb.when')}</th>
          </tr>
        </thead>
        <tbody>
          {[...q.data.items, ...(q.data.mine && !q.data.items.some((r) => r.userId === me.id) ? [q.data.mine] : [])].map((r, i) => (
            // layout: when ranks change, each row glides to its new place (transform only).
            <motion.tr
              key={r.userId}
              layout="position"
              initial={{ opacity: 0, x: -8 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: Math.min(i, 15) * 0.03, layout: { type: 'spring', stiffness: 380, damping: 34 } }}
              className={cx('border-b border-line transition-colors last:border-0 hover:bg-surface-2', r.userId === me.id && 'bg-accent-soft hover:bg-accent-soft')}
            >
              <td className="px-4 py-2.5">
                <motion.span
                  initial={r.rank <= 3 ? { scale: 0, rotate: -30 } : false}
                  animate={{ scale: 1, rotate: 0 }}
                  transition={{ type: 'spring', stiffness: 520, damping: 14, delay: 0.15 + Math.min(i, 15) * 0.03 }}
                  className={cx('inline-flex size-7 items-center justify-center rounded-full text-xs font-bold', r.rank === 1 ? 'bg-warning-soft text-warning' : r.rank <= 3 ? 'bg-surface-3 text-fg-2' : 'text-fg-4')}
                >
                  {r.rank}
                </motion.span>
              </td>
              <td className="px-2 py-2.5">
                <span className="flex items-center gap-2">
                  <UserAvatar id={r.userId} size="sm" />
                  <UserName id={r.userId} className="truncate" />
                  {r.userId === me.id && <Badge tone="accent">{t('tasks.lb.you')}</Badge>}
                </span>
              </td>
              <td className="px-2 py-2.5 text-right font-mono font-semibold">{r.score === null ? '—' : <CountUp value={r.score} format={(n) => score(n, r.score!)} delay={Math.min(i, 15) * 0.03} />}</td>
              <td className="hidden px-2 py-2.5 text-right text-fg-3 sm:table-cell">{r.attempts}</td>
              <td className="hidden px-4 py-2.5 text-right text-xs text-fg-4 sm:table-cell">{fmt.relative(r.createdAt)}</td>
            </motion.tr>
          ))}
        </tbody>
      </table>
      {q.data.total > q.data.items.length && (
        <button className="w-full border-t border-line py-2.5 text-xs text-accent-text hover:bg-surface-2" onClick={() => setLimit((n) => n + 50)}>
          {t('common.loadMore')}（{q.data.items.length}／{q.data.total}）
        </button>
      )}
    </Card>
  )
}

type Overview = { perUser: { userId: string; best: { status: string; score: number | null } | null; attempts: number }[]; notSubmitted: string[]; reasons: { message: string; count: number }[] }

function Manage({ task }: { task: Task }) {
  const { t } = useI18n()
  const msg = useResultMessage()
  const overview = useQuery({ queryKey: ['task-overview', task.id], queryFn: () => api<Overview>(`/api/tasks/${task.id}/overview`) })
  const [allLimit, setAllLimit] = useState(50)
  const all = useSubmissions(task.id, { all: true, trial: false, limit: allLimit })
  const [view, setView] = useState<'users' | 'all'>('users')
  const maxReason = useMemo(() => Math.max(1, ...(overview.data?.reasons.map((r) => r.count) ?? [1])), [overview.data])
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented
          value={view}
          onChange={setView}
          options={[
            { value: 'users', label: t('tasks.manage.perUser') },
            { value: 'all', label: t('tasks.tab.manage') },
          ]}
        />
        <Button icon={<Download className="size-4" />} onClick={() => (location.href = `/api/tasks/${task.id}/export.csv`)}>
          {t('tasks.manage.export')}
        </Button>
      </div>
      {view === 'users' ? (
        <div className="grid gap-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
          <Card className="divide-y divide-line">
            {overview.data?.perUser.map((p) => (
              <div key={p.userId} className="flex items-center gap-3 px-4 py-2.5 text-sm">
                <UserAvatar id={p.userId} size="sm" />
                <UserName id={p.userId} className="flex-1 truncate" />
                <span className="text-xs text-fg-4">{p.attempts}×</span>
                <SubmissionBadge status={p.best?.status ?? null} score={p.best?.score} />
              </div>
            ))}
            {overview.data && !overview.data.perUser.length && <EmptyState title={t('tasks.historyEmpty')} />}
          </Card>
          <div className="flex flex-col gap-5">
            <Card className="p-4">
              <div className="mb-3 text-[13px] font-medium text-fg-2">{t('tasks.manage.reasons')}</div>
              <ul className="flex flex-col gap-2">
                {overview.data?.reasons.map((r, i) => (
                  <li key={r.message} className="text-xs">
                    <div className="mb-1 flex justify-between gap-2">
                      <span className="truncate text-fg-2">{msg(r.message)}</span>
                      <CountUp className="text-fg-4" value={r.count} format={(n) => String(Math.round(n))} delay={i * 0.06} />
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
                      <Bar className="rounded-full bg-danger" value={r.count / maxReason} delay={i * 0.06} />
                    </div>
                  </li>
                ))}
                {overview.data && !overview.data.reasons.length && <li className="text-xs text-fg-4">{t('common.none')}</li>}
              </ul>
            </Card>
            <Card className="p-4">
              <div className="mb-3 text-[13px] font-medium text-fg-2">{t('tasks.manage.notSubmitted', { n: overview.data?.notSubmitted.length ?? 0 })}</div>
              <div className="flex flex-wrap gap-1.5">
                {overview.data?.notSubmitted.map((id) => (
                  <span key={id} className="inline-flex items-center gap-1.5 rounded-full bg-surface-2 py-0.5 pr-2.5 pl-0.5 text-xs">
                    <UserAvatar id={id} size="xs" />
                    <UserName id={id} />
                  </span>
                ))}
              </div>
            </Card>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {all.data?.items.map((s) => <SubmissionCard key={s.id} s={s} showUser />)}
          {all.data && !all.data.items.length && <EmptyState title={t('tasks.historyEmpty')} />}
          {all.data && all.data.total > all.data.items.length && (
            <Button className="self-center" onClick={() => setAllLimit((n) => n + 50)}>
              {t('common.loadMore')}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

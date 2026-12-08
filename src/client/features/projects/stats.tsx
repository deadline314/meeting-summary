import { useQuery } from '@tanstack/react-query'
import { api } from '../../lib/api'
import { useI18n, type MsgKey } from '../../lib/i18n'
import { Bar, CountUp } from '../../ui/chart'
import { Card, Skeleton } from '../../ui/misc'
import { Tooltip } from '../../ui/tooltip'
import { IssueStatusIcon } from './icons'

type Summary = { avg: number; median: number; n: number } | null
type Stats = {
  total: number
  sampled: number
  lead: Summary
  cycle: Summary
  statuses: { status: string; avg?: number; median?: number; n?: number }[]
  weeks: { start: number; done: number }[]
}

const DAY = 86400_000

export function ProjectStats({ projectKey }: { projectKey: string }) {
  const { t, fmt } = useI18n()
  const q = useQuery({ queryKey: ['stats', projectKey], queryFn: () => api<Stats>(`/api/projects/${projectKey}/stats`) })
  if (q.isPending) return <Skeleton className="m-4 h-72" />
  if (q.isError) throw q.error
  const s = q.data
  const days = (ms: number) => (ms >= DAY ? t('tl.days', { n: Math.round((ms / DAY) * 10) / 10 }) : t('tl.hours', { n: Math.max(1, Math.round(ms / 3600_000)) }))
  const maxStatus = Math.max(1, ...s.statuses.map((x) => x.avg ?? 0))
  const maxWeek = Math.max(1, ...s.weeks.map((w) => w.done))
  const avgWeek = s.weeks.reduce((a, w) => a + w.done, 0) / Math.max(1, s.weeks.length)
  const metric = (title: string, hint: string, v: Summary, name: string) => (
    <Card className="flex flex-col gap-3 p-4">
      <div>
        <div className="text-sm font-semibold">{title}</div>
        <div className="text-xs text-fg-4">{hint}</div>
      </div>
      {v ? (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <div className="text-xs text-fg-4">{t('stats.avg')}</div>
            <CountUp name={name} className="block text-2xl font-bold tracking-tight" value={v.avg} format={days} />
          </div>
          <div>
            <div className="text-xs text-fg-4">{t('stats.median')}</div>
            <CountUp className="block text-2xl font-bold tracking-tight" value={v.median} format={days} delay={0.08} />
          </div>
          <div className="col-span-2 text-xs text-fg-4">{t('stats.samples', { n: v.n })}</div>
        </div>
      ) : (
        <div className="py-3 text-sm text-fg-4">{t('stats.none')}</div>
      )}
    </Card>
  )
  return (
    <div className="flex flex-col gap-4 p-4 md:p-6">
      {s.total > s.sampled && <p className="text-xs text-warning">{t('stats.sampled', { n: s.sampled })}</p>}
      <div className="grid gap-4 md:grid-cols-2">
        {metric(t('stats.lead'), t('stats.leadHint'), s.lead, 'lead')}
        {metric(t('stats.cycle'), t('stats.cycleHint'), s.cycle, 'cycle')}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-4">
          <div className="mb-3 text-sm font-semibold">{t('stats.inStatus')}</div>
          <ul className="chart-dim -mx-1.5 flex flex-col gap-1">
            {s.statuses.map((x, i) => (
              <li key={x.status} className="grid grid-cols-[6.5rem_1fr_4rem] items-center gap-2 rounded-lg px-1.5 py-[3px] text-[13px] transition-[background-color,opacity] duration-150 hover:bg-surface-2">
                <span className="flex items-center gap-1.5 truncate">
                  <IssueStatusIcon status={x.status} />
                  {t(`status.${x.status}` as MsgKey)}
                </span>
                <span className="h-2 overflow-hidden rounded-full bg-surface-3">
                  <Bar className="rounded-full bg-accent" value={(x.avg ?? 0) / maxStatus} delay={i * 0.05} />
                </span>
                <span className="text-right text-xs text-fg-3">{x.avg ? <CountUp value={x.avg} format={days} delay={i * 0.05} /> : '—'}</span>
              </li>
            ))}
          </ul>
        </Card>
        <Card className="p-4">
          <div className="mb-3 text-sm font-semibold">{t('stats.weekly')}</div>
          <div className="relative">
            <div className="chart-dim flex h-36 gap-1 border-b border-line pt-4 pr-10">
              {s.weeks.map((w, i) => (
                <Tooltip key={w.start} label={t('stats.weekOf', { date: fmt.day(w.start), n: w.done })}>
                  <div className="group relative h-full min-w-0 flex-1 transition-opacity duration-150">
                    <Bar vertical className="absolute inset-0 rounded-t-md bg-success transition-[filter] duration-150 group-hover:brightness-110" value={w.done / maxWeek} delay={i * 0.03} />
                    {w.done > 0 && (
                      <span className="anim-fade absolute inset-x-0 text-center text-[10px] text-fg-4 tabular-nums group-hover:text-fg-2" style={{ bottom: `calc(${(w.done / maxWeek) * 100}% + 2px)`, animationDelay: `${200 + i * 30}ms` }}>
                        {w.done}
                      </span>
                    )}
                  </div>
                </Tooltip>
              ))}
            </div>
            {avgWeek > 0 && (
              <div className="anim-fade pointer-events-none absolute inset-x-0 border-t border-dashed border-fg-4" style={{ bottom: `calc(${avgWeek / maxWeek} * (100% - 1rem))`, animationDelay: '450ms' }}>
                <span className="absolute right-0 bottom-0.5 text-[10px] whitespace-nowrap text-fg-4">{t('stats.avgLine', { n: Math.round(avgWeek * 10) / 10 })}</span>
              </div>
            )}
          </div>
          <div className="mt-1 flex justify-between pr-10 text-[10px] text-fg-4">
            <span>{fmt.day(s.weeks[0]!.start)}</span>
            <span>{fmt.day(s.weeks[s.weeks.length - 1]!.start)}</span>
          </div>
        </Card>
      </div>
    </div>
  )
}

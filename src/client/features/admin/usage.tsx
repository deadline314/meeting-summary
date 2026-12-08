import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, Database, Gauge, HardDrive, PlayCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import { api } from '../../lib/api'
import { useI18n, type MsgKey } from '../../lib/i18n'
import { Avatar } from '../../ui/avatar'
import { cx } from '../../ui/cx'
import { Bar, CountUp } from '../../ui/chart'
import { Card, Skeleton } from '../../ui/misc'

type Meter = { used: number; limit: number; pct: number }
export type Usage = {
  storage: Meter
  database: Meter
  requests: Meter
  grading: { runs: number; ms: number }
  topStorage: { userId: string; name: string; bytes: number }[]
  warn: string[]
}

export const usageQuery = { queryKey: ['admin-usage'], queryFn: () => api<Usage>('/api/admin/usage'), staleTime: 60_000 }

function MeterCard({ icon, title, format, m, i }: { icon: ReactNode; title: string; format: (n: number) => string; m: Meter; i: number }) {
  const { t } = useI18n()
  const tone = m.pct >= 80 ? 'bg-danger' : m.pct >= 60 ? 'bg-warning' : 'bg-accent'
  return (
    <Card className="anim-rise group flex flex-col gap-3 p-4 transition-[box-shadow,border-color] duration-200 hover:border-line-strong" style={{ animationDelay: `${i * 60}ms` }}>
      <div className="flex items-center gap-2 text-sm font-semibold [&_svg]:size-4 [&_svg]:text-fg-3 [&_svg]:transition-transform [&_svg]:duration-200 group-hover:[&_svg]:scale-110">
        {icon}
        {title}
        <CountUp className={cx('ml-auto text-xs font-medium', m.pct >= 80 ? 'text-danger' : 'text-fg-3')} value={m.pct} format={(n) => t('usage.pct', { n: Math.round(n) })} delay={i * 0.06} />
      </div>
      <div className="text-xl font-bold tracking-tight">
        <CountUp value={m.used} format={format} delay={i * 0.06} /> <span className="text-fg-4">/ {format(m.limit)}</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-surface-2">
        <Bar className={cx('rounded-full transition-colors', tone)} value={Math.max(m.pct, 0.5) / 100} delay={i * 0.06} />
      </div>
    </Card>
  )
}

/** Free-plan usage at a glance; anything at 80% or more turns red and is listed on top. */
export function UsagePanel() {
  const { t, fmt } = useI18n()
  const q = useQuery(usageQuery)
  if (q.isPending) return <Skeleton className="h-72" />
  if (q.isError) throw q.error
  const u = q.data
  return (
    <div className="flex flex-col gap-4">
      {u.warn.length > 0 && <UsageWarning warn={u.warn} />}
      <div className="grid gap-4 md:grid-cols-3">
        <MeterCard i={0} icon={<HardDrive />} title={t('usage.storage')} format={fmt.bytes} m={u.storage} />
        <MeterCard i={1} icon={<Database />} title={t('usage.database')} format={fmt.bytes} m={u.database} />
        <MeterCard i={2} icon={<Gauge />} title={t('usage.requests')} format={(n) => fmt.number(Math.round(n))} m={u.requests} />
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <Card className="flex flex-col gap-2 p-4">
          <div className="flex items-center gap-2 text-sm font-semibold [&_svg]:size-4 [&_svg]:text-fg-3">
            <PlayCircle />
            {t('usage.grading')}
          </div>
          <div className="flex items-baseline gap-4">
            <CountUp className="text-xl font-bold" value={u.grading.runs} format={(n) => t('usage.runs', { n: fmt.number(Math.round(n)) })} delay={0.18} />
            <CountUp className="text-sm text-fg-3" value={Math.round(u.grading.ms / 60_000)} format={(n) => t('usage.minutes', { n: fmt.number(Math.round(n)) })} delay={0.24} />
          </div>
          <p className="text-xs text-fg-4">{t('usage.gradingFree')}</p>
        </Card>
        <Card className="p-4">
          <div className="mb-2 text-sm font-semibold">{t('usage.topStorage')}</div>
          {u.topStorage.length ? (
            <ol className="chart-dim -mx-1.5 flex flex-col gap-0.5">
              {u.topStorage.map((r, i) => (
                <li key={r.userId} className="relative flex items-center gap-2 overflow-hidden rounded-lg px-1.5 py-1 text-sm">
                  {/* Share of the largest user's storage, drawn behind the row. */}
                  <span className="absolute inset-0 -z-0">
                    <Bar className="bg-accent-soft" value={r.bytes / u.topStorage[0]!.bytes} delay={0.2 + i * 0.05} />
                  </span>
                  <Avatar id={r.userId} name={r.name} size="xs" className="relative" />
                  <span className="relative flex-1 truncate">{r.name}</span>
                  <CountUp className="relative text-xs text-fg-3" value={r.bytes} format={fmt.bytes} delay={0.2 + i * 0.05} />
                </li>
              ))}
            </ol>
          ) : (
            <p className="text-sm text-fg-4">{t('usage.noFiles')}</p>
          )}
        </Card>
      </div>
      <p className="text-xs text-fg-4">{t('usage.hint')}</p>
    </div>
  )
}

export function UsageWarning({ warn }: { warn: string[] }) {
  const { t } = useI18n()
  return (
    <div className="flex items-start gap-2.5 rounded-xl bg-danger-soft px-4 py-3 text-sm text-danger">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <span>{t('usage.warn', { items: warn.map((w) => t(`usage.${w}` as MsgKey)).join('、') })}</span>
    </div>
  )
}

import { FolderKanban, Globe2, Users, X } from 'lucide-react'
import { useI18n } from '../../lib/i18n'
import { useDirectory } from '../../lib/session'
import { Select } from '../../ui/field'
import { Badge } from '../../ui/misc'
import { Segmented } from '../../ui/tabs'
import { Tooltip } from '../../ui/tooltip'
import { UserChips } from '../../ui/user-picker'
import { useProjects } from '../projects/model'
import type { Task } from './model'

/** Who a task is for, as the settings form edits it (MS-68). */
export type AudienceValue = { mode: 'all' | 'assigned'; userIds: string[]; projectIds: string[] }

export const audienceOf = (task: Task): AudienceValue => ({
  mode: task.audience,
  userIds: task.assignees?.userIds ?? [],
  projectIds: task.assignees?.projects.map((p) => p.id) ?? [],
})

/** Same audience regardless of pick order (lists are ignored while it is for everyone). */
export const sameAudience = (a: AudienceValue, b: AudienceValue) => {
  const key = (x: AudienceValue) => (x.mode === 'all' ? 'all' : `${[...x.userIds].sort()}|${[...x.projectIds].sort()}`)
  return key(a) === key(b)
}

export const audienceEmpty = (a: AudienceValue) => a.mode === 'assigned' && !a.userIds.length && !a.projectIds.length

const MAX_NAMES = 20

/** "Assigned to 5" for managers (hover lists them), "Assigned to you" for students; nothing when it is for everyone. */
export function AudienceBadge({ task }: { task: Task }) {
  const { t } = useI18n()
  const dir = useDirectory()
  if (task.audience !== 'assigned') return null
  const ids = task.assignees?.memberIds
  if (!ids) {
    return (
      <Tooltip label={t('tasks.audience.youHint')}>
        <Badge tone="info" tabIndex={0} data-testid="audience-badge">
          <Users className="size-3" />
          {t('tasks.audience.you')}
        </Badge>
      </Tooltip>
    )
  }
  const names = ids.map((id) => dir.get(id)?.name ?? t('common.unknownUser'))
  const label = names.length > MAX_NAMES ? `${names.slice(0, MAX_NAMES).join('、')} ${t('tasks.audience.more', { n: names.length - MAX_NAMES })}` : names.join('、')
  return (
    <Tooltip label={label || t('tasks.audience.nobody')}>
      <Badge tone="info" tabIndex={0} data-testid="audience-badge">
        <Users className="size-3" />
        {t('tasks.audience.count', { n: ids.length })}
      </Badge>
    </Tooltip>
  )
}

/** Everyone, or picked people and whole projects. */
export function AudienceField({ value, onChange, named }: { value: AudienceValue; onChange(v: AudienceValue): void; named: Task['assignees'] }) {
  const { t } = useI18n()
  const projects = useProjects()
  const nameOf = (id: string) => named?.projects.find((p) => p.id === id) ?? projects.data?.find((p) => p.id === id)
  const left = (projects.data ?? []).filter((p) => p.state === 'active' && !value.projectIds.includes(p.id))
  return (
    <div className="flex flex-col gap-3" data-testid="audience-field">
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-medium text-fg-2">{t('tasks.audience.label')}</span>
        <Segmented
          className="self-start"
          value={value.mode}
          onChange={(mode) => onChange({ ...value, mode })}
          options={[
            { value: 'all', label: t('tasks.audience.all'), icon: <Globe2 /> },
            { value: 'assigned', label: t('tasks.audience.assigned'), icon: <Users /> },
          ]}
        />
        <p className="text-xs text-fg-4">{value.mode === 'all' ? t('tasks.audience.allHint') : t('tasks.audience.assignedHint')}</p>
      </div>
      {value.mode === 'assigned' && (
        <div className="anim-rise flex flex-col gap-3 rounded-xl border border-line bg-surface-2 p-3">
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-fg-2">{t('tasks.audience.people')}</span>
            <UserChips value={value.userIds} onChange={(userIds) => onChange({ ...value, userIds })} />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-[13px] font-medium text-fg-2">{t('tasks.audience.projects')}</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {value.projectIds.map((id) => {
                const p = nameOf(id)
                return (
                  <span key={id} className="anim-rise inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-surface pr-1 pl-2.5 text-[13px]">
                    <FolderKanban className="size-3.5 text-fg-4" />
                    {p ? p.name : id}
                    <Tooltip label={t('tasks.audience.remove')}>
                      <button
                        type="button"
                        aria-label={t('tasks.audience.remove')}
                        onClick={() => onChange({ ...value, projectIds: value.projectIds.filter((x) => x !== id) })}
                        className="rounded-full p-0.5 text-fg-4 hover:bg-surface-3 hover:text-fg max-md:p-1.5"
                      >
                        <X className="size-3.5" />
                      </button>
                    </Tooltip>
                  </span>
                )
              })}
              {!left.length && !value.projectIds.length && <span className="text-xs text-fg-4">{t('tasks.audience.noProjects')}</span>}
              {left.length > 0 && (
                <Select
                  aria-label={t('tasks.audience.addProject')}
                  value=""
                  onChange={(e) => e.target.value && onChange({ ...value, projectIds: [...value.projectIds, e.target.value] })}
                  className="h-8 w-auto max-md:h-11"
                >
                  <option value="">{t('tasks.audience.addProject')}</option>
                  {left.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
              )}
            </div>
          </div>
          {audienceEmpty(value) && <p className="text-xs text-warning">{t('tasks.audience.empty')}</p>}
        </div>
      )}
    </div>
  )
}

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ChevronDown, ChevronUp, Download, ExternalLink, Eye, FileArchive, FileCode2, FileText, Film, HardDrive, Image as ImageIcon, Link2, Paperclip, Trash2, Upload, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { useRef, useState, type DragEvent } from 'react'
import { api } from '../../lib/api'
import { useI18n } from '../../lib/i18n'
import { useMe, isAdminRole } from '../../lib/session'
import { compressImage, fileUrl, uploadFile, type Uploaded } from '../../lib/upload'
import { download, fetchBytes, makeZip, uniqueName } from '../../lib/zip'
import { Button, IconButton } from '../../ui/button'
import { ContextMenu, CtxItem, CtxLabel, CtxSeparator, copyText, siteLink } from '../../ui/context-menu'
import { Bar } from '../../ui/chart'
import { cx } from '../../ui/cx'
import { confirm } from '../../ui/dialog'
import { Input } from '../../ui/field'
import { EmptyState } from '../../ui/misc'
import { toastError } from '../../ui/toast'
import { driveKind } from '../../lib/markdown'
import { DrivePickerButton, linkDriveUrl, type DriveLinked } from './drive'
import { FilePreviewDialog, isPreviewable } from './file-preview'

export type FileRow = Uploaded & { ownerId: string; createdAt: number; driveUrl: string | null; driveOwner?: string | null }

type Pending = { key: string; name: string; pct: number; abort: AbortController }

export function useFiles(parentType: string, parentId: string) {
  return useQuery({
    queryKey: ['files', parentType, parentId],
    queryFn: async () => (await api<{ items: FileRow[] }>(`/api/files?parentType=${parentType}&parentId=${parentId}`)).items,
  })
}

export function iconFor(f: { mime: string; kind: string; name: string }) {
  if (f.kind === 'drive') return HardDrive
  if (f.mime.startsWith('image/')) return ImageIcon
  if (f.mime.startsWith('video/')) return Film
  if (/\.(py|ipynb|js|ts|tsx|cpp|c|h|java|go|rs|rb|sh|r|m|json|yaml|yml)$/i.test(f.name)) return FileCode2
  return FileText
}

/**
 * Attachment list with drag-and-drop upload, per-file progress, Drive links and in-page preview.
 * `sortable` adds move up/down (order is kept by the server); `zipName` adds "download all" as one ZIP.
 */
export function FilesPanel({
  parentType,
  parentId,
  canUpload = true,
  sortable,
  zipName,
  onDriveLinked,
}: {
  parentType: string
  parentId: string
  canUpload?: boolean
  sortable?: boolean
  zipName?: string
  onDriveLinked?(files: DriveLinked[]): void
}) {
  const { t, fmt } = useI18n()
  const me = useMe()
  const qc = useQueryClient()
  const list = useFiles(parentType, parentId)
  const [pending, setPending] = useState<Pending[]>([])
  const [over, setOver] = useState(false)
  const [drive, setDrive] = useState(false)
  const [preview, setPreview] = useState<FileRow | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const refresh = () => qc.invalidateQueries({ queryKey: ['files', parentType, parentId] })

  const upload = async (files: File[]) => {
    for (const raw of files) {
      const key = crypto.randomUUID()
      const abort = new AbortController()
      setPending((p) => [...p, { key, name: raw.name, pct: 0, abort }])
      try {
        const file = await compressImage(raw)
        await uploadFile(file, { parentType, parentId }, { signal: abort.signal, onProgress: (pct) => setPending((p) => p.map((x) => (x.key === key ? { ...x, pct } : x))) })
        refresh()
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) toastError(err, { label: t('common.retry'), run: () => upload([raw]) })
      } finally {
        setPending((p) => p.filter((x) => x.key !== key))
      }
    }
  }
  const move = (i: number, by: -1 | 1) => {
    const rows = [...(list.data ?? [])]
    ;[rows[i], rows[i + by]] = [rows[i + by]!, rows[i]!]
    qc.setQueryData(['files', parentType, parentId], rows)
    api('/api/files/order', { method: 'PUT', body: { parentType, parentId, ids: rows.map((f) => f.id) } }).catch((err) => (toastError(err), refresh()))
  }
  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setOver(false)
    if (canUpload) upload([...e.dataTransfer.files])
  }

  return (
    <div className="flex h-full flex-col gap-3 overflow-y-auto px-4 pt-3 pb-4" onDragOver={(e) => (e.preventDefault(), setOver(true))} onDragLeave={() => setOver(false)} onDrop={onDrop}>
      {canUpload && (
        <div
          className={cx(
            'flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed p-4 text-center text-sm transition-colors',
            over ? 'border-accent bg-accent-soft text-accent-text' : 'border-line text-fg-3',
          )}
        >
          <Upload className="size-5" />
          <span>
            {t('files.drop')}{' '}
            <button className="font-semibold text-accent-text underline-offset-2 hover:underline" onClick={() => input.current?.click()}>
              {t('files.browse')}
            </button>
          </span>
          <input ref={input} type="file" multiple hidden onChange={(e) => (upload([...(e.target.files ?? [])]), (e.target.value = ''))} />
          <DrivePickerButton parentType={parentType} parentId={parentId} onLinked={(f) => (refresh(), onDriveLinked?.(f))} />
          <Button size="sm" variant="ghost" icon={<Link2 className="size-3.5" />} onClick={() => setDrive((d) => !d)}>
            {t('files.linkDrive')}
          </Button>
          <AnimatePresence>{drive && <DriveForm parentType={parentType} parentId={parentId} onDone={(f) => (setDrive(false), refresh(), onDriveLinked?.([f]))} />}</AnimatePresence>
        </div>
      )}
      {zipName && <ZipAllButton files={list.data ?? []} name={zipName} />}
      <ul className="flex flex-col gap-1.5">
        <AnimatePresence initial={false}>
          {pending.map((p) => (
            <motion.li key={p.key} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="rounded-xl border border-line bg-surface p-2.5">
              <div className="flex items-center gap-2 text-sm">
                <Paperclip className="size-4 text-fg-4" />
                <span className="flex-1 truncate">{p.name}</span>
                <span className="text-xs text-fg-4">{t('files.uploading', { pct: p.pct })}</span>
                <IconButton label={t('files.cancel')} icon={<X />} size="sm" onClick={() => p.abort.abort()} />
              </div>
              <div className="mt-2 h-1 overflow-hidden rounded-full bg-surface-3">
                <Bar className="bg-accent" value={p.pct / 100} />
              </div>
            </motion.li>
          ))}
          {list.data?.map((f, i, all) => {
            const Icon = iconFor(f)
            const canDelete = f.ownerId === me.id || isAdminRole(me.role)
            const open = () => (f.kind === 'drive' ? window.open(f.driveUrl!, '_blank', 'noopener') : isPreviewable(f) ? setPreview(f) : (location.href = `${fileUrl(f.id)}?download=1`))
            const remove = async () => {
              if (await confirm({ title: t('common.delete'), body: t('files.deleteConfirm', { name: f.name }), danger: true })) api(`/api/files/${f.id}`, { method: 'DELETE' }).then(refresh, toastError)
            }
            return (
              <FileContextMenu key={f.id} f={f} onOpen={open} onDelete={canDelete ? remove : undefined}>
              <motion.li key={f.id} layout={sortable ? 'position' : false} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="group flex items-center gap-2.5 rounded-xl border border-line bg-surface p-2.5">
                {f.kind === 'image' ? (
                  <img src={fileUrl(f.id)} alt="" className="size-10 shrink-0 rounded-lg border border-line object-cover" loading="lazy" />
                ) : (
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-fg-3">
                    <Icon className="size-5" />
                  </span>
                )}
                <button className="min-w-0 flex-1 text-left" onClick={open}>
                  <div className="truncate text-sm font-medium hover:text-accent-text">{f.name}</div>
                  <div className="truncate text-xs text-fg-4">{f.kind === 'drive' ? [driveKind(f.driveUrl ?? '') === f.name ? 'Google Drive' : driveKind(f.driveUrl ?? ''), f.driveOwner].filter(Boolean).join(' · ') : `${fmt.bytes(f.size)} · ${fmt.relative(f.createdAt)}`}</div>
                </button>
                {f.kind === 'drive' ? (
                  <IconButton label={t('files.preview')} icon={<ExternalLink />} size="sm" onClick={() => window.open(f.driveUrl!, '_blank', 'noopener')} />
                ) : (
                  <IconButton label={t('files.download')} icon={<Download />} size="sm" onClick={() => (location.href = `${fileUrl(f.id)}?download=1`)} />
                )}
                {sortable && (
                  <span className="flex">
                    <IconButton label={t('files.moveUp')} icon={<ChevronUp />} size="sm" disabled={i === 0} onClick={() => move(i, -1)} />
                    <IconButton label={t('files.moveDown')} icon={<ChevronDown />} size="sm" disabled={i === all.length - 1} onClick={() => move(i, 1)} />
                  </span>
                )}
                {canDelete && (
                  <IconButton
                    label={t('common.delete')}
                    icon={<Trash2 />}
                    size="sm"
                    className="opacity-60 group-hover:opacity-100"
                    onClick={remove}
                  />
                )}
              </motion.li>
              </FileContextMenu>
            )
          })}
        </AnimatePresence>
      </ul>
      {!canUpload && !pending.length && list.data?.length === 0 && <EmptyState icon={<Paperclip />} title={t('files.empty')} />}
      {preview && <FilePreviewDialog file={preview} onClose={() => setPreview(null)} />}
    </div>
  )
}

/** Fetches every stored file and saves them as one ZIP (Drive links are not files we hold). */
function ZipAllButton({ files, name }: { files: FileRow[]; name: string }) {
  const { t } = useI18n()
  const [done, setDone] = useState<number | null>(null)
  const stored = files.filter((f) => f.kind !== 'drive')
  if (stored.length < 2) return null
  const run = async () => {
    setDone(0)
    try {
      // ponytail: buffers the files in memory (makeZip); fine for sample code and course data, stream if attachments reach hundreds of MB.
      const used = new Set<string>()
      const entries: { name: string; data: Uint8Array }[] = []
      for (const f of stored) {
        entries.push({ name: uniqueName(f.name, used), data: await fetchBytes(f.id) })
        setDone(entries.length)
      }
      download(makeZip(entries), `${name}.zip`)
    } catch (err) {
      toastError(err)
    } finally {
      setDone(null)
    }
  }
  return (
    <Button size="sm" icon={<FileArchive className="size-3.5" />} className="self-end" loading={done !== null} onClick={run}>
      {done === null ? t('files.downloadAll', { n: stored.length }) : t('files.zipping', { done, total: stored.length })}
    </Button>
  )
}

/** Right-click on an attachment: open, download, copy link, delete (owner or staff). */
export function FileContextMenu({ f, onOpen, onDelete, children }: { f: Pick<FileRow, 'id' | 'name' | 'kind' | 'driveUrl'>; onOpen(): void; onDelete?: () => void; children: React.ReactNode }) {
  const { t } = useI18n()
  return (
    <ContextMenu
      menu={
        <>
          <CtxLabel>{f.name}</CtxLabel>
          <CtxItem icon={<Eye />} onSelect={onOpen}>
            {t('ctx.open')}
          </CtxItem>
          {f.kind !== 'drive' && (
            <CtxItem icon={<Download />} onSelect={() => (location.href = `${fileUrl(f.id)}?download=1`)}>
              {t('files.download')}
            </CtxItem>
          )}
          <CtxItem icon={<Link2 />} onSelect={() => copyText(f.kind === 'drive' ? f.driveUrl! : siteLink(fileUrl(f.id)), t('common.copied'))}>
            {t('pm.copyLink')}
          </CtxItem>
          {onDelete && (
            <>
              <CtxSeparator />
              <CtxItem icon={<Trash2 />} danger onSelect={onDelete}>
                {t('common.delete')}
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

function DriveForm({ parentType, parentId, onDone }: { parentType: string; parentId: string; onDone(f: DriveLinked): void }) {
  const { t } = useI18n()
  const [url, setUrl] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <motion.form
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: 'auto' }}
      exit={{ opacity: 0, height: 0 }}
      className="flex w-full flex-col gap-2 overflow-hidden text-left"
      onSubmit={async (e) => {
        e.preventDefault()
        setBusy(true)
        try {
          onDone(await linkDriveUrl({ parentType, parentId }, url, name))
        } catch (err) {
          toastError(err)
        } finally {
          setBusy(false)
        }
      }}
    >
      <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder={t('files.drivePh')} aria-label={t('files.drivePh')} type="url" required />
      <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={t('files.driveName')} aria-label={t('files.driveName')} />
      <Button type="submit" size="sm" variant="primary" loading={busy} disabled={!/^https:\/\/(drive|docs)\.google\.com\//.test(url)}>
        {t('common.save')}
      </Button>
    </motion.form>
  )
}

export const driveName = driveKind

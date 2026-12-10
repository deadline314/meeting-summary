import { ImagePlus } from 'lucide-react'
import { useRef, useState, type ClipboardEvent, type DragEvent, type RefObject } from 'react'
import { useI18n } from '../../lib/i18n'
import { compressImage, fileUrl, uploadFile } from '../../lib/upload'
import { IconButton } from '../../ui/button'
import { cx } from '../../ui/cx'
import { toastError } from '../../ui/toast'
import { annotateImage } from './annotate'

/** Where images go: the object whose readers may see them. */
export type ImageTarget = { parentType: 'note' | 'issue' | 'project'; parentId: string }

const isImage = (f: File) => f.type.startsWith('image/')
const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files')

/**
 * Images into a Markdown textarea three ways: the button, dragging files onto it, or pasting.
 * Each image shows a placeholder at the caret right away, is optionally marked up, compressed
 * losslessly, uploaded, then replaced by its Markdown; a failure removes the placeholder and
 * offers a retry. Without a target (nowhere to store yet) the textarea takes text only.
 */
export function useImageInsert({ target, textarea, setValue }: { target: ImageTarget | null; textarea: RefObject<HTMLTextAreaElement | null>; setValue(fn: (cur: string) => string): void }) {
  const { t } = useI18n()
  const [pending, setPending] = useState(0)
  const [dragging, setDragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)

  const insert = async (files: File[]) => {
    const images = files.filter(isImage)
    if (!target || !images.length) return
    // All placeholders go in at once, in order, at the caret (or at the end).
    const tokens = images.map(() => `![${t('files.imageUploading')}](uploading:${crypto.randomUUID().slice(0, 8)})`)
    const el = textarea.current
    const focused = !!el && document.activeElement === el
    const from = focused ? el.selectionStart : null
    const to = focused ? el.selectionEnd : null
    setValue((cur) => {
      const a = from ?? cur.length
      const lead = a > 0 && cur[a - 1] !== '\n' ? '\n' : ''
      return cur.slice(0, a) + lead + tokens.map((x) => `${x}\n`).join('') + cur.slice(to ?? a)
    })
    setPending((n) => n + images.length)
    for (const [i, raw] of images.entries()) {
      const token = tokens[i]!
      try {
        const f = await uploadFile(await compressImage(await annotateImage(raw)), target)
        const alt = f.name.replace(/\.\w+$/, '').replace(/[[\]]/g, '')
        // If the placeholder was deleted meanwhile, the image is not wanted there.
        setValue((cur) => cur.replace(token, `![${alt}](${fileUrl(f.id)})`))
      } catch (err) {
        setValue((cur) => cur.replace(`${token}\n`, '').replace(token, ''))
        toastError(err, { label: t('common.retry'), run: () => void insert([raw]) })
      } finally {
        setPending((n) => n - 1)
      }
    }
  }

  const bind = {
    onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
      const images = [...e.clipboardData.files].filter(isImage)
      if (!target || !images.length) return
      e.preventDefault()
      void insert(images)
    },
    onDragOver(e: DragEvent) {
      if (!target || !hasFiles(e)) return
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'copy'
      setDragging(true)
    },
    onDragLeave(e: DragEvent) {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
    },
    onDrop(e: DragEvent) {
      setDragging(false)
      const images = [...e.dataTransfer.files].filter(isImage)
      if (!target || !images.length) return
      // Keeps the page's own drop zones (e.g. issue attachments) from taking the same files.
      e.preventDefault()
      e.stopPropagation()
      void insert(images)
    },
  }

  /** Dashed frame over the textarea while files are dragged onto it; place inside a `relative` box. */
  const dropHint = (
    <div
      aria-hidden
      className={cx(
        'pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-accent bg-accent-soft/80 text-sm font-medium text-accent-text transition-opacity duration-150 motion-reduce:transition-none',
        dragging ? 'opacity-100' : 'opacity-0',
      )}
    >
      {t('files.dropImage')}
    </div>
  )

  const button = target ? (
    <>
      <IconButton label={t('files.insertImage')} icon={<ImagePlus />} size="sm" className="max-md:size-11" onClick={() => picker.current?.click()} />
      <input
        ref={picker}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={(e) => {
          void insert([...(e.target.files ?? [])])
          e.target.value = ''
        }}
      />
    </>
  ) : null

  return { pending, bind, dropHint, button }
}

import { ApiError } from './api'
import type { CodecRequest, CodecResponse } from './image-codec.worker'

export type Uploaded = { id: string; name: string; mime: string; size: number; kind: 'image' | 'file' | 'drive' }

/*
 * Lossless compression before upload: PNGs (screenshots, annotated images) become lossless WebP,
 * same size in pixels and the same pixels, typically a third smaller. Photos (JPEG), GIFs, WebP
 * and the rest are already compressed and pass through untouched: re-encoding them would lose
 * quality. The codec runs in a worker that loads on first use and exits when idle (frees memory).
 */
const IDLE_MS = 15_000
const JOB_MS = 30_000
let worker: Worker | null = null
let idle: ReturnType<typeof setTimeout> | undefined
let seq = 0
const jobs = new Map<number, (webp: ArrayBuffer | null) => void>()

function codec() {
  clearTimeout(idle)
  if (!worker) {
    worker = new Worker(new URL('./image-codec.worker.ts', import.meta.url), { type: 'module' })
    worker.onmessage = (e: MessageEvent<CodecResponse>) => {
      if (e.data.error) console.warn('image compression skipped', e.data.error)
      jobs.get(e.data.id)?.(e.data.webp)
    }
    // A crashed worker (e.g. out of memory) fails its jobs; they keep the original file.
    worker.onerror = () => {
      for (const done of jobs.values()) done(null)
      worker?.terminate()
      worker = null
    }
  }
  return worker
}

function encode(bytes: ArrayBuffer) {
  const id = ++seq
  const w = codec()
  return new Promise<ArrayBuffer | null>((resolve) => {
    const timer = setTimeout(() => done(null), JOB_MS)
    const done = (webp: ArrayBuffer | null) => {
      clearTimeout(timer)
      jobs.delete(id)
      if (!jobs.size) idle = setTimeout(() => (worker?.terminate(), (worker = null)), IDLE_MS)
      resolve(webp)
    }
    jobs.set(id, done)
    w.postMessage({ id, bytes } satisfies CodecRequest, [bytes])
  })
}

/** Returns a smaller, pixel-identical copy when there is one; otherwise the file itself. Never throws. */
export async function compressImage(file: File): Promise<File> {
  if (file.type !== 'image/png' || typeof Worker === 'undefined') return file
  try {
    const webp = await encode(await file.arrayBuffer())
    if (!webp || webp.byteLength >= file.size) return file
    return new File([webp], file.name.replace(/\.\w+$/, '') + '.webp', { type: 'image/webp', lastModified: file.lastModified })
  } catch {
    return file
  }
}

/**
 * PUTs a file with progress. XHR (not fetch) because fetch has no upload progress.
 * Resolves with the stored file, rejects with ApiError (or AbortError when cancelled).
 */
export function uploadFile(
  file: File,
  parent: { parentType: string; parentId: string },
  o: { onProgress?: (pct: number) => void; signal?: AbortSignal } = {},
): Promise<Uploaded> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', `/api/files?${new URLSearchParams(parent)}`)
    xhr.setRequestHeader('content-type', file.type || 'application/octet-stream')
    xhr.setRequestHeader('x-file-name', encodeURIComponent(file.name))
    xhr.upload.onprogress = (e) => e.lengthComputable && o.onProgress?.(Math.round((e.loaded / e.total) * 100))
    xhr.onload = () => {
      let body: { file?: Uploaded; error?: { code: string; message: string; requestId: string; params?: Record<string, string> } } = {}
      try {
        body = JSON.parse(xhr.responseText)
      } catch {
        /* not json */
      }
      if (xhr.status < 300 && body.file) resolve(body.file)
      else {
        const e = body.error
        reject(new ApiError(xhr.status, (e?.code as never) ?? 'internal', e?.message ?? 'Upload failed', e?.requestId, e?.params))
      }
    }
    xhr.onerror = () => reject(new ApiError(0, 'network', 'Network error'))
    xhr.onabort = () => reject(new DOMException('Aborted', 'AbortError'))
    o.signal?.addEventListener('abort', () => xhr.abort())
    xhr.send(file)
  })
}

export const fileUrl = (id: string) => `/files/${id}`

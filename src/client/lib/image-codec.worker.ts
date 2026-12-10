/// <reference lib="webworker" />
import decodePng from '@jsquash/png/decode'
import encodeWebp from '@jsquash/webp/encode'

/*
 * Lossless PNG → WebP, off the main thread so typing and scrolling never stall. The PNG is
 * decoded by a real PNG decoder (not a canvas, which premultiplies alpha and colour-manages),
 * so every pixel, including semi-transparent ones, survives exactly. Answers null whenever the
 * result could not be identical; the caller then keeps the original file.
 */

export type CodecRequest = { id: number; bytes: ArrayBuffer }
export type CodecResponse = { id: number; webp: ArrayBuffer | null; error?: string }

/** WebP's hard limit per side. */
const MAX_SIDE = 16383
/** ~40 MP: beyond this the encoder's memory use is not worth it. */
const MAX_PIXELS = 40_000_000

/** Why a PNG cannot round-trip through 8-bit sRGB WebP unchanged, or null if it can. */
function unsafePng(b: Uint8Array) {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  if (b[24] === 16) return 'deep colour' // WebP is 8 bits per channel
  if (width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) return 'too large'
  // Chunks before the image data: a colour profile (e.g. Display P3 screenshots) would be lost
  // and colours would shift; an animated PNG would lose its frames.
  for (let at = 8; at + 8 <= b.length; ) {
    const type = String.fromCharCode(b[at + 4]!, b[at + 5]!, b[at + 6]!, b[at + 7]!)
    if (type === 'iCCP' || type === 'cICP') return 'colour profile'
    if (type === 'acTL') return 'animated'
    if (type === 'IDAT') return null
    at += 12 + view.getUint32(at)
  }
  return null
}

self.onmessage = async (e: MessageEvent<CodecRequest>) => {
  const { id, bytes } = e.data
  const reply = (r: Omit<CodecResponse, 'id'>, transfer: Transferable[] = []) => self.postMessage({ id, ...r } satisfies CodecResponse, transfer)
  try {
    if (unsafePng(new Uint8Array(bytes))) return reply({ webp: null })
    const pixels = await decodePng(bytes)
    // exact: keep the colour under fully transparent pixels too, so decoding gives back the same RGBA.
    const webp = await encodeWebp(pixels, { lossless: 1, exact: 1, quality: 75, method: 4 })
    reply({ webp }, [webp])
  } catch (err) {
    reply({ webp: null, error: err instanceof Error ? err.message : String(err) })
  }
}

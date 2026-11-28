// Browser-only helpers (createImageBitmap + canvas).
const toBlob = (canvas, type, q) => new Promise((res, rej) => canvas.toBlob(b => b ? res(b) : rej(new Error('toBlob failed')), type, q))
const unsupported = e => Object.assign(new Error('unsupported image'), { kind: 'unsupported_image', cause: e })

async function decode(file, options) {
  try {
    try { return await createImageBitmap(file, options) }
    catch (e) {
      // older browsers reject the options argument with a TypeError
      if (e instanceof TypeError && options) return await createImageBitmap(file)
      throw e
    }
  } catch (e) { throw unsupported(e) }
}

function context(canvas) {
  const ctx = canvas.getContext('2d')
  if (!ctx) throw Object.assign(new Error('canvas unavailable'), { kind: 'canvas_unavailable' })
  return ctx
}

export async function prepareImage(file, { maxSide = 1600, quality = 0.8, rotate = 0 } = {}) {
  const bmp = await decode(file, { imageOrientation: 'from-image' })
  try {
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height))
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale)
    const turns = ((Math.round(rotate / 90) % 4) + 4) % 4
    const canvas = document.createElement('canvas')
    canvas.width = turns % 2 ? h : w
    canvas.height = turns % 2 ? w : h
    const ctx = context(canvas)
    ctx.fillStyle = '#fff'   // JPEG has no alpha: transparent PNGs would turn black
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.translate(canvas.width / 2, canvas.height / 2)
    ctx.rotate(turns * Math.PI / 2)
    ctx.drawImage(bmp, -w / 2, -h / 2, w, h)
    return await toBlob(canvas, 'image/jpeg', quality)
  } finally { bmp.close?.() }
}

export async function makeThumb(blob, size = 320) {
  const bmp = await decode(blob)
  let out
  try {
    const scale = Math.min(1, size / Math.max(bmp.width, bmp.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(bmp.width * scale)
    canvas.height = Math.round(bmp.height * scale)
    const ctx = context(canvas)
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height)
    out = await toBlob(canvas, 'image/jpeg', 0.7)
  } finally { bmp.close?.() }
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(out) })
}

/**
 * Decode a picked file (EXIF orientation applied) onto a canvas whose long side is at most
 * `maxSide` (white background). This is the crop editor's source: big enough for a 1600 px
 * warp, small enough not to keep a 12 MP bitmap around.
 */
export async function fileToCanvas(file, { maxSide = 2400 } = {}) {
  const bmp = await decode(file, { imageOrientation: 'from-image' })
  try {
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(bmp.width * scale))
    canvas.height = Math.max(1, Math.round(bmp.height * scale))
    const ctx = context(canvas)
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height)
    return canvas
  } finally { bmp.close?.() }
}

/** RGBA ImageData of a canvas, downscaled so the long side is at most `maxSide` (e.g. 1000 px for detection). */
export function canvasToImageData(canvas, { maxSide = Infinity } = {}) {
  const scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height))
  if (scale >= 1) return context(canvas).getImageData(0, 0, canvas.width, canvas.height)
  const tmp = document.createElement('canvas')
  try {
    tmp.width = Math.max(1, Math.round(canvas.width * scale))
    tmp.height = Math.max(1, Math.round(canvas.height * scale))
    const c = context(tmp)
    c.imageSmoothingQuality = 'high'
    c.drawImage(canvas, 0, 0, tmp.width, tmp.height)
    return c.getImageData(0, 0, tmp.width, tmp.height)
  } finally { tmp.width = tmp.height = 0 }   // release the backing store right away (iOS canvas memory cap)
}

/** Decode a file straight to (downscaled) ImageData. */
export async function fileToImageData(file, { maxSide = 2400 } = {}) {
  return canvasToImageData(await fileToCanvas(file, { maxSide }))
}

/** Encode RGBA pixels ({ data, width, height }) as a JPEG blob (white under transparent pixels). */
export async function imageDataToJpeg({ data, width, height }, quality = 0.85) {
  const canvas = document.createElement('canvas')
  try {
    canvas.width = width; canvas.height = height
    context(canvas).putImageData(new ImageData(data, width, height), 0, 0)   // wraps the buffer, no copy
    return await toBlob(canvas, 'image/jpeg', quality)
  } finally { canvas.width = canvas.height = 0 }
}

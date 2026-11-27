// Card (business-card quad) detection with OpenCV.js.
// OpenCV (~10 MB) is ONLY reachable through the dynamic import in loadCv(), so Vite puts it
// in its own chunk and the main bundle stays small. Geometry helpers live in ./crop.js (pure JS).
import { orderCorners } from './crop.js'

export const LOW_CONFIDENCE = 0.5
const MAX_SIDE = 1000
const MIN_AREA_FRACTION = 0.2

function unavailable(cause) {
  const err = new Error('OpenCV unavailable')
  err.kind = 'cv_unavailable'
  err.cause = cause
  return err
}

/** Resolve an imported opencv-js module to the ready `cv` object (Promise or onRuntimeInitialized styles). */
async function readyCv(mod) {
  let cv = mod && mod.default !== undefined ? mod.default : mod
  if (cv && typeof cv.then === 'function' && !cv.Mat) cv = await cv // 5.x: the export is a Promise
  if (!cv) throw new Error('empty opencv module')
  if (!cv.Mat) {
    await new Promise((resolve) => {
      const prev = cv.onRuntimeInitialized
      cv.onRuntimeInitialized = () => { if (prev) prev(); resolve() }
    })
  }
  // Older Emscripten builds expose a non-Promise `then` on the module, which would make
  // resolving a Promise with it loop forever.
  if (typeof cv.then === 'function' && !(cv instanceof Promise)) delete cv.then
  return cv
}

/** Memoised loader; a failed load is not memoised so a later call can retry (e.g. back online). */
export function createCvLoader(importer) {
  let pending = null
  return function load() {
    if (!pending) {
      pending = Promise.resolve()
        .then(importer)
        .then(readyCv)
        .then((cv) => ({ cv }))
        .catch((e) => { pending = null; throw unavailable(e) })
    }
    return pending.then((r) => r.cv)
  }
}

export const loadCv = createCvLoader(() => import('./opencvEntry.js'))

function quadArea(pts) {
  let a = 0
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length]
    a += x1 * y2 - x2 * y1
  }
  return Math.abs(a) / 2
}

function rotatedRectPoints(cv, rect) {
  if (cv.RotatedRect && typeof cv.RotatedRect.points === 'function') {
    return cv.RotatedRect.points(rect).map((p) => [p.x, p.y])
  }
  const { center: c, size: s } = rect
  const t = (rect.angle * Math.PI) / 180, cos = Math.cos(t), sin = Math.sin(t)
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => {
    const dx = (sx * s.width) / 2, dy = (sy * s.height) / 2
    return [c.x + dx * cos - dy * sin, c.y + dx * sin + dy * cos]
  })
}

/**
 * Find the business card in an RGBA image ({ data, width, height }).
 * → { corners: [TL, TR, BR, BL] in source pixels | null, confidence 0..1 }
 */
export function detectCard(imageData, cv) {
  const mats = []
  const keep = (m) => { mats.push(m); return m }
  try {
    const { width, height } = imageData
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height))
    const src = keep(new cv.Mat(height, width, cv.CV_8UC4))
    src.data.set(imageData.data)

    let small = src
    if (scale < 1) {
      small = keep(new cv.Mat())
      cv.resize(src, small, new cv.Size(Math.round(width * scale), Math.round(height * scale)), 0, 0, cv.INTER_AREA)
    }
    const minArea = MIN_AREA_FRACTION * small.cols * small.rows

    const gray = keep(new cv.Mat())
    cv.cvtColor(small, gray, cv.COLOR_RGBA2GRAY)
    cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0)
    const edges = keep(new cv.Mat())
    cv.Canny(gray, edges, 50, 150)
    const kernel = keep(cv.Mat.ones(3, 3, cv.CV_8U))
    cv.dilate(edges, edges, kernel)

    const contours = keep(new cv.MatVector())
    const hierarchy = keep(new cv.Mat())
    cv.findContours(edges, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE)

    let best = null, bestArea = 0
    let largest = null, largestArea = 0
    for (let i = 0; i < contours.size(); i++) {
      const c = keep(contours.get(i))
      const area = cv.contourArea(c)
      if (area > largestArea) { largestArea = area; largest = c }
      if (area < minArea) continue
      const approx = keep(new cv.Mat())
      cv.approxPolyDP(c, approx, 0.02 * cv.arcLength(c, true), true)
      if (approx.rows !== 4 || !cv.isContourConvex(approx)) continue
      const pts = []
      for (let k = 0; k < 4; k++) pts.push([approx.data32S[k * 2], approx.data32S[k * 2 + 1]])
      const qa = quadArea(pts)
      if (qa >= minArea && qa > bestArea) { bestArea = qa; best = { pts, fill: Math.min(area, qa) / Math.max(area, qa) } }
    }

    let pts, confidence
    if (best) {
      pts = best.pts
      confidence = 0.6 + 0.4 * best.fill
    } else if (largest) {
      const rect = cv.minAreaRect(largest)
      const rectArea = rect.size.width * rect.size.height
      if (rectArea < minArea) return { corners: null, confidence: 0 }
      pts = rotatedRectPoints(cv, rect)
      confidence = 0.45 * Math.min(1, largestArea / rectArea)
    } else {
      return { corners: null, confidence: 0 }
    }
    const corners = orderCorners(pts.map(([x, y]) => [
      Math.min(width, Math.max(0, x / scale)),
      Math.min(height, Math.max(0, y / scale))
    ]))
    return { corners, confidence }
  } finally {
    for (const m of mats) { try { m.delete() } catch { /* already freed */ } }
  }
}

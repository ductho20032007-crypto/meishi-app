// Card (business-card quad) detection with OpenCV.js.
// OpenCV (~15 MB chunk) is ONLY reachable through the dynamic import in loadCv(), so Vite puts it
// in its own chunk and the main bundle stays small. Geometry helpers live in ./crop.js (pure JS).
import { orderCorners, quadArea, CARD_RATIO } from './crop.js'

export const LOW_CONFIDENCE = 0.5
const MAX_SIDE = 1000
const MIN_AREA_FRACTION = 0.2 // a detected card must cover >= 20% of the image
const INNER_AREA_FRACTION = 0.05 // smaller quads are only considered as "card lying on a sheet"
const RATIO_SPAN = 0.3 // ratioScore reaches 0 at +-30% from 91:55
const BORDER_PX = 2

function unavailable(cause) {
  return Object.assign(new Error('OpenCV unavailable'), { kind: 'cv_unavailable', cause })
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

/**
 * Memoised loader. Rejects with kind 'cv_unavailable' if the import fails or the runtime does
 * not initialise within `initTimeoutMs`; a failed load is not memoised so a later call can retry.
 */
export function createCvLoader(importer, { initTimeoutMs = 30000 } = {}) {
  let pending = null
  return function load() {
    if (!pending) {
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`OpenCV init timed out after ${initTimeoutMs} ms`)), initTimeoutMs)
      })
      pending = Promise.race([Promise.resolve().then(importer).then(readyCv), timeout])
        .finally(() => clearTimeout(timer))
        .then((cv) => ({ cv }))
        .catch((e) => { pending = null; throw unavailable(e) })
    }
    return pending.then((r) => r.cv)
  }
}

export const loadCv = createCvLoader(() => import('./opencvEntry.js'))

/** Corner points of an OpenCV RotatedRect (uses cv.RotatedRect.points when available). */
export function rotatedRectPoints(cv, rect) {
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

/** 1 at the 91:55 card ratio (either orientation), falling linearly to 0 at +-30%. */
function ratioScore([tl, tr, br, bl]) {
  const d = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1])
  const w = (d(tl, tr) + d(bl, br)) / 2, h = (d(tl, bl) + d(tr, br)) / 2
  const r = Math.max(w, h) / Math.max(1e-9, Math.min(w, h))
  return Math.max(0, 1 - Math.abs(r - CARD_RATIO) / CARD_RATIO / RATIO_SPAN)
}

/**
 * All points of `inner` inside the convex quad `outer` ([TL, TR, BR, BL], i.e. clockwise in
 * y-down image coordinates), allowing them to stick out by up to `tol` px: nested quads often
 * share edges and approxPolyDP jitters vertices by a pixel or two.
 */
function insideConvex(inner, outer, tol = 0) {
  return inner.every(([x, y]) => {
    for (let i = 0; i < outer.length; i++) {
      const [x1, y1] = outer[i], [x2, y2] = outer[(i + 1) % outer.length]
      const len = Math.hypot(x2 - x1, y2 - y1) || 1
      if (((x2 - x1) * (y - y1) - (y2 - y1) * (x - x1)) / len < -tol) return false
    }
    return true
  })
}

function medianOf(u8) {
  const hist = new Uint32Array(256)
  for (let i = 0; i < u8.length; i++) hist[u8[i]]++
  let acc = 0
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc * 2 >= u8.length) return v }
  return 128
}
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

/**
 * Find the business card in an RGBA image ({ data, width, height }).
 *
 * Precondition: the caller should pass an image already downscaled to <= 1000 px on the long
 * side (e.g. the capture preview). Larger inputs still work - they are copied into OpenCV and
 * downscaled with cv.resize - but cost a full-size copy in the wasm heap.
 *
 * Pipeline: gray -> GaussianBlur -> Canny (thresholds from the median gray level) -> dilate ->
 * findContours (RETR_LIST) -> approxPolyDP. Quads nested in a quad of nearly the same size
 * (>= 85% of its area: inner side of the edge band, printed stripe) are dropped in favour of
 * the outer one. Convex quads >= 20% of the image are ranked by
 * area x ratioScore (closeness to 91:55). If the winner contains a distinct smaller quad
 * (>= 5%) that is clearly more card-shaped (ratioScore >= winner + 0.1) - a card lying on a
 * sheet of paper - that inner quad is chosen instead. Without any quad, minAreaRect of the
 * largest contour (>= 20%) is used with confidence <= 0.45.
 *
 * A contour whose own approximation is not a convex quad is approximated via its convex hull.
 *
 * confidence = ratioScore x fill (min/max of quad area and contour area), x 0.5 when the quad covers
 * > 95% of the image or touches the image border, x 0.5 when it still contains another
 * card-shaped quad (ambiguous).
 *
 * @returns {{ corners: number[][] | null, confidence: number }} corners [TL, TR, BR, BL] in
 *   continuous source coordinates (pixel centres at +0.5, the convention of warpCard).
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
    const cols = small.cols, rows = small.rows, imgArea = cols * rows
    const sx = width / cols, sy = height / rows // exact per-axis scale back

    const gray = keep(new cv.Mat())
    cv.cvtColor(small, gray, cv.COLOR_RGBA2GRAY)
    cv.GaussianBlur(gray, gray, new cv.Size(5, 5), 0)
    const m = medianOf(gray.data)
    const lo = clamp(0.66 * m, 10, 60), hi = clamp(1.33 * m, 30, 120)
    const edges = keep(new cv.Mat())
    cv.Canny(gray, edges, lo, hi)
    const kernel = keep(cv.Mat.ones(3, 3, cv.CV_8U))
    cv.dilate(edges, edges, kernel)

    const contours = keep(new cv.MatVector())
    const hierarchy = keep(new cv.Mat())
    cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE)

    const cands = []
    let largest = null, largestArea = 0
    for (let i = 0; i < contours.size(); i++) {
      const c = keep(contours.get(i))
      const area = cv.contourArea(c)
      if (area > largestArea) { largestArea = area; largest = c }
      if (area < INNER_AREA_FRACTION * imgArea) continue
      // Approximate the contour; if that is not a convex quad (e.g. an inner printed edge merged
      // into the outline at low Canny thresholds), approximate its convex hull instead.
      let approx = keep(new cv.Mat())
      cv.approxPolyDP(c, approx, 0.02 * cv.arcLength(c, true), true)
      if (approx.rows !== 4 || !cv.isContourConvex(approx)) {
        const hull = keep(new cv.Mat())
        cv.convexHull(c, hull, false, true)
        approx = keep(new cv.Mat())
        cv.approxPolyDP(hull, approx, 0.02 * cv.arcLength(hull, true), true)
        if (approx.rows !== 4 || !cv.isContourConvex(approx)) continue
      }
      const raw = []
      for (let k = 0; k < 4; k++) raw.push([approx.data32S[k * 2], approx.data32S[k * 2 + 1]])
      const pts = orderCorners(raw)
      const qa = quadArea(pts)
      if (qa < INNER_AREA_FRACTION * imgArea) continue
      // fill: how well the quad explains the region the contour encloses (1 = perfect quad)
      cands.push({ pts, area: qa, rs: ratioScore(pts), fill: Math.min(qa, area) / Math.max(qa, area) })
    }

    // A quad nested in another of nearly the same size is the inner side of the same dilated edge
    // band, or a printed stripe/frame just inside the card edge: keep only the outermost one.
    const tol = 0.01 * Math.max(cols, rows) // 10 px at 1000 px
    const outerMost = cands.filter((c) => !cands.some((o) => o !== c && o.area > c.area &&
      c.area >= 0.85 * o.area && insideConvex(c.pts, o.pts, tol)))
    const score = (c) => c.area * c.rs
    const main = outerMost.filter((c) => c.area >= MIN_AREA_FRACTION * imgArea && c.rs > 0)
    let pts, confidence
    if (main.length) {
      const best = main.reduce((a, b) => (score(b) > score(a) ? b : a))
      const inner = outerMost.filter((c) => c.rs > 0 && c.area < 0.85 * best.area && insideConvex(c.pts, best.pts, tol))
      const better = inner.filter((c) => c.rs >= best.rs + 0.1)
      const chosen = better.length ? better.reduce((a, b) => (score(b) > score(a) ? b : a)) : best
      pts = chosen.pts
      confidence = chosen.rs * chosen.fill
      const touches = pts.some(([x, y]) => x <= BORDER_PX || y <= BORDER_PX || x >= cols - 1 - BORDER_PX || y >= rows - 1 - BORDER_PX)
      if (chosen.area > 0.95 * imgArea || touches) confidence *= 0.5
      if (chosen === best && inner.some((c) => c.rs >= 0.5)) confidence *= 0.5
    } else if (largest) {
      const rect = cv.minAreaRect(largest)
      const rectArea = rect.size.width * rect.size.height
      if (rectArea < MIN_AREA_FRACTION * imgArea) return { corners: null, confidence: 0 }
      pts = orderCorners(rotatedRectPoints(cv, rect))
      confidence = 0.45 * Math.min(1, largestArea / rectArea)
    } else {
      return { corners: null, confidence: 0 }
    }
    // pixel index i in the downscaled image covers [i, i+1) -> centre i + 0.5 -> source coordinate
    const corners = orderCorners(pts.map(([x, y]) => [
      clamp((x + 0.5) * sx, 0, width),
      clamp((y + 0.5) * sy, 0, height)
    ]))
    return { corners, confidence }
  } finally {
    for (const mat of mats) { try { mat.delete() } catch { /* already freed */ } }
  }
}

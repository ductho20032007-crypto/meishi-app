// Pure helpers for the CropEditor component: fit/letterbox mapping between image and screen
// coordinates, handle clamping, "does this move keep the quad valid" and loupe geometry.
// Corners are [TL, TR, BR, BL] as [x, y] in continuous image coordinates (0..width, 0..height).
import { isValidQuad } from './crop.js'

/**
 * Fit an imgW x imgH image inside a boxW x boxH box ("contain"), keeping `pad` px free on every
 * side, centred in the full box. Returns { scale, offsetX, offsetY, width, height } where
 * screen = offset + image * scale.
 */
export function fitRect(imgW, imgH, boxW, boxH, pad = 0) {
  const availW = Math.max(1, boxW - 2 * pad), availH = Math.max(1, boxH - 2 * pad)
  let scale = Math.min(availW / Math.max(1, imgW), availH / Math.max(1, imgH))
  if (!(scale > 0)) scale = 1e-3
  const width = imgW * scale, height = imgH * scale
  return { scale, offsetX: (boxW - width) / 2, offsetY: (boxH - height) / 2, width, height }
}

export const toScreen = (fit, [x, y]) => [fit.offsetX + x * fit.scale, fit.offsetY + y * fit.scale]
export const toImage = (fit, [x, y]) => [(x - fit.offsetX) / fit.scale, (y - fit.offsetY) / fit.scale]

export const clampPoint = ([x, y], width, height) => [Math.min(width, Math.max(0, x)), Math.min(height, Math.max(0, y))]

/** Signed shoelace area > 0, i.e. the points run clockwise on screen (y down) like [TL, TR, BR, BL]. */
export function isClockwiseQuad(pts) {
  let a = 0
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length]
    a += x1 * y2 - x2 * y1
  }
  return a > 0
}

/**
 * Move corner `index` to `point` (clamped into the image). Returns the new corners array, or null
 * when the result would not be a usable crop quad: it must stay strictly convex, of usable size
 * (isValidQuad) AND keep its clockwise [TL, TR, BR, BL] orientation without reordering - so a
 * handle can never be dragged across another one (bow-tie, or a jump that mirrors the quad).
 */
export function moveCorner(corners, index, point, { width, height }) {
  const next = corners.map((p) => [p[0], p[1]])
  next[index] = clampPoint(point, width, height)
  if (!isValidQuad(next, { width, height }) || !isClockwiseQuad(next)) return null
  return next
}

/** Keyboard nudge: move a corner by a screen-pixel delta (converted with the fit scale). Null if blocked or unchanged. */
export function nudgeCorner(corners, index, [dx, dy], scale, bounds) {
  const [x, y] = corners[index]
  const next = moveCorner(corners, index, [x + dx / scale, y + dy / scale], bounds)
  if (!next) return null
  const [nx, ny] = next[index]
  return nx === x && ny === y ? null : next
}

export const fullCorners = (width, height) => [[0, 0], [width, 0], [width, height], [0, height]]

export const scaleCorners = (corners, sx, sy = sx) => corners.map(([x, y]) => [x * sx, y * sy])

/**
 * Loupe drawing rects: the image window of half-size `half` (image px) centred on `point`,
 * clipped to the image, and where that clipped window lands on a square `size`-px loupe canvas
 * (so the point always stays in the centre of the loupe). Null when nothing is visible.
 */
export function loupeSource([px, py], width, height, half, size) {
  const k = size / (2 * half)
  const x0 = Math.max(0, px - half), x1 = Math.min(width, px + half)
  const y0 = Math.max(0, py - half), y1 = Math.min(height, py + half)
  if (!(x1 > x0 && y1 > y0)) return null
  return {
    sx: x0, sy: y0, sw: x1 - x0, sh: y1 - y0,
    dx: (x0 - (px - half)) * k, dy: (y0 - (py - half)) * k, dw: (x1 - x0) * k, dh: (y1 - y0) * k
  }
}

/** Top-left of a `size` loupe placed `gap` px above the finger, flipped below near the top, kept inside the box. */
export function loupePosition([fx, fy], boxW, boxH, size, gap) {
  const left = Math.min(Math.max(0, fx - size / 2), Math.max(0, boxW - size))
  let top = fy - gap - size
  if (top < 0) top = Math.min(fy + gap, Math.max(0, boxH - size))
  return { left, top }
}

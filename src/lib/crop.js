// Pure crop geometry: corner ordering, homography, target size, perspective warp.
// No DOM / OpenCV dependency so manual cropping works even when OpenCV fails to load.

export const CARD_RATIO = 91 / 55

const xy = (p) => (Array.isArray(p) ? p : [p.x, p.y])

/**
 * Order 4 points as [TL, TR, BR, BL]: clockwise (image coords, y down) around the
 * centroid, starting from the point with the smallest x + y. Returns the original
 * point objects (arrays or {x, y}) in the new order. A self-intersecting (bow-tie)
 * input comes out as a simple polygon.
 *
 * Rotation > 45°: "top-left" is purely geometric, so a landscape card rotated more than
 * 45° is read as a portrait card (its physical BL becomes TL, targetSize() returns a
 * portrait size). The user fixes it with the existing "Rotate 90°" button after the crop.
 */
export function orderCorners(points) {
  if (!points || points.length !== 4) throw new Error('orderCorners: need 4 points')
  const c = points.map(xy)
  const cx = c.reduce((s, p) => s + p[0], 0) / 4
  const cy = c.reduce((s, p) => s + p[1], 0) / 4
  const idx = [0, 1, 2, 3].sort(
    (a, b) => Math.atan2(c[a][1] - cy, c[a][0] - cx) - Math.atan2(c[b][1] - cy, c[b][0] - cx)
  )
  let start = 0
  for (let i = 1; i < 4; i++) {
    const p = c[idx[i]], q = c[idx[start]]
    if (p[0] + p[1] < q[0] + q[1]) start = i
  }
  return [0, 1, 2, 3].map((k) => points[idx[(start + k) % 4]])
}

function invalidQuad(detail) {
  return Object.assign(new Error('invalid_quad'), { kind: 'invalid_quad', detail })
}

/**
 * True when `corners` ([TL, TR, BR, BL]) is a usable crop quad: 4 finite points, strictly
 * convex (every consecutive edge cross product has the same sign and is not ~0, which
 * also rules out duplicate and collinear corners), and — if width/height are given —
 * area ≥ minAreaRatio of the image.
 */
export function isValidQuad(corners, { minAreaRatio = 0.01, width, height } = {}) {
  if (!Array.isArray(corners) || corners.length !== 4) return false
  const c = corners.map(xy)
  if (!c.every((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]))) return false
  let sign = 0
  for (let i = 0; i < 4; i++) {
    const a = c[i], b = c[(i + 1) % 4], d = c[(i + 2) % 4]
    const e1x = b[0] - a[0], e1y = b[1] - a[1], e2x = d[0] - b[0], e2y = d[1] - b[1]
    const cross = e1x * e2y - e1y * e2x
    // |cross| = |e1||e2|·sin(turn angle); require a turn of more than ~0.06°
    if (!(Math.abs(cross) > 1e-3 * Math.hypot(e1x, e1y) * Math.hypot(e2x, e2y))) return false
    const s = Math.sign(cross)
    if (sign === 0) sign = s
    else if (s !== sign) return false
  }
  if (width > 0 && height > 0 && quadArea(c) < minAreaRatio * width * height) return false
  return true
}

/** Shoelace area of a polygon given as [x, y] points. */
export function quadArea(pts) {
  let a = 0
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = xy(pts[i]), [x2, y2] = xy(pts[(i + 1) % pts.length])
    a += x1 * y2 - x2 * y1
  }
  return Math.abs(a) / 2
}

/** Solve A x = b (n×n) by Gaussian elimination with partial pivoting. */
function solve(A, b) {
  const n = b.length
  const M = A.map((row, i) => [...row, b[i]])
  let scale = 0
  for (const row of A) for (const v of row) scale = Math.max(scale, Math.abs(v))
  const eps = 1e-10 * (scale || 1) // relative pivot threshold
  for (let col = 0; col < n; col++) {
    let piv = col
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r
    if (!(Math.abs(M[piv][col]) > eps)) throw invalidQuad('singular homography')
    ;[M[col], M[piv]] = [M[piv], M[col]]
    for (let r = col + 1; r < n; r++) {
      const f = M[r][col] / M[col][col]
      if (f !== 0) for (let k = col; k <= n; k++) M[r][k] -= f * M[col][k]
    }
  }
  const x = new Array(n)
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n]
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k]
    x[r] = s / M[r][r]
  }
  return x
}

/** 3×3 homography H with H·src[i] ∝ dst[i] (h33 = 1). Throws kind 'invalid_quad' if (near-)singular. */
export function homography(src, dst) {
  const A = [], b = []
  for (let i = 0; i < 4; i++) {
    const [x, y] = xy(src[i]), [u, v] = xy(dst[i])
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u)
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v)
  }
  const h = solve(A, b)
  return [[h[0], h[1], h[2]], [h[3], h[4], h[5]], [h[6], h[7], 1]]
}

export function applyH(H, x, y) {
  const w = H[2][0] * x + H[2][1] * y + H[2][2]
  return [(H[0][0] * x + H[0][1] * y + H[0][2]) / w, (H[1][0] * x + H[1][1] * y + H[1][2]) / w]
}

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])

/**
 * Output size for corners [TL, TR, BR, BL]: average opposite edges, long side = longSide,
 * snap to 91:55 if within ±tolerance, portrait kept when the quad is taller than wide.
 */
export function targetSize(corners, { longSide = 1600, snap = CARD_RATIO, tolerance = 0.08 } = {}) {
  const [tl, tr, br, bl] = corners.map(xy)
  const width = (dist(tl, tr) + dist(bl, br)) / 2
  const height = (dist(tl, bl) + dist(tr, br)) / 2
  const portrait = height > width
  let ratio = Math.max(width, height) / Math.max(1e-9, Math.min(width, height))
  if (snap && Math.abs(ratio - snap) / snap <= tolerance) ratio = snap
  const short = Math.max(1, Math.round(longSide / ratio))
  return portrait ? { w: short, h: longSide } : { w: longSide, h: short }
}

/**
 * Perspective-warp the quad `corners` ([TL, TR, BR, BL], continuous source coordinates with
 * pixel centres at +0.5) of an RGBA image into a w×h rectangle. Inverse mapping + bilinear
 * sampling; white outside the source. Throws kind 'invalid_quad' unless isValidQuad().
 */
export function warpCard({ data, width, height }, corners, { w, h }) {
  if (!isValidQuad(corners, { width, height })) throw invalidQuad('not a convex quad of usable size')
  const out = new Uint8ClampedArray(w * h * 4)
  const H = homography([[0, 0], [w, 0], [w, h], [0, h]], corners.map(xy))
  const [[a, b, c], [d, e, f], [g, k, l]] = H
  const maxX = width - 1, maxY = height - 1
  let o = 0
  for (let y = 0; y < h; y++) {
    // projective numerators/denominator at (0.5, y + 0.5), stepped by one column at a time
    const py = y + 0.5
    let X = a * 0.5 + b * py + c, Y = d * 0.5 + e * py + f, Z = g * 0.5 + k * py + l
    for (let x = 0; x < w; x++, o += 4, X += a, Y += d, Z += g) {
      const sx = X / Z, sy = Y / Z
      if (!(sx >= 0 && sy >= 0 && sx <= width && sy <= height)) {
        out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 255
        continue
      }
      let fx = sx - 0.5, fy = sy - 0.5
      if (fx < 0) fx = 0; else if (fx > maxX) fx = maxX
      if (fy < 0) fy = 0; else if (fy > maxY) fy = maxY
      const x0 = fx | 0, y0 = fy | 0
      const x1 = x0 < maxX ? x0 + 1 : maxX, y1 = y0 < maxY ? y0 + 1 : maxY
      const ax = fx - x0, ay = fy - y0
      const i00 = (y0 * width + x0) * 4, i10 = (y0 * width + x1) * 4
      const i01 = (y1 * width + x0) * 4, i11 = (y1 * width + x1) * 4
      for (let ch = 0; ch < 4; ch++) {
        const p00 = data[i00 + ch], p01 = data[i01 + ch]
        const top = p00 + (data[i10 + ch] - p00) * ax
        const bot = p01 + (data[i11 + ch] - p01) * ax
        out[o + ch] = top + (bot - top) * ay
      }
    }
  }
  return { data: out, width: w, height: h }
}

/** Default crop quad: inset `inset` (fraction) from each image edge, [TL, TR, BR, BL]. */
export function defaultCorners(width, height, inset = 0.06) {
  const dx = Math.round(width * inset), dy = Math.round(height * inset)
  return [[dx, dy], [width - dx, dy], [width - dx, height - dy], [dx, height - dy]]
}

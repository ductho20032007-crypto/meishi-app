// Pure crop geometry: corner ordering, homography, target size, perspective warp.
// No DOM / OpenCV dependency so manual cropping works even when OpenCV fails to load.

export const CARD_RATIO = 91 / 55

const xy = (p) => (Array.isArray(p) ? p : [p.x, p.y])

/**
 * Order 4 points as [TL, TR, BR, BL]: clockwise (image coords, y down) around the
 * centroid, starting from the point with the smallest x + y. Returns the original
 * point objects (arrays or {x, y}) in the new order.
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

/** Solve A x = b (n×n) by Gaussian elimination with partial pivoting. */
function solve(A, b) {
  const n = b.length
  const M = A.map((row, i) => [...row, b[i]])
  for (let col = 0; col < n; col++) {
    let piv = col
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r
    if (Math.abs(M[piv][col]) < 1e-12) throw new Error('homography: degenerate points')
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

/** 3×3 homography H with H·src[i] ∝ dst[i] (h33 = 1). */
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
 * Perspective-warp the quad `corners` ([TL, TR, BR, BL] in source pixels) of an RGBA
 * image into a w×h rectangle. Inverse mapping + bilinear sampling; white outside the source.
 */
export function warpCard({ data, width, height }, corners, { w, h }) {
  const out = new Uint8ClampedArray(w * h * 4)
  const H = homography([[0, 0], [w, 0], [w, h], [0, h]], corners.map(xy))
  const maxX = width - 1, maxY = height - 1
  let o = 0
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++, o += 4) {
      const [sx, sy] = applyH(H, x + 0.5, y + 0.5)
      if (!(sx >= 0 && sy >= 0 && sx <= width && sy <= height)) {
        out[o] = out[o + 1] = out[o + 2] = out[o + 3] = 255
        continue
      }
      // pixel centres are at +0.5
      const fx = Math.min(Math.max(sx - 0.5, 0), maxX), fy = Math.min(Math.max(sy - 0.5, 0), maxY)
      const x0 = Math.floor(fx), y0 = Math.floor(fy)
      const x1 = Math.min(x0 + 1, maxX), y1 = Math.min(y0 + 1, maxY)
      const ax = fx - x0, ay = fy - y0
      const i00 = (y0 * width + x0) * 4, i10 = (y0 * width + x1) * 4
      const i01 = (y1 * width + x0) * 4, i11 = (y1 * width + x1) * 4
      for (let k = 0; k < 4; k++) {
        const top = data[i00 + k] + (data[i10 + k] - data[i00 + k]) * ax
        const bot = data[i01 + k] + (data[i11 + k] - data[i01 + k]) * ax
        out[o + k] = top + (bot - top) * ay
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

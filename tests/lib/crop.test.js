import { describe, it, expect } from 'vitest'
import { orderCorners, homography, applyH, targetSize, warpCard, defaultCorners, isValidQuad } from '../../src/lib/crop.js'

const TL = [10, 20], TR = [210, 30], BR = [200, 150], BL = [5, 140]

function permutations(arr) {
  if (arr.length <= 1) return [arr]
  return arr.flatMap((x, i) => permutations([...arr.slice(0, i), ...arr.slice(i + 1)]).map((p) => [x, ...p]))
}

describe('orderCorners', () => {
  it('returns [TL, TR, BR, BL] for every input order', () => {
    for (const p of permutations([TL, TR, BR, BL])) {
      expect(orderCorners(p)).toEqual([TL, TR, BR, BL])
    }
  })

  it('handles a quad rotated ~45 degrees (diamond)', () => {
    // top, right, bottom, left vertices of a slightly tilted diamond
    const top = [100, 0], right = [205, 95], bottom = [110, 200], left = [0, 105]
    // clockwise from the vertex with the smallest x+y (top: 100 < left: 105)
    for (const p of permutations([top, right, bottom, left])) {
      expect(orderCorners(p)).toEqual([top, right, bottom, left])
    }
  })

  it('handles a portrait quad rotated by a small angle', () => {
    const pts = [[50, 10], [150, 18], [140, 300], [40, 292]]
    expect(orderCorners([pts[2], pts[0], pts[3], pts[1]])).toEqual(pts)
  })

  it('accepts {x, y} objects and returns them in the same shape', () => {
    const r = orderCorners([{ x: 200, y: 150 }, { x: 10, y: 20 }, { x: 5, y: 140 }, { x: 210, y: 30 }])
    expect(r).toEqual([{ x: 10, y: 20 }, { x: 210, y: 30 }, { x: 200, y: 150 }, { x: 5, y: 140 }])
  })
})

describe('homography / applyH', () => {
  it('maps the 4 source points exactly onto the 4 destination points', () => {
    const src = [TL, TR, BR, BL]
    const dst = [[0, 0], [300, 0], [300, 180], [0, 180]]
    const H = homography(src, dst)
    expect(H).toHaveLength(3)
    src.forEach(([x, y], i) => {
      const [u, v] = applyH(H, x, y)
      expect(u).toBeCloseTo(dst[i][0], 6)
      expect(v).toBeCloseTo(dst[i][1], 6)
    })
  })

  it('is the identity for identical point sets', () => {
    const pts = [[0, 0], [10, 0], [10, 10], [0, 10]]
    const [u, v] = applyH(homography(pts, pts), 3.5, 7.25)
    expect(u).toBeCloseTo(3.5, 9)
    expect(v).toBeCloseTo(7.25, 9)
  })
})

describe('targetSize', () => {
  it('snaps a near-card landscape ratio to 91:55 with long side 1600', () => {
    const c = [[0, 0], [910, 0], [910, 560], [0, 560]] // ratio 1.625, within 8% of 1.6545
    expect(targetSize(c)).toEqual({ w: 1600, h: Math.round(1600 * 55 / 91) })
  })

  it('keeps portrait orientation when the quad is taller than wide', () => {
    const c = [[0, 0], [550, 0], [550, 905], [0, 905]]
    expect(targetSize(c)).toEqual({ w: Math.round(1600 * 55 / 91), h: 1600 })
  })

  it('keeps the measured ratio when it is far from 91:55', () => {
    const c = [[0, 0], [1000, 0], [1000, 1000], [0, 1000]] // square
    expect(targetSize(c)).toEqual({ w: 1600, h: 1600 })
  })

  it('averages opposite edges of a perspective quad', () => {
    // top 800, bottom 1000 -> 900 ; left 300, right 300 -> 300 ; ratio 3 (no snap)
    const c = [[100, 0], [900, 0], [1000, 300], [0, 300]]
    const { w, h } = targetSize(c)
    expect(w).toBe(1600)
    // left/right edges are sqrt(100^2+300^2) = 316.23
    expect(h).toBe(Math.round(1600 * 316.2278 / 900))
  })

  it('honours custom longSide', () => {
    expect(targetSize([[0, 0], [91, 0], [91, 55], [0, 55]], { longSide: 910 })).toEqual({ w: 910, h: 550 })
  })
})

function synthImage(width, height, quad, fg = [255, 0, 0, 255], bg = [128, 128, 128, 255]) {
  // grey background with a filled convex quad (point-in-convex-polygon test)
  const data = new Uint8ClampedArray(width * height * 4)
  const inside = (x, y) => {
    let sign = 0
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = quad[i], [x2, y2] = quad[(i + 1) % 4]
      const cr = (x2 - x1) * (y - y1) - (y2 - y1) * (x - x1)
      if (cr !== 0) { const s = Math.sign(cr); if (sign === 0) sign = s; else if (s !== sign) return false }
    }
    return true
  }
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const c = inside(x + 0.5, y + 0.5) ? fg : bg
    data.set(c, (y * width + x) * 4)
  }
  return { data, width, height }
}

function px(img, x, y) {
  const i = (y * img.width + x) * 4
  return Array.from(img.data.slice(i, i + 4))
}

describe('warpCard', () => {
  it('rectifies a coloured quad on grey: output is the quad colour everywhere', () => {
    const quad = [[40, 30], [260, 50], [250, 190], [30, 170]]
    const src = synthImage(300, 220, quad)
    const out = warpCard(src, quad, { w: 200, h: 120 })
    expect(out.width).toBe(200)
    expect(out.height).toBe(120)
    expect(out.data).toBeInstanceOf(Uint8ClampedArray)
    expect(out.data.length).toBe(200 * 120 * 4)
    for (const [x, y] of [[3, 3], [196, 3], [196, 116], [3, 116], [100, 60]]) {
      const [r, g, b, a] = px(out, x, y)
      expect(r).toBeGreaterThan(220)
      expect(g).toBeLessThan(35)
      expect(b).toBeLessThan(35)
      expect(a).toBe(255)
    }
  })

  it('preserves orientation (a marker near TL of the quad lands near TL of the output)', () => {
    const quad = [[40, 30], [260, 50], [250, 190], [30, 170]]
    const src = synthImage(300, 220, quad)
    // paint a blue 12x12 block just inside the TL corner of the quad
    for (let y = 36; y < 48; y++) for (let x = 46; x < 58; x++) src.data.set([0, 0, 255, 255], (y * 300 + x) * 4)
    const out = warpCard(src, quad, { w: 220, h: 140 })
    const [r, , b] = px(out, 10, 10)
    expect(b).toBeGreaterThan(150)
    expect(r).toBeLessThan(100)
    const [r2, , b2] = px(out, 210, 130)
    expect(r2).toBeGreaterThan(220)
    expect(b2).toBeLessThan(35)
  })

  it('fills out-of-bounds samples with white', () => {
    const src = synthImage(100, 100, [[10, 10], [90, 10], [90, 90], [10, 90]])
    const out = warpCard(src, [[-50, -50], [150, -50], [150, 150], [-50, 150]], { w: 100, h: 100 })
    expect(px(out, 1, 1)).toEqual([255, 255, 255, 255])
    expect(px(out, 50, 50).slice(0, 3)).toEqual([255, 0, 0])
  })
})

describe('defaultCorners', () => {
  it('insets 6% on each side by default', () => {
    expect(defaultCorners(1000, 500)).toEqual([[60, 30], [940, 30], [940, 470], [60, 470]])
  })
  it('accepts a custom inset', () => {
    expect(defaultCorners(200, 100, 0)).toEqual([[0, 0], [200, 0], [200, 100], [0, 100]])
  })
})

describe('isValidQuad', () => {
  const opts = { width: 1000, height: 600 }
  it('accepts a normal convex quad', () => {
    expect(isValidQuad([[10, 20], [900, 40], [880, 560], [20, 540]], opts)).toBe(true)
  })
  it('rejects collinear corners', () => {
    expect(isValidQuad([[0, 0], [500, 0], [1000, 0], [500, 500]], opts)).toBe(false)
  })
  it('rejects a duplicate corner', () => {
    expect(isValidQuad([[10, 10], [10, 10], [800, 500], [20, 500]], opts)).toBe(false)
  })
  it('rejects a sliver (area below minAreaRatio of the image)', () => {
    expect(isValidQuad([[0, 0], [1000, 0], [1000, 3], [0, 3]], opts)).toBe(false) // 0.5% < 1%
    expect(isValidQuad([[0, 0], [1000, 0], [1000, 3], [0, 3]], { ...opts, minAreaRatio: 0.001 })).toBe(true)
  })
  it('rejects a concave quad', () => {
    expect(isValidQuad([[0, 0], [1000, 0], [300, 300], [0, 600]], opts)).toBe(false)
  })
  it('accepts a self-intersecting (bow-tie) input once ordered with orderCorners', () => {
    const bowtie = [[0, 0], [600, 400], [600, 0], [0, 400]]
    expect(isValidQuad(bowtie, opts)).toBe(false)
    expect(isValidQuad(orderCorners(bowtie), opts)).toBe(true)
  })
  it('rejects non-finite or wrong-length input', () => {
    expect(isValidQuad([[0, 0], [1, 0], [1, 1]], opts)).toBe(false)
    expect(isValidQuad([[0, 0], [NaN, 0], [100, 100], [0, 100]], opts)).toBe(false)
  })
})

describe('warpCard / homography reject degenerate quads', () => {
  const src = { data: new Uint8ClampedArray(100 * 60 * 4), width: 100, height: 60 }
  for (const [name, q] of Object.entries({
    collinear: [[0, 0], [50, 0], [100, 0], [50, 50]],
    duplicate: [[10, 10], [10, 10], [90, 50], [20, 50]],
    sliver: [[0, 0], [100, 0], [100, 0.0001], [0, 0.0001]],
    concave: [[0, 0], [100, 0], [30, 30], [0, 60]]
  })) {
    it(`warpCard throws kind 'invalid_quad' for a ${name} quad`, () => {
      expect(() => warpCard(src, q, { w: 20, h: 12 })).toThrow(expect.objectContaining({ kind: 'invalid_quad' }))
    })
  }
  it('homography throws on a singular system (repeated source points)', () => {
    const dst = [[0, 0], [10, 0], [10, 10], [0, 10]]
    expect(() => homography([[0, 0], [0, 0], [0, 0], [0, 0]], dst)).toThrow(expect.objectContaining({ kind: 'invalid_quad' }))
    expect(() => homography([[0, 0], [5, 5], [10, 10], [20, 20]], dst)).toThrow(expect.objectContaining({ kind: 'invalid_quad' }))
  })
  it('identity warp reproduces a tiny image exactly', () => {
    const sw = 4, sh = 3, sd = new Uint8ClampedArray(sw * sh * 4)
    for (let i = 0; i < sw * sh; i++) sd.set([i * 20, 255 - i * 20, i, 255], i * 4)
    const out = warpCard({ data: sd, width: sw, height: sh }, [[0, 0], [sw, 0], [sw, sh], [0, sh]], { w: sw, h: sh })
    expect(Array.from(out.data)).toEqual(Array.from(sd))
  })
})

describe('orderCorners with rotations beyond 45 degrees (documented behaviour)', () => {
  // landscape 455×275 card rotated by `deg` around (500, 500); returns its physical TL, TR, BR, BL
  function card(deg) {
    const t = deg * Math.PI / 180, c = Math.cos(t), s = Math.sin(t)
    return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => {
      const dx = sx * 455 / 2, dy = sy * 275 / 2
      return [500 + dx * c - dy * s, 500 + dx * s + dy * c]
    })
  }
  it('up to 45 degrees the physical TL stays TL and the output is landscape', () => {
    const phys = card(30)
    const o = orderCorners([phys[2], phys[0], phys[3], phys[1]])
    expect(o[0]).toBe(phys[0])
    expect(targetSize(o)).toEqual({ w: 1600, h: 967 })
  })
  it('beyond 45 degrees the card is read as portrait (physical BL becomes TL); user rotates 90° afterwards', () => {
    const phys = card(60)
    const o = orderCorners([phys[2], phys[0], phys[3], phys[1]])
    expect(o[0]).toBe(phys[3])
    expect(targetSize(o)).toEqual({ w: 967, h: 1600 })
  })
})

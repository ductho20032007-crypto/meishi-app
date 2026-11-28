import { describe, it, expect } from 'vitest'
import {
  fitRect, toScreen, toImage, clampPoint, isClockwiseQuad, moveCorner, nudgeCorner, fullCorners,
  loupeSource, loupePosition, scaleCorners
} from '../../src/lib/cropEditor.js'

describe('fitRect / toScreen / toImage', () => {
  it('fits a landscape image into a taller box (letterbox top/bottom)', () => {
    const f = fitRect(2000, 1000, 400, 600)
    expect(f.scale).toBeCloseTo(0.2)
    expect(f.width).toBeCloseTo(400)
    expect(f.height).toBeCloseTo(200)
    expect(f.offsetX).toBeCloseTo(0)
    expect(f.offsetY).toBeCloseTo(200)
  })

  it('fits a portrait image into a wide box (pillarbox left/right) with padding', () => {
    const f = fitRect(1000, 2000, 600, 400, 20)
    // available 560x360 -> scale 0.18, drawn 180x360, centred in the full box
    expect(f.scale).toBeCloseTo(0.18)
    expect(f.offsetX).toBeCloseTo((600 - 180) / 2)
    expect(f.offsetY).toBeCloseTo(20)
  })

  it('maps image <-> screen both ways', () => {
    const f = fitRect(2000, 1000, 400, 600)
    expect(toScreen(f, [0, 0])).toEqual([0, 200])
    const s = toScreen(f, [1000, 500])
    expect(s[0]).toBeCloseTo(200); expect(s[1]).toBeCloseTo(300)
    const p = toImage(f, [123, 321])
    const back = toScreen(f, p)
    expect(back[0]).toBeCloseTo(123); expect(back[1]).toBeCloseTo(321)
  })

  it('never returns a zero/negative scale for an empty box', () => {
    expect(fitRect(100, 100, 0, 0).scale).toBeGreaterThan(0)
  })
})

describe('clampPoint', () => {
  it('keeps a point inside [0, w] x [0, h]', () => {
    expect(clampPoint([-5, 50], 100, 80)).toEqual([0, 50])
    expect(clampPoint([120, 90], 100, 80)).toEqual([100, 80])
    expect(clampPoint([30, 40], 100, 80)).toEqual([30, 40])
  })
})

describe('moveCorner (would the move keep the quad valid?)', () => {
  const W = 1000, H = 600
  const quad = [[100, 100], [900, 100], [900, 500], [100, 500]]

  it('accepts a normal move and returns a new array (input untouched)', () => {
    const next = moveCorner(quad, 0, [150, 120], { width: W, height: H })
    expect(next).toEqual([[150, 120], [900, 100], [900, 500], [100, 500]])
    expect(quad[0]).toEqual([100, 100])
  })

  it('clamps the moved handle into the image bounds', () => {
    const next = moveCorner(quad, 2, [1200, 700], { width: W, height: H })
    expect(next[2]).toEqual([1000, 600])
  })

  it('rejects a move that would cross over the opposite edge (bow-tie)', () => {
    // TL dragged to the right of TR and below -> self-intersecting
    expect(moveCorner(quad, 0, [950, 550], { width: W, height: H })).toBeNull()
  })

  it('rejects a move that makes the quad concave', () => {
    // TL pushed inside the triangle TR-BR-BL
    expect(moveCorner(quad, 0, [700, 400], { width: W, height: H })).toBeNull()
  })

  it('rejects a move that makes the quad collinear / degenerate', () => {
    expect(moveCorner(quad, 0, [100, 500], { width: W, height: H })).toBeNull() // onto BL
    expect(moveCorner(quad, 0, [500, 300], { width: W, height: H })).toBeNull() // on the line BL..TR
  })

  it('rejects a jump that flips the quad into a mirrored (counter-clockwise) but convex shape', () => {
    // TL jumps across the diagonal TR-BL far away: polygon order becomes CCW
    const q = [[400, 100], [600, 100], [600, 300], [400, 300]]
    const next = moveCorner(q, 0, [900, 500], { width: W, height: H })
    expect(next === null || isClockwiseQuad(next)).toBe(true)
    expect(next).toBeNull()
  })

  it('rejects a move that shrinks the quad below 1% of the image', () => {
    const q = [[10, 10], [60, 10], [60, 60], [10, 60]] // 2500 px^2 < 6000 (1%)
    expect(moveCorner(q, 2, [61, 61], { width: W, height: H })).toBeNull()
  })
})

describe('isClockwiseQuad', () => {
  it('is true for [TL, TR, BR, BL] in y-down coordinates, false for the reverse order', () => {
    const q = [[0, 0], [10, 0], [10, 5], [0, 5]]
    expect(isClockwiseQuad(q)).toBe(true)
    expect(isClockwiseQuad([...q].reverse())).toBe(false)
  })
})

describe('nudgeCorner', () => {
  const quad = [[100, 100], [900, 100], [900, 500], [100, 500]]
  it('moves by screen pixels converted to image pixels', () => {
    const next = nudgeCorner(quad, 1, [10, 0], 0.5, { width: 1000, height: 600 })
    expect(next[1]).toEqual([920, 100])
  })
  it('returns null when blocked by the image edge', () => {
    const q = [[0, 0], [1000, 0], [1000, 600], [0, 600]]
    expect(nudgeCorner(q, 0, [-1, 0], 1, { width: 1000, height: 600 })).toBeNull()
  })
})

describe('fullCorners / scaleCorners', () => {
  it('fullCorners covers the whole image clockwise from TL', () => {
    expect(fullCorners(30, 20)).toEqual([[0, 0], [30, 0], [30, 20], [0, 20]])
  })
  it('scaleCorners maps detection-space corners into source space', () => {
    expect(scaleCorners([[10, 5], [20, 5], [20, 10], [10, 10]], 2, 3)).toEqual([[20, 15], [40, 15], [40, 30], [20, 30]])
  })
})

describe('loupeSource', () => {
  it('returns a square source rect centred on the point when fully inside', () => {
    const r = loupeSource([500, 300], 1000, 600, 50, 100)
    expect(r).toEqual({ sx: 450, sy: 250, sw: 100, sh: 100, dx: 0, dy: 0, dw: 100, dh: 100 })
  })
  it('clips at the image corner and shifts the destination so the point stays centred', () => {
    const r = loupeSource([0, 0], 1000, 600, 50, 100)
    // only the bottom-right quarter of the loupe has image content
    expect(r).toEqual({ sx: 0, sy: 0, sw: 50, sh: 50, dx: 50, dy: 50, dw: 50, dh: 50 })
  })
  it('scales the destination when the loupe canvas is larger than the source window', () => {
    const r = loupeSource([1000, 300], 1000, 600, 20, 200)
    expect(r.sx).toBe(980); expect(r.sw).toBe(20)
    expect(r.dx).toBe(0); expect(r.dw).toBe(100)
  })
})

describe('loupePosition', () => {
  it('sits above the finger, centred horizontally', () => {
    expect(loupePosition([200, 300], 400, 600, 100, 30)).toEqual({ left: 150, top: 300 - 30 - 100 })
  })
  it('flips below the finger near the top and stays inside the box horizontally', () => {
    const p = loupePosition([10, 40], 400, 600, 100, 30)
    expect(p.top).toBe(40 + 30)
    expect(p.left).toBe(0)
    expect(loupePosition([395, 300], 400, 600, 100, 30).left).toBe(300)
  })
})

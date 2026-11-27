// @vitest-environment node
import { describe, it, expect, beforeAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { PNG } from 'pngjs'
import { createCvLoader, detectCard, rotatedRectPoints, LOW_CONFIDENCE } from '../../src/lib/detectCard.js'
import { orderCorners } from '../../src/lib/crop.js'

// Vitest's module runner awaits the namespace of externalized deps; opencv-js's module.exports is a
// Promise, so its namespace is thenable and `import()` throws under Vitest (not in the browser build,
// where src/lib/opencvEntry.js re-exports only `default`). Load it with Node's require instead, through
// the same createCvLoader/readyCv path the app's loadCv uses.
const loadCvNode = createCvLoader(() => ({ default: createRequire(import.meta.url)('@techstark/opencv-js') }))

const FIX = path.resolve(__dirname, '../fixtures/cards')

function readFixture(name) {
  const png = PNG.sync.read(fs.readFileSync(path.join(FIX, `${name}.png`)))
  return { data: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.length), width: png.width, height: png.height }
}

// True card corners [TL, TR, BR, BL] (px, 1050×600 fixtures). Obtained once by decoding each PNG
// with pngjs, masking every pixel that is NOT brown desk/shadow (brown = r > g > b and r - b > 30;
// the near-white card and its blue/teal accent stripe pass the mask), then taking the extreme mask
// pixels: TL = min(x+y), TR = max(x-y), BR = max(x+y), BL = min(x-y). Mask pixel counts (~297k)
// match the quad areas, confirming no stray background pixels.
const TRUE_CORNERS = {
  'ja-yamada': [[161, 80], [909, 120], [888, 518], [140, 479]],
  'vi-nguyen': [[141, 116], [890, 84], [907, 483], [159, 515]],
  'en-smith': [[157, 87], [906, 113], [892, 512], [143, 486]]
}

let cv
beforeAll(async () => { cv = await loadCvNode() }, 60000)

describe('detectCard (fixtures)', () => {
  for (const [name, truth] of Object.entries(TRUE_CORNERS)) {
    it(`finds the card in ${name} within 3% of the image diagonal`, () => {
      const img = readFixture(name)
      const diag = Math.hypot(img.width, img.height)
      const { corners, confidence } = detectCard(img, cv)
      expect(corners).toHaveLength(4)
      const errs = corners.map(([x, y], i) => Math.hypot(x - truth[i][0], y - truth[i][1]))
      console.log(`${name}: corner errors px`, errs.map((e) => e.toFixed(1)).join(', '),
        `| max ${(Math.max(...errs) / diag * 100).toFixed(2)}% of diag | confidence ${confidence.toFixed(2)}`)
      for (const e of errs) expect(e).toBeLessThan(0.03 * diag)
      expect(confidence).toBeGreaterThanOrEqual(LOW_CONFIDENCE)
    })
  }

  it('returns null corners and zero confidence for a blank image', () => {
    const width = 400, height = 300
    const data = new Uint8ClampedArray(width * height * 4).fill(200)
    expect(detectCard({ data, width, height }, cv)).toEqual({ corners: null, confidence: 0 })
  })

  it('ignores a quad smaller than 20% of the image', () => {
    const width = 400, height = 300
    const data = new Uint8ClampedArray(width * height * 4)
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const inside = x >= 150 && x < 250 && y >= 100 && y < 170 // 7000 px ≈ 5.8%
      data.set(inside ? [250, 250, 250, 255] : [120, 90, 60, 255], (y * width + x) * 4)
    }
    expect(detectCard({ data, width, height }, cv).corners).toBeNull()
  })

  it('downscales large images and scales corners back to source pixels', () => {
    const width = 2400, height = 1600
    const data = new Uint8ClampedArray(width * height * 4)
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const inside = x >= 300 && x < 2100 && y >= 250 && y < 1340
      data.set(inside ? [250, 250, 250, 255] : [120, 90, 60, 255], (y * width + x) * 4)
    }
    const { corners } = detectCard({ data, width, height }, cv)
    const truth = [[300, 250], [2100, 250], [2100, 1340], [300, 1340]]
    corners.forEach(([x, y], i) => expect(Math.hypot(x - truth[i][0], y - truth[i][1])).toBeLessThan(20))
  })
})


// Paint axis-aligned rectangles (later ones on top) onto a brown desk; returns RGBA image.
function scene(width, height, rects, desk = [120, 90, 60, 255]) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set(desk, i)
  for (const { x0, y0, x1, y1, c, cut = 0 } of rects) {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      if (cut && (x1 - x) + (y - y0) < cut) continue // chop the top-right corner (pentagon)
      data.set(c, (y * width + x) * 4)
    }
  }
  return { data, width, height }
}
const near = (corners, truth, tol) => corners && corners.every(([x, y], i) => Math.hypot(x - truth[i][0], y - truth[i][1]) < tol)
const rectCorners = ({ x0, y0, x1, y1 }) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]

describe('detectCard: card lying on a larger sheet of paper', () => {
  const W = 1000, H = 800
  const sheet = { x0: 50, y0: 82, x1: 950, y1: 718, c: [200, 200, 200, 255] } // 900×636 (A4, ratio 1.415)
  it('picks the card (25% of the image), not the sheet', () => {
    const card = { x0: 210, y0: 225, x1: 790, y1: 575, c: [252, 252, 252, 255] } // 580×350 (≈91:55)
    const { corners, confidence } = detectCard(scene(W, H, [sheet, card]), cv)
    expect(near(corners, rectCorners(card), 0.03 * Math.hypot(W, H))).toBe(true)
    expect(confidence).toBeGreaterThanOrEqual(LOW_CONFIDENCE)
  })
  it('never returns the sheet with confidence ≥ LOW_CONFIDENCE when the card is small (~10%)', () => {
    const card = { x0: 340, y0: 300, x1: 700, y1: 518, c: [252, 252, 252, 255] } // 360×218 ≈ 9.8%
    const { corners, confidence } = detectCard(scene(W, H, [sheet, card]), cv)
    const tol = 0.03 * Math.hypot(W, H)
    if (near(corners, rectCorners(sheet), tol)) expect(confidence).toBeLessThan(LOW_CONFIDENCE)
    else expect(near(corners, rectCorners(card), tol)).toBe(true)
  })
})

describe('detectCard: confidence penalties and fallback', () => {
  it('halves confidence when the quad touches the image border', () => {
    const W = 1000, H = 605
    const { corners, confidence } = detectCard(scene(W, H, [{ x0: 1, y0: 1, x1: 999, y1: 604, c: [250, 250, 250, 255] }]), cv)
    if (corners) expect(confidence).toBeLessThanOrEqual(0.5)
  })
  it('gives a card-ratio quad higher confidence than an off-ratio (square) one', () => {
    const W = 1000, H = 800
    const good = detectCard(scene(W, H, [{ x0: 170, y0: 160, x1: 830, y1: 559, c: [250, 250, 250, 255] }]), cv)
    const square = detectCard(scene(W, H, [{ x0: 250, y0: 150, x1: 750, y1: 650, c: [250, 250, 250, 255] }]), cv)
    expect(good.confidence).toBeGreaterThan(0.9)
    expect(square.confidence).toBeLessThan(LOW_CONFIDENCE)
  })
  it('falls back to minAreaRect for a non-quad shape (pentagon) with confidence ≤ 0.45', () => {
    const W = 1000, H = 700
    const pent = { x0: 150, y0: 150, x1: 750, y1: 520, c: [250, 250, 250, 255], cut: 220 }
    const { corners, confidence } = detectCard(scene(W, H, [pent]), cv)
    expect(confidence).toBeGreaterThan(0)
    expect(confidence).toBeLessThanOrEqual(0.45)
    expect(near(corners, rectCorners(pent), 15)).toBe(true)
  })
})

describe('rotatedRectPoints', () => {
  const rect = { center: { x: 100, y: 50 }, size: { width: 80, height: 40 }, angle: 30 }
  it('matches cv.RotatedRect.points and the manual fallback', () => {
    const viaCv = orderCorners(rotatedRectPoints(cv, rect))
    const manual = orderCorners(rotatedRectPoints({}, rect))
    viaCv.forEach(([x, y], i) => { expect(x).toBeCloseTo(manual[i][0], 3); expect(y).toBeCloseTo(manual[i][1], 3) })
  })
  it('manual fallback: axis-aligned rect gives its corners', () => {
    const pts = orderCorners(rotatedRectPoints({}, { center: { x: 50, y: 30 }, size: { width: 40, height: 20 }, angle: 0 }))
    expect(pts).toEqual([[30, 20], [70, 20], [70, 40], [30, 40]])
  })
})

describe('createCvLoader', () => {
  it('memoises the loaded module', async () => {
    let calls = 0
    const fake = { Mat: function () {} }
    const load = createCvLoader(async () => { calls++; return { default: Promise.resolve(fake) } })
    expect(await load()).toBe(fake)
    expect(await load()).toBe(fake)
    expect(calls).toBe(1)
  })

  it('waits for onRuntimeInitialized when the module is not ready yet', async () => {
    const mod = {}
    const load = createCvLoader(async () => mod)
    const p = load()
    for (let i = 0; i < 50 && typeof mod.onRuntimeInitialized !== 'function'; i++) await Promise.resolve()
    mod.Mat = function () {}
    mod.onRuntimeInitialized()
    expect(await p).toBe(mod)
  })

  it("rejects with kind 'cv_unavailable' when the runtime never initialises, then allows a retry", async () => {
    let n = 0
    const fake = { Mat: function () {} }
    const load = createCvLoader(async () => (n++ === 0 ? {} : fake), { initTimeoutMs: 20 })
    await expect(load()).rejects.toMatchObject({ kind: 'cv_unavailable' })
    expect(await load()).toBe(fake)
  })

  it("rejects with kind 'cv_unavailable' and allows a retry later", async () => {
    let fail = true
    const fake = { Mat: function () {} }
    const load = createCvLoader(async () => { if (fail) throw new Error('offline'); return fake })
    await expect(load()).rejects.toMatchObject({ kind: 'cv_unavailable' })
    fail = false
    expect(await load()).toBe(fake)
  })
})

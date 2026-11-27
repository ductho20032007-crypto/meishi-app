// @vitest-environment node
import { describe, it, expect, beforeAll } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { PNG } from 'pngjs'
import { createCvLoader, detectCard, LOW_CONFIDENCE } from '../../src/lib/detectCard.js'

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

  it("rejects with kind 'cv_unavailable' and allows a retry later", async () => {
    let fail = true
    const fake = { Mat: function () {} }
    const load = createCvLoader(async () => { if (fail) throw new Error('offline'); return fake })
    await expect(load()).rejects.toMatchObject({ kind: 'cv_unavailable' })
    fail = false
    expect(await load()).toBe(fake)
  })
})

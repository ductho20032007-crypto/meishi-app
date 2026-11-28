import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { i18n } from '../../src/i18n/index.js'
import { defaultCorners, orderCorners } from '../../src/lib/crop.js'

// warp / encode are spied (jsdom has no canvas); the spy records which quad was warped
vi.mock('../../src/lib/crop.js', async (orig) => {
  const m = await orig()
  return { ...m, warpCard: vi.fn((src, quad, size) => ({ data: new Uint8ClampedArray(size.w * size.h * 4), width: size.w, height: size.h })) }
})
vi.mock('../../src/lib/image.js', () => ({
  canvasToImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 })),
  imageDataToJpeg: vi.fn(async () => new Blob(['jpeg'], { type: 'image/jpeg' }))
}))

const { warpCard } = await import('../../src/lib/crop.js')
const { default: CropEditor } = await import('../../src/components/CropEditor.vue')

const W = 1000, H = 600
const DETECTED = [[200, 100], [800, 120], [790, 500], [210, 480]]
const tick = () => new Promise((r) => setTimeout(r, 0))
const flush = async (n = 6) => { for (let i = 0; i < n; i++) await tick() }

function deferred() {
  let resolve
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}
const handlePos = (w) => w.findAll('.handle').map((h) => h.attributes('style'))

let wrapper
beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (cb) => setTimeout(cb, 0))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  warpCard.mockClear()
  i18n.global.locale.value = 'en'
})
afterEach(() => { wrapper?.unmount(); wrapper = null; vi.unstubAllGlobals(); vi.restoreAllMocks() })

function mountEditor(detect) {
  const source = { width: W, height: H }   // only width/height are read when getContext is unavailable
  wrapper = mount(CropEditor, { props: { source, detect }, global: { plugins: [i18n] }, attachTo: document.body })
  return wrapper
}

describe('CropEditor detection races', () => {
  it('applies a detection result when the user has not touched the quad', async () => {
    const d = deferred()
    const w = mountEditor(() => d.promise)
    await flush()
    const before = handlePos(w)
    d.resolve({ corners: DETECTED, confidence: 0.9 })
    await flush()
    expect(handlePos(w)).not.toEqual(before)
  })

  it('does not overwrite the quad when detection resolves after a pointerdown (drag in progress)', async () => {
    const d = deferred()
    const w = mountEditor(() => d.promise)
    await flush()
    const before = handlePos(w)
    await w.findAll('.handle')[0].trigger('pointerdown', { pointerId: 1, clientX: 10, clientY: 10, button: 0, pointerType: 'touch' })
    d.resolve({ corners: DETECTED, confidence: 0.9 })
    await flush()
    expect(handlePos(w)).toEqual(before)
  })

  it('warps the pre-Done quad even if detection resolves while Done is running', async () => {
    const d = deferred()
    const w = mountEditor(() => d.promise)
    await flush()
    await w.find('[data-act=done]').trigger('click')
    d.resolve({ corners: DETECTED, confidence: 0.9 })
    await flush(10)
    expect(warpCard).toHaveBeenCalledTimes(1)
    expect(warpCard.mock.calls[0][1]).toEqual(orderCorners(defaultCorners(W, H)))
    const ev = w.emitted('done')
    expect(ev).toHaveLength(1)
    expect(ev[0][0].blob).toBeInstanceOf(Blob)
  })

  it('Auto after a drag lets the new detection replace the quad', async () => {
    let n = 0
    const results = [{ corners: null, confidence: 0 }, { corners: DETECTED, confidence: 0.9 }]
    const w = mountEditor(async () => results[n++])
    await flush()
    await w.findAll('.handle')[0].trigger('pointerdown', { pointerId: 1, clientX: 10, clientY: 10, button: 0, pointerType: 'touch' })
    await w.findAll('.handle')[0].trigger('pointerup', { pointerId: 1 })
    const before = handlePos(w)
    await w.find('[data-act=auto]').trigger('click')
    await flush()
    expect(handlePos(w)).not.toEqual(before)
  })
})

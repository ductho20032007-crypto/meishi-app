// Capture: photos can come from the photo library (file input WITHOUT the capture attribute) for front and back.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { shallowRef } from 'vue'
import { mount } from '@vue/test-utils'
import { createRouter, createMemoryHistory } from 'vue-router'
import { i18n } from '../../src/i18n/index.js'

vi.mock('../../src/composables/useLive.js', () => ({ useLive: (fn, initial) => shallowRef(initial) }))
vi.mock('../../src/services/app.js', () => ({ getApp: () => ({ repo: { createCard: vi.fn() } }) }))
vi.mock('../../src/lib/detectCard.js', () => ({ loadCv: () => new Promise(() => {}), detectCard: () => null }))
const fileToCanvas = vi.fn(async () => ({ width: 10, height: 6 }))
vi.mock('../../src/lib/image.js', () => ({
  prepareImage: async f => f, makeThumb: async () => '', fileToCanvas: (...a) => fileToCanvas(...a), canvasToImageData: () => null
}))

const { default: CaptureView } = await import('../../src/views/CaptureView.vue')

let w
afterEach(() => { w?.unmount(); w = null; vi.clearAllMocks() })

async function mountView() {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div/>' } }, { path: '/capture', component: CaptureView }] })
  await router.push('/capture'); await router.isReady()
  globalThis.requestAnimationFrame ??= cb => setTimeout(cb, 0)
  return mount(CaptureView, { attachTo: document.body, global: { plugins: [i18n, router], stubs: { Icon: true, CropEditor: true } } })
}

describe('CaptureView photo library', () => {
  it('has a library input without the capture attribute, next to the camera input', async () => {
    w = await mountView()
    const lib = w.find('[data-test="lib-input"]')
    expect(lib.exists()).toBe(true)
    expect(lib.attributes('capture')).toBeUndefined()
    expect(lib.attributes('accept')).toBe('image/*')
    expect(w.findAll('input[type=file]').some(i => i.attributes('capture') === 'environment')).toBe(true)
  })
  it('the "choose from library" button opens the library picker, and a picked photo goes to the crop editor', async () => {
    i18n.global.locale.value = 'vi'
    w = await mountView()
    const lib = w.find('[data-test="lib-input"]')
    const click = vi.spyOn(lib.element, 'click')
    const btn = w.find('[data-test="pick-library"]')
    expect(btn.text()).toContain('Chọn ảnh từ thư viện')
    await btn.trigger('click')
    expect(click).toHaveBeenCalledTimes(1)
    const file = new File(['x'], 'card.jpg', { type: 'image/jpeg' })
    Object.defineProperty(lib.element, 'files', { value: [file], configurable: true })
    await lib.trigger('change')
    // startCrop waits for a paint (requestAnimationFrame) first: poll instead of a fixed number of ticks (slow CI)
    await vi.waitFor(() => expect(fileToCanvas).toHaveBeenCalledWith(file), { timeout: 3000 })
  })
})

// Task 11: Detail / Edit show a loading placeholder until the first local read resolved — never "(no name)",
// "waiting for Gemini" or "not found" before that.
import { describe, it, expect, vi, afterEach } from 'vitest'
import { shallowRef, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { createRouter, createMemoryHistory } from 'vue-router'
import { i18n } from '../../src/i18n/index.js'

// the Detail card query is the first useLive() call of DetailView: the test resolves it by hand (= a slow liveQuery)
const live = []
vi.mock('../../src/composables/useLive.js', () => ({
  useLive: (fn, initial) => { const r = shallowRef(initial); live.push(r); return r }
}))
vi.mock('../../src/services/app.js', () => ({
  getApp: () => ({ sync: { getImage: async () => null }, repo: { reread: vi.fn(), validateAi: vi.fn() } })
}))

const { db } = await import('../../src/services/db.js')
const { default: DetailView } = await import('../../src/views/DetailView.vue')
const { default: EditView } = await import('../../src/views/EditView.vue')

const flush = async (n = 5) => { for (let i = 0; i < n; i++) await new Promise(r => setTimeout(r, 0)) }
const CARD = { id: 'c1', status: 'pending', ocrBy: null, ocrError: null, name: '', companyRaw: '', deptPath: [], title: '', rank: null, phones: [], emails: [], tags: [], memo: '', hasBack: false, updatedAt: '2026-12-03T00:00:00.000Z' }

async function mountView(View) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: { template: '<div/>' } }, { path: '/card/:id', component: View, props: true }, { path: '/card/:id/edit', component: View, props: true }] })
  await router.push('/card/c1')
  await router.isReady()
  return mount(View, { props: { id: 'c1' }, global: { plugins: [i18n, router], stubs: { Icon: true, ValidationPanel: true, ValidationSheet: true, DuplicatePanel: true, CardThumb: true, LevelIcon: true } } })
}

let w
afterEach(() => { w?.unmount(); w = null; live.length = 0; vi.restoreAllMocks() })

describe('DetailView loading state', () => {
  it('shows the placeholder until the card query resolved, then the card', async () => {
    i18n.global.locale.value = 'en'
    w = await mountView(DetailView)
    await flush()
    const text = () => w.text()
    expect(w.find('[data-testid="loading"]').exists()).toBe(true)
    expect(text()).not.toContain(i18n.global.t('detail.noName'))
    expect(text()).not.toContain(i18n.global.t('detail.notFound'))
    expect(text()).not.toContain(i18n.global.t('detail.pendingTitle'))
    live[0].value = { card: { ...CARD }, company: null }
    await nextTick(); await flush()
    expect(w.find('[data-testid="loading"]').exists()).toBe(false)
    expect(text()).toContain(i18n.global.t('detail.noName'))
  })
  it('"not found" only after the read resolved empty', async () => {
    i18n.global.locale.value = 'en'
    w = await mountView(DetailView)
    await flush()
    expect(w.text()).not.toContain(i18n.global.t('detail.notFound'))
    live[0].value = { card: null, company: null }
    await nextTick(); await flush()
    expect(w.find('[data-testid="loading"]').exists()).toBe(false)
    expect(w.text()).toContain(i18n.global.t('detail.notFound'))
  })
})

describe('EditView loading state', () => {
  it('placeholder while the card read is pending; form after; not found when empty', async () => {
    i18n.global.locale.value = 'en'
    let release
    vi.spyOn(db.cards, 'get').mockImplementation(() => new Promise(r => { release = r }))
    w = await mountView(EditView)
    await flush()
    expect(w.find('[data-testid="loading"]').exists()).toBe(true)
    expect(w.text()).not.toContain(i18n.global.t('detail.notFound'))
    expect(w.find('form').exists()).toBe(false)
    release({ ...CARD, name: '山田 太郎' })
    await flush()
    expect(w.find('[data-testid="loading"]').exists()).toBe(false)
    expect(w.find('form').exists()).toBe(true)
    w.unmount(); w = null
    vi.spyOn(db.cards, 'get').mockImplementation(() => new Promise(r => { release = r }))
    w = await mountView(EditView)
    await flush()
    expect(w.find('[data-testid="loading"]').exists()).toBe(true)
    release(undefined)
    await flush()
    expect(w.text()).toContain(i18n.global.t('detail.notFound'))
  })
})

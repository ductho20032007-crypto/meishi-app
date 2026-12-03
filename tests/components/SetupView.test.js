// Setup link for another data repo must never wipe unsynced data (spec base §10).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createRouter, createMemoryHistory } from 'vue-router'
import { i18n } from '../../src/i18n/index.js'

let nextCfg
vi.mock('../../src/lib/setupLink.js', () => ({ decodeSetup: vi.fn(() => nextCfg) }))
vi.mock('../../src/services/github.js', () => ({ createGitHub: vi.fn(() => ({ ping: async () => ({}) })) }))
vi.mock('../../src/services/gemini.js', () => ({ createGemini: vi.fn(() => ({ ping: async () => ({}) })) }))
vi.mock('../../src/services/app.js', () => ({ resetApp: vi.fn() }))
vi.mock('../../src/services/storage.js', () => ({ requestPersist: vi.fn(async () => true) }))
vi.mock('../../src/services/exportData.js', () => ({ exportAll: vi.fn(async () => true) }))
vi.mock('../../src/stores/status.js', () => ({ resetStatus: vi.fn(), syncNow: vi.fn(async () => {}), waitIdle: vi.fn(async () => {}) }))

const { db } = await import('../../src/services/db.js')
const { getConfig, saveKeys, clearKeys } = await import('../../src/services/settings.js')
const { resetApp } = await import('../../src/services/app.js')
const { syncNow } = await import('../../src/stores/status.js')
const { exportAll } = await import('../../src/services/exportData.js')
const { default: SetupView } = await import('../../src/views/SetupView.vue')

const tick = () => new Promise(r => setTimeout(r, 0))
const flush = async (n = 15) => { for (let i = 0; i < n; i++) await tick() }
const OLD = { gh: 'old-token', repo: 'Owner/Meishi-Data', gk: 'old-gk' }

let wrapper, confirmSpy
async function mountSetup() {
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: '/', component: { template: '<div>home</div>' } },
    { path: '/welcome', component: { template: '<div>welcome</div>' } },
    { path: '/setup', component: SetupView, props: r => ({ c: r.query.c || '' }) }
  ] })
  await router.push('/setup')
  await router.isReady()
  wrapper = mount(SetupView, { props: { c: 'payload' }, global: { plugins: [i18n, router], stubs: { Icon: true } } })
  await flush()
  return router
}
async function seedLocal({ outbox = false, conflict = false } = {}) {
  await db.cards.put({ id: 'k1', name: 'Kept', updatedAt: '1' })
  await db.images.put({ path: 'images/k1-front.jpg', blob: new Blob(['x']) })
  if (outbox) await db.outbox.add({ path: 'cards/k1.json', op: 'put', state: 'ready' })
  if (conflict) await db.conflicts.put({ path: 'cards/k1.json', local: {}, remote: {}, fields: ['name'] })
}

beforeEach(async () => {
  i18n.global.locale.value = 'en'
  await Promise.all(db.tables.map(t => t.clear()))
  clearKeys(); saveKeys(OLD)
  confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true)
  vi.mocked(resetApp).mockClear(); vi.mocked(syncNow).mockClear(); vi.mocked(exportAll).mockClear()
})
afterEach(() => { wrapper?.unmount(); wrapper = null; vi.restoreAllMocks() })

describe('SetupView: switching data repo', () => {
  it('case / URL-only difference = same repo: no confirm, nothing cleared, new keys saved', async () => {
    await seedLocal({ outbox: true })
    nextCfg = { gh: 'new-token', repo: 'https://github.com/owner/meishi-data.git', gk: 'new-gk' }
    await mountSetup()
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(await db.cards.count()).toBe(1)
    expect(await db.outbox.count()).toBe(1)
    expect(getConfig()).toMatchObject({ gh: 'new-token', gk: 'new-gk' })
    expect(syncNow).toHaveBeenCalledWith({ force: true })
  })

  it('pending outbox: blocked, nothing cleared, keys unchanged; offers sync with old keys and export', async () => {
    await seedLocal({ outbox: true })
    nextCfg = { gh: 'new-token', repo: 'owner/other-data', gk: 'new-gk' }
    await mountSetup()
    expect(wrapper.text()).toContain('1 change on this device is not yet uploaded to Owner/Meishi-Data')
    expect(confirmSpy).not.toHaveBeenCalled()
    expect(resetApp).not.toHaveBeenCalled()
    expect(await db.cards.count()).toBe(1)
    expect(await db.images.count()).toBe(1)
    expect(await db.outbox.count()).toBe(1)
    expect(getConfig()).toMatchObject(OLD)
    expect(syncNow).not.toHaveBeenCalled()
    await wrapper.find('.sync-old').trigger('click'); await flush()
    expect(syncNow).toHaveBeenCalledWith({ force: true })
    expect(getConfig()).toMatchObject(OLD)           // still the old keys: the sync used them
    await wrapper.find('.export-csv').trigger('click'); await flush()
    expect(exportAll).toHaveBeenCalledWith('csv')
  })

  it('an unresolved conflict also blocks', async () => {
    await seedLocal({ conflict: true })
    nextCfg = { gh: 'new-token', repo: 'owner/other-data', gk: 'new-gk' }
    await mountSetup()
    expect(wrapper.find('.sync-old').exists()).toBe(true)
    expect(await db.cards.count()).toBe(1)
    expect(getConfig()).toMatchObject(OLD)
  })

  it('after the old changes were synced, Try again switches (confirm, then clear)', async () => {
    await seedLocal({ outbox: true })
    nextCfg = { gh: 'new-token', repo: 'owner/other-data', gk: 'new-gk' }
    vi.mocked(syncNow).mockImplementationOnce(async () => { await db.outbox.clear() })
    await mountSetup()
    await wrapper.find('.sync-old').trigger('click'); await flush()
    await wrapper.find('.retry').trigger('click'); await flush()
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(await db.cards.count()).toBe(0)
    expect(getConfig()).toMatchObject({ gh: 'new-token', repo: 'owner/other-data' })
  })

  it('empty outbox: cleared only after confirm', async () => {
    await seedLocal()
    nextCfg = { gh: 'new-token', repo: 'owner/other-data', gk: 'new-gk' }
    await mountSetup()
    expect(confirmSpy).toHaveBeenCalledTimes(1)
    expect(await db.cards.count()).toBe(0)
    expect(await db.images.count()).toBe(0)
    expect(getConfig()).toMatchObject({ gh: 'new-token', repo: 'owner/other-data', gk: 'new-gk' })
  })

  it('confirm declined: nothing cleared, keys unchanged', async () => {
    await seedLocal()
    confirmSpy.mockReturnValue(false)
    nextCfg = { gh: 'new-token', repo: 'owner/other-data', gk: 'new-gk' }
    await mountSetup()
    expect(wrapper.text()).toContain('Setup cancelled')
    expect(await db.cards.count()).toBe(1)
    expect(getConfig()).toMatchObject(OLD)
  })

  it('clearing fails: setup aborted, keys unchanged', async () => {
    await seedLocal()
    vi.spyOn(db, 'transaction').mockImplementationOnce(() => Promise.reject(new Error('quota')))
    nextCfg = { gh: 'new-token', repo: 'owner/other-data', gk: 'new-gk' }
    await mountSetup()
    expect(wrapper.text()).toContain('Could not clear')
    expect(getConfig()).toMatchObject(OLD)
    expect(await db.cards.count()).toBe(1)
  })
})

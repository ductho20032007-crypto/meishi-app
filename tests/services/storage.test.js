import { describe, it, expect, vi } from 'vitest'
import { requestPersist, persistState, isStandalone, ASK_EVERY_MS } from '../../src/services/storage.js'
import { db } from '../../src/services/db.js'

const nav = ({ persisted = false, persist = async () => true } = {}) => ({
  storage: { persisted: vi.fn(async () => persisted), persist: vi.fn(persist) }
})
const mem = (v = null) => { const s = { v, get: vi.fn(async () => s.v), set: vi.fn(async x => { s.v = x }) }; return s }
const T = Date.parse('2026-12-02T00:00:00.000Z')

describe('persistent storage', () => {
  it('requests persist() when not yet persisted, records when it asked', async () => {
    const n = nav(), store = mem()
    expect(await requestPersist({ nav: n, store, now: T })).toBe(true)
    expect(n.storage.persist).toHaveBeenCalledTimes(1)
    expect(store.v).toBe('2026-12-02T00:00:00.000Z')
  })
  it('does not ask again when already persisted', async () => {
    const n = nav({ persisted: true }), store = mem()
    expect(await requestPersist({ nav: n, store, now: T })).toBe(true)
    expect(n.storage.persist).not.toHaveBeenCalled()
    expect(store.set).not.toHaveBeenCalled()
  })
  it('asks at most every 7 days (force after setup ignores that)', async () => {
    const n = nav({ persist: async () => false })
    const store = mem(new Date(T - ASK_EVERY_MS + 60000).toISOString())
    expect(await requestPersist({ nav: n, store, now: T })).toBe(false)
    expect(n.storage.persist).not.toHaveBeenCalled()
    await requestPersist({ nav: n, store, now: T, force: true })
    expect(n.storage.persist).toHaveBeenCalledTimes(1)
    const old = mem(new Date(T - ASK_EVERY_MS - 1).toISOString())
    await requestPersist({ nav: n, store: old, now: T })
    expect(n.storage.persist).toHaveBeenCalledTimes(2)
    // a stored time in the future (clock changed) or garbage does not block forever
    await requestPersist({ nav: n, store: mem('2030-01-01T00:00:00.000Z'), now: T })
    await requestPersist({ nav: n, store: mem('garbage'), now: T })
    expect(n.storage.persist).toHaveBeenCalledTimes(4)
  })
  it('default store = meta.persistAskedAt', async () => {
    await db.meta.delete('persistAskedAt')
    const n = nav()
    await requestPersist({ nav: n, now: T })
    expect(await db.meta.get('persistAskedAt')).toEqual({ key: 'persistAskedAt', value: '2026-12-02T00:00:00.000Z' })
    await requestPersist({ nav: n, now: T + 1000 })
    expect(n.storage.persist).toHaveBeenCalledTimes(1)
  })
  it('a refusal or an error is ignored (false, never throws)', async () => {
    expect(await requestPersist({ nav: nav({ persist: async () => false }), store: mem() })).toBe(false)
    expect(await requestPersist({ nav: nav({ persist: async () => { throw new Error('nope') } }), store: mem() })).toBe(false)
    const broken = { get: async () => { throw new Error('x') }, set: async () => { throw new Error('x') } }
    expect(await requestPersist({ nav: { storage: { persisted: async () => { throw new Error('x') }, persist: async () => true } }, store: broken })).toBe(true)
    expect(await requestPersist({ nav: {} })).toBe(false)
    expect(await requestPersist({ nav: undefined })).toBe(false)
  })
  it('persistState: yes / no / unsupported', async () => {
    expect(await persistState(nav({ persisted: true }))).toBe('yes')
    expect(await persistState(nav({ persisted: false }))).toBe('no')
    expect(await persistState({})).toBe('unsupported')
    expect(await persistState({ storage: { persisted: async () => { throw new Error('x') } } })).toBe('unsupported')
  })
  it('isStandalone: display-mode media query or iOS navigator.standalone', () => {
    expect(isStandalone({ matchMedia: () => ({ matches: true }) }, {})).toBe(true)
    expect(isStandalone({ matchMedia: () => ({ matches: false }) }, { standalone: true })).toBe(true)
    expect(isStandalone({ matchMedia: () => ({ matches: false }) }, {})).toBe(false)
    expect(isStandalone({}, {})).toBe(false)
  })
})

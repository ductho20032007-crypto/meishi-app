import { describe, it, expect, vi } from 'vitest'
import { requestPersist, persistState, isStandalone } from '../../src/services/storage.js'

const nav = ({ persisted = false, persist = async () => true } = {}) => ({
  storage: { persisted: vi.fn(async () => persisted), persist: vi.fn(persist) }
})

describe('persistent storage', () => {
  it('requests persist() when not yet persisted and reports the result', async () => {
    const n = nav()
    expect(await requestPersist(n)).toBe(true)
    expect(n.storage.persist).toHaveBeenCalledTimes(1)
  })
  it('does not ask again when already persisted', async () => {
    const n = nav({ persisted: true })
    expect(await requestPersist(n)).toBe(true)
    expect(n.storage.persist).not.toHaveBeenCalled()
  })
  it('a refusal or an error is ignored (false, never throws)', async () => {
    expect(await requestPersist(nav({ persist: async () => false }))).toBe(false)
    expect(await requestPersist(nav({ persist: async () => { throw new Error('nope') } }))).toBe(false)
    expect(await requestPersist({ storage: { persisted: async () => { throw new Error('x') }, persist: async () => true } })).toBe(true)
    expect(await requestPersist({})).toBe(false)
    expect(await requestPersist(undefined)).toBe(false)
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

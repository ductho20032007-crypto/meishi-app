// src/services/storage.js — ask the browser not to evict this origin's IndexedDB (spec base §10.4).
// Failures are ignored: data already synced can always be pulled again from the data repo.
import { db } from './db.js'

export const ASK_EVERY_MS = 7 * 24 * 3600 * 1000
const KEY = 'persistAskedAt'
// default store: meta table (survives reloads; deleted with the rest by "Remove keys")
const metaStore = {
  async get() { return (await db.meta.get(KEY))?.value ?? null },
  async set(v) { await db.meta.put({ key: KEY, value: v }) }
}

// true when storage is (now) persistent. Asks only when not persisted yet, and at most every 7 days
// (force: right after a successful setup). The time of each request is stored in meta.persistAskedAt.
export async function requestPersist({ nav = globalThis.navigator, store = metaStore, now = Date.now(), force = false } = {}) {
  const s = nav?.storage
  if (!s || typeof s.persist !== 'function') return false
  try { if (typeof s.persisted === 'function' && await s.persisted()) return true } catch { /* ask anyway */ }
  if (!force) {
    let last = null
    try { last = await store.get() } catch { /* unknown: ask */ }
    const at = last ? Date.parse(last) : NaN
    if (Number.isFinite(at) && now - at < ASK_EVERY_MS && now >= at) return false
  }
  try { await store.set(new Date(now).toISOString()) } catch { /* ignore */ }
  try { return !!(await s.persist()) } catch { return false }
}

// 'yes' | 'no' | 'unsupported'
export async function persistState(nav = globalThis.navigator) {
  const s = nav?.storage
  if (!s || typeof s.persisted !== 'function') return 'unsupported'
  try { return (await s.persisted()) ? 'yes' : 'no' } catch { return 'unsupported' }
}

// installed to the home screen (PWA display mode; iOS Safari: navigator.standalone)
export function isStandalone(win = globalThis.window, nav = globalThis.navigator) {
  try { if (win?.matchMedia?.('(display-mode: standalone)')?.matches) return true } catch { /* ignore */ }
  return nav?.standalone === true
}

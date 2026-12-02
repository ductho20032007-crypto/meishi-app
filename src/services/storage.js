// src/services/storage.js — ask the browser not to evict this origin's IndexedDB (spec base §10.4).
// Failures are ignored: data already synced can always be pulled again from the data repo.

// true when storage is (now) persistent. Asks only when not persisted yet.
export async function requestPersist(nav = globalThis.navigator) {
  const s = nav?.storage
  if (!s || typeof s.persist !== 'function') return false
  try { if (typeof s.persisted === 'function' && await s.persisted()) return true } catch { /* ask anyway */ }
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

// src/services/device.js — random id of this device/browser (localStorage 'meishi.device'), used for the
// cross-device OCR lock. Created once, never removed (clearing site data simply makes a new device).
const KEY = 'meishi.device'
let cached = null
const make = () => {
  const r = globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  return `d-${r.replace(/-/g, '').slice(0, 16)}`
}
export function deviceId() {
  if (cached) return cached
  let id = null
  try { id = localStorage.getItem(KEY) } catch { /* storage blocked */ }
  if (!id || !/^d-[\w]{4,40}$/.test(id)) {
    id = make()
    try { localStorage.setItem(KEY, id) } catch { /* in memory for this session */ }
  }
  cached = id
  return id
}

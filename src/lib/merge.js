// src/lib/merge.js
const eq = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
export function merge3(base, local, remote) {
  const merged = {}; const conflicts = []
  const keys = new Set([...Object.keys(local || {}), ...Object.keys(remote || {})])
  for (const k of keys) {
    const l = local?.[k], r = remote?.[k], b = base?.[k]
    if (k === 'updatedAt') { merged[k] = [l, r].filter(Boolean).sort().at(-1); continue }
    if (eq(l, r)) merged[k] = l
    else if (base && eq(l, b)) merged[k] = r
    else if (base && eq(r, b)) merged[k] = l
    else if (k === 'tags' && Array.isArray(l) && Array.isArray(r)) {
      const u = [...l, ...r.filter(x => !l.includes(x))]
      const bt = Array.isArray(b) ? b : null
      merged[k] = bt ? u.filter(x => !(bt.includes(x) && (!l.includes(x) || !r.includes(x)))) : u
    }
    else { conflicts.push(k); merged[k] = l }
  }
  return { merged, conflicts }
}

// Fields the app maintains itself: resolved automatically, never shown to the user as a conflict.
const OCR_STATE = ['status', 'ocrBy', 'ocrError', 'ocrSnapshot', 'rereadFrom']
const NON_EMPTY = ['thumb', 'hasBack']
export const INTERNAL_FIELDS = [...OCR_STATE, ...NON_EMPTY, 'createdAt', 'updatedAt', 'validation']
const filled = v => v != null && v !== '' && v !== false
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null)
// validation { local, ai, ... }: per sub-key the entry with the newer `at` (a missing one loses);
// same `at` -> local, but a stale flag from either side survives (an edit marks ai stale without changing its `at`)
function mergeValidation(l, r) {
  l = obj(l); r = obj(r)
  if (!l || !r) return l || r || undefined
  const out = {}
  for (const k of new Set([...Object.keys(l), ...Object.keys(r)])) {
    const a = obj(l[k]), b = obj(r[k])
    if (!a || !b) { out[k] = a || b || l[k] || r[k]; continue }
    const ta = String(a.at ?? ''), tb = String(b.at ?? '')
    if (ta === tb) out[k] = a.stale || b.stale ? { ...a, stale: true } : a
    else out[k] = tb > ta ? b : a
  }
  return out
}
// merge3 + rules: OCR state comes from a remote that finished reading (else stays local); thumb / hasBack prefer
// a non-empty value (local first); createdAt keeps the local value; validation: see mergeValidation. `conflicts` then lists user fields only.
export function mergeRecords(base, local, remote) {
  const { merged, conflicts } = merge3(base, local, remote)
  const ocrFromRemote = remote?.status === 'done'
  for (const k of conflicts) {
    if (OCR_STATE.includes(k)) {
      const src = ocrFromRemote ? remote : local
      if (k in (src || {})) merged[k] = src[k]; else delete merged[k]
    } else if (NON_EMPTY.includes(k)) merged[k] = filled(local?.[k]) ? local[k] : remote?.[k]
    else if (k === 'createdAt') merged[k] = local?.[k] ?? remote?.[k]
    else if (k === 'validation') {
      const v = mergeValidation(local?.validation, remote?.validation)
      if (v === undefined) delete merged[k]; else merged[k] = v
    }
  }
  // OCR state fields move together: if the remote's status won, take all of them from the remote
  if (ocrFromRemote && conflicts.some(k => OCR_STATE.includes(k))) {
    for (const k of OCR_STATE) { if (remote && k in remote) merged[k] = remote[k]; else delete merged[k] }
  }
  return { merged, conflicts: conflicts.filter(k => !INTERNAL_FIELDS.includes(k)) }
}

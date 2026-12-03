// src/lib/merge.js
import { reconcileValidation } from './validationState.js'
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
export const INTERNAL_FIELDS = [...OCR_STATE, ...NON_EMPTY, 'createdAt', 'updatedAt', 'validation', 'ocrLock']
// cross-device OCR lock { device, at, kind }. Both sides locked: within LOCK_TTL_MS of each other the OLDER lock
// wins (the first taker keeps reading, the later device then sees a foreign lock and skips; same `at` -> smaller
// device id); further apart the newer lock wins (a retake after the old one expired). A lock on one side only (the
// other side released it) is kept only when it is newer than the base's lock, i.e. taken after the release.
export const LOCK_TTL_MS = 10 * 60 * 1000
const lockAt = l => (l && typeof l === 'object' && typeof l.at === 'string' ? l.at : '')
export function mergeLock(base, local, remote) {
  const b = lockAt(base), l = lockAt(local), r = lockAt(remote)
  if (l && r) {
    const dl = Date.parse(l), dr = Date.parse(r)
    if (Number.isFinite(dl) && Number.isFinite(dr) && Math.abs(dl - dr) < LOCK_TTL_MS) {
      if (dl !== dr) return dl < dr ? local : remote
      return String(local.device ?? '') <= String(remote.device ?? '') ? local : remote
    }
    return l >= r ? local : remote
  }
  const one = l ? local : r ? remote : null
  return one && lockAt(one) > b ? one : undefined
}
const filled = v => v != null && v !== '' && v !== false
// v1.1 duplicate bookkeeping: arrays only ever grow in the app (no unlink), so a sync merge is a plain union
// (never drops an entry one side still has: previousImages lists image files that must not be orphaned).
export const UNION_FIELDS = ['notDuplicateOf', 'linkedCards', 'previousImages']
// position entries: until|companyId|title|deptPath; { kind: 'info' } entries (printed info replaced, same position):
// info|until|replaced
const careerKey = e => (e?.kind === 'info' ? `info|${e?.until ?? ''}|${JSON.stringify(e?.replaced ?? null)}`
  : `${e?.until ?? ''}|${e?.companyId ?? ''}|${e?.title ?? ''}|${Array.isArray(e?.deptPath) ? e.deptPath.join('/') : ''}`)
export function unionList(...lists) {
  const out = []
  for (const l of lists) for (const x of Array.isArray(l) ? l : []) if (!out.some(y => eq(x, y))) out.push(x)
  return out
}
// career entries: one per until|companyId|title|deptPath (first side wins), sorted by until
export function unionCareer(...lists) {
  const m = new Map()
  for (const l of lists) for (const e of Array.isArray(l) ? l : []) if (e && typeof e === 'object' && !m.has(careerKey(e))) m.set(careerKey(e), e)
  return [...m.values()].sort((a, b) => String(a.until ?? '').localeCompare(String(b.until ?? '')))
}
// merge3 + rules: OCR state comes from a remote that finished reading (else stays local); thumb / hasBack prefer
// a non-empty value (local first); createdAt keeps the local value; validation: recomputed for the merged record (see reconcileValidation). `conflicts` then lists user fields only.
export function mergeRecords(base, local, remote) {
  const { merged, conflicts } = merge3(base, local, remote)
  const ocrFromRemote = remote?.status === 'done'
  for (const k of conflicts) {
    if (OCR_STATE.includes(k)) {
      const src = ocrFromRemote ? remote : local
      if (k in (src || {})) merged[k] = src[k]; else delete merged[k]
    } else if (NON_EMPTY.includes(k)) merged[k] = filled(local?.[k]) ? local[k] : remote?.[k]
    else if (k === 'createdAt') merged[k] = local?.[k] ?? remote?.[k]
    else if (k === 'ocrLock') {
      const v = mergeLock(base?.ocrLock, local?.ocrLock, remote?.ocrLock)
      if (v === undefined) delete merged[k]; else merged[k] = v
    }
  }
  // OCR state fields move together: if the remote's status won, take all of them from the remote
  if (ocrFromRemote && conflicts.some(k => OCR_STATE.includes(k))) {
    for (const k of OCR_STATE) { if (remote && k in remote) merged[k] = remote[k]; else delete merged[k] }
  }
  for (const k of [...UNION_FIELDS, 'career']) {
    if (!(k in (local || {})) && !(k in (remote || {}))) continue
    merged[k] = k === 'career' ? unionCareer(local?.[k], remote?.[k]) : unionList(local?.[k], remote?.[k])
  }
  // conflicting fields hold the local value here (what "keep mine" stores); sync recomputes for "keep cloud"
  const v = reconcileValidation(local, remote, merged)
  if (v !== undefined) merged.validation = v
  return { merged, conflicts: conflicts.filter(k => !INTERNAL_FIELDS.includes(k) && !UNION_FIELDS.includes(k) && k !== 'career') }
}

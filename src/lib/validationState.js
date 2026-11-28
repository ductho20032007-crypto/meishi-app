// src/lib/validationState.js — card.validation bookkeeping (pure). Used by repo (writes), merge (sync) and sync (resolve).
//   validation = { local: { at, results }, ai?: { at, status, stale, results, ... } }
// Cards without `validation` (v1 data) keep working: it is added on the next write; `ai` is never created or dropped here.
import { validateLocal, companyPhones } from './validate.js'

// card fields the AI validation (A1–A7) is built from
export const AI_FIELDS = ['companyRaw', 'website', 'emails', 'address', 'phones', 'deptPath']
const str = v => (typeof v === 'string' ? v.trim() : '')
const arr = v => (Array.isArray(v) ? v : [])
const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : null)
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

// email domain: NFKC + lowercase, text after the last '@' up to whitespace > ) , ; — kept only when well formed
// (never repaired), so nothing written after the address (a name, a mobile number) can reach the AI request.
const DOMAIN_RE = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})\.)+[\p{L}]{2,63}$/u
export function emailDomain(e) {
  const s = str(e).normalize('NFKC').toLowerCase()
  const i = s.lastIndexOf('@')
  if (i < 0) return ''
  const d = s.slice(i + 1).split(/[\s>),;]/)[0]
  return DOMAIN_RE.test(d) && !/-\./.test(d) ? d : ''
}
// Exactly what an AI request may contain (spec §2): company-level fields, email DOMAINS, office/fax numbers.
// An AI result is stale when this projection changed since it was computed. Task 5 builds its request from it.
export function aiProjection(card) {
  const c = obj(card) || {}
  return {
    companyRaw: str(c.companyRaw),
    website: str(c.website),
    emailDomains: [...new Set(arr(c.emails).map(emailDomain).filter(Boolean))].sort(),
    address: str(c.address),
    phones: companyPhones(c),
    deptPath: arr(c.deptPath).map(str).filter(Boolean)
  }
}
const projChanged = (a, b) => !same(aiProjection(a), aiProjection(b))
const freshLocal = (card, prevLocal, at) => {
  const results = validateLocal(card)
  return prevLocal && same(prevLocal.results, results) ? prevLocal : { at, results }
}

// `next` with validation.local recomputed (kept as-is, with its `at`, when the results did not change) and
// validation.ai flagged stale when the AI projection changed between `prev` and `next`.
export function withValidation(prev, next, t) {
  const v = obj(next.validation) || {}
  const out = { ...v, local: freshLocal(next, obj(v.local), t) }
  if (obj(v.ai) && !v.ai.stale && prev && projChanged(prev, next)) out.ai = { ...v.ai, stale: true }
  return { ...next, validation: out }
}

const atOf = x => String(obj(x)?.at ?? '')
// Validation of a merged record (sync merge or a conflict resolution), deterministic on both devices:
// - local: results of the merged record, `at` = the newest of both sides (kept object when equal);
// - ai and any other sub-key: the side with the newer `at` (missing loses; same `at` -> local, stale flags OR-ed);
//   ai becomes stale when the winning side's AI projection differs from the merged record.
// Returns undefined when neither side has validation (companies, v1 cards): nothing is added.
export function reconcileValidation(local, remote, merged) {
  const lv = obj(local?.validation), rv = obj(remote?.validation)
  if (!lv && !rv) return undefined
  const out = {}
  for (const k of new Set([...Object.keys(lv || {}), ...Object.keys(rv || {})])) {
    if (k === 'local') continue
    const a = lv?.[k], b = rv?.[k]
    if (!obj(a) || !obj(b)) { out[k] = obj(a) ? a : obj(b) ? b : (a ?? b); continue }
    const ta = atOf(a), tb = atOf(b)
    let win = a, side = local
    if (tb > ta) { win = b; side = remote } else if (ta === tb && (a.stale || b.stale) && !a.stale) win = { ...a, stale: true }
    if (k === 'ai' && !win.stale && projChanged(side, merged)) win = { ...win, stale: true }
    out[k] = win
  }
  const at = [atOf(lv?.local), atOf(rv?.local)].sort().at(-1)
  const results = validateLocal(merged)
  const keep = [lv?.local, rv?.local].find(l => obj(l) && atOf(l) === at && same(l.results, results))
  out.local = keep || { at, results }
  return out
}

// src/lib/mergeView.js — pure helpers for the duplicate UI (Task 8): which card is older, the overwrite preview /
// summary, the rows of the merge screen (from PRINTED_FIELDS), display formatting and the choices sent to mergeCards.
import { PRINTED_FIELDS, overwriteRecord, joinMemo } from '../services/repo.js'
import { unionList } from './merge.js'
import { formatValue } from './conflicts.js'
import { normalizeCompany } from './normalize.js'
import { errorKey } from '../i18n/errors.js'
import { ageKey } from './duplicates.js'

const arr = v => (Array.isArray(v) ? v : [])
const str = v => (typeof v === 'string' ? v : v == null ? '' : String(v))
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b)
export const isEmpty = v => v == null || v === '' || (Array.isArray(v) && v.length === 0) ||
  (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)

// order key: date met (else the day added), then created, then id — duplicates.js ageKey
// { older, newer }: overwrite keeps the OLDER card's identity and takes the newer card's information
export function olderNewer(a, b) {
  return ageKey(a) <= ageKey(b) ? { older: a, newer: b } : { older: b, newer: a }
}
// a card that cannot take part in overwrite / merge yet (OCR pending or being re-read)
export const notReady = c => !c || c.status !== 'done' || !!c.rereadFrom
// overwrite is the suggested default when both cards are at the same company (promotion / transfer)
export function sameCompany(a, b) {
  if (!a || !b) return false
  if (a.companyId || b.companyId) return !!a.companyId && a.companyId === b.companyId
  const x = normalizeCompany(a.companyRaw || '')
  return !!x && x === normalizeCompany(b.companyRaw || '')
}

// i18n key of a duplicate-action error kind
const DUP_ERRORS = new Set(['pending', 'changed', 'notfound'])
export const dupErrorKey = kind => (DUP_ERRORS.has(kind) ? `dup.error.${kind}` : errorKey(kind))

// ---- overwrite ----
// the record overwriteCard would write (paths of the previous images are placeholders)
export function overwritePreview(older, newer, today = new Date().toISOString().slice(0, 10)) {
  const prev = older.hasBack ? ['prev-front', 'prev-back'] : ['prev-front']
  return overwriteRecord(older, newer, { t: 'preview', prevImages: prev, careerImage: prev[0], until: newer.metAt || today })
}
export const SUMMARY_FIELDS = ['company', 'deptPath', 'title', 'rank', 'address']
// what the confirm sheet shows: rows old -> new of the summary fields that change, and the side effects
// opts.companyName(id) -> display name
export function overwriteSummary(older, newer, { companyName = () => '', today } = {}) {
  const rec = overwritePreview(older, newer, today)
  const co = c => companyName(c.companyId) || c.companyRaw || ''
  const val = (c, f) => (f === 'company' ? co(c) : c[f])
  const rows = []
  for (const f of SUMMARY_FIELDS) {
    const from = val(older, f), to = val(rec, f)
    if (!sameJson(from ?? null, to ?? null) && !(isEmpty(from) && isEmpty(to))) rows.push({ field: f, from, to })
  }
  const added = arr(rec.career).filter(e => !arr(older.career).some(o => sameJson(o, e)))
  const career = added.find(e => e.image === 'prev-front') || null
  const extraPhones = arr(rec.phones).length - arr(newer.phones).length
  const extraEmails = arr(rec.emails).length - arr(newer.emails).length
  return {
    keepId: older.id, removeId: newer.id, rows,
    career: career ? (career.kind === 'info' ? 'info' : 'position') : null,
    prevImages: older.hasBack ? 2 : 1,
    combined: extraPhones > 0 || extraEmails > 0,
    phones: arr(rec.phones).length, emails: arr(rec.emails).length
  }
}

// ---- merge ----
// rows of the merge screen: the printed fields (ocrSnapshot is always the kept card's); the company is ONE row
// ("company" = linked company record + printed name, chosen together so they never disagree)
export const MERGE_FIELDS = PRINTED_FIELDS.filter(x => x !== 'ocrSnapshot').map(x => (x === 'companyRaw' ? 'company' : x))
const BOTH = new Set(['phones', 'emails'])
const fieldValue = (c, field) => (field === 'company'
  ? (c?.companyId || c?.companyRaw ? { id: c.companyId || null, raw: str(c.companyRaw).trim() } : null)
  : c?.[field])
// comparison key: phones by number + type, emails case-insensitive, strings trimmed
function cmp(field, v) {
  if (isEmpty(v)) return null
  if (field === 'emails') return JSON.stringify(arr(v).map(e => str(e).trim().toLowerCase()))
  if (field === 'phones') return JSON.stringify(arr(v).map(p => [str(p?.type), str(p?.value).trim()]))
  if (typeof v === 'string') return JSON.stringify(v.trim())
  return JSON.stringify(v)
}
// rows [{ field, keep, drop, same, canBoth }]; both empty -> no row; same -> shown once, not selectable
export function mergeRows(keep, drop) {
  const rows = []
  for (const field of MERGE_FIELDS) {
    const k = fieldValue(keep, field), d = fieldValue(drop, field)
    if (isEmpty(k) && isEmpty(d)) continue
    const same = cmp(field, k) === cmp(field, d)
    rows.push({ field, keep: k, drop: d, same, canBoth: !same && BOTH.has(field) && !isEmpty(k) && !isEmpty(d) })
  }
  return rows
}
// default selection per selectable row: keep's value, empty -> drop's; phones / emails of both -> 'both';
// rank follows the title choice
export function defaultSelection(rows) {
  const sel = {}
  for (const r of rows) {
    if (r.same) continue
    sel[r.field] = r.canBoth ? 'both' : isEmpty(r.keep) ? 'drop' : 'keep'
  }
  if (sel.title && sel.rank) sel.rank = sel.title
  return sel
}
// selection after choosing `value` on `field`: the rank moves with the title (and can be changed afterwards)
export function choose(sel, field, value) {
  const next = { ...sel, [field]: value }
  if (field === 'title' && 'rank' in sel) next.rank = value
  return next
}
// the choices passed to mergeCards: one per selectable row ("company" -> companyId + companyRaw); rank omitted while
// it follows the title (mergeCards then derives it from the chosen title)
export function buildChoices(rows, sel) {
  const out = {}
  for (const r of rows) {
    if (r.same) continue
    const v = sel[r.field]
    if (!(v === 'keep' || v === 'drop' || (v === 'both' && r.canBoth))) continue
    if (r.field === 'company') { out.companyId = v; out.companyRaw = v } else out[r.field] = v
  }
  if (out.title && out.rank === out.title) delete out.rank
  return out
}
// fields always combined: what the kept card will have
export function combinedPreview(keep, drop) {
  return { tags: unionList(keep?.tags, drop?.tags), memo: joinMemo(keep?.memo, drop?.memo) }
}
// display text of a row value. opts (conflicts.formatValue): empty, phoneType(type), rankLabel(n) + companyName(id),
// date(YYYY-MM-DD) for metAt
export function displayValue(field, v, opts = {}) {
  if (field === 'metAt' && typeof v === 'string' && v && opts.date) return opts.date(v)
  if (field === 'emails' && Array.isArray(v) && v.length) return v.map(str).join('\n')
  if (field === 'company') {
    if (isEmpty(v)) return opts.empty ?? '—'
    const name = (v.id && opts.companyName && opts.companyName(v.id)) || ''
    return name && v.raw && name !== v.raw ? `${name}\n${v.raw}` : name || v.raw || opts.empty || '—'
  }
  return formatValue(field, v, opts)
}

// src/lib/validationView.js — pure helpers for the validation UI (Task 6): results of a card grouped by field / item,
// level summaries, a memoised per-card level for the list, and the patch an "Apply" makes for every suggestion kind.
//
// Entry (what the views show): local results as computed LIVE by validateLocal(card) (the stored copy may lag after a
// sync), plus AI results (validation.ai.results) — AI text is untrusted: views render it as plain text only.
//   { src: 'local'|'ai', code, field, indices: number[]|null, level, ...the original result }
// indices = the array items (emails / phones) the entry is about; null = the whole field.
import { validateLocal, parsePhone, websiteDomain } from './validate.js'
import { emailDomain } from './validationState.js'
import { RANK_LABELS } from '../data/titles.js'

const arr = v => (Array.isArray(v) ? v : [])
const str = v => (typeof v === 'string' ? v.trim() : '')
const RANK = { error: 3, warn: 2, ok: 1 }

// card field an AI result field maps to
export const AI_CARD_FIELD = { company: 'companyRaw', website: 'website', emails: 'emails', address: 'address', phones: 'phones', deptPath: 'deptPath' }
const LOCAL_FIELDS = new Set(['emails', 'phones', 'address', 'rank', 'title', 'name', 'nameKana', 'nameLatin'])
const ARRAY_FIELDS = new Set(['emails', 'phones'])

// cleaned value of a phone item as the AI request saw it (labels / annotations removed)
const phoneClean = p => { const v = str(p?.value); return v ? parsePhone(v).clean : '' }

function aiIndices(card, r) {
  if (!r.value) return null
  let idx = []
  if (r.field === 'emails') idx = arr(card.emails).map((e, i) => (emailDomain(e) === r.value ? i : -1))
  else if (r.field === 'phones') idx = arr(card.phones).map((p, i) => (phoneClean(p) === r.value || str(p?.value) === r.value ? i : -1))
  else return null
  idx = idx.filter(i => i >= 0)
  return idx.length ? idx : null
}

// usable AI block: results present; stale results only when asked (detail sheet shows them, with a note)
export function aiResultsOf(card, { staleAi = false } = {}) {
  const ai = card?.validation?.ai
  if (!ai || typeof ai !== 'object' || (ai.stale && !staleAi)) return []
  return arr(ai.results)
}

export function collectEntries(card, localResults = validateLocal(card), opts = {}) {
  const out = arr(localResults).map(r => ({ ...r, src: 'local', indices: r.index === undefined || r.index === null ? null : [r.index] }))
  for (const r of aiResultsOf(card, opts)) out.push({ ...r, src: 'ai', indices: aiIndices(card, r) })
  return out
}

// entries of one field; with an index: the ones about that item + the field-level ones
export const entriesFor = (entries, field, index) =>
  entries.filter(e => e.field === field && (index === undefined || index === null || e.indices === null || e.indices.includes(index)))

// 'error' | 'warn' | 'ok' | null ('unknown' is never a problem and never an icon)
export function worstLevel(entries) {
  let best = null
  for (const e of entries) if (RANK[e.level] && (!best || RANK[e.level] > RANK[best])) best = e.level
  return best
}
export function summarize(entries) {
  let errors = 0, warnings = 0
  for (const e of entries) { if (e.level === 'error') errors++; else if (e.level === 'warn') warnings++ }
  return { errors, warnings }
}

// list badge: 'error' | 'warn' | null — live local + non-stale AI; pending (not read yet) cards have none
export function cardLevel(card) {
  if (!card || card.status === 'pending') return null
  const l = worstLevel(collectEntries(card))
  return l === 'ok' ? null : l
}
// memoised per card id; recomputed when updatedAt or the AI block changes
export function createLevelMemo(fn = cardLevel) {
  const cache = new Map()
  return card => {
    const ai = card?.validation?.ai
    const key = `${card?.updatedAt || ''}|${ai?.at || ''}|${ai?.stale ? 1 : 0}|${card?.status || ''}`
    const hit = cache.get(card?.id)
    if (hit && hit.key === key) return hit.value
    const value = fn(card)
    cache.set(card?.id, { key, value })
    return value
  }
}

// sheet order: problems first
const ORDER = { error: 0, warn: 1, unknown: 2, ok: 3 }
export const aiShown = list => [...list].sort((a, b) => (ORDER[a.level] ?? 9) - (ORDER[b.level] ?? 9))

// ---------------------------------------------------------------- Apply
const phoneText = p => (Array.isArray(p) ? p.map(phoneText).join(' / ') : typeof p === 'object' && p ? str(p.value) : str(p))
const DOMAIN_RE = /^(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})\.)+[\p{L}]{2,63}$/u
function domainOfSuggestion(s) {
  let d = str(s).normalize('NFKC').toLowerCase()
  if (d.includes('@')) d = d.slice(d.lastIndexOf('@') + 1)
  d = d.replace(/^[a-z]+:\/\//, '').split(/[/?#\s]/)[0].replace(/^www\./, '')
  return DOMAIN_RE.test(d) && !/-\./.test(d) ? d : null
}
// replaces the domain text of one email, keeping the local part and anything written after the address
function swapDomain(email, domain) {
  const at = email.lastIndexOf('@')
  const tail = email.slice(at + 1)
  const rest = tail.slice((tail.match(/^[^\s>),;）＞，；]*/) || [''])[0].length)
  return `${email.slice(0, at + 1)}${domain}${rest}`
}
const display = v => (typeof v === 'number' ? v : str(String(v ?? '')))
const changed = (from, to) => JSON.stringify(from ?? null) !== JSON.stringify(to ?? null)

// -> { patch, changes: [{ field, from, to, fromType?, toType? }] } for updateCard, or null when the suggestion
// cannot be applied (none, not concrete, item not found / no longer matching, nothing would change).
export function buildApply(card, entry) {
  if (!card || !entry || entry.suggestion === null || entry.suggestion === undefined || entry.suggestion === '') return null
  return entry.src === 'ai' ? applyAi(card, entry) : applyLocal(card, entry)
}

function applyLocal(card, e) {
  const { field, index, suggestion: s } = e
  if (!LOCAL_FIELDS.has(field)) return null
  if (!ARRAY_FIELDS.has(field) || index === undefined || index === null) {
    if (ARRAY_FIELDS.has(field) || typeof s === 'object') return null
    if (field === 'rank' ? typeof s !== 'number' : typeof s !== 'string') return null
    if (!changed(card[field], s)) return null
    return { patch: { [field]: s }, changes: [{ field, from: display(card[field]), to: display(s) }] }
  }
  const list = arr(card[field])
  if (!Number.isInteger(index) || index < 0 || index >= list.length) return null
  const next = [...list]
  if (field === 'emails') {
    if (typeof s !== 'string' || !changed(list[index], s)) return null
    next[index] = s
    return { patch: { emails: next }, changes: [{ field, from: str(list[index]), to: s }] }
  }
  const items = Array.isArray(s) ? s : [s]
  if (!items.length || !items.every(p => p && typeof p === 'object' && str(p.value))) return null
  const repl = items.map(p => ({ ...p, type: p.type || 'office', value: str(p.value) }))
  if (repl.length === 1 && !changed(list[index], repl[0])) return null
  next.splice(index, 1, ...repl)
  const ch = { field, from: phoneText(list[index]), to: phoneText(repl) }
  if (repl.length === 1 && list[index]?.type !== repl[0].type) { ch.fromType = list[index]?.type || null; ch.toType = repl[0].type }
  return { patch: { phones: next }, changes: [ch] }
}

// AI suggestions are untrusted text: each kind must look like a value of its field before Apply is offered
const CTRL = /[\p{Cc}\u2028\u2029]/u
const oneLine = (s, max) => (s && s.length <= max && !CTRL.test(s) ? s : null)
function aiWebsite(s) {
  if (/\s/.test(s)) return null
  const scheme = s.match(/^([a-z][a-z0-9+.-]*):/i)
  if (scheme && !/^https?$/i.test(scheme[1])) return null
  const url = scheme ? s : `https://${s}`
  return websiteDomain(url) && oneLine(url, 300) ? url : null
}
// "the same site": host (www kept: another host) + port + path + query, ignoring scheme, case of the host and a
// trailing slash. An AI suggestion equal to the current site offers no Apply.
function siteKey(url) {
  const s = String(url ?? '').normalize('NFKC').trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
  const m = s.match(/^([^/?#]*)([^#]*)/)
  if (!m || !m[1]) return ''
  return `${m[1].toLowerCase()}${m[2].replace(/\/+(?=$|\?)/, '')}`
}
const sameSite = (a, b) => !!siteKey(a) && siteKey(a) === siteKey(b)
function aiPhone(s) {
  const ph = parsePhone(s)
  return !ph.bad && /^\d{6,}$/.test(ph.national || '') && /^[0-9+\-\s().]+$/.test(ph.clean) ? ph.clean : null
}

function applyAi(card, e) {
  const target = AI_CARD_FIELD[e.field]
  const s = str(e.suggestion)
  if (!target || !s || card.validation?.ai?.stale) return null   // stale: the result may be about old values
  if (['companyRaw', 'website', 'address'].includes(target)) {
    const v = target === 'website' ? aiWebsite(s) : oneLine(s, 300)
    if (!v || !changed(str(card[target]), v) || (target === 'website' && sameSite(card.website, v))) return null
    return { patch: { [target]: v }, changes: [{ field: target, from: str(card[target]), to: v }] }
  }
  if (!e.value) return null
  if (target === 'emails') {
    const d = domainOfSuggestion(s)
    if (!d || d === e.value) return null
    const list = arr(card.emails)
    const changes = []
    const next = list.map(x => {
      if (emailDomain(x) !== e.value) return x
      const y = swapDomain(String(x), d)
      if (y !== x) changes.push({ field: 'emails', from: String(x), to: y })
      return y
    })
    return changes.length ? { patch: { emails: next }, changes } : null
  }
  if (target === 'phones') {
    const num = aiPhone(s)
    if (!num) return null
    const list = arr(card.phones)
    const i = list.findIndex(p => phoneClean(p) === e.value || str(p?.value) === e.value)
    if (i < 0) return null
    // keep the item's label / annotation ("TEL …", "(代表)") and type: only the number is replaced
    const old = str(list[i]?.value)
    const clean = phoneClean(list[i])
    const value = clean && old.includes(clean) ? old.replace(clean, num) : num
    if (value === old) return null
    const next = [...list]
    next[i] = { ...list[i], type: list[i]?.type || 'office', value }
    return { patch: { phones: next }, changes: [{ field: 'phones', from: old, to: value }] }
  }
  // deptPath
  const v = oneLine(s, 100)
  const list = arr(card.deptPath)
  const i = list.findIndex(x => str(x) === e.value)
  if (!v || i < 0 || str(list[i]) === v) return null
  const next = [...list]
  next[i] = v
  return { patch: { deptPath: next }, changes: [{ field: 'deptPath', from: str(list[i]), to: v }] }
}

// the confirmed change list is still what Apply would do now (re-validated on confirm)
export const sameChanges = (a, b) => !!a && !!b && JSON.stringify(a.changes) === JSON.stringify(b.changes) && JSON.stringify(a.patch) === JSON.stringify(b.patch)
// old and new differ only by character width (full-width -> half-width)
export const widthOnly = c => typeof c?.from === 'string' && typeof c?.to === 'string' && c.from !== c.to && c.from.normalize('NFKC') === c.to.normalize('NFKC')
// Apply results that change an array field (the sheet closes after those: indices may have moved)
export const isArrayApply = a => !!a && Object.keys(a.patch).some(k => Array.isArray(a.patch[k]))

// ---------------------------------------------------------------- display
// i18n params of a local result: {country} -> localized country, {rank}/{expected} -> "n · rank label"
export function localParams(params, t, locale) {
  const out = { ...(params || {}) }
  if (out.country === 'JP' || out.country === 'VN') out.country = t(`validate.country.${out.country}`)
  for (const k of ['rank', 'expected']) {
    const n = out[k]
    const lbl = RANK_LABELS[n]
    if (lbl) out[k] = `${n} · ${lbl[locale] || lbl.en}`
  }
  return out
}
// localized text of a local entry (AI entries: message as is)
export const entryText = (e, t, locale) => (e.src === 'ai' ? str(e.message) : t(e.key, localParams(e.params, t, locale)))

// https links only (no credentials)
export function safeHref(u) {
  try {
    const x = new URL(String(u || ''))
    return x.protocol === 'https:' && !x.username && !x.password ? x.href : null
  } catch { return null }
}
export function sourceLabel(s) {
  const t = str(s?.title)
  if (t) return t
  try { return new URL(s.url).hostname } catch { return str(s?.url) }
}

// srcdoc for Google's Search Suggestions (rendered in an iframe sandboxed WITHOUT allow-scripts / allow-same-origin):
// links open in a new tab, no referrer, and a CSP that forbids scripts as a second guard.
export function searchSuggestionsDoc(html) {
  const h = typeof html === 'string' ? html : ''
  if (!h.trim()) return null
  return '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src https: data:; font-src https: data:">` +
    '<meta name="referrer" content="no-referrer"><base target="_blank">' +
    '<style>body{margin:0;padding:4px;font-family:system-ui,sans-serif}</style></head><body>' + h + '</body></html>'
}

// edit form hints: worst warn/error per 'field:index' (array items) or 'field' -> the result
export function hintsByField(results) {
  const out = {}
  for (const r of arr(results)) {
    if (r.level !== 'warn' && r.level !== 'error') continue
    const k = r.index === undefined || r.index === null ? r.field : `${r.field}:${r.index}`
    if (!out[k] || RANK[r.level] > RANK[out[k].level]) out[k] = r
  }
  return out
}

// ---------------------------------------------------------------- detail grouping
// detail rows / sheets show these groups of result fields (labels: field.<group>)
export const FIELD_GROUPS = {
  name: ['name', 'nameKana', 'nameLatin'], company: ['company'], deptPath: ['deptPath'], title: ['title', 'rank'],
  phones: ['phones'], emails: ['emails'], address: ['address'], website: ['website']
}
export const groupEntries = (entries, group, index) => (FIELD_GROUPS[group] || []).flatMap(f => entriesFor(entries, f, index))
// groups with a warn / error, in display order -> [{ group, level, errors, warnings }]
export function problemGroups(entries) {
  const out = []
  for (const group of Object.keys(FIELD_GROUPS)) {
    const list = groupEntries(entries, group)
    const level = worstLevel(list)
    if (level === 'warn' || level === 'error') out.push({ group, level, ...summarize(list) })
  }
  return out
}

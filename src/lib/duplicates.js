// src/lib/duplicates.js — duplicate-card detection (pure, on-device, no quota). Spec v1.1 §3.
//   certain : same email | same mobile number
//   likely  : same name | kana | latin name AND same company
//   possible: same name, other (or unknown) company
// Office / fax numbers never count (shared by the whole company). Pairs marked "not duplicate" or linked (either
// direction) are skipped, as are pending cards without any data. Cards without the v1.1 fields (v1 data) work: every
// missing array is treated as empty.
import { parsePhone } from './validate.js'
import { normalizeCompany } from './normalize.js'

export const LEVELS = ['certain', 'likely', 'possible']
const REASON_LEVEL = { email: 'certain', mobile: 'certain', 'name+company': 'likely', 'kana+company': 'likely', 'latin+company': 'likely', name: 'possible' }
const REASON_ORDER = Object.keys(REASON_LEVEL)

const str = v => (typeof v === 'string' ? v : v == null ? '' : String(v))
const arr = v => (Array.isArray(v) ? v : [])
const nfkc = v => str(v).normalize('NFKC')
// Latin combining marks only (Vietnamese tones / hooks / horns): kana dakuten (U+3099/309A) must stay
const stripLatinMarks = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC').replace(/[đĐ]/g, 'd')

export function normEmail(v) {
  const s = nfkc(v).trim().toLowerCase().replace(/^mailto:/, '').replace(/\s+/g, '')
  const i = s.indexOf('@')
  return i > 0 && i < s.length - 1 ? s : ''
}

// digits only, national form for +81 / +84 ("+81 90…" -> "090…", "+84 9…" -> "09…"); other countries keep "+cc…"
export function normMobile(v) {
  const p = parsePhone(v)
  if (p.bad || !p.clean) return ''
  let d
  if (p.intl === 'other') d = `+${p.clean.replace(/\D/g, '').replace(/^00/, '')}`
  else d = str(p.national).replace(/\D/g, '')
  return d.replace(/\D/g, '').length >= 8 ? d : ''
}

export const normName = v => stripLatinMarks(nfkc(v)).replace(/\s+/g, '').toLowerCase()

const toKatakana = s => s.replace(/[ぁ-ゖ]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60))
export const normKana = v => toKatakana(nfkc(v)).replace(/[\s・･·.,]/g, '').toLowerCase()

// order-insensitive ("Taro YAMADA" = "Yamada, Taro")
export const normLatin = v => stripLatinMarks(nfkc(v)).toLowerCase().replace(/[.,'’\-_]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ')

// JP 070/080/090 + 8 digits: a mobile whatever the country of the card
const JP_MOBILE = /^0[789]0\d{8}$/
const VN_MOBILE = /^0[35789]\d{8}$/
export function cardMobiles(card) {
  const out = []
  for (const p of arr(card?.phones)) {
    const value = typeof p === 'string' ? p : p?.value
    const type = typeof p === 'object' && p ? p.type : null
    const parsed = parsePhone(value)
    const n = normMobile(value)
    if (!n) continue
    const mobile = parsed.label === 'mobile' ||
      (parsed.label !== 'fax' && parsed.label !== 'office' && (type === 'mobile' ||
        (!type && (JP_MOBILE.test(n) || (parsed.intl === 'VN' && VN_MOBILE.test(n))))))
    if (mobile && !out.includes(n)) out.push(n)
  }
  return out
}

// same company: same companyId, or (one of them unlinked) the same normalised printed company name
function sameCompany(a, b) {
  if (a.companyId && b.companyId) return a.companyId === b.companyId
  const x = normalizeCompany(a.companyRaw), y = normalizeCompany(b.companyRaw)
  return !!x && x === y
}

const MIN = 2
const keysOf = c => ({
  emails: [...new Set(arr(c.emails).map(normEmail).filter(Boolean))],
  mobiles: cardMobiles(c),
  name: (n => (n.length >= MIN ? n : ''))(normName(c.name)),
  kana: (n => (n.length >= MIN ? n : ''))(normKana(c.nameKana)),
  latin: (n => (n.replace(/\s/g, '').length >= MIN ? n : ''))(normLatin(c.nameLatin))
})
const hasData = k => !!(k.emails.length || k.mobiles.length || k.name || k.kana || k.latin)
const excluded = (a, b) =>
  arr(a.notDuplicateOf).includes(b.id) || arr(b.notDuplicateOf).includes(a.id) ||
  arr(a.linkedCards).includes(b.id) || arr(b.linkedCards).includes(a.id)
const newest = c => `${str(c.metAt)}\u0000${str(c.createdAt)}`

// hash buckets: key -> cards (one pass)
function buildIndex(cards) {
  const buckets = { email: new Map(), mobile: new Map(), name: new Map(), kana: new Map(), latin: new Map() }
  const add = (m, k, c) => { if (!k) return; const l = m.get(k); if (l) l.push(c); else m.set(k, [c]) }
  const keys = new Map()
  for (const c of cards) {
    if (!c || !c.id) continue
    const k = keysOf(c)
    keys.set(c, k)
    if (c.status === 'pending' && !hasData(k)) continue
    k.emails.forEach(e => add(buckets.email, e, c))
    k.mobiles.forEach(m => add(buckets.mobile, m, c))
    add(buckets.name, k.name, c)
    add(buckets.kana, k.kana, c)
    add(buckets.latin, k.latin, c)
  }
  return { buckets, keys }
}

function query(card, { buckets, keys }) {
  const k = keys.get(card) || keysOf(card)
  if (card.status === 'pending' && !hasData(k)) return []
  const found = new Map()   // id -> { card, reasons:Set }
  const hit = (list, reason, cond = () => true) => {
    for (const o of list || []) {
      if (o.id === card.id || !cond(o)) continue
      let f = found.get(o.id)
      if (!f) { f = { card: o, reasons: new Set() }; found.set(o.id, f) }
      f.reasons.add(reason)
    }
  }
  k.emails.forEach(e => hit(buckets.email.get(e), 'email'))
  k.mobiles.forEach(m => hit(buckets.mobile.get(m), 'mobile'))
  if (k.name) {
    const list = buckets.name.get(k.name)
    hit(list, 'name+company', o => sameCompany(card, o))
    hit(list, 'name', o => !sameCompany(card, o))
  }
  if (k.kana) hit(buckets.kana.get(k.kana), 'kana+company', o => sameCompany(card, o))
  if (k.latin) hit(buckets.latin.get(k.latin), 'latin+company', o => sameCompany(card, o))
  const out = []
  for (const [id, f] of found) {
    if (excluded(card, f.card)) continue
    const reasons = REASON_ORDER.filter(r => f.reasons.has(r))
    const level = LEVELS.find(l => reasons.some(r => REASON_LEVEL[r] === l))
    out.push({ id, level, reasons, _n: newest(f.card) })
  }
  out.sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || (a._n < b._n ? 1 : a._n > b._n ? -1 : 0))
  return out.map(({ _n, ...r }) => r)
}

// [{ id, level, reasons }] sorted by level, then newest (metAt, createdAt). `card` may be an edited copy.
export function findDuplicates(card, allCards) {
  if (!card) return []
  return query(card, buildIndex(arr(allCards)))
}

// Map cardId -> findDuplicates(card) for every card that has candidates (one hash pass, for list chips / badges)
export function duplicateIndex(allCards) {
  const cards = arr(allCards)
  const ix = buildIndex(cards)
  const out = new Map()
  for (const c of cards) {
    if (!c || !c.id) continue
    const r = query(c, ix)
    if (r.length) out.set(c.id, r)
  }
  return out
}

// list chip "Possible duplicates": at least one certain / likely candidate
export const hasStrongDuplicate = matches => arr(matches).some(m => m.level === 'certain' || m.level === 'likely')

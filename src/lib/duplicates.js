// src/lib/duplicates.js — duplicate-card detection (pure, on-device, no quota). Spec v1.1 §3.
//   certain : same email | same mobile number (email: `likely` when both names are present and differ)
//   likely  : same name | kana | latin name AND same company
//   possible: same name, other (or unknown) company
// Office / fax numbers never count (shared by the whole company), nor do role addresses (info@, sales@ …) and
// addresses / mobiles shared by more than SHARED_MAX cards (a team address). Pairs marked "not duplicate" or linked
// (either direction) are skipped, as are pending cards without any data. Cards without the v1.1 fields (v1 data)
// work: every missing array is treated as empty.
import { parsePhone } from './validate.js'
import { normalizeCompany } from './normalize.js'

export const LEVELS = ['certain', 'likely', 'possible']
const REASON_LEVEL = { email: 'certain', mobile: 'certain', 'name+company': 'likely', 'kana+company': 'likely', 'latin+company': 'likely', name: 'possible' }
const REASON_ORDER = Object.keys(REASON_LEVEL)
export const SHARED_MAX = 5          // > 5 cards with one email / mobile: a shared address, not a person
const COMMON_NAME_MAX = 20           // > 20 cards with one name: too common for a cross-company "possible"

const str = v => (typeof v === 'string' ? v : v == null ? '' : String(v))
const arr = v => (Array.isArray(v) ? v : [])
const nfkc = v => str(v).normalize('NFKC')
// Latin combining marks only (Vietnamese tones / hooks / horns): kana dakuten (U+3099/309A) must stay
const stripLatinMarks = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').replace(/[đĐ]/g, 'd')

export function normEmail(v) {
  const s = nfkc(v).trim().toLowerCase().replace(/^mailto:/, '').replace(/\s+/g, '')
  const i = s.indexOf('@')
  return i > 0 && i < s.length - 1 ? s : ''
}
// role / department mailboxes: shared by many people, never a duplicate signal
const ROLE = new Set(['info', 'sales', 'contact', 'support', 'office', 'admin', 'inquiry', 'toiawase', 'otoiawase', 'webmaster', 'hr', 'jinji',
  'recruit', 'saiyo', 'eigyo', 'somu', 'soumu', 'kouhou', 'pr', 'press', 'marketing', 'mail', 'service', 'customer', 'help', 'desk', 'noreply',
  'no-reply', 'cs', 'ir'])
export const isRoleEmail = e => { const l = normEmail(e).split('@')[0]; return !!l && ROLE.has(l.replace(/[._]+$/, '')) }

// digits only, national form for +81 / +84 ("+81 90…" -> "090…", "+84 9…" -> "09…"); other countries keep "+cc…"
const mobileOf = p => {
  if (p.bad || !p.clean) return ''
  const d = p.intl === 'other' ? `+${p.clean.replace(/\D/g, '').replace(/^00/, '')}` : str(p.national).replace(/\D/g, '')
  return d.replace(/\D/g, '').length >= 8 ? d : ''
}
// plain numbers ("090-1234-5678", "+84 912 345 678") without labels / notes: the same result as parsePhone, much cheaper
const PLAIN = /^\+?[0-9][0-9 \-().]*$/
function quickParse(v) {
  const s = str(v).trim()
  if (!PLAIN.test(s) || s.includes('(0)')) return parsePhone(v)
  const t = s.replace(/[\s\-().]/g, '')
  const d = t.startsWith('+') ? t.slice(1) : t.startsWith('00') ? t.slice(2) : null
  const base = { bad: false, clean: s, label: null, intl: null, national: null }
  if (d === null) return { ...base, national: t }
  const cc = d.startsWith('81') ? 'JP' : d.startsWith('84') ? 'VN' : null
  if (!cc) return { ...base, intl: 'other' }
  const rest = d.slice(2)
  return { ...base, intl: cc, national: rest.startsWith('0') ? rest : `0${rest}` }
}
export const normMobile = v => mobileOf(quickParse(v))

// honorifics at the ends of a name (様 / さん / Mr. / Ông …) are not part of it
const HONOR_TAIL = /\s*(様|さま|さん|殿|氏|くん|君)$/u
const HONOR_HEAD = /^(mr|mrs|ms|miss|dr|prof|ông|bà|anh|chị|chi|cô|em)\.?\s+/iu
const isLatin = s => /\p{Script=Latin}/u.test(s) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(s)
const tokensSorted = s => s.toLowerCase().replace(/[.,'’\-_]/g, ' ').split(/\s+/).filter(Boolean).sort().join('')
// NFKC, honorifics dropped, Vietnamese diacritics stripped, lowercase, no spaces; Latin-script names word-order free
export function normName(v) {
  let s = nfkc(v).trim()
  for (let prev; prev !== s;) { prev = s; s = s.replace(HONOR_TAIL, '').replace(HONOR_HEAD, '').trim() }
  s = stripLatinMarks(s)
  return isLatin(s) ? tokensSorted(s) : s.replace(/\s+/g, '').toLowerCase()
}

const toKatakana = s => s.replace(/[\u3041-\u3096]/g, c => String.fromCharCode(c.charCodeAt(0) + 0x60))
export const normKana = v => toKatakana(nfkc(v)).replace(/[\s・･·.,]/g, '').toLowerCase()

// order-insensitive ("Taro YAMADA" = "Yamada, Taro")
export const normLatin = v => stripLatinMarks(nfkc(v)).toLowerCase().replace(/[.,'’\-_]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ')

// JP 070/080/090 + 8 digits: a mobile whatever the country of the card
const MOBILE_LABEL = /携帯|mob|DĐ|di động/i
const JP_MOBILE = /^0[789]0\d{8}$/
const VN_MOBILE = /^0[35789]\d{8}$/
// { strong: definite mobiles, weak: untyped national numbers shaped like a VN mobile (could be a JP landline:
// they only match a definite mobile, never each other) } — each phone parsed once
function mobileKeys(card) {
  const strong = [], weak = []
  for (const p of arr(card?.phones)) {
    const value = typeof p === 'string' ? p : p?.value
    const type = typeof p === 'object' && p ? p.type : null
    // an office / fax entry counts only with a mobile label in its text: skip parsing the rest (speed)
    if ((type === 'office' || type === 'fax') && !MOBILE_LABEL.test(str(value))) continue
    const parsed = quickParse(value)
    const n = mobileOf(parsed)
    if (!n) continue
    const lbl = parsed.label
    let kind = null
    if (lbl === 'mobile') kind = 'strong'
    else if (lbl !== 'fax' && lbl !== 'office') {
      if (type === 'mobile') kind = 'strong'
      else if (!type) kind = JP_MOBILE.test(n) || (parsed.intl === 'VN' && VN_MOBILE.test(n)) ? 'strong' : (!parsed.intl && VN_MOBILE.test(n) ? 'weak' : null)
    }
    const l = kind === 'strong' ? strong : kind === 'weak' ? weak : null
    if (l && !l.includes(n)) l.push(n)
  }
  return { strong, weak: weak.filter(n => !strong.includes(n)) }
}
export const cardMobiles = card => mobileKeys(card).strong

// company keys: same company = same companyId, or — when NEITHER card has a companyId (not OCR-assigned yet) —
// the same normalised printed company name
const MIN = 2
const keysOf = c => {
  const m = mobileKeys(c)
  return {
    emails: [...new Set(arr(c.emails).map(normEmail).filter(e => e && !ROLE.has(e.slice(0, e.indexOf('@')).replace(/[._]+$/, ''))))],
    mobiles: m.strong, weakMobiles: m.weak,
    name: (n => (n.length >= MIN ? n : ''))(normName(c.name)),
    kana: (n => (n.length >= MIN ? n : ''))(normKana(c.nameKana)),
    latin: (n => (n.replace(/\s/g, '').length >= MIN ? n : ''))(normLatin(c.nameLatin)),
    coId: c.companyId ? String(c.companyId) : '',
    coRaw: !c.companyId && c.companyRaw ? normalizeCompany(c.companyRaw) || '' : ''   // only needed without a companyId
  }
}
const hasData = k => !!(k.emails.length || k.mobiles.length || k.weakMobiles.length || k.name || k.kana || k.latin)
const excluded = (a, b) =>
  arr(a.notDuplicateOf).includes(b.id) || arr(b.notDuplicateOf).includes(a.id) ||
  arr(a.linkedCards).includes(b.id) || arr(b.linkedCards).includes(a.id)
// date met, else the day the card was added (a card without metAt is not "older than everything")
export const ageKey = c => `${str(c.metAt) || str(c.createdAt).slice(0, 10)}\u0000${str(c.createdAt)}\u0000${str(c.id)}`
const newest = ageKey
function sameCompany(ka, kb) {
  if (ka.coId && kb.coId) return ka.coId === kb.coId
  return !!ka.coRaw && ka.coRaw === kb.coRaw
}

// hash buckets (one pass). Name-like keys are bucketed per company so a common name costs O(group), not O(n²).
function buildIndex(cards) {
  const m = () => new Map()
  const b = { email: m(), mobile: m(), weak: m(), name: m(), nameCo: m(), kanaCo: m(), latinCo: m() }
  const add = (map, k, c) => { if (!k) return; const l = map.get(k); if (l) l.push(c); else map.set(k, [c]) }
  const add2 = (map, k1, k2, c) => { let inner = map.get(k1); if (!inner) map.set(k1, inner = new Map()); add(inner, k2, c) }
  const keys = new Map()
  for (const c of cards) {
    if (!c || !c.id) continue
    const k = keysOf(c)
    keys.set(c, k)
    if (c.status === 'pending' && !hasData(k)) continue
    k.emails.forEach(e => add(b.email, e, c))
    k.mobiles.forEach(x => add(b.mobile, x, c))
    k.weakMobiles.forEach(x => add(b.weak, x, c))
    add(b.name, k.name, c)
    for (const [field, map] of [['name', b.nameCo], ['kana', b.kanaCo], ['latin', b.latinCo]]) {
      if (!k[field]) continue
      if (k.coId) add2(map, `id:${k.coId}`, k[field], c)
      if (k.coRaw) add2(map, `raw:${k.coRaw}`, k[field], c)
    }
  }
  return { b, keys }
}

function query(card, { b, keys }, levels) {
  const k = keys.get(card) || keysOf(card)
  if (card.status === 'pending' && !hasData(k)) return []
  const kOf = o => keys.get(o) || keysOf(o)
  const found = new Map()   // id -> { card, reasons:Set }
  const hit = (list, reason, cond = () => true) => {
    for (const o of list || []) {
      if (o.id === card.id || !cond(o)) continue
      let f = found.get(o.id)
      if (!f) { f = { card: o, reasons: new Set() }; found.set(o.id, f) }
      f.reasons.add(reason)
    }
  }
  const personal = l => (l && l.length <= SHARED_MAX ? l : null)
  k.emails.forEach(e => hit(personal(b.email.get(e)), 'email'))
  k.mobiles.forEach(x => { hit(personal(b.mobile.get(x)), 'mobile'); hit(personal(b.weak.get(x)), 'mobile') })
  k.weakMobiles.forEach(x => hit(personal(b.mobile.get(x)), 'mobile'))
  // same name / kana / latin in the same company: the company groups (id, and raw only against cards without an id)
  const sameCo = (map, field, reason) => {
    if (!k[field]) return
    const g = co => map.get(co)?.get(k[field])
    if (k.coId) {
      hit(g(`id:${k.coId}`), reason)
      if (k.coRaw) hit(g(`raw:${k.coRaw}`), reason, o => !kOf(o).coId)
    } else if (k.coRaw) hit(g(`raw:${k.coRaw}`), reason)
  }
  sameCo(b.nameCo, 'name', 'name+company')
  sameCo(b.kanaCo, 'kana', 'kana+company')
  sameCo(b.latinCo, 'latin', 'latin+company')
  if (k.name && (!levels || levels.includes('possible'))) {
    const l = b.name.get(k.name)
    if (l && l.length <= COMMON_NAME_MAX) hit(l, 'name', o => !sameCompany(k, kOf(o)))
  }
  const out = []
  for (const [id, f] of found) {
    if (excluded(card, f.card)) continue
    const reasons = REASON_ORDER.filter(r => f.reasons.has(r))
    let level = LEVELS.find(l => reasons.some(r => REASON_LEVEL[r] === l))
    // a shared mailbox of two different people: same email, both names known and different, nothing else certain
    if (level === 'certain' && !reasons.includes('mobile')) {
      const ko = kOf(f.card)
      if (k.name && ko.name && k.name !== ko.name) level = 'likely'
    }
    if (levels && !levels.includes(level)) continue
    out.push({ id, level, reasons, _n: newest(f.card) })
  }
  out.sort((a, b2) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b2.level) || (a._n < b2._n ? 1 : a._n > b2._n ? -1 : 0))
  return out.map(({ _n, ...r }) => r)
}

// [{ id, level, reasons }] sorted by level, then newest (metAt, createdAt). `card` may be an edited copy.
export function findDuplicates(card, allCards) {
  if (!card) return []
  return query(card, buildIndex(arr(allCards)), null)
}

// Map cardId -> findDuplicates(card) for every card that has candidates (one hash pass). opts.levels: keep only
// those levels (the list chip uses ['certain', 'likely']).
export function duplicateIndex(allCards, { levels = null } = {}) {
  const cards = arr(allCards)
  const ix = buildIndex(cards)
  const out = new Map()
  for (const c of cards) {
    if (!c || !c.id) continue
    const r = query(c, ix, levels)
    if (r.length) out.set(c.id, r)
  }
  return out
}

// list chip "Possible duplicates": at least one certain / likely candidate
export const hasStrongDuplicate = matches => arr(matches).some(m => m.level === 'certain' || m.level === 'likely')

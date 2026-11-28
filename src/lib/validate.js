// src/lib/validate.js — local field checks L1–L8 (spec 2026-11-27 §2). Pure, no I/O, no locale.
//
// validateLocal(card) -> results[], one entry per check that APPLIES (empty fields are skipped), `ok` entries included:
//   { code: 'L1'..'L8', field, index?, level: 'ok'|'warn'|'error', key, params, suggestion }
// - key: i18n key (validate.<code>.<name>), params: its interpolation values (plain strings / numbers).
// - index: position in the array for `emails` / `phones` entries (L3 is about the whole list and has none).
// - suggestion: a concrete corrected value or null. Applying it = `card[field] = suggestion` when `index` is absent,
//   else `card[field][index] = suggestion` (a phone suggestion is a whole `{ type, value }` object).
// Results are only hints: nothing here changes the card.
import { matchTitle } from './rank.js'
import { TITLES } from '../data/titles.js'
import { areaForPhone, areaForAddress, areaForCode, NESTED_JP } from '../data/areaCodes.js'

const str = v => (typeof v === 'string' ? v : '')
const nfkc = v => str(v).normalize('NFKC')
const res = (code, field, level, key, params = {}, suggestion = null, index) =>
  (index === undefined ? { code, field, level, key, params, suggestion } : { code, field, index, level, key, params, suggestion })

// ---------------------------------------------------------------- emails / domains
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?'
const EMAIL_RE = new RegExp(`^[A-Za-z0-9_%+'-]+(?:\\.[A-Za-z0-9_%+'-]+)*@${LABEL}(?:\\.${LABEL})*\\.[A-Za-z]{2,}$`)
export const isEmail = s => EMAIL_RE.test(s)
// ASCII local part + Unicode (IDN) domain with at least one non-ASCII letter; no full-width forms / spaces
const ULABEL = '[\\p{L}\\p{N}](?:[\\p{L}\\p{N}-]*[\\p{L}\\p{N}])?'
const IDN_RE = new RegExp(`^[A-Za-z0-9_%+'-]+(?:\\.[A-Za-z0-9_%+'-]+)*@(?=[^@]*[^\\x00-\\x7F])(?![^@]*[\\uFF01-\\uFF5E\\u3000])${ULABEL}(?:\\.${ULABEL})*\\.[\\p{L}]{2,}$`, 'u')
const domainOf = e => e.slice(e.lastIndexOf('@') + 1).toLowerCase().replace(/^www\./, '')
// same domain, or one is a subdomain of the other
const related = (a, b) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)
const FREE_MAIL = new Set(['gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.jp', 'ymail.com', 'outlook.com', 'outlook.jp', 'hotmail.com',
  'hotmail.co.jp', 'live.com', 'live.jp', 'msn.com', 'icloud.com', 'me.com', 'aol.com', 'docomo.ne.jp', 'ezweb.ne.jp', 'au.com',
  'softbank.ne.jp', 'i.softbank.jp', 'nifty.com', 'biglobe.ne.jp', 'ocn.ne.jp'])

// 'https://www.abc.co.jp/x' -> 'abc.co.jp'; null when it does not look like a host name
export function websiteDomain(url) {
  let s = nfkc(url).trim().toLowerCase()
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/^www\d*\./, '')
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) ? s : null
}

// characters OCR typically gets wrong in an address: full-width forms (NFKC), spaces, ',' / '。' for '.', trailing dots
const charFix = e => nfkc(e).replace(/^mailto:/i, '').replace(/\s+/g, '').replace(/[,、。]/g, '.').replace(/\.+$/, '')
// TLD / 2nd-level label misread: 'corn' -> 'com', 'c0' -> 'co'
const KNOWN_LABELS = new Set(['com', 'net', 'org', 'info', 'biz', 'io', 'jp', 'vn', 'co', 'ne', 'or', 'ac', 'go', 'gr', 'lg', 'ed', 'ad', 'edu', 'gov', 'int', 'asia'])
const unconfuse = l => l.replace(/rn/g, 'm').replace(/0/g, 'o').replace(/1/g, 'l')
function tldFix(e) {
  const at = e.lastIndexOf('@')
  const labels = e.slice(at + 1).split('.')
  const fix = i => {
    const l = labels[i]?.toLowerCase()
    if (l && !KNOWN_LABELS.has(l) && KNOWN_LABELS.has(unconfuse(l))) labels[i] = unconfuse(l)
  }
  fix(labels.length - 1)
  if (labels.length > 2 && ['jp', 'vn'].includes(labels.at(-1).toLowerCase())) fix(labels.length - 2)
  return `${e.slice(0, at + 1)}${labels.join('.')}`
}
// email domain one OCR confusion away from the website domain -> the corrected address
const SWAPS = [['rn', 'm'], ['m', 'rn'], ['0', 'o'], ['o', '0'], ['1', 'l'], ['l', '1'], ['vv', 'w'], ['cl', 'd']]
function websiteFix(e, site) {
  if (!site) return e
  const at = e.lastIndexOf('@')
  const d = e.slice(at + 1).toLowerCase()
  if (related(d, site)) return e
  for (const [from, to] of SWAPS) {
    const cands = [d.split(from).join(to)]
    for (let i = d.indexOf(from); i >= 0; i = d.indexOf(from, i + 1)) cands.push(d.slice(0, i) + to + d.slice(i + from.length))
    const hit = cands.find(c => c !== d && related(c, site))
    if (hit) return `${e.slice(0, at + 1)}${hit}`
  }
  return e
}
const SUSPECT_DIGIT = /[a-z][01][a-z]/i

function checkEmails(card, site) {
  const out = []
  const valid = []   // [index, domain]
  ;(Array.isArray(card.emails) ? card.emails : []).forEach((raw, i) => {
    const value = str(raw).trim()
    if (!value) return
    const fixed = websiteFix(tldFix(charFix(value)), site)
    const norm = charFix(value)
    if (!isEmail(value) && !isEmail(fixed) && (IDN_RE.test(value) || IDN_RE.test(norm))) {
      // internationalised domain (例え.jp): legal but unusual on a business card -> a warning at most
      // (written with full-width dots / spaces -> the normalised address is suggested)
      const sug = IDN_RE.test(value) ? null : norm
      valid.push([i, domainOf(sug || value)])
      out.push(res('L1', 'emails', 'warn', 'validate.L1.idn', { value }, sug, i))
      return
    }
    if (!isEmail(value)) {
      out.push(isEmail(fixed)
        ? res('L1', 'emails', 'error', 'validate.L1.fixable', { value, suggestion: fixed }, fixed, i)
        : res('L1', 'emails', 'error', 'validate.L1.invalid', { value }, null, i))
      return
    }
    valid.push([i, domainOf(value)])
    if (fixed !== value) out.push(res('L1', 'emails', 'warn', 'validate.L1.suspectFix', { value, suggestion: fixed }, fixed, i))
    else if (SUSPECT_DIGIT.test(value.slice(value.lastIndexOf('@') + 1).split('.').slice(0, -1).join('.'))) out.push(res('L1', 'emails', 'warn', 'validate.L1.suspect', { value }, null, i))
    else out.push(res('L1', 'emails', 'ok', 'validate.L1.ok', { value }, null, i))
  })
  // L2 email domain vs website domain
  if (site) {
    for (const [i, d] of valid) {
      if (related(d, site)) out.push(res('L2', 'emails', 'ok', 'validate.L2.ok', { domain: d, website: site }, null, i))
      else if (FREE_MAIL.has(d)) out.push(res('L2', 'emails', 'warn', 'validate.L2.freeMail', { domain: d, website: site }, null, i))
      else out.push(res('L2', 'emails', 'warn', 'validate.L2.mismatch', { domain: d, website: site }, null, i))
    }
  }
  // L3 every email on one domain (sub / parent domains count as the same)
  if (valid.length > 1) {
    const domains = [...new Set(valid.map(v => v[1]))]
    const same = domains.every(d => related(d, domains[0]))
    out.push(same
      ? res('L3', 'emails', 'ok', 'validate.L3.ok', { domains: domains.join(', ') })
      : res('L3', 'emails', 'warn', 'validate.L3.mixed', { domains: domains.join(', ') }))
  }
  return out
}

// ---------------------------------------------------------------- phones
// Labels printed before a number ("TEL:", "FAX", "携帯", "ĐT", "Hotline"…) and the phone type they imply.
const LABEL_SRC = '(?:携帯電話|携帯|電話|直通|Telephone|TEL|Phone|FAX|Fax|Mobile|Mob|Hotline|ĐTDĐ|DĐ|ĐT|Điện thoại)'
// a combined label ("TEL/FAX", "電話・FAX", "Tel & Fax", "ĐT/Fax") = one shared office line
const PHONE_LABEL = new RegExp(`^${LABEL_SRC}(?:\\s*[/・&]\\s*${LABEL_SRC})?\\.?\\s*[:.]?\\s*`, 'i')
const labelType = l => (/[/・&]/.test(l) ? 'office' : /fax/i.test(l) ? 'fax' : /携帯|mob|DĐ/i.test(l) ? 'mobile' : l ? 'office' : null)
// annotations after a number: (代) (代表) (直通) (内線 123) (ext. 12), or a bare 内線 / ext / x / # extension
const NOTE = /\s*\(\s*(?:代表?|直通|内線[^)]*|ext\.?[^)]*)\s*\)\s*$/i
const EXT = /\s*(?:内線|ext\.?|x|#)\s*\d+\s*$/i
const ALLOWED = /[^0-9+\-\s().\/]/

// -> { bad, fixed, intl: 'JP'|'VN'|'other'|null, national: digits ('0…', or '1900…') | null, group, clean, label }
// group = the first digit group with its trunk 0 when the number is written with separators ('092-…' -> '092').
export function parsePhone(value) {
  let s = nfkc(value).trim()
  const lm = s.match(PHONE_LABEL)
  const label = lm ? labelType(lm[0]) : null
  if (lm) s = s.slice(lm[0].length)
  s = s.replace(NOTE, '').replace(EXT, '').trim()
  const base = { bad: false, fixed: null, intl: null, national: null, group: null, clean: s, label }
  if (!s) return base
  if (ALLOWED.test(s)) {
    const f = s.replace(/[Oo]/g, '0').replace(/[lI|]/g, '1')
    return { ...base, bad: true, fixed: ALLOWED.test(f) ? null : f }
  }
  const s0 = s.replace(/\(0\)/g, '')
  const t = s0.replace(/[\s\-().\/]/g, '')
  if (t.lastIndexOf('+') > 0) return { ...base, bad: true }
  const d = t.startsWith('+') ? t.slice(1) : t.startsWith('00') ? t.slice(2) : null
  if (d === null) {
    const g = s0.match(/^\(?(\d+)(?=[\s\-.()\/])/)
    return { ...base, national: t, group: g ? g[1] : null }
  }
  const cc = d.startsWith('81') ? 'JP' : d.startsWith('84') ? 'VN' : null
  if (!cc) return { ...base, intl: 'other' }
  const rest = d.slice(2)
  const g = s0.match(/^\(?(?:\+|00)\s*(?:81|84)\)?[\s\-.()]*(\d+)(?=[\s\-.()\/])/)
  const z = x => (x.startsWith('0') ? x : `0${x}`)
  return { ...base, intl: cc, national: z(rest), group: g ? z(g[1]) : null }
}

const JP_SCRIPT = /[぀-ヿ一-鿿]/
const VN_SCRIPT = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i
const JP_WORDS = /\b(Japan|Tokyo|Osaka|Nagoya|Yokohama|Kyoto|Kobe|Sapporo|Fukuoka)\b/i
const VN_WORDS = /\b(Viet ?nam|Ha ?Noi|Ho Chi Minh|HCMC|Da ?Nang|Hai ?Phong|Can Tho)\b/i
const scriptCountry = s => {
  const v = nfkc(s)
  if (!v) return null
  const jp = JP_SCRIPT.test(v) || JP_WORDS.test(v), vn = VN_SCRIPT.test(v) || VN_WORDS.test(v)
  return jp && !vn ? 'JP' : vn && !jp ? 'VN' : null
}
const tldCountry = d => (d?.endsWith('.jp') ? 'JP' : d?.endsWith('.vn') ? 'VN' : null)
// country implied by the card: address script > other phones' +81/+84 > company script > website / email TLD.
// (A person's name says nothing: Vietnamese staff of a Japanese office and vice versa are common.)
function cardCountry(card, parsed) {
  const a = scriptCountry(card.address)
  if (a) return a
  const intl = new Set(parsed.map(p => p.intl).filter(c => c === 'JP' || c === 'VN'))
  if (intl.size === 1) return [...intl][0]
  const co = scriptCountry(card.companyRaw)
  if (co) return co
  const tlds = new Set([websiteDomain(card.website), ...(Array.isArray(card.emails) ? card.emails : []).map(e => (isEmail(str(e).trim()) ? domainOf(str(e).trim()) : null))]
    .map(tldCountry).filter(Boolean))
  return tlds.size === 1 ? [...tlds][0] : null
}
const VN_SERVICE = /^1[89]00\d{4}(\d{2})?$/
// country from the number alone when it is unambiguous
function shapeCountry(n) {
  if (VN_SERVICE.test(n)) return 'VN'                              // 1800 / 1900 service numbers
  if (n.length === 11 && /^0([789]0|50|20)/.test(n)) return 'JP'   // JP 0X0 / 050 / 020 / 0800 are 11 digits
  if (n.length === 11 && /^02/.test(n)) return 'VN'                // VN landlines 02xx are 11 digits
  if (/^0[146]/.test(n)) return 'JP'
  return null
}
// judge a national number under one country:
// { st: 'ok'|'prefix'|'digits'|'old', mobile, service?, len? }
function judge(n, country, type, group) {
  if (country === 'JP') {
    if (!/^0[1-9]/.test(n)) return { st: 'prefix' }
    const mobile = /^0[789]0/.test(n) && !n.startsWith('0800')     // 0800 = toll-free
    const len = /^0([789]0|50|20)/.test(n) ? 11 : 10
    return n.length === len ? { st: 'ok', mobile } : { st: 'digits', mobile, len }
  }
  if (VN_SERVICE.test(n)) return { st: 'ok', mobile: false, service: true }
  // pre-2017 landlines: Hà Nội 04 / HCMC 08 + 8 digits. 08x is a mobile prefix today, so 08 counts as the old
  // HCMC code only when it is written as its own group ("(08) 3823 4567", "+84 8 3823 4567") on an office/fax line
  if (/^04\d{8}$/.test(n) || (/^08\d{8}$/.test(n) && group === '08' && type !== 'mobile')) return { st: 'old', mobile: false }
  if (!/^0[235789]/.test(n)) return { st: 'prefix' }
  const mobile = !n.startsWith('02')
  const len = mobile ? 10 : 11
  return n.length === len ? { st: 'ok', mobile } : { st: 'digits', mobile, len }
}
// 04 / 08 -> 024 / 028, keeping the way the number is written
const oldFix = (value, intl) => (intl ? value.replace(/(84\D*?)([48])/, (_, a, d) => `${a}2${d}`) : value.replace(/^(\D*)0([48])/, (_, a, d) => `${a}02${d}`))
// "TEL 03-… / FAX 03-…" in one value -> the separate phones, or null
const SPLIT = new RegExp(`\\s*[/|、]\\s*|\\s+(?=${LABEL_SRC}\\.?\\s*[:.]?\\s*[+0-9(])`, 'i')
// the previous number with its last digits replaced by a short tail ("03-1234-5678 / 5679" -> "03-1234-5679")
function withTail(prev, tail) {
  if ((prev.match(/\d/g) || []).length <= tail.length) return null
  const out = [...prev]
  for (let i = out.length - 1, k = tail.length - 1; k >= 0; i--) if (/\d/.test(out[i])) out[i] = tail[k--]
  return out.join('')
}
// ctx = the card's country (cardCountry), used before the JP fallback
function splitCombined(p, value, ctx) {
  const parts = [], copy = []   // copy[k] = index of the part a short tail was expanded from
  for (const x of nfkc(value).split(SPLIT).map(y => y.trim()).filter(Boolean)) {
    if (parts.length && /^\d{1,7}$/.test(x)) {
      const e = withTail(parts.at(-1), x)
      if (!e) return null
      copy.push(copy.at(-1) ?? parts.length - 1); parts.push(e)
    } else { copy.push(null); parts.push(x) }
  }
  if (parts.length < 2) return null
  const ps = parts.map(parsePhone)
  if (!ps.every(x => !x.bad && x.intl !== 'other' && x.national && x.national.length >= 8)) return null
  const out = []
  ps.forEach((x, k) => out.push({
    type: copy[k] != null ? out[copy[k]].type
      : x.label || (judge(x.national, x.intl || ctx || shapeCountry(x.national) || 'JP', null, x.group).mobile ? 'mobile' : k === 0 ? (p.type || 'office') : 'office'),
    value: x.clean
  }))
  return out
}

// Company-level phone numbers that may be sent to the AI validation (privacy filter, spec section 2):
// each value is parsed / split like L4; a part is kept only when it is explicitly office/fax (or untyped) and its
// number is not mobile-shaped in the card country (unknown country: not mobile in JP nor VN). Returns the cleaned
// numbers (labels / annotations removed). Unparseable or foreign (+other) numbers are dropped.
function mobileShaped(ph, ctx) {
  const n = ph.national
  // a 2-digit first group ("03-…", "06-…") is a JP area code; VN mobiles are never written that way
  const country = ph.intl || ctx || shapeCountry(n) || (/^0\d$/.test(ph.group || '') ? 'JP' : null)
  if (country) {
    const r = judge(n, country, null, ph.group)
    // on a JP card a VN mobile written without JP-style hyphens / parentheses ("0912 345 678") counts as mobile
    if (r.st === 'ok' || r.st === 'old') return r.mobile || (country === 'JP' && !/[-(]/.test(ph.clean) && judge(n, 'VN', null, ph.group).mobile)
  }
  return judge(n, 'JP', null, ph.group).mobile || judge(n, 'VN', null, ph.group).mobile
}
export function companyPhones(card) {
  const phones = Array.isArray(card?.phones) ? card.phones : []
  const ctx = cardCountry(card, phones.map(p => parsePhone(p?.value)))
  const out = []
  for (const p of phones) {
    const value = str(p?.value).trim()
    const type = str(p?.type).trim().toLowerCase()
    if (!value || (type && type !== 'office' && type !== 'fax')) continue
    const parts = splitCombined(p, value, ctx) || [{ type: type || null, value }]
    for (const part of parts) {
      const ph = parsePhone(part.value)
      const t = ph.label || str(part.type).toLowerCase()
      if (t === 'mobile' || ph.bad || !ph.national || ph.intl === 'other' || !/^\d{8,}$/.test(ph.national)) continue
      if (mobileShaped(ph, ctx)) continue
      out.push(ph.clean)
    }
  }
  return [...new Set(out)]
}

function checkPhones(card) {
  const out = []
  const phones = Array.isArray(card.phones) ? card.phones : []
  const parsed = phones.map(p => parsePhone(p?.value))
  const ctx = cardCountry(card, parsed)
  phones.forEach((p, i) => {
    const value = str(p?.value).trim()
    const ph = parsed[i]
    if (!value) return
    const parts = splitCombined(p, value, ctx)
    if (parts) { out.push(res('L4', 'phones', 'warn', 'validate.L4.combined', { value, count: parts.length }, parts, i)); return }
    if (ph.bad) {
      out.push(ph.fixed
        ? res('L4', 'phones', 'error', 'validate.L4.charsFix', { value, suggestion: ph.fixed }, { ...p, value: ph.fixed }, i)
        : res('L4', 'phones', 'error', 'validate.L4.chars', { value }, null, i))
      return
    }
    if (ph.intl === 'other' || !ph.national) return
    const n = ph.national
    let country = ph.intl || ctx || shapeCountry(n)
    if (!country) return
    let r = judge(n, country, p.type, ph.group)
    // a number that fails here but is valid in the country its shape implies is that country's number
    if ((r.st === 'prefix' || r.st === 'digits') && !ph.intl) {
      const alt = shapeCountry(n)
      const r2 = alt && alt !== country ? judge(n, alt, p.type, ph.group) : null
      if (r2?.st === 'ok') { country = alt; r = r2 }
    }
    if (r.st === 'prefix') { out.push(res('L4', 'phones', 'error', 'validate.L4.prefix', { value, country }, null, i)); return }
    if (r.st === 'digits') { out.push(res('L4', 'phones', 'error', 'validate.L4.digits', { value, country, count: n.length, expected: r.len }, null, i)); return }
    if (r.st === 'old') {
      const fixed = oldFix(value, ph.intl)
      out.push(res('L4', 'phones', 'warn', 'validate.L4.oldArea', { value, suggestion: fixed }, { ...p, value: fixed }, i))
      return
    }
    if (r.mobile && p.type !== 'mobile') out.push(res('L4', 'phones', 'warn', 'validate.L4.typeMobile', { value, country }, { ...p, type: 'mobile' }, i))
    else if (!r.mobile && p.type === 'mobile') out.push(res('L4', 'phones', 'warn', 'validate.L4.typeNotMobile', { value, country }, { ...p, type: 'office' }, i))
    else out.push(res('L4', 'phones', 'ok', 'validate.L4.ok', { value, country }, null, i))
    // L5 fixed-line area code vs the address city (only when both are recognised)
    if (r.mobile || r.service) return
    let pa
    if (country === 'JP') {
      if (ph.group) pa = areaForCode(ph.group, 'JP')                      // written code = exact code
      else {
        pa = areaForPhone(n, 'JP')
        if (pa && pa.codes.some(c => n.startsWith(c) && NESTED_JP.has(c))) pa = null
      }
    } else pa = areaForPhone(n, country)
    const aa = pa && areaForAddress(card.address, country)
    if (!pa || !aa) return
    out.push(pa.id === aa.id
      ? res('L5', 'phones', 'ok', 'validate.L5.ok', { value, phoneArea: pa.label, addressArea: aa.label }, null, i)
      : res('L5', 'phones', 'warn', 'validate.L5.mismatch', { value, phoneArea: pa.label, addressArea: aa.label }, null, i))
  })
  return out
}

// ---------------------------------------------------------------- address (postal code)
const D = '[0-9０-９]'
const HY = '[-‐‑–—―−－ー]'
const JP_POSTAL = new RegExp(`〒\\s*(${D}+)(?:\\s*${HY}\\s*(${D}+))?`)
const JP_POSTAL_BARE = new RegExp(`^(\\s*)(${D}{3})${HY}(${D}{4})(?!${D}|${HY})`)
const VN_POSTAL_KEY = /(mã bưu chính|mã bưu điện|postal code|post code|postcode|zip(?: code)?)\s*[:：]?\s*([0-9０-９]+)/i
// a trailing 5–6 digit group, but not a house / lane / room number ("số 34567", "No. 34567", "ngõ 12345")
const VN_POSTAL_TAIL = /(?<!(?:^|[\s,])(?:số|so|no|nhà|ngõ|ngách|hẻm|kiệt|lô|phòng|tầng|#)\.?\s*)(?:^|[\s,])([0-9]{5,6})(?=\s*(?:$|,|\.|\(?(?:Việt Nam|Viet ?nam|VN)\b))/i

function checkAddress(card) {
  const a = str(card.address)
  if (!a.trim()) return []
  let m = a.match(JP_POSTAL)
  if (m) {
    const g1 = nfkc(m[1]), g2 = m[2] === undefined ? '' : nfkc(m[2])
    const digits = g2 ? (g1.length === 3 && g2.length === 4 ? g1 + g2 : null) : (g1.length === 7 ? g1 : null)
    if (!digits) return [res('L6', 'address', 'error', 'validate.L6.invalid', { postal: m[0].trim() })]
    const norm = `〒${digits.slice(0, 3)}-${digits.slice(3)}`
    if (m[0] === norm) return [res('L6', 'address', 'ok', 'validate.L6.ok', { postal: norm })]
    const fixed = a.slice(0, m.index) + norm + a.slice(m.index + m[0].length)
    return [res('L6', 'address', 'warn', 'validate.L6.format', { postal: m[0].trim(), normalized: norm }, fixed)]
  }
  m = a.match(JP_POSTAL_BARE)
  if (m && (JP_SCRIPT.test(a) || JP_WORDS.test(a))) {
    const norm = `〒${nfkc(m[2])}-${nfkc(m[3])}`
    return [res('L6', 'address', 'warn', 'validate.L6.format', { postal: `${m[2]}-${m[3]}`, normalized: norm }, m[1] + norm + a.slice(m[0].length))]
  }
  m = a.match(VN_POSTAL_KEY)
  const vn = scriptCountry(a) === 'VN'
  if (m || vn) {
    const code = m ? nfkc(m[2]) : (nfkc(a).match(VN_POSTAL_TAIL) || [])[1]
    if (!code) return []
    return [/^\d{5,6}$/.test(code)
      ? res('L6', 'address', 'ok', 'validate.L6.ok', { postal: code })
      : res('L6', 'address', 'error', 'validate.L6.invalid', { postal: code })]
  }
  return []
}

// ---------------------------------------------------------------- title / rank / deptPath
const tnorm = s => nfkc(s).trim().toLowerCase().replace(/\s+/g, ' ')
const TITLE_NAMES = new Set(TITLES.flatMap(e => [e.ja, e.en, e.vi].flatMap(x => x.split(' / '))).flatMap(x => [tnorm(x), tnorm(x).replace(/\s/g, '')]))
const isDictTitle = s => { const n = tnorm(s); return !!n && (TITLE_NAMES.has(n) || TITLE_NAMES.has(n.replace(/\s/g, ''))) }
const SEP = /^[\s・/／|,、:：\-]+|[\s・/／|,、:：\-]+$/g
const LATIN = /[A-Za-z]/

function checkTitle(card) {
  const out = []
  const title = str(card.title).trim()
  if (!title) return out
  const m = matchTitle(title)
  const rank = card.rank
  if (m.entry && Number.isInteger(rank)) {
    out.push(rank === m.entry.rank
      ? res('L7', 'rank', 'ok', 'validate.L7.ok', { title, rank })
      : res('L7', 'rank', 'warn', 'validate.L7.rank', { title, rank, expected: m.entry.rank }, m.entry.rank))
  }
  const segs = (Array.isArray(card.deptPath) ? card.deptPath : []).map(s => str(s).trim()).filter(s => s.length >= 2)
  if (!segs.length) return out
  const t = nfkc(title)
  // a one-word dept inside a Latin title is how such titles are written ("Sales Manager" in "Sales"): not a repeat
  const repeats = s => t.includes(s) && !(LATIN.test(t) && !/\s/.test(s.trim()))
  const seg = isDictTitle(t) ? null : segs.map(nfkc).filter(repeats).sort((a, b) => b.length - a.length)[0]
  if (!seg) { out.push(res('L7', 'title', 'ok', 'validate.L7.deptOk', { title })); return out }
  const idx = t.indexOf(seg)
  const before = t.slice(0, idx).replace(SEP, ''), rest = t.slice(idx + seg.length)
  // longest dictionary title that ends the string and starts inside the dept name ("営業部長" -> "部長", "営業本部長" -> "本部長")
  let core = null
  for (let k = 0; k <= seg.length && !core; k++) {
    if (k > 0 && k < seg.length && LATIN.test(seg[k - 1]) && LATIN.test(seg[k])) continue
    const c = (seg.slice(k) + rest).replace(SEP, '')
    if (c && isDictTitle(c)) core = c
  }
  if (!core) { const r = rest.replace(SEP, ''); core = r && !r.startsWith('長') ? r : null }
  // Latin title with nothing usable after the dept ("Head of Sales Department"): no suggestion
  const suggestion = core ? [before, core].filter(Boolean).join(' ') : LATIN.test(t) ? null : before || null
  out.push(res('L7', 'title', 'warn', 'validate.L7.deptInTitle', { title, dept: seg }, suggestion))
  return out
}

// ---------------------------------------------------------------- names
export const toHiragana = s => str(s).replace(/[ァ-ヶヽヾ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
// hiragana + ゝゞ, ー, spaces, and the separators used in readings of foreign names (・ ･ ＝ =)
const KANA_OK = /^[ぁ-ゖゝゞー\s　・･＝=]+$/
const KATAKANA_ONLY = /^[ァ-ヺヽヾー\s　・･＝=ｦ-ﾟ]+$/
const LATIN_OK = /^[\p{Script=Latin}\p{M}\s.,'’-]+$/u
const FULLWIDTH = /[！-～　]/
const NAME_BAD = /[\p{N}!"#$%&*+/:;<=>?@[\\\]^_`{|}~]/u

function checkNames(card) {
  const out = []
  const kana = str(card.nameKana).trim()
  const name0 = str(card.name).trim()
  // a katakana / Latin name (foreigner) is normally read in katakana: then a katakana reading is fine
  const foreignName = !!name0 && (KATAKANA_ONLY.test(name0) || (LATIN_OK.test(name0) && !FULLWIDTH.test(name0)))
  if (kana) {
    if (KANA_OK.test(kana) || (foreignName && KATAKANA_ONLY.test(kana))) out.push(res('L8', 'nameKana', 'ok', 'validate.L8.kanaOk', { value: kana }))
    else {
      const h = toHiragana(nfkc(kana))
      out.push(KANA_OK.test(h)
        ? res('L8', 'nameKana', 'warn', 'validate.L8.kanaKatakana', { value: kana, suggestion: h }, h)
        : res('L8', 'nameKana', 'error', 'validate.L8.kanaInvalid', { value: kana }))
    }
  }
  const latin = str(card.nameLatin).trim()
  if (latin) {
    if (LATIN_OK.test(latin) && !FULLWIDTH.test(latin)) out.push(res('L8', 'nameLatin', 'ok', 'validate.L8.latinOk', { value: latin }))
    else {
      const f = nfkc(latin).trim()
      const fix = LATIN_OK.test(f) && !FULLWIDTH.test(f) ? f : null
      out.push(res('L8', 'nameLatin', 'warn', 'validate.L8.latinInvalid', { value: latin }, fix))
    }
  }
  const name = str(card.name).trim()
  if (name) {
    out.push(NAME_BAD.test(nfkc(name).replace(/〇/g, ''))
      ? res('L8', 'name', 'warn', 'validate.L8.nameChars', { value: name })
      : res('L8', 'name', 'ok', 'validate.L8.nameOk', { value: name }))
  }
  return out
}

// ---------------------------------------------------------------- entry point
// `_opts` is accepted for API symmetry (messages are i18n keys, so no locale is needed here).
export function validateLocal(card, _opts) {
  if (!card || typeof card !== 'object') return []
  const site = websiteDomain(card.website)
  return [...checkEmails(card, site), ...checkPhones(card), ...checkAddress(card), ...checkTitle(card), ...checkNames(card)]
}

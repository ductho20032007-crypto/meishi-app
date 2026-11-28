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
import { areaForPhone, areaForAddress } from '../data/areaCodes.js'

const str = v => (typeof v === 'string' ? v : '')
const nfkc = v => str(v).normalize('NFKC')
const res = (code, field, level, key, params = {}, suggestion = null, index) =>
  (index === undefined ? { code, field, level, key, params, suggestion } : { code, field, index, level, key, params, suggestion })

// ---------------------------------------------------------------- emails / domains
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?'
const EMAIL_RE = new RegExp(`^[A-Za-z0-9_%+'-]+(?:\\.[A-Za-z0-9_%+'-]+)*@${LABEL}(?:\\.${LABEL})*\\.[A-Za-z]{2,}$`)
export const isEmail = s => EMAIL_RE.test(s)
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
// -> { bad, fixed, intl: 'JP'|'VN'|'other'|null, national: '0…' digits | null }
export function parsePhone(value) {
  const s = nfkc(value).trim().replace(/\s*(?:内線|ext\.?|x|#)\s*\d+\s*$/i, '')
  if (!s) return { bad: false, fixed: null, intl: null, national: null }
  if (/[^0-9+\-\s().\/]/.test(s)) {
    const f = s.replace(/[Oo]/g, '0').replace(/[lI|]/g, '1')
    return { bad: true, fixed: /[^0-9+\-\s().\/]/.test(f) ? null : f, intl: null, national: null }
  }
  const t = s.replace(/\(0\)/g, '').replace(/[\s\-().\/]/g, '')
  if (t.lastIndexOf('+') > 0) return { bad: true, fixed: null, intl: null, national: null }
  const d = t.startsWith('+') ? t.slice(1) : t.startsWith('00') ? t.slice(2) : null
  if (d === null) return { bad: false, fixed: null, intl: null, national: t }
  const cc = d.startsWith('81') ? 'JP' : d.startsWith('84') ? 'VN' : null
  if (!cc) return { bad: false, fixed: null, intl: 'other', national: null }
  const rest = d.slice(2)
  return { bad: false, fixed: null, intl: cc, national: rest.startsWith('0') ? rest : `0${rest}` }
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
// country implied by the card itself (other phones' +81/+84, address, company, name, website / email TLD)
function cardCountry(card, parsed) {
  const intl = new Set(parsed.map(p => p.intl).filter(c => c === 'JP' || c === 'VN'))
  if (intl.size === 1) return [...intl][0]
  for (const s of [card.address, card.companyRaw, card.name, card.nameKana]) { const c = scriptCountry(s); if (c) return c }
  const tlds = new Set([websiteDomain(card.website), ...(Array.isArray(card.emails) ? card.emails : []).map(e => (isEmail(str(e).trim()) ? domainOf(str(e).trim()) : null))]
    .map(tldCountry).filter(Boolean))
  return tlds.size === 1 ? [...tlds][0] : null
}
// country from the number alone when it is unambiguous (JP 0X0 mobiles are 11 digits, VN landlines 02x are 11)
function shapeCountry(n) {
  if (n.length === 11 && /^0[5789]0|^0800/.test(n)) return 'JP'
  if (n.length === 11 && /^02/.test(n)) return 'VN'
  if (/^0[146]/.test(n)) return 'JP'
  return null
}
// expected digit count (national, with the trunk 0) and mobile-ness of a number
function phoneRule(n, country) {
  if (country === 'JP') {
    if (!/^0[1-9]/.test(n)) return null
    const mobile = /^0[789]0/.test(n)
    return { mobile, len: mobile || /^0(50|20|800)/.test(n) ? 11 : 10 }
  }
  if (!/^0[235789]/.test(n)) return null
  return /^02/.test(n) ? { mobile: false, len: 11 } : { mobile: true, len: 10 }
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
    if (ph.bad) {
      out.push(ph.fixed
        ? res('L4', 'phones', 'error', 'validate.L4.charsFix', { value, suggestion: ph.fixed }, { ...p, value: ph.fixed }, i)
        : res('L4', 'phones', 'error', 'validate.L4.chars', { value }, null, i))
      return
    }
    if (ph.intl === 'other' || !ph.national) return
    const country = ph.intl || ctx || shapeCountry(ph.national)
    if (!country) return
    const rule = phoneRule(ph.national, country)
    if (!rule) { out.push(res('L4', 'phones', 'error', 'validate.L4.prefix', { value, country }, null, i)); return }
    if (ph.national.length !== rule.len) {
      out.push(res('L4', 'phones', 'error', 'validate.L4.digits', { value, country, count: ph.national.length, expected: rule.len }, null, i))
      return
    }
    if (rule.mobile && p.type !== 'mobile') out.push(res('L4', 'phones', 'warn', 'validate.L4.typeMobile', { value, country }, { ...p, type: 'mobile' }, i))
    else if (!rule.mobile && p.type === 'mobile') out.push(res('L4', 'phones', 'warn', 'validate.L4.typeNotMobile', { value, country }, { ...p, type: 'office' }, i))
    else out.push(res('L4', 'phones', 'ok', 'validate.L4.ok', { value, country }, null, i))
    // L5 fixed-line area code vs the address city (only when both are recognised)
    if (rule.mobile) return
    const pa = areaForPhone(ph.national, country)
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
const VN_POSTAL_TAIL = /(?:^|[\s,])([0-9]{5,6})(?=\s*(?:$|,|\.|\(?(?:Việt Nam|Viet ?nam|VN)\b))/i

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
  const seg = isDictTitle(t) ? null : segs.map(nfkc).filter(s => t.includes(s)).sort((a, b) => b.length - a.length)[0]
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
  const suggestion = core ? [before, core].filter(Boolean).join(' ') : null
  out.push(res('L7', 'title', 'warn', 'validate.L7.deptInTitle', { title, dept: seg }, suggestion))
  return out
}

// ---------------------------------------------------------------- names
export const toHiragana = s => str(s).replace(/[ァ-ヶヽヾ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
const KANA_OK = /^[ぁ-ゖゝゞー\s　]+$/
const LATIN_OK = /^[\p{Script=Latin}\p{M}\s.'’-]+$/u
const FULLWIDTH = /[！-～　]/
const NAME_BAD = /[\p{N}!"#$%&*+/:;<=>?@[\\\]^_`{|}~]/u

function checkNames(card) {
  const out = []
  const kana = str(card.nameKana).trim()
  if (kana) {
    if (KANA_OK.test(kana)) out.push(res('L8', 'nameKana', 'ok', 'validate.L8.kanaOk', { value: kana }))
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

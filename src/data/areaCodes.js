// src/data/areaCodes.js — small fixed-line area-code table for check L5 (phone area code ↔ address city).
// Deliberately short: only big cities whose area code is unambiguous. A phone whose code is not listed, or an
// address whose city is not recognised, is simply not checked (L5 warns only when BOTH sides are recognised).
//
// `codes` are national prefixes including the trunk 0 ('03', '052', '0236'); phones are matched by LONGEST prefix.
// `names` are tested against the NFKC-normalised address, in table order (more specific entries first).
// `label` is the city's own-language name, used as an i18n param (readable in every UI locale).
//
// VN: since the 07/2025 province merger several provinces were absorbed by big cities while keeping their old area
// codes, so a merged city lists every code in use and the absorbed provinces' names map to it (no false warnings for
// "TP. Hồ Chí Minh" + 0274 = former Bình Dương).

// Tokyo 23 wards (03). 中央 / 北 / 港 exist in other cities too, so they only count right after "東京都".
const WARDS = '千代田|中央|港|新宿|文京|台東|墨田|江東|品川|目黒|大田|世田谷|渋谷|中野|杉並|豊島|北|荒川|板橋|練馬|足立|葛飾|江戸川'
const WARDS_UNIQUE = WARDS.split('|').filter(w => !['中央', '北', '港'].includes(w)).join('|')

export const AREAS = [
  // ---- Japan ----
  { id: 'kawasaki', country: 'JP', codes: ['044'], label: '川崎市', names: [/川崎市/, /\bKawasaki\b/i] },
  { id: 'yokohama', country: 'JP', codes: ['045'], label: '横浜市', names: [/横浜市/, /\bYokohama\b/i] },
  { id: 'saitama', country: 'JP', codes: ['048'], label: 'さいたま市', names: [/さいたま市/, /\bSaitama[- ]?shi\b/i, /\bSaitama City\b/i] },
  { id: 'chiba', country: 'JP', codes: ['043'], label: '千葉市', names: [/千葉市/, /\bChiba[- ]?shi\b/i, /\bChiba City\b/i] },
  { id: 'osaka', country: 'JP', codes: ['06'], label: '大阪市', names: [/大阪市/, /\bOsaka[- ]?shi\b/i, /\bOsaka City\b/i] },
  { id: 'nagoya', country: 'JP', codes: ['052'], label: '名古屋市', names: [/名古屋市/, /\bNagoya\b/i] },
  { id: 'sapporo', country: 'JP', codes: ['011'], label: '札幌市', names: [/札幌市/, /\bSapporo\b/i] },
  { id: 'fukuoka', country: 'JP', codes: ['092'], label: '福岡市', names: [/福岡市/, /\bFukuoka[- ]?shi\b/i, /\bFukuoka City\b/i] },
  { id: 'kyoto', country: 'JP', codes: ['075'], label: '京都市', names: [/京都市/, /\bKyoto[- ]?shi\b/i, /\bKyoto City\b/i] },
  { id: 'kobe', country: 'JP', codes: ['078'], label: '神戸市', names: [/神戸市/, /\bKobe\b/i] },
  { id: 'sendai', country: 'JP', codes: ['022'], label: '仙台市', names: [/仙台市/, /\bSendai\b/i] },
  { id: 'hiroshima', country: 'JP', codes: ['082'], label: '広島市', names: [/広島市/, /\bHiroshima[- ]?shi\b/i, /\bHiroshima City\b/i] },
  {
    id: 'tokyo23', country: 'JP', codes: ['03'], label: '東京23区',
    names: [new RegExp(`東京都\\s*(${WARDS})区`), new RegExp(`^(〒?\\s*\\d{3}-?\\d{4}\\s*)?(${WARDS_UNIQUE})区`),
      /\b(Chiyoda|Chuo|Minato|Shinjuku|Bunkyo|Taito|Sumida|Koto|Shinagawa|Meguro|Ota|Setagaya|Shibuya|Nakano|Suginami|Toshima|Kita|Arakawa|Itabashi|Nerima|Adachi|Katsushika|Edogawa)[- ]?ku\b.*\bTokyo\b/i]
  },
  // ---- Vietnam ----
  { id: 'hanoi', country: 'VN', codes: ['024'], label: 'Hà Nội', names: [/Hà Nội/i, /\bHa ?Noi\b/i] },
  {
    id: 'hcm', country: 'VN', codes: ['028', '0274', '0254'], label: 'TP. Hồ Chí Minh',
    names: [/Hồ Chí Minh/i, /\bHo Chi Minh\b/i, /\bTP\.?\s*HCM\b/i, /\bHCMC?\b/, /Sài Gòn/i, /\bSaigon\b/i, /Bình Dương/i, /\bBinh Duong\b/i, /Vũng Tàu/i, /\bVung Tau\b/i]
  },
  { id: 'danang', country: 'VN', codes: ['0236', '0235'], label: 'Đà Nẵng', names: [/Đà Nẵng/i, /\bDa ?Nang\b/i, /Quảng Nam/i, /\bQuang Nam\b/i] },
  { id: 'haiphong', country: 'VN', codes: ['0225', '0220'], label: 'Hải Phòng', names: [/Hải Phòng/i, /\bHai ?Phong\b/i, /Hải Dương/i, /\bHai Duong\b/i] },
  { id: 'cantho', country: 'VN', codes: ['0292', '0299', '0293'], label: 'Cần Thơ', names: [/Cần Thơ/i, /\bCan Tho\b/i, /Sóc Trăng/i, /\bSoc Trang\b/i, /Hậu Giang/i, /\bHau Giang\b/i] }
]

// Area of a national number ('0312345678'), longest listed prefix wins; null when not listed.
export function areaForPhone(national, country) {
  let best = null, len = 0
  for (const a of AREAS) {
    if (country && a.country !== country) continue
    for (const c of a.codes) if (national.startsWith(c) && c.length > len) { best = a; len = c.length }
  }
  return best
}

// Exact area code ('092') -> area; null when not listed.
export const areaForCode = (code, country) => AREAS.find(a => (!country || a.country === country) && a.codes.includes(code)) || null

// JP 3-digit codes in the table that share their prefix with 4-digit codes of OTHER areas (022 vs 0223 Iwanuma,
// 043 vs 0436, 048 vs 0480, 082 vs 0827, 092 vs 0920 Iki). For an unseparated number the code length is unknown,
// so L5 is skipped for these prefixes.
export const NESTED_JP = new Set(['022', '043', '048', '082', '092'])

// Area named in an address; null when none is recognised.
// JP addresses go from large to small (prefecture, city, ward): the EARLIEST match wins (ties: table order).
// VN addresses go from small to large (street, ward, city) and streets are often named after cities
// ("Xa lộ Hà Nội, TP. Thủ Đức, TP. Hồ Chí Minh"): the LAST match wins.
export function areaForAddress(address, country) {
  const s = String(address || '').normalize('NFKC').trim()
  if (!s) return null
  const pick = c => {
    let best = null, pos = null
    for (const a of AREAS) {
      if (a.country !== c) continue
      for (const re of a.names) {
        for (const m of s.matchAll(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`))) {
          const p = c === 'VN' ? m.index + m[0].length : m.index
          if (pos === null || (c === 'VN' ? p > pos : p < pos)) { best = a; pos = p }
        }
      }
    }
    return best
  }
  if (country) return pick(country)
  return pick('JP') || pick('VN')
}

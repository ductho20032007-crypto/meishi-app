// src/lib/quota.js — Gemini daily quota helpers (pure).
// Gemini free-tier daily limits reset at midnight Pacific time (America/Los_Angeles, DST-aware).
const TZ = 'America/Los_Angeles'
let fmt = null
const laFormat = () => (fmt ||= new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
}))
// wall-clock parts of instant ms in Los Angeles
function laParts(ms) {
  const p = Object.fromEntries(laFormat().formatToParts(new Date(ms)).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]))
  return { y: p.year, m: p.month, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second }
}
// UTC offset of Los Angeles at instant ms (ms to add to UTC to get LA wall time; negative)
function laOffset(ms) {
  const p = laParts(ms)
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000
}
// Next 00:00 in Los Angeles strictly after instant ms -> epoch ms.
export function nextPacificMidnight(ms) {
  const p = laParts(ms)
  const wall = Date.UTC(p.y, p.m - 1, p.d + 1, 0, 0, 0)   // tomorrow 00:00 as if it were UTC
  let t = wall - laOffset(wall)
  t = wall - laOffset(t)                                 // re-evaluate the offset at the real instant (DST switch day)
  return t
}

// Does a Google API error body say a per-DAY quota was exceeded? (per-minute limits are not daily)
// Looks at error.status RESOURCE_EXHAUSTED + QuotaFailure violations (quotaId / quotaMetric) and the message.
const PER_DAY = /per[\s_-]?day/i
export function isDailyQuotaBody(body) {
  const e = body?.error
  if (!e || typeof e !== 'object') return false
  if (e.status && String(e.status) !== 'RESOURCE_EXHAUSTED' && e.code !== 429) return false
  const details = Array.isArray(e.details) ? e.details : []
  for (const d of details) {
    for (const v of Array.isArray(d?.violations) ? d.violations : []) {
      if (PER_DAY.test(String(v?.quotaId || '')) || PER_DAY.test(String(v?.quotaMetric || ''))) return true
    }
  }
  return PER_DAY.test(String(e.message || ''))
}

// "HH:MM" of an ISO instant in the device's local time zone, in the UI locale
export function localTime(iso, locale) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  try { return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(d) }
  catch { return d.toTimeString().slice(0, 5) }
}

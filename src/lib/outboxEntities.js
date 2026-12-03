// src/lib/outboxEntities.js — what the user thinks of as "one pending change": a card (with its images) or a company.
const CARD = /^cards\/(.+)\.json$/
const COMPANY = /^companies\/(.+)\.json$/
// images/<cardId>-front.jpg | -back.jpg | -prev-<n>.jpg
const IMAGE = /^images\/(.+)-(?:front|back|prev-\d+)\.jpg$/

// outbox path -> entity key ('card:<id>' | 'company:<id>' | the path itself for anything unknown)
export function entityOf(path) {
  const p = String(path ?? '')
  let m
  if ((m = CARD.exec(p))) return `card:${m[1]}`
  if ((m = IMAGE.exec(p))) return `card:${m[1]}`
  if ((m = COMPANY.exec(p))) return `company:${m[1]}`
  return p
}
// number of distinct cards / companies among outbox rows ({ path }) or paths
export function countEntities(rows) {
  const set = new Set()
  for (const r of Array.isArray(rows) ? rows : []) set.add(entityOf(typeof r === 'string' ? r : r?.path))
  return set.size
}

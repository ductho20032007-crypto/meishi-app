import { describe, it, expect } from 'vitest'
import { nextPacificMidnight, isDailyQuotaBody } from '../../src/lib/quota.js'

const at = s => new Date(nextPacificMidnight(Date.parse(s))).toISOString()
const body = (violations, extra = {}) => ({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota.', details: [
  { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations },
  { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '30s' }
], ...extra } })

describe('nextPacificMidnight', () => {
  it('PST (winter): midnight = 08:00Z', () => {
    expect(at('2026-12-03T10:00:00Z')).toBe('2026-12-04T08:00:00.000Z')   // 02:00 PST Dec 3
    expect(at('2026-12-04T07:59:59Z')).toBe('2026-12-04T08:00:00.000Z')   // 23:59:59 PST
    expect(at('2026-12-04T08:00:00Z')).toBe('2026-12-05T08:00:00.000Z')   // exactly midnight -> the next one
  })
  it('PDT (summer): midnight = 07:00Z', () => {
    expect(at('2026-07-15T20:00:00Z')).toBe('2026-07-16T07:00:00.000Z')
    expect(at('2026-07-16T06:30:00Z')).toBe('2026-07-16T07:00:00.000Z')
  })
  it('DST switch days (2026-03-08 start, 2026-11-01 end)', () => {
    expect(at('2026-03-07T20:00:00Z')).toBe('2026-03-08T08:00:00.000Z')   // Sat noon PST -> Sun 00:00 still PST
    expect(at('2026-03-08T19:00:00Z')).toBe('2026-03-09T07:00:00.000Z')   // Sun noon PDT -> Mon 00:00 PDT
    expect(at('2026-10-31T19:00:00Z')).toBe('2026-11-01T07:00:00.000Z')   // Sat noon PDT -> Sun 00:00 PDT
    expect(at('2026-11-01T20:00:00Z')).toBe('2026-11-02T08:00:00.000Z')   // Sun noon PST -> Mon 00:00 PST
  })
})

describe('isDailyQuotaBody', () => {
  it('per-day QuotaFailure violation (quotaId / quotaMetric)', () => {
    expect(isDailyQuotaBody(body([{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }]))).toBe(true)
    expect(isDailyQuotaBody(body([{ quotaMetric: 'x/requests_per_day', quotaId: 'Other' }]))).toBe(true)
  })
  it('per-minute limits are not daily', () => {
    expect(isDailyQuotaBody(body([{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }]))).toBe(false)
    expect(isDailyQuotaBody(body([{ quotaId: 'GenerateContentInputTokensPerModelPerMinute-FreeTier' }]))).toBe(false)
  })
  it('message fallback, missing / other bodies', () => {
    expect(isDailyQuotaBody({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded: requests per day' } })).toBe(true)
    expect(isDailyQuotaBody({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Resource has been exhausted' } })).toBe(false)
    expect(isDailyQuotaBody(null)).toBe(false)
    expect(isDailyQuotaBody({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'per day' } })).toBe(false)
  })
})

import { localTime } from '../../src/lib/quota.js'
describe('localTime', () => {
  it('formats HH:MM (24h) and tolerates bad input', () => {
    expect(localTime('2026-12-04T08:00:00.000Z', 'en')).toMatch(/^\d{2}:\d{2}$/)
    expect(localTime('nope', 'en')).toBe('')
  })
})

// Daily quota detection on Gemini errors (Task 11).
import { describe, it, expect, vi } from 'vitest'
import { createGemini, classifyError } from '../../src/services/gemini.js'

const sleep = vi.fn().mockResolvedValue()
const q429 = quotaId => new Response(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota.',
  details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId }] }] } }), { status: 429 })
const DAY = 'GenerateRequestsPerDayPerProjectPerModel-FreeTier'
const MIN = 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier'

describe('daily quota', () => {
  it('classifyError flags a per-day 429 as daily', async () => {
    const e = classifyError(429, await q429(DAY).json())
    expect(e).toMatchObject({ kind: 'quota', daily: true })
    expect(classifyError(429, await q429(MIN).json()).daily).toBeUndefined()
  })
  it('every model per-day -> quota error with daily', async () => {
    const fetch = vi.fn(async () => q429(DAY))
    const g = createGemini({ key: 'K', fetch, sleep })
    await expect(g.extract([])).rejects.toMatchObject({ kind: 'quota', daily: true })
    expect(fetch).toHaveBeenCalledTimes(g.models.length)
  })
  it('one model per-minute -> not daily (normal retry)', async () => {
    let n = 0
    const fetch = vi.fn(async () => q429(n++ === 1 ? MIN : DAY))
    const err = await createGemini({ key: 'K', fetch, sleep }).extract([]).catch(e => e)
    expect(err.kind).toBe('quota')
    expect(err.daily).toBeUndefined()
  })
  it('a missing model does not prevent daily', async () => {
    let n = 0
    const fetch = vi.fn(async () => (n++ === 0 ? new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'not found' } }), { status: 404 }) : q429(DAY)))
    await expect(createGemini({ key: 'K', fetch, sleep }).extract([])).rejects.toMatchObject({ kind: 'quota', daily: true })
  })
})

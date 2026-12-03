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

describe('daily only when every answering model is out for the day', () => {
  const bad = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'not json' }] }, finishReason: 'STOP' }] }), { status: 200 })
  const missing = () => new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'model not found' } }), { status: 404 })
  const run = seq => { let i = 0; const fetch = vi.fn(async () => seq[i++]()); return createGemini({ key: 'K', model: ['m1', 'm2'], fetch, sleep }).extract([]).catch(e => e) }
  it('[daily, bad_response] -> not daily', async () => {
    const e = await run([() => q429(DAY), bad])
    expect(e.kind).toBe('quota'); expect(e.daily).toBeUndefined()
  })
  it('[daily, daily] -> daily', async () => {
    expect(await run([() => q429(DAY), () => q429(DAY)])).toMatchObject({ kind: 'quota', daily: true })
  })
  it('[daily, model missing] -> daily', async () => {
    expect(await run([() => q429(DAY), missing])).toMatchObject({ kind: 'quota', daily: true })
  })
})

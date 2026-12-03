// @vitest-environment node
// Task 11: Gemini daily-quota gate + cross-device OCR / AI lock.
import { describe, it, expect, vi } from 'vitest'
import { openDb } from '../../src/services/db.js'
import { createRepo, QUOTA_KEY } from '../../src/services/repo.js'
import { createSync } from '../../src/services/sync.js'
import { createGemini, GeminiError } from '../../src/services/gemini.js'
import { mergeRecords } from '../../src/lib/merge.js'
import { fakeGh, img, unjson64, offline } from './dupHarness.js'

let n = 0
const OCR = { name: '山田 太郎', companyRaw: 'ABC商事株式会社', deptPath: [], title: '課長', rank: 5, phones: [], emails: [] }
const AIRES = { model: 'm', results: [{ code: 'A1', field: 'company', level: 'ok', message: 'x', suggestion: null, sources: [] }], sources: [] }
const daily = () => new GeminiError('quota', 429, 'per day', true)
const gate = () => { let open; const p = new Promise(r => { open = r }); return { p, open } }
const tick = (ms = 5) => new Promise(r => setTimeout(r, ms))

function clock(iso) {
  let ms = Date.parse(iso)
  return { now: () => new Date(ms).toISOString(), set: s => { ms = Date.parse(s) }, add: d => { ms += d } }
}
// a device: own Dexie + sync over a (shared) fake GitHub
function device({ gh = fakeGh(), id = 'dev-a', extract, validate = null, clk = clock('2026-12-03T10:00:00Z'), db } = {}) {
  db ||= openDb(`ql-${++n}-${Math.random()}`)
  const sync = createSync({ db, gh })
  const gemini = { extract: vi.fn(extract || (async () => ({ ...OCR }))) }
  const validateAi = validate ? vi.fn(validate) : null
  const repo = createRepo({ db, sync, gemini, validateAi, autoOcr: false, now: clk.now, device: id })
  return { db, gh, sync, gemini, validateAi, repo, clk }
}
const card = async (db, id) => db.cards.get(id)
const remoteLock = (gh, id) => unjson64(gh.files.get(`cards/${id}.json`).content).ocrLock

describe('daily quota gate', () => {
  it('per-day quota on every model closes the gate until next Pacific midnight; no calls while closed', async () => {
    const d = device({ extract: async () => { throw daily() } })
    const id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(id)
    const until = '2026-12-04T08:00:00.000Z'     // 2026-12-03 02:00 PST -> next 00:00 PST
    expect((await d.db.meta.get(QUOTA_KEY)).value).toBe(until)
    expect(d.repo.ocrState.get().quotaUntil).toBe(until)
    expect(await d.repo.quotaGate()).toBe(until)
    expect(await card(d.db, id)).toMatchObject({ status: 'pending', ocrError: 'quota' })
    expect((await card(d.db, id)).ocrLock).toBeUndefined()
    d.gemini.extract.mockClear()
    // processPending / runOcr are no-ops; Read again explains instead of calling
    expect(await d.repo.processPending()).toEqual([])
    await d.repo.runOcr(id)
    await expect(d.repo.reread(id)).rejects.toMatchObject({ kind: 'daily_quota', until })
    expect(d.gemini.extract).not.toHaveBeenCalled()
    // after the reset the card is read again
    d.clk.set('2026-12-04T08:00:01Z')
    await d.repo.processPending()
    await d.repo.idle()
    expect(d.gemini.extract).toHaveBeenCalledTimes(1)
    d.repo.dispose()
  })
  it('PDT date: gate until 07:00Z', async () => {
    const d = device({ clk: clock('2026-07-15T20:00:00Z'), extract: async () => { throw daily() } })
    const id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(id)
    expect((await d.db.meta.get(QUOTA_KEY)).value).toBe('2026-07-16T07:00:00.000Z')
    d.repo.dispose()
  })
  it('per-minute quota keeps the normal retry (no gate)', async () => {
    const d = device({ extract: async () => { throw new GeminiError('quota', 429, 'per minute') } })
    const id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(id)
    expect(await d.db.meta.get(QUOTA_KEY)).toBeUndefined()
    expect(d.repo.ocrState.get().quotaUntil).toBeNull()
    await d.repo.processPending()
    expect(d.gemini.extract).toHaveBeenCalledTimes(2)
    d.repo.dispose()
  })
  it('end to end with a fake fetch returning per-day 429 bodies', async () => {
    const body = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota',
      details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } }
    const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status: 429 }))
    const g = createGemini({ key: 'FAKE', fetch, sleep: async () => {} })
    const d = device({ extract: (imgs, o) => g.extract(imgs, o) })
    const id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(id)
    expect(fetch).toHaveBeenCalledTimes(g.models.length)
    expect(d.repo.ocrState.get().quotaUntil).toBe('2026-12-04T08:00:00.000Z')
    await d.repo.processPending()
    expect(fetch).toHaveBeenCalledTimes(g.models.length)
    d.repo.dispose()
  })
  it('the gate persists (new repo on the same db) and "Try now" clears it', async () => {
    const d = device({ extract: async () => { throw daily() } })
    const id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(id)
    d.repo.dispose()
    const d2 = device({ db: d.db, gh: d.gh, clk: d.clk })
    expect(await d2.repo.quotaGate()).toBe('2026-12-04T08:00:00.000Z')
    expect(d2.repo.ocrState.get().quotaUntil).toBe('2026-12-04T08:00:00.000Z')
    await d2.repo.processPending()
    expect(d2.gemini.extract).not.toHaveBeenCalled()
    await d2.repo.clearQuotaGate()
    expect((await d.db.meta.get(QUOTA_KEY)).value).toBeNull()
    expect(d2.repo.ocrState.get().quotaUntil).toBeNull()
    await d2.repo.processPending()
    await d2.repo.idle()
    expect(d2.gemini.extract).toHaveBeenCalledTimes(1)
    expect((await card(d.db, id)).status).toBe('done')
    d2.repo.dispose()
  })
  it('AI validation: per-day quota closes the gate, stays pending; Check again explains', async () => {
    const d = device({ validate: async () => { throw daily() } })
    const id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(id)
    await d.repo.idle()
    expect(d.validateAi).toHaveBeenCalledTimes(1)
    expect((await card(d.db, id)).validation.ai).toMatchObject({ status: 'pending', error: 'quota' })
    expect(d.repo.ocrState.get().quotaUntil).toBe('2026-12-04T08:00:00.000Z')
    await d.repo.processPending()
    await expect(d.repo.validateAi(id)).rejects.toMatchObject({ kind: 'daily_quota' })
    expect(d.validateAi).toHaveBeenCalledTimes(1)
    d.repo.dispose()
  })
})

describe('daily quota gate: timing', () => {
  it('a per-day 429 within 30 min after a Pacific midnight gates only 15 min', async () => {
    const d = device({ clk: clock('2026-12-03T08:10:00Z'), extract: async () => { throw daily() } })   // 00:10 PST
    const id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(id)
    expect(d.repo.ocrState.get().quotaUntil).toBe('2026-12-03T08:25:00.000Z')
    d.repo.dispose()
  })
  it('an expired gate is opened (banner clears) when jobs resume', async () => {
    const d = device({ extract: async () => { throw daily() } })
    const id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(id)
    expect(d.repo.ocrState.get().quotaUntil).not.toBeNull()
    d.gemini.extract.mockImplementation(async () => ({ ...OCR }))
    d.clk.set('2026-12-04T08:01:00Z')
    await d.repo.processPending()
    expect(d.repo.ocrState.get().quotaUntil).toBeNull()
    await d.repo.idle()
    expect((await card(d.db, id)).status).toBe('done')
    d.repo.dispose()
  })
  it('a persisted gate more than 25 h ahead is ignored', async () => {
    const clk = clock('2026-12-03T10:00:00Z')
    const db = openDb(`ql-${++n}-${Math.random()}`)
    await db.meta.put({ key: QUOTA_KEY, value: '2026-12-05T08:00:00.000Z' })
    const d = device({ db, clk })
    expect(await d.repo.quotaGate()).toBeNull()
    d.repo.dispose()
    await db.meta.put({ key: QUOTA_KEY, value: '2026-12-04T08:00:00.000Z' })
    const d2 = device({ db, clk })
    expect(await d2.repo.quotaGate()).toBe('2026-12-04T08:00:00.000Z')
    d2.repo.dispose()
  })
  it('the reopen timer fires 5 min after the gate time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const clk = clock('2026-12-04T07:59:00Z')
      const d = device({ clk, extract: async () => { throw daily() } })
      const id = await d.repo.createCard({ front: img('f') })
      await d.repo.runOcr(id)
      expect(d.repo.ocrState.get().quotaUntil).toBe('2026-12-04T08:00:00.000Z')
      d.gemini.extract.mockImplementation(async () => ({ ...OCR }))
      clk.set('2026-12-04T08:04:58Z'); await vi.advanceTimersByTimeAsync(6 * 60 * 1000 - 1500)   // armed at 07:59 for 08:05
      expect(d.repo.ocrState.get().quotaUntil).not.toBeNull()
      clk.set('2026-12-04T08:05:01Z'); await vi.advanceTimersByTimeAsync(2000)
      expect(d.repo.ocrState.get().quotaUntil).toBeNull()
      vi.useRealTimers()
      await d.repo.idle(); await tick(20); await d.repo.idle()
      expect((await card(d.db, id)).status).toBe('done')
      d.repo.dispose()
    } finally { vi.useRealTimers() }
  })
})

describe('cross-device OCR lock', () => {
  async function twoDevices({ extractA, extractB, validate } = {}) {
    const gh = fakeGh()
    const clk = clock('2026-12-03T10:00:00Z')
    const A = device({ gh, id: 'dev-a', extract: extractA, clk, validate })
    const B = device({ gh, id: 'dev-b', extract: extractB, clk, validate })
    const id = await A.repo.createCard({ front: img('front') })
    await A.sync.push()
    await B.sync.pull()
    expect((await card(B.db, id)).status).toBe('pending')
    return { gh, clk, A, B, id }
  }
  const remoteCard = (gh, id) => unjson64(gh.files.get(`cards/${id}.json`).content)

  it('a card being read on device A is skipped on device B: one Gemini call', async () => {
    const g = gate()
    const { gh, A, B, id } = await twoDevices({ extractA: async () => { await g.p; return { ...OCR } } })
    const runA = A.repo.runOcr(id)
    await tick(20)
    const lockA = (await card(A.db, id)).ocrLock
    expect(lockA).toMatchObject({ device: 'dev-a', kind: 'ocr', at: '2026-12-03T10:00:00.000Z' })
    // updatedAt is not touched by the lock
    expect((await card(A.db, id)).updatedAt).toBe((await card(B.db, id)).updatedAt)
    await A.sync.push()
    expect(remoteCard(gh, id).ocrLock).toEqual(lockA)
    await B.sync.pull()
    await B.repo.processPending()
    await B.repo.idle()
    expect(B.gemini.extract).not.toHaveBeenCalled()
    expect(await card(B.db, id)).toMatchObject({ status: 'pending' })
    g.open()
    await runA
    await A.repo.idle()
    expect(A.gemini.extract).toHaveBeenCalledTimes(1)
    const done = await card(A.db, id)
    expect(done.status).toBe('done')
    expect('ocrLock' in done).toBe(false)
    await A.sync.push()
    expect('ocrLock' in remoteCard(gh, id)).toBe(false)
    await B.sync.pull()
    expect(await card(B.db, id)).toMatchObject({ status: 'done', name: OCR.name })
    await B.repo.processPending()
    expect(B.gemini.extract).not.toHaveBeenCalled()
    A.repo.dispose(); B.repo.dispose()
  })
  it('a lock older than 10 minutes is ignored', async () => {
    const g = gate()
    const { A, B, id, clk } = await twoDevices({ extractA: async () => { await g.p; throw new GeminiError('aborted', 0, 'x') } })
    A.repo.runOcr(id).catch(() => {})
    await tick(20)
    await A.sync.push()
    await B.sync.pull()
    expect((await card(B.db, id)).ocrLock?.device).toBe('dev-a')
    clk.add(9 * 60 * 1000)
    await B.repo.processPending(); await B.repo.idle()
    expect(B.gemini.extract).not.toHaveBeenCalled()
    clk.add(2 * 60 * 1000)          // 11 minutes: device A is presumed gone
    await B.repo.processPending(); await B.repo.idle()
    expect(B.gemini.extract).toHaveBeenCalledTimes(1)
    expect('ocrLock' in (await card(B.db, id))).toBe(false)
    A.repo.dispose(); B.repo.dispose(); g.open()
  })
  it('the device\'s own lock never blocks it', async () => {
    const d = device()
    const id = await d.repo.createCard({ front: img('f') })
    const c = await card(d.db, id)
    await d.db.cards.put({ ...c, ocrLock: { device: 'dev-a', at: d.clk.now(), kind: 'ocr' } })
    await d.repo.runOcr(id)
    expect(d.gemini.extract).toHaveBeenCalledTimes(1)
    expect('ocrLock' in (await card(d.db, id))).toBe(false)
    d.repo.dispose()
  })
  it('abort (dispose) while reading releases the own lock of this device', async () => {
    const g = gate()
    const d = device({ extract: async () => { await g.p; return { ...OCR } } })
    const id = await d.repo.createCard({ front: img('f') })
    const run = d.repo.runOcr(id).catch(() => {})
    await tick(20)
    expect((await card(d.db, id)).ocrLock?.device).toBe('dev-a')
    d.repo.dispose()
    g.open()
    await run
    expect('ocrLock' in (await card(d.db, id))).toBe(false)
  })
  it('lock cleared after a failed read (same write as the error)', async () => {
    const d = device({ extract: async () => { throw new GeminiError('network', 0, 'offline') } })
    const id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(id)
    const c = await card(d.db, id)
    expect(c).toMatchObject({ status: 'pending', ocrError: 'network' })
    expect('ocrLock' in c).toBe(false)
    // a second failure of the same kind still releases the lock
    await d.repo.runOcr(id)
    expect(d.gemini.extract).toHaveBeenCalledTimes(2)
    expect('ocrLock' in (await card(d.db, id))).toBe(false)
    d.repo.dispose()
  })
  it('AI validation takes no lock (a double AI check only costs quota)', async () => {
    const g = gate()
    let calls = 0
    const { A, B, id } = await twoDevices({ validate: async () => { calls++; await g.p; return structuredClone(AIRES) } })
    await A.repo.runOcr(id)
    await tick(20)
    expect('ocrLock' in (await card(A.db, id))).toBe(false)
    g.open()
    await A.repo.idle()
    expect((await card(A.db, id)).validation.ai.status).toBe('done')
    expect(calls).toBe(1)
    A.repo.dispose(); B.repo.dispose()
  })
  it('race: within the TTL the FIRST lock taker wins -> the later device skips (0 calls)', async () => {
    const gb = gate()
    const gh = fakeGh()
    const clk = clock('2026-12-03T10:00:00Z')            // same clock on both devices
    const A = device({ gh, id: 'dev-a', clk })
    const B = device({ gh, id: 'dev-b', clk, extract: async () => { await gb.p; return { ...OCR } } })
    const id = await A.repo.createCard({ front: img('front') })
    await A.sync.push()
    await B.sync.pull()
    // B takes (and pushes) its lock at 10:00:00; A has not pulled it and starts reading at 10:00:02
    const runB = B.repo.runOcr(id)
    await tick(30)
    expect(remoteLock(gh, id)).toMatchObject({ device: 'dev-b', at: '2026-12-03T10:00:00.000Z' })
    clk.add(2000)
    await A.repo.runOcr(id)
    expect(A.gemini.extract).not.toHaveBeenCalled()
    expect((await card(A.db, id))).toMatchObject({ status: 'pending', ocrLock: { device: 'dev-b', at: '2026-12-03T10:00:00.000Z' } })
    expect(remoteLock(gh, id)).toMatchObject({ device: 'dev-b' })
    gb.open(); await runB; await B.repo.idle()
    expect(B.gemini.extract).toHaveBeenCalledTimes(1)
    A.repo.dispose(); B.repo.dispose()
  })
  it('same device retakes its own (pushed) lock and reads', async () => {
    const d = device({ extract: async () => { throw new GeminiError('aborted', 0, 'x') } })
    const id = await d.repo.createCard({ front: img('f') })
    await d.sync.push()
    const c = await card(d.db, id)
    await d.db.cards.put({ ...c, ocrLock: { device: 'dev-a', at: d.clk.now(), kind: 'ocr' } })
    await d.sync.enqueue(`cards/${id}.json`); await d.sync.push()
    d.clk.add(60 * 1000)
    d.gemini.extract.mockImplementation(async () => ({ ...OCR }))
    await d.repo.runOcr(id)
    expect(d.gemini.extract).toHaveBeenCalledTimes(1)
    const done = await card(d.db, id)
    expect(done.status).toBe('done'); expect('ocrLock' in done).toBe(false)
    d.repo.dispose()
  })
  it('the result write keeps a foreign lock (only this device\'s own lock is removed)', async () => {
    let d
    const foreign = { device: 'dev-x', at: '2026-12-03T10:00:00.000Z', kind: 'ocr' }
    d = device({ extract: async () => {
      const c = await d.db.cards.get(idRef.id)
      await d.db.cards.put({ ...c, ocrLock: foreign })   // merged in by a sync while reading
      return { ...OCR }
    } })
    const idRef = {}
    idRef.id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(idRef.id)
    const c = await card(d.db, idRef.id)
    expect(c.status).toBe('done')
    expect(c.ocrLock).toEqual(foreign)
    d.repo.dispose()
  })
  it('offline (navigator.onLine false): no OCR attempt, no lock', async () => {
    vi.stubGlobal('navigator', { onLine: false })
    try {
      const d = device()
      const id = await d.repo.createCard({ front: img('f') })
      await d.repo.runOcr(id)
      await d.repo.processPending()
      expect(d.gemini.extract).not.toHaveBeenCalled()
      expect('ocrLock' in (await card(d.db, id))).toBe(false)
      d.repo.dispose()
    } finally { vi.unstubAllGlobals() }
  })
  it('a lock that never reached GitHub is released without an upload (outbox row removed)', async () => {
    const d = device({ extract: async () => { throw new GeminiError('busy', 503, 'x') } })
    const id = await d.repo.createCard({ front: img('f') })
    await d.repo.runOcr(id)                     // first failure: ocrError 'busy' written
    await d.sync.push()
    expect(await d.db.outbox.count()).toBe(0)
    const restore = offline(d.gh)               // GitHub unreachable: the lock stays local
    await d.repo.runOcr(id)                     // same error -> release only
    expect(d.gemini.extract).toHaveBeenCalledTimes(2)
    expect('ocrLock' in (await card(d.db, id))).toBe(false)
    expect(await d.db.outbox.where('path').equals(`cards/${id}.json`).count()).toBe(0)
    restore()
    d.repo.dispose()
  })
  it('merge policy: newer lock wins, a release beats an older lock, never a user conflict', () => {
    const base = { id: 'x', name: 'a', ocrLock: { device: 'a', at: '2026-12-03T10:00:00Z', kind: 'ocr' } }
    const l1 = { device: 'a', at: '2026-12-03T10:05:00Z', kind: 'ocr' }
    const l2 = { device: 'b', at: '2026-12-03T10:06:00Z', kind: 'ocr' }
    // both sides locked within the TTL: the OLDER lock wins (first taker); tie -> smaller device id
    let r = mergeRecords(base, { ...base, ocrLock: l1 }, { ...base, ocrLock: l2 })
    expect(r.merged.ocrLock).toEqual(l1); expect(r.conflicts).toEqual([])
    r = mergeRecords(base, { ...base, ocrLock: l2 }, { ...base, ocrLock: l1 })
    expect(r.merged.ocrLock).toEqual(l1)
    const tieB = { device: 'b', at: l1.at, kind: 'ocr' }
    expect(mergeRecords(base, { ...base, ocrLock: tieB }, { ...base, ocrLock: l1 }).merged.ocrLock).toEqual(l1)
    expect(mergeRecords(base, { ...base, ocrLock: l1 }, { ...base, ocrLock: tieB }).merged.ocrLock).toEqual(l1)
    // more than the TTL apart: the newer lock (a retake after expiry) wins
    const late = { device: 'b', at: '2026-12-03T10:20:00Z', kind: 'ocr' }
    expect(mergeRecords(base, { ...base, ocrLock: l1 }, { ...base, ocrLock: late }).merged.ocrLock).toEqual(late)
    // same device retaking its own lock: still its lock
    const again = { device: 'a', at: '2026-12-03T10:07:00Z', kind: 'ocr' }
    expect(mergeRecords(base, { ...base, ocrLock: again }, { ...base, ocrLock: l1 }).merged.ocrLock.device).toBe('a')
    // local released, remote took a NEW lock after that -> keep the new lock
    const { ocrLock, ...released } = base
    r = mergeRecords(base, released, { ...base, ocrLock: l2 })
    expect(r.merged.ocrLock).toEqual(l2); expect(r.conflicts).toEqual([])
    // released on one side, unchanged on the other -> released
    r = mergeRecords(base, released, base)
    expect(r.merged.ocrLock).toBeUndefined()
    // no base: a lock vs none -> keep the lock
    r = mergeRecords(null, { id: 'x', name: 'a' }, { id: 'x', name: 'a', ocrLock: l1 })
    expect(r.merged.ocrLock).toEqual(l1); expect(r.conflicts).toEqual([])
  })
})

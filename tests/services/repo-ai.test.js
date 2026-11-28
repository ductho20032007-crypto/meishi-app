// @vitest-environment node
// AI validation (A1–A7) queued after OCR on the same serial queue.
import { describe, it, expect, vi } from 'vitest'
import { openDb } from '../../src/services/db.js'
import { createRepo } from '../../src/services/repo.js'

let n = 0
const T = '2026-11-22T00:00:00.000Z'
const OCR = { name: '山田 太郎', companyRaw: 'ABC商事株式会社', deptPath: ['営業本部'], title: '課長', rank: 5, phones: [{ type: 'office', value: '03-1234-5678' }], emails: ['taro@abc.example.jp'] }
const RES = { model: 'gemini-x', results: [{ code: 'A1', field: 'company', level: 'unknown', message: 'm', suggestion: null, sources: [] }], sources: [{ title: 'G', url: 'https://g.example/' }] }
const blob = () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
const err = kind => Object.assign(new Error(kind), { kind })
const gate = () => { let open; const p = new Promise(r => { open = r }); return { p, open } }
const tick = (ms = 5) => new Promise(r => setTimeout(r, ms))
const abortable = (signal, onStart) => new Promise((_, rej) => {
  onStart?.(signal)
  signal.addEventListener('abort', () => rej(Object.assign(new Error('abort'), { name: 'AbortError' })))
})

function setup({ extract, validate, autoOcr = false } = {}) {
  const db = openDb(`repo-ai-test-${++n}-${Math.random()}`)
  const log = []
  const sync = { enqueue: vi.fn(async () => {}), push: vi.fn().mockResolvedValue(), getImage: vi.fn(async path => (await db.images.get(path))?.blob ?? null) }
  const gemini = { extract: vi.fn(extract || (async () => { log.push('ocr'); return { ...OCR } })) }
  const validateAi = vi.fn(validate || (async () => { log.push('ai'); return structuredClone(RES) }))
  const repo = createRepo({ db, sync, gemini, validateAi, autoOcr, now: () => T })
  return { db, sync, gemini, validateAi, repo, log }
}
const ai = async (db, id) => (await db.cards.get(id)).validation?.ai

describe('AI validation queue', () => {
  it('runs after a successful OCR and stores the result', async () => {
    const { repo, db, validateAi, sync } = setup({ autoOcr: true })
    const id = await repo.createCard({ front: blob() })
    await repo.idle()
    expect(validateAi).toHaveBeenCalledTimes(1)
    const [card, opts] = validateAi.mock.calls[0]
    expect(card).toMatchObject({ id, companyRaw: 'ABC商事株式会社' })
    expect(opts.signal).toBeInstanceOf(AbortSignal)
    expect(await ai(db, id)).toEqual({ at: T, model: 'gemini-x', status: 'done', error: null, stale: false, results: RES.results, sources: RES.sources, hasSearchEntryPoint: false, searchEntryPoint: null })
    expect(sync.enqueue.mock.calls.filter(c => c[0] === `cards/${id}.json`).length).toBeGreaterThanOrEqual(3)
  })
  it('stores the Google Search Suggestions HTML returned by the validator', async () => {
    const { repo, db } = setup({ autoOcr: true, validate: async () => ({ ...structuredClone(RES), hasSearchEntryPoint: true, searchEntryPoint: '<div class="chip">x</div>' }) })
    const id = await repo.createCard({ front: blob() })
    await repo.idle()
    expect(await ai(db, id)).toMatchObject({ status: 'done', hasSearchEntryPoint: true, searchEntryPoint: '<div class="chip">x</div>' })
  })
  it('OCR finalisation marks ai pending in the same write', async () => {
    const g = gate()
    const { repo, db } = setup({ validate: async () => { await g.p; return structuredClone(RES) } })
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    expect(await ai(db, id)).toMatchObject({ status: 'pending', error: null, results: [] })
    await tick()
    expect(repo.ocrState.get()).toMatchObject({ aiRunningId: id })
    g.open()
    await repo.idle()
    expect(await ai(db, id)).toMatchObject({ status: 'done' })
    expect(repo.ocrState.get()).toMatchObject({ aiRunningId: null, aiQueued: [] })
  })
  it('pending OCR jobs run before queued AI jobs, one at a time', async () => {
    let active = 0, max = 0
    const { repo, log } = setup({
      extract: async () => { active++; max = Math.max(max, active); await tick(5); active--; log.push('ocr'); return { ...OCR } },
      validate: async () => { active++; max = Math.max(max, active); await tick(5); active--; log.push('ai'); return structuredClone(RES) }
    })
    const ids = []
    for (let i = 0; i < 3; i++) ids.push(await repo.createCard({ front: blob() }))
    ids.forEach(id => repo.runOcr(id).catch(() => {}))
    await repo.idle()
    expect(log).toEqual(['ocr', 'ocr', 'ocr', 'ai', 'ai', 'ai'])
    expect(max).toBe(1)
  })
  it('a card without company-level data is done with empty results, no AI call', async () => {
    const { repo, db, validateAi } = setup({ extract: async () => ({ name: '山田 太郎', companyRaw: '', deptPath: [], title: '', phones: [{ type: 'mobile', value: '090-1111-2222' }], emails: [] }) })
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await repo.idle()
    expect(validateAi).not.toHaveBeenCalled()
    expect(await ai(db, id)).toMatchObject({ status: 'done', results: [], sources: [], model: null, error: null })
  })
  it('busy / quota / network / timeout keep status pending with error; processPending retries', async () => {
    for (const kind of ['busy', 'quota', 'network', 'timeout']) {
      const { repo, db, validateAi } = setup({ validate: async () => { throw err(kind) } })
      const id = await repo.createCard({ front: blob() })
      await repo.runOcr(id)
      await repo.idle()
      expect(await ai(db, id), kind).toMatchObject({ status: 'pending', error: kind })
      expect(repo.ocrState.get().error).toBe(null)
      validateAi.mockResolvedValueOnce(structuredClone(RES))
      expect(await repo.processPending()).toEqual([])
      expect(await ai(db, id)).toMatchObject({ status: 'done', error: null })
      expect(validateAi).toHaveBeenCalledTimes(2)
    }
  })
  it('bad_response / model -> status error (not retried by processPending)', async () => {
    const { repo, db, validateAi } = setup({ validate: async () => { throw err('bad_response') } })
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await repo.idle()
    expect(await ai(db, id)).toMatchObject({ status: 'error', error: 'bad_response' })
    await repo.processPending()
    expect(validateAi).toHaveBeenCalledTimes(1)
  })
  it('fatal error pauses the shared queue (OCR too) until clearOcrError', async () => {
    const { repo, db, gemini, validateAi } = setup({ validate: async () => { throw err('auth') } })
    const a = await repo.createCard({ front: blob() })
    await repo.runOcr(a)
    await repo.idle()
    expect(await ai(db, a)).toMatchObject({ status: 'pending', error: 'auth' })
    expect(repo.ocrState.get().error).toBe('auth')
    const b = await repo.createCard({ front: blob() })
    gemini.extract.mockClear()
    expect(await repo.processPending()).toEqual([])
    expect(gemini.extract).not.toHaveBeenCalled()
    repo.clearOcrError()
    validateAi.mockImplementation(async () => structuredClone(RES))
    expect(await repo.processPending()).toEqual([])
    await repo.idle()
    expect((await db.cards.get(b)).status).toBe('done')
    expect(await ai(db, a)).toMatchObject({ status: 'done' })
    expect(await ai(db, b)).toMatchObject({ status: 'done' })
  })
  it('processPending reports a fatal AI error', async () => {
    const { repo, db, validateAi } = setup({ validate: async () => { throw err('busy') } })
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await repo.idle()
    validateAi.mockImplementation(async () => { throw err('region') })
    const errs = await repo.processPending()
    expect(errs.map(e => e.kind)).toEqual(['region'])
    expect(await ai(db, id)).toMatchObject({ status: 'pending', error: 'region' })
  })
  it('validateAi(id) re-checks a done card even when not stale, keeping old results while pending', async () => {
    const { repo, db, validateAi } = setup()
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await repo.idle()
    const g = gate()
    validateAi.mockImplementationOnce(async () => { await g.p; return { ...structuredClone(RES), model: 'gemini-y' } })
    const p = repo.validateAi(id)
    await tick()
    expect(await ai(db, id)).toMatchObject({ status: 'pending', results: RES.results, model: 'gemini-x' })
    g.open()
    await p
    expect(await ai(db, id)).toMatchObject({ status: 'done', model: 'gemini-y', stale: false })
    expect(validateAi).toHaveBeenCalledTimes(2)
    await repo.validateAi('missing')
    const pend = await repo.createCard({ front: blob() })
    await repo.validateAi(pend)                       // not OCR'd yet: no-op
    expect(validateAi).toHaveBeenCalledTimes(2)
  })
  it('user edit of company-level fields during validation -> result stored done + stale, NO automatic re-run; other edits kept', async () => {
    const g = gate()
    const { repo, db, validateAi } = setup({ validate: async () => { await g.p; return structuredClone(RES) } })
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await tick()
    await repo.updateCard(id, { companyRaw: 'ABC商事株式会社 東京支店', memo: 'note' })
    g.open()
    await repo.idle()
    const c = await db.cards.get(id)
    expect(validateAi).toHaveBeenCalledTimes(1)
    expect(c).toMatchObject({ companyRaw: 'ABC商事株式会社 東京支店', memo: 'note' })
    expect(c.validation.ai).toMatchObject({ status: 'done', stale: true, results: RES.results })
    expect(await repo.processPending()).toEqual([])
    expect(validateAi).toHaveBeenCalledTimes(1)
  })
  it('I2: edit + Check again while running -> two calls, final result not stale', async () => {
    const g = gate()
    let k = 0
    const { repo, db, validateAi } = setup({ validate: async () => { if (++k === 1) await g.p; return structuredClone(RES) } })
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await tick()
    await repo.updateCard(id, { companyRaw: 'ABC Corp' })
    const p = repo.validateAi(id)
    g.open()
    await p
    await repo.idle()
    expect(validateAi).toHaveBeenCalledTimes(2)
    expect(await ai(db, id)).toMatchObject({ status: 'done', stale: false })
  })
  it('I2: Check again while running (no edit) -> a second run follows', async () => {
    const g = gate()
    let k = 0
    const { repo, db, validateAi } = setup({ validate: async () => { if (++k === 1) await g.p; return { ...structuredClone(RES), model: `m${k}` } } })
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await tick()
    const p = repo.validateAi(id)
    await tick()
    g.open()
    await p
    await repo.idle()
    expect(validateAi).toHaveBeenCalledTimes(2)
    expect(await ai(db, id)).toMatchObject({ status: 'done', stale: false, model: 'm2' })
  })
  it('M3: Check again resets stale while pending', async () => {
    const g = gate()
    const { repo, db, validateAi } = setup()
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await repo.idle()
    await repo.updateCard(id, { address: '大阪市北区' })
    expect((await ai(db, id)).stale).toBe(true)
    validateAi.mockImplementationOnce(async () => { await g.p; return structuredClone(RES) })
    const p = repo.validateAi(id)
    await tick()
    expect(await ai(db, id)).toMatchObject({ status: 'pending', stale: false })
    g.open()
    await p
  })
  it('I1: AI bad_request -> status error, the queue is NOT paused, the next card OCR completes', async () => {
    const { repo, db } = setup({ validate: async () => { throw err('bad_request') } })
    const a = await repo.createCard({ front: blob() }), b = await repo.createCard({ front: blob() })
    await repo.runOcr(a)
    await repo.idle()
    expect(await ai(db, a)).toMatchObject({ status: 'error', error: 'bad_request' })
    expect(repo.ocrState.get().error).toBe(null)
    await repo.runOcr(b)
    await repo.idle()
    expect((await db.cards.get(b)).status).toBe('done')
    expect(await repo.processPending()).toEqual([])
  })
  it('a non company-level edit during validation does not make the result stale', async () => {
    const g = gate()
    const { repo, db } = setup({ validate: async () => { await g.p; return structuredClone(RES) } })
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await tick()
    await repo.updateCard(id, { memo: 'note', phones: [...OCR.phones, { type: 'mobile', value: '090-1111-2222' }] })
    g.open()
    await repo.idle()
    expect(await ai(db, id)).toMatchObject({ status: 'done', stale: false })
  })
  it('deleteCard during validation aborts it and does not resurrect the card', async () => {
    let sig
    const { repo, db } = setup({ validate: (card, { signal }) => abortable(signal, s => { sig = s }) })
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await tick()
    await repo.deleteCard(id)
    await repo.idle()
    expect(sig.aborted).toBe(true)
    expect(await db.cards.get(id)).toBeUndefined()
  })
  it('dispose aborts a running validation and later jobs are no-ops', async () => {
    let sig
    const { repo, db, validateAi } = setup({ validate: (card, { signal }) => abortable(signal, s => { sig = s }) })
    const a = await repo.createCard({ front: blob() }), b = await repo.createCard({ front: blob() })
    const pa = repo.runOcr(a), pb = repo.runOcr(b)
    await Promise.all([pa, pb])
    await tick()
    expect(repo.ocrState.get()).toMatchObject({ aiRunningId: a, aiQueued: [b] })
    repo.dispose()
    await repo.idle()
    expect(sig.aborted).toBe(true)
    expect(validateAi).toHaveBeenCalledTimes(1)
    expect(await ai(db, a)).toMatchObject({ status: 'pending' })
    await repo.validateAi(a)
    expect(validateAi).toHaveBeenCalledTimes(1)
  })
  it('a re-read (card back to OCR pending) while validating: the old AI result is dropped, a new check follows the new OCR', async () => {
    const g = gate()
    const { repo, db, validateAi } = setup({ validate: async () => { await g.p; return structuredClone(RES) } })
    const id = await repo.createCard({ front: blob() })
    await repo.runOcr(id)
    await tick()
    const rr = repo.reread(id)
    await tick()
    g.open()
    await rr
    await repo.idle()
    expect(validateAi).toHaveBeenCalledTimes(2)
    expect(await ai(db, id)).toMatchObject({ status: 'done', stale: false })
  })
  it('without an injected validator nothing AI-related is written', async () => {
    const db = openDb(`repo-ai-test-none-${Math.random()}`)
    const sync = { enqueue: vi.fn(async () => {}), push: vi.fn().mockResolvedValue(), getImage: vi.fn(async path => (await db.images.get(path))?.blob ?? null) }
    const repo = createRepo({ db, sync, gemini: { extract: async () => ({ ...OCR }) }, autoOcr: true, now: () => T })
    const id = await repo.createCard({ front: blob() })
    await repo.idle()
    expect((await db.cards.get(id)).validation.ai).toBeUndefined()
    await repo.validateAi(id)
    expect((await db.cards.get(id)).validation.ai).toBeUndefined()
  })
})

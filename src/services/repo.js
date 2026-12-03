// src/services/repo.js — single module the views call. Dependencies are injected (see services/app.js).
// Every write is done in ONE Dexie transaction together with its outbox row (sync.enqueue nests inside it),
// so a concurrent sync pull can never see a changed record without its pending outbox entry.
import { mergeOcr } from './gemini.js'
import { matchCompany, normalizeCompany } from '../lib/normalize.js'
import { newCardId, newCompanyId, newPlaceholderId } from '../lib/ids.js'
import { blobToB64 } from '../lib/b64.js'
import { rankFor } from '../lib/rank.js'
import { withDeptAlias } from '../lib/orgView.js'
import { withValidation, aiProjection } from '../lib/validationState.js'
import { hasAiData } from './validateAi.js'
import { unionList, unionCareer, LOCK_TTL_MS } from '../lib/merge.js'
import { normMobile } from '../lib/duplicates.js'
import { nextPacificMidnight } from '../lib/quota.js'

const imgPath = (id, side) => `images/${id}-${side}.jpg`
const cardPath = id => `cards/${id}.json`
const companyPath = id => `companies/${id}.json`
// reported to the UI (banner) and pause the queue; everything else (busy/quota/network/timeout/no_image/...) is retried by processPending
const FATAL = new Set(['auth', 'region', 'bad_request'])
// AI validation: errors that leave validation.ai pending (retried by processPending); only auth/region pause the
// queue (an AI-only 400 must not stop OCR); every other kind (bad_request, bad_response, model, ...) -> status 'error'
const AI_RETRY = new Set(['busy', 'quota', 'network', 'timeout'])
const AI_FATAL = new Set(['auth', 'region'])
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b)
// meta row: ISO time until which Gemini jobs are not attempted (daily quota used up), null = no gate
export const QUOTA_KEY = 'geminiQuotaUntil'
// a lock written by another device is honoured LOCK_TTL_MS (a crashed / closed device must not block a card forever)
export { LOCK_TTL_MS }
// after taking a lock the job waits this long for the push (another device's newer lock then wins in the merge)
export const LOCK_PUSH_WAIT_MS = 5000
// the gate reopens a little after the Pacific midnight (Google's reset is not to the second)
const REOPEN_DELAY_MS = 5 * 60 * 1000
// a per-day 429 within this long after a Pacific midnight is probably the old day's answer: short gate only
const AFTER_RESET_MS = 30 * 60 * 1000
const SHORT_GATE_MS = 15 * 60 * 1000
// a persisted gate further ahead than this is bogus (clock change, corrupt value): ignored
const MAX_GATE_MS = 25 * 3600 * 1000
// navigator.onLine === false (browser only): no OCR / AI attempt, no lock written; jobs stay pending
const isOffline = () => typeof navigator !== 'undefined' && navigator?.onLine === false
const stableJson = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x))
const randomDevice = () => `d-${Math.random().toString(36).slice(2, 10)}`

// validateAi(card, { signal }) -> { model, results, sources } (services/validateAi.js validateCardAi, bound to a locale).
// Without it no AI validation is queued or written.
// device: id of this device (services/device.js), written into ocrLock so other devices skip a card being read here.
export function createRepo({ db, sync, gemini, validateAi: validator = null, now = () => new Date().toISOString(), autoOcr = true, device = randomDevice() }) {
  const push = () => { try { Promise.resolve(sync.push()).catch(() => {}) } catch { /* ignore */ } }
  const tx = fn => db.transaction('rw', db.cards, db.companies, db.images, db.outbox, db.conflicts, fn)
  const nowMs = () => Date.parse(now())

  // ---- OCR / AI-validation state (observable) ----
  // quotaUntil: ISO time while the Gemini daily quota gate is closed (no OCR / AI call until then), else null
  let state = { runningId: null, queued: [], error: null, aiRunningId: null, aiQueued: [], quotaUntil: null }
  const subs = new Set()
  const setState = patch => { state = { ...state, ...patch }; subs.forEach(fn => { try { fn(state) } catch { /* ignore */ } }) }
  const ocrState = {
    get: () => state,
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn) }
  }

  // ---- serial job queue (one Gemini call at a time to save free-tier quota) ----
  // OCR jobs run before queued AI-validation jobs. Jobs are deduplicated per kind + card.
  let disposed = false
  let paused = false              // set by a fatal error (auth/region/bad_request) until clearOcrError(); shared by OCR and AI
  const queue = []                // { key, run, resolve, reject }
  const jobs = new Map()          // 'ocr:id' (queued or running) | 'ai:id' (queued only) -> promise
  const recheck = new Set()       // card ids whose running AI check must be followed by another one (Check again)
  const controllers = new Map()   // id -> AbortController (running job of that card)
  let working = null
  function kick() {
    if (working) return
    working = (async () => {
      await null
      while (queue.length) {
        const j = queue.shift()
        // a running AI job no longer absorbs new requests: "Check again" during it queues a fresh run
        if (j.key.startsWith('ai:') && jobs.get(j.key) === j.tracked) jobs.delete(j.key)
        try { j.resolve(await j.run()) } catch (e) { j.reject(e) }
      }
    })().finally(() => { working = null; if (queue.length) kick() })
  }
  function schedule(kind, id, run) {
    const key = `${kind}:${id}`
    if (jobs.has(key)) return jobs.get(key)
    let entry
    const p = new Promise((resolve, reject) => { entry = { key, run, resolve, reject } })
    const firstAi = kind === 'ocr' ? queue.findIndex(j => j.key.startsWith('ai:')) : -1
    if (firstAi >= 0) queue.splice(firstAi, 0, entry); else queue.push(entry)
    const tracked = p.finally(() => { if (jobs.get(key) === tracked) jobs.delete(key) })
    entry.tracked = tracked
    jobs.set(key, tracked)
    kick()
    return tracked
  }
  // resolves when the queue is empty (including jobs queued meanwhile, e.g. AI after OCR)
  const idle = async () => { while (working) await working }

  // ---- daily quota gate (meta.geminiQuotaUntil) ----
  // Every model answered "per-day quota exceeded": no OCR / AI call until the next Pacific midnight (quota reset).
  // Jobs stay pending (no network); processPending is a no-op; a timer re-runs it when the gate opens.
  let quotaUntil = null           // epoch ms
  let gateTimer = null
  const gated = () => quotaUntil != null && nowMs() < quotaUntil
  const quotaError = () => Object.assign(new Error('Gemini daily quota used up'), { kind: 'daily_quota', until: new Date(quotaUntil).toISOString() })
  function armGate() {
    clearTimeout(gateTimer); gateTimer = null
    if (quotaUntil == null || disposed) return
    const ms = Math.max(1000, Math.min(quotaUntil + REOPEN_DELAY_MS - nowMs(), 24 * 3600 * 1000))
    gateTimer = setTimeout(() => {
      gateTimer = null
      if (disposed) return
      if (gated()) { armGate(); return }
      applyGate(null)
      processPending().catch(() => {})
    }, ms)
    gateTimer?.unref?.()
  }
  function applyGate(ms) {
    quotaUntil = ms
    setState({ quotaUntil: ms == null ? null : new Date(ms).toISOString() })
    armGate()
  }
  const gateReady = (async () => {
    try {
      const v = Date.parse((await db.meta.get(QUOTA_KEY))?.value ?? '')
      if (!disposed && quotaUntil == null && Number.isFinite(v) && nowMs() < v && v - nowMs() <= MAX_GATE_MS) applyGate(v)
    } catch { /* no gate */ }
  })()
  async function closeGate() {
    const t = nowMs()
    // a Pacific midnight in the last 30 min: the reset may not have reached every model yet -> retry in 15 min
    applyGate(nextPacificMidnight(t - AFTER_RESET_MS) <= t ? t + SHORT_GATE_MS : nextPacificMidnight(t))
    try { await db.meta.put({ key: QUOTA_KEY, value: new Date(quotaUntil).toISOString() }) } catch { /* in memory only */ }
  }
  // "Try now" (Settings): open the gate; the next sync / processPending calls Gemini again
  async function clearQuotaGate() {
    await gateReady
    applyGate(null)
    try { await db.meta.put({ key: QUOTA_KEY, value: null }) } catch { /* ignore */ }
  }
  const isDaily = e => e?.kind === 'quota' && !!e.daily
  // closed? (an expired gate is opened here so the banner clears as soon as jobs resume)
  const gateClosed = () => {
    if (quotaUntil != null && !gated()) applyGate(null)
    return gated()
  }
  // ISO time while the gate is closed, else null (after the persisted gate was loaded)
  const quotaGate = async () => { await gateReady; return gated() ? new Date(quotaUntil).toISOString() : null }

  // ---- cross-device OCR lock (card.ocrLock = { device, at, kind: 'ocr' }, synced like any field) ----
  // Written before an OCR call and pushed (waited for up to LOCK_PUSH_WAIT_MS: a newer lock of another device wins the
  // merge and this device then skips), cleared with the result (same transaction). Another device skips a card
  // whose lock is younger than LOCK_TTL_MS (the card stays pending there; no Gemini call). AI validation takes no
  // lock: a double AI check only costs quota, a lock would cost two GitHub commits per check.
  const foreignLock = c => {
    const l = c?.ocrLock
    if (!l || typeof l !== 'object' || !l.device || l.device === device) return false
    const at = Date.parse(l.at)
    return Number.isFinite(at) && Math.abs(nowMs() - at) < LOCK_TTL_MS
  }
  const mine = c => c?.ocrLock?.device === device
  const unlocked = c => { const { ocrLock, ...rest } = c; return rest }
  // without this device's lock (a foreign lock is never removed by this device)
  const unlockedIfMine = c => (mine(c) ? unlocked(c) : c)
  async function pushWithin(ms) {
    let timer
    try {
      await Promise.race([Promise.resolve().then(() => sync.push()), new Promise(r => { timer = setTimeout(r, ms); timer?.unref?.() })])
    } catch { /* offline / GitHub error: the lock stays local, best effort */ } finally { clearTimeout(timer) }
  }
  // Resolves true when this device holds the lock (written, pushed or push timed out, and not replaced by a newer
  // lock of another device merged in by that push).
  async function takeLock(id) {
    const wrote = await tx(async () => {
      const c = await db.cards.get(id)
      if (!c || c.status !== 'pending' || foreignLock(c)) return false
      // updatedAt unchanged: a lock is bookkeeping, not an edit (an open Edit screen must still be able to save)
      await db.cards.put({ ...c, ocrLock: { device, at: now(), kind: 'ocr' } })
      await sync.enqueue(cardPath(id))
      return true
    })
    if (!wrote) return false
    await pushWithin(LOCK_PUSH_WAIT_MS)
    const c = await db.cards.get(id)
    return !!c && c.status === 'pending' && mine(c)
  }
  // drop this device's lock without any other change (job ended without writing a result). When the record is then
  // identical to the last synced version (the lock never reached GitHub), its now pointless outbox row is removed
  // instead of uploading the same content again — only a plain 'ready' put row without dependencies.
  async function releaseLock(id) {
    try {
      const path = cardPath(id)
      const wrote = await db.transaction('rw', db.cards, db.files, db.outbox, db.conflicts, async () => {
        const c = await db.cards.get(id)
        if (!mine(c)) return false
        const rec = unlocked(c)
        await db.cards.put(rec)
        const base = (await db.files.get(path))?.base
        const rows = await db.outbox.where('path').equals(path).toArray()
        const plain = rows.length === 1 && rows[0].op === 'put' && rows[0].state === 'ready' && !(Array.isArray(rows[0].after) && rows[0].after.length)
        if (base && plain && stableJson(base) === stableJson(rec)) {
          await db.outbox.where('path').equals(path).delete()   // storage-safety: the lock-only change, nothing else
          return false
        }
        await sync.enqueue(path)
        return true
      })
      if (wrote) push()
    } catch { /* stale after LOCK_TTL_MS anyway */ }
  }

  function runOcr(id) {
    if (disposed) return Promise.resolve()
    if (jobs.has(`ocr:${id}`)) return jobs.get(`ocr:${id}`)
    setState({ queued: [...state.queued, id] })
    return schedule('ocr', id, () => doOcr(id))
  }
  function runAi(id) {
    if (disposed || !validator) return Promise.resolve()
    if (jobs.has(`ai:${id}`)) return jobs.get(`ai:${id}`)
    setState({ aiQueued: [...state.aiQueued, id] })
    return schedule('ai', id, () => doAi(id))
  }

  async function loadImages(id, card) {
    const front = await sync.getImage(imgPath(id, 'front'))
    if (!front) throw Object.assign(new Error('front image unavailable'), { kind: 'no_image' })
    const images = [{ mimeType: 'image/jpeg', data: await blobToB64(front) }]
    if (card.hasBack) {
      const back = await sync.getImage(imgPath(id, 'back'))
      if (back) images.push({ mimeType: 'image/jpeg', data: await blobToB64(back) })
    }
    return images
  }

  async function doOcr(id) {
    setState({ queued: state.queued.filter(x => x !== id) })
    if (disposed || paused) return
    await gateReady
    if (disposed || gateClosed() || isOffline()) return
    const card = await db.cards.get(id)
    if (disposed) return
    if (!card || card.status !== 'pending' || foreignLock(card)) return
    const ctl = new AbortController()
    controllers.set(id, ctl)
    setState({ runningId: id })
    try {
      if (!(await takeLock(id))) return   // gone, done meanwhile or locked by another device
      if (ctl.signal.aborted) return
      const images = await loadImages(id, card)
      const ocr = await gemini.extract(images, { signal: ctl.signal })
      const cur = await db.cards.get(id)
      if (ctl.signal.aborted || !cur) return
      // resolve the company first (own transaction), then finalise the card atomically against a fresh read
      const m = mergeOcr(cur, ocr)
      const reassign = await ocrCompanyChanged(cur, m)
      const companyId = cur.companyId && !reassign ? cur.companyId : (await assignCompany({ ...m, companyId: null })).companyId
      const saved = await tx(async () => {
        const c2 = await db.cards.get(id)
        if (!c2 || ctl.signal.aborted || c2.status !== 'pending') return false
        // a company the user picked meanwhile wins
        const co = c2.companyId !== cur.companyId ? (c2.companyId || companyId) : companyId
        const t = now()
        const n = withValidation(c2, { ...mergeOcr(unlockedIfMine(c2), ocr), companyId: co || null, updatedAt: t }, t)
        if (validator) n.validation = { ...n.validation, ai: pendingAi(n.validation.ai, t) }
        await db.cards.put(n)
        await sync.enqueue(cardPath(id))
        return true
      })
      if (saved) { if (state.error) setState({ error: null }); push(); runAi(id).catch(() => {}) }
      else await releaseLock(id)
    } catch (e) {
      if (ctl.signal.aborted) return
      const kind = e?.kind || 'unknown'
      if (isDaily(e)) await closeGate()
      try {
        // the error and this device's lock release in one write; same error as before -> release only
        const wrote = await tx(async () => {
          const c = await db.cards.get(id)
          if (!c || c.status !== 'pending' || c.ocrError === kind) return false
          await db.cards.put({ ...unlockedIfMine(c), ocrError: kind, updatedAt: now() })
          await sync.enqueue(cardPath(id))
          return true
        })
        if (wrote) push(); else await releaseLock(id)
      } catch { /* best effort: the card stays pending and is retried */ }
      if (FATAL.has(kind)) { paused = true; setState({ error: kind }); throw e }
    } finally {
      controllers.delete(id)
      // aborted (dispose / delete / re-read): free this device's lock; no-op when the card is gone or the lock is not ours
      if (ctl.signal.aborted) await releaseLock(id)
      setState({ runningId: null })
    }
  }

  // ---- AI validation (A1-A7) ----
  // validation.ai = { at, model, status: 'pending'|'done'|'error', error, stale, results, sources, hasSearchEntryPoint, searchEntryPoint }.
  // Pending keeps the previous results (shown while re-checking).
  const pendingAi = (prev, t) => ({
    model: null, results: [], sources: [], ...(prev && typeof prev === 'object' ? prev : {}), at: t, status: 'pending', error: null, stale: false
  })
  // write validation.ai of a card atomically against a fresh read; fn(card, t) -> new ai, or null to skip. Resolves written?
  function writeAi(id, fn) {
    return tx(async () => {
      const c = await db.cards.get(id)
      if (!c) return false
      const t = now()
      const nextAi = fn(c, t)
      if (!nextAi) return false
      await db.cards.put(withValidation(c, { ...c, validation: { ...(c.validation || {}), ai: nextAi }, updatedAt: t }, t))
      await sync.enqueue(cardPath(id))
      return true
    })
  }
  const stillPending = c => c.status === 'done' && c.validation?.ai?.status === 'pending'

  async function doAi(id) {
    setState({ aiQueued: state.aiQueued.filter(x => x !== id) })
    if (disposed || paused) return
    await gateReady
    if (disposed || gateClosed() || isOffline()) return
    const card = await db.cards.get(id)
    if (disposed || !card || !stillPending(card)) return
    recheck.delete(id)              // this run answers any earlier "Check again"
    const ctl = new AbortController()
    controllers.set(id, ctl)
    setState({ aiRunningId: id })
    const sent = aiProjection(card)
    try {
      const r = hasAiData(card) ? await validator(card, { signal: ctl.signal }) : { model: null, results: [], sources: [], hasSearchEntryPoint: false, searchEntryPoint: null }
      if (ctl.signal.aborted) return
      let again = false
      const saved = await writeAi(id, (c, t) => {
        if (ctl.signal.aborted || !stillPending(c)) return null
        const changed = !sameJson(aiProjection(c), sent) // the user changed company-level fields meanwhile
        // an edit alone only marks the result stale (spec: no automatic re-run, saves quota); a "Check again"
        // requested during the run keeps it pending and queues the follow-up run
        again = recheck.has(id)
        return {
          at: t, model: r.model ?? null, status: again ? 'pending' : 'done', error: null, stale: changed || again,
          results: r.results || [], sources: r.sources || [], hasSearchEntryPoint: !!r.hasSearchEntryPoint,
          searchEntryPoint: typeof r.searchEntryPoint === 'string' ? r.searchEntryPoint : null
        }
      })
      if (saved) { if (state.error) setState({ error: null }); push() }
      if (saved && again) { recheck.delete(id); runAi(id).catch(() => {}) }
    } catch (e) {
      if (ctl.signal.aborted) return
      const kind = e?.kind || 'unknown'
      if (isDaily(e)) await closeGate()
      const status = AI_FATAL.has(kind) || AI_RETRY.has(kind) || recheck.has(id) ? 'pending' : 'error'
      try {
        const wrote = await writeAi(id, (c, t) => (!stillPending(c) || (c.validation.ai.error === kind && status === 'pending') ? null : { ...c.validation.ai, at: t, status, error: kind }))
        if (wrote) push()
      } catch { /* best effort: stays pending */ }
      if (AI_FATAL.has(kind)) { paused = true; setState({ error: kind }); throw e }
    } finally {
      controllers.delete(id)
      setState({ aiRunningId: null })
    }
  }

  // "Check again": re-run the AI validation of an OCR'd card (even when not stale). Old results stay until the new ones.
  async function validateAi(id) {
    if (disposed || !validator) return
    await gateReady
    if (gateClosed()) throw quotaError()   // the UI explains when cards will be checked; nothing is changed
    clearOcrError()
    if (state.aiRunningId === id) recheck.add(id)
    const ok = await writeAi(id, (c, t) => (c.status !== 'done' ? null : pendingAi(c.validation?.ai, t)))
    if (!ok) return
    push()
    return runAi(id)
  }

  // Queue every pending card (retries busy/quota/network/timeout/no_image), then every pending AI validation.
  // Resolves with the fatal errors, if any.
  async function processPending() {
    if (disposed || paused) return []
    await gateReady
    if (disposed || gateClosed()) return []   // daily quota used up: jobs stay pending, no network
    const pending = await db.cards.where('status').equals('pending').toArray()
    const aiPending = validator ? await db.cards.where('status').equals('done').filter(stillPending).toArray() : []
    const errors = []
    await Promise.all([
      ...pending.map(c => runOcr(c.id).catch(e => { errors.push(e) })),
      ...aiPending.map(c => runAi(c.id).catch(e => { errors.push(e) }))
    ])
    return errors
  }

  function clearOcrError() { paused = false; setState({ error: null }) }

  // "Read again": the card goes back to pending with ALL its data; rereadFrom = the previous OCR result, so the
  // new result replaces only values still equal to it (see mergeOcr). A failed read leaves the card untouched.
  async function reread(id) {
    await gateReady
    if (gateClosed()) throw quotaError()   // the UI explains when cards will be read; the card is not changed
    clearOcrError()
    const ok = await tx(async () => {
      const c = await db.cards.get(id)
      if (!c) return false
      const from = c.status === 'done' ? (c.ocrBy === 'gemini' ? c.ocrSnapshot : null) : c.rereadFrom
      const n = { ...c, status: 'pending', ocrError: null, updatedAt: now() }
      if (from) n.rereadFrom = from; else delete n.rereadFrom
      await db.cards.put(n)
      await sync.enqueue(cardPath(id))
      return true
    })
    if (!ok) return
    push()
    return runOcr(id)
  }
  // re-read changed the OCR'd company text and the card's company was derived from the old text -> re-assign
  async function ocrCompanyChanged(cur, merged) {
    const prev = cur.rereadFrom?.companyRaw
    if (!cur.companyId || !prev || normalizeCompany(merged.companyRaw) === normalizeCompany(cur.companyRaw)) return false
    const co = await db.companies.get(cur.companyId)
    return !co || !!matchCompany(prev, [co])
  }

  function dispose() {
    disposed = true
    clearTimeout(gateTimer); gateTimer = null
    controllers.forEach(c => c.abort())
    queue.splice(0).forEach(j => j.resolve())
    setState({ queued: [], runningId: null, aiQueued: [], aiRunningId: null, quotaUntil: null })
    subs.clear()
  }

  // ---- cards ----
  async function createCard({ front, back = null, thumb = '', metPlace = '', metAt = '', tags = [], memo = '' }) {
    const id = newCardId()
    const t = now()
    const card = withValidation(null, {
      id, status: 'pending', ocrBy: null, ocrError: null,
      name: '', nameKana: '', nameLatin: '', companyId: null, companyRaw: '', deptPath: [], title: '', rank: null, reportsTo: null,
      phones: [], emails: [], address: '', website: '', memo, tags, metAt, metPlace,
      hasBack: !!back, thumb, createdAt: t, updatedAt: t
    }, t)
    await tx(async () => {
      await db.images.put({ path: imgPath(id, 'front'), blob: front })
      if (back) await db.images.put({ path: imgPath(id, 'back'), blob: back })
      await db.cards.put(card)
      await sync.enqueue(cardPath(id))
      await sync.enqueue(imgPath(id, 'front'))
      if (back) await sync.enqueue(imgPath(id, 'back'))
    })
    if (autoOcr) { runOcr(id).catch(() => {}); push() }
    return id
  }

  // opts.expectUpdatedAt: write only if the card was not changed since it was read (else throws kind 'changed')
  async function updateCard(id, patch, { expectUpdatedAt } = {}) {
    const next = await tx(async () => {
      const cur = await db.cards.get(id)
      if (!cur) throw new Error(`card not found: ${id}`)
      if (expectUpdatedAt !== undefined && cur.updatedAt !== expectUpdatedAt) throw Object.assign(new Error('card changed'), { kind: 'changed' })
      const t = now()
      let n = { ...cur, ...patch, id, updatedAt: t }
      if (patch.title !== undefined && patch.title !== cur.title && patch.rank === undefined) n.rank = rankFor(patch.title)
      n = withValidation(cur, n, t)
      await db.cards.put(n)
      await sync.enqueue(cardPath(id))
      return n
    })
    push()
    return next
  }

  async function deleteCard(id) {
    controllers.get(id)?.abort()
    const removed = await tx(async () => {
      const cur = await db.cards.get(id)
      if (!cur) return false
      const prev = list(cur.previousImages)
      await db.cards.delete(id)
      await db.images.bulkDelete([imgPath(id, 'front'), imgPath(id, 'back'), ...prev])
      // every image delete waits for the card delete (conflict -> "keep cloud" must find them all, incl. previous
      // images named after another card id)
      const after = { after: [cardPath(id)] }
      await sync.enqueue(cardPath(id), 'delete')
      await sync.enqueue(imgPath(id, 'front'), 'delete', after)
      if (cur.hasBack) await sync.enqueue(imgPath(id, 'back'), 'delete', after)
      for (const p of prev) await sync.enqueue(p, 'delete', after)
      return true
    })
    if (removed) push()
  }

  // ---- duplicates (spec v1.1 §3): overwrite / merge / not duplicate / link ----
  // Each action is ONE transaction (cards, images, companies, outbox). Images are moved by copying the blob to the new
  // path first; the old path is overwritten / deleted only by outbox items queued with `after` = the copies, so sync
  // never replaces or deletes a remote image before its copy was uploaded. A blob that cannot be obtained (not on this
  // device and not downloadable) aborts the whole action with kind 'image_unavailable': nothing is written.
  const notFound = id => Object.assign(new Error(`card not found: ${id}`), { kind: 'notfound' })
  async function blobOf(path) {
    let b = null
    try { b = await sync.getImage(path) } catch { b = null }
    if (!b) throw Object.assign(new Error(`image unavailable: ${path}`), { kind: 'image_unavailable', path })
    return b
  }
  // only a finished card can be overwritten into / merged away: a card still waiting for OCR (or being re-read) would
  // bring unread images and lose the result of the read
  const notReady = c => c.status !== 'done' || !!c.rereadFrom
  const pendingErr = id => Object.assign(new Error(`card not read yet: ${id}`), { kind: 'pending' })
  const abortJobs = (...ids) => ids.forEach(id => controllers.get(id)?.abort())
  async function readPair(a, b, expect = null) {
    if (!a || !b || a === b) throw new Error('two different card ids are required')
    const [ca, cb] = await Promise.all([db.cards.get(a), db.cards.get(b)])
    if (!ca) throw notFound(a)
    if (!cb) throw notFound(b)
    if (Array.isArray(expect) && (ca.updatedAt !== expect[0] || cb.updatedAt !== expect[1])) {
      throw Object.assign(new Error('card changed'), { kind: 'changed' })
    }
    return [ca, cb]
  }
  // inside the tx: the cards must be the ones the blobs were fetched for
  async function rereadPair(a, b, snapA, snapB) {
    const [ca, cb] = [await db.cards.get(a), await db.cards.get(b)]
    if (!ca) throw notFound(a)
    if (!cb) throw notFound(b)
    if (ca.updatedAt !== snapA.updatedAt || cb.updatedAt !== snapB.updatedAt || !!ca.hasBack !== !!snapA.hasBack || !!cb.hasBack !== !!snapB.hasBack) {
      throw Object.assign(new Error('card changed'), { kind: 'changed' })
    }
    return [ca, cb]
  }
  // next free images/<id>-prev-<n>.jpg numbers (after those listed on the card and those stored on this device)
  async function prevPaths(id, card, count) {
    const re = new RegExp(`^images/${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-prev-(\\d+)\\.jpg$`)
    let max = 0
    for (const p of [...list(card.previousImages), ...(await db.images.where('path').startsWith(`images/${id}-prev-`).primaryKeys())]) {
      const m = re.exec(p); if (m) max = Math.max(max, Number(m[1]))
    }
    return Array.from({ length: count }, (_, i) => `images/${id}-prev-${max + 1 + i}.jpg`)
  }
  // other cards' reportsTo / linkedCards / notDuplicateOf and company placeholders: from -> to
  async function repoint(from, to, t) {
    const swap = l => (Array.isArray(l) && l.includes(from) ? unionList(l.map(x => (x === from ? to : x)).filter(x => x !== from)) : l)
    for (const c of await db.cards.toArray()) {
      if (c.id === from || c.id === to) continue
      const n = { ...c }
      if (c.reportsTo === from) n.reportsTo = to
      for (const k of ['linkedCards', 'notDuplicateOf']) if (Array.isArray(c[k]) && c[k].includes(from)) n[k] = swap(c[k]).filter(x => x !== c.id)
      if (sameJson(n, c)) continue
      await db.cards.put(withValidation(c, { ...n, updatedAt: t }, t))
      await sync.enqueue(cardPath(c.id))
    }
    for (const co of await db.companies.toArray()) {
      if (!list(co.placeholders).some(p => p?.reportsTo === from)) continue
      await db.companies.put({ ...co, placeholders: co.placeholders.map(p => (p?.reportsTo === from ? { ...p, reportsTo: to } : p)), updatedAt: t })
      await sync.enqueue(companyPath(co.id))
    }
  }
  // the removed card (record + front/back) — its previousImages now belong to the kept card and stay
  async function removeMerged(id, card, after) {
    await db.cards.delete(id)
    await db.images.bulkDelete([imgPath(id, 'front'), imgPath(id, 'back')])
    await sync.enqueue(cardPath(id), 'delete', { after: [after.card] })
    await sync.enqueue(imgPath(id, 'front'), 'delete', { after: after.images })
    if (card.hasBack) await sync.enqueue(imgPath(id, 'back'), 'delete', { after: after.images })
  }
  const today = t => String(t).slice(0, 10)

  // Option 0 "Overwrite": the old card keeps its id (so links, reportsTo, history stay valid) and takes the printed
  // information of the new card (non-empty values win); the old position goes to `career`, the old images to
  // images/<oldId>-prev-<n>.jpg; the new card is removed. The caller decides which card is the old one.
  // opts.expect: [old.updatedAt, new.updatedAt] the user confirmed -> kind 'changed' when either differs.
  async function overwriteCard(oldId, newId, { expect = null } = {}) {
    const [o0, n0] = await readPair(oldId, newId, expect)
    if (notReady(n0)) throw pendingErr(newId)
    const blobs = {
      oldFront: await blobOf(imgPath(oldId, 'front')), oldBack: o0.hasBack ? await blobOf(imgPath(oldId, 'back')) : null,
      newFront: await blobOf(imgPath(newId, 'front')), newBack: n0.hasBack ? await blobOf(imgPath(newId, 'back')) : null
    }
    const result = await tx(async () => {
      const [o, nw] = await rereadPair(oldId, newId, o0, n0)
      if (notReady(nw)) throw pendingErr(newId)
      const t = now()
      const [pf, pb] = await prevPaths(oldId, o, o.hasBack ? 2 : 1)
      const copies = o.hasBack ? [pf, pb] : [pf]
      // 1. old images -> prev copies; 2. new images over the old paths (after the copies)
      await db.images.put({ path: pf, blob: blobs.oldFront })
      await sync.enqueue(pf)
      if (o.hasBack) { await db.images.put({ path: pb, blob: blobs.oldBack }); await sync.enqueue(pb) }
      await db.images.put({ path: imgPath(oldId, 'front'), blob: blobs.newFront })
      await sync.enqueue(imgPath(oldId, 'front'), 'put', { after: copies })
      if (nw.hasBack) {
        await db.images.put({ path: imgPath(oldId, 'back'), blob: blobs.newBack })
        await sync.enqueue(imgPath(oldId, 'back'), 'put', { after: copies })
      } else if (o.hasBack) {
        await db.images.delete(imgPath(oldId, 'back'))
        await sync.enqueue(imgPath(oldId, 'back'), 'delete', { after: copies })
      }
      // 3. the record
      const rec = overwriteRecord(o, nw, { t, prevImages: copies, careerImage: pf, until: nw.metAt || today(t) })
      await db.cards.put(rec)
      await sync.enqueue(cardPath(oldId))
      // 4. the new card goes; links to it now point to the old one
      const after = { card: cardPath(oldId), images: [...copies, imgPath(oldId, 'front'), ...(nw.hasBack ? [imgPath(oldId, 'back')] : []), cardPath(oldId)] }
      await removeMerged(newId, nw, after)
      await repoint(newId, oldId, t)
      return rec
    })
    abortJobs(oldId, newId)   // after the commit: a failed action leaves running jobs alone
    push()
    return result
  }

  // Option 1 "Merge": keepId stays; per field choices[field] = 'keep' | 'drop' (phones / emails also 'both' = combined)
  // (default: keep's value, empty -> drop's); tags union, memo joined, link / history lists united; keepOldImage
  // (default) -> drop's front AND back kept as images/<keepId>-prev-<n>.jpg.
  // opts.expect: [keep.updatedAt, drop.updatedAt] the user confirmed -> kind 'changed' when either differs.
  async function mergeCards(keepId, dropId, choices = {}, { keepOldImage = true, expect = null } = {}) {
    const [k0, d0] = await readPair(keepId, dropId, expect)
    if (notReady(d0)) throw pendingErr(dropId)
    const dropImgs = keepOldImage ? [await blobOf(imgPath(dropId, 'front')), ...(d0.hasBack ? [await blobOf(imgPath(dropId, 'back'))] : [])] : []
    const result = await tx(async () => {
      const [k, d] = await rereadPair(keepId, dropId, k0, d0)
      if (notReady(d)) throw pendingErr(dropId)
      const t = now()
      const copies = dropImgs.length ? await prevPaths(keepId, k, dropImgs.length) : []
      for (let i = 0; i < copies.length; i++) {
        await db.images.put({ path: copies[i], blob: dropImgs[i] })
        await sync.enqueue(copies[i])
      }
      const rec = mergeRecord(k, d, choices || {}, { t, prevImages: copies })
      await db.cards.put(rec)
      await sync.enqueue(cardPath(keepId))
      await removeMerged(dropId, d, { card: cardPath(keepId), images: [...copies, cardPath(keepId)] })
      await repoint(dropId, keepId, t)
      return rec
    })
    abortJobs(keepId, dropId)
    push()
    return result
  }

  // Options 2 / 3: symmetric, idempotent
  const pairList = key => async (a, b) => {
    await readPair(a, b)
    await tx(async () => {
      const t = now()
      for (const [x, y] of [[a, b], [b, a]]) {
        const c = await db.cards.get(x)
        if (!c) throw notFound(x)
        if (list(c[key]).includes(y)) continue
        await db.cards.put(withValidation(c, { ...c, [key]: [...list(c[key]), y], updatedAt: t }, t))
        await sync.enqueue(cardPath(x))
      }
    })
    push()
  }
  const markNotDuplicate = pairList('notDuplicateOf')
  const linkCards = pairList('linkedCards')

  // ---- companies ----
  // Resolves the company for a card (does not touch the card record). A card that already has a companyId is left alone.
  async function assignCompany(card) {
    if (card.companyId) return card
    if (!normalizeCompany(card.companyRaw)) return { ...card, companyId: null }
    const raw = card.companyRaw
    const hit = matchCompany(raw, await db.companies.toArray())
    if (hit) {
      await tx(async () => {
        const co = await db.companies.get(hit.id)
        if (!co || [co.name, ...(co.aliases || [])].includes(raw)) return
        await db.companies.put({ ...co, aliases: [...(co.aliases || []), raw], updatedAt: now() })
        await sync.enqueue(companyPath(co.id))
      })
      return { ...card, companyId: hit.id }
    }
    const co = { id: newCompanyId(), name: raw, aliases: [], deptAliases: {}, placeholders: [], updatedAt: now() }
    await tx(async () => {
      await db.companies.put(co)
      await sync.enqueue(companyPath(co.id))
    })
    return { ...card, companyId: co.id }
  }

  // Company chosen by name in the edit form: reuses a matching company, else creates one. Returns its id.
  async function createCompany(name) {
    const raw = String(name ?? '').trim()
    if (!normalizeCompany(raw)) throw new Error('empty company name')
    const id = await tx(async () => {
      const hit = matchCompany(raw, await db.companies.toArray())
      if (hit) return hit.id
      const co = { id: newCompanyId(), name: raw, aliases: [], deptAliases: {}, placeholders: [], updatedAt: now() }
      await db.companies.put(co)
      await sync.enqueue(companyPath(co.id))
      return co.id
    })
    push()
    return id
  }

  async function editCompany(companyId, fn) {
    const next = await tx(async () => {
      const co = await db.companies.get(companyId)
      if (!co) throw new Error(`company not found: ${companyId}`)
      const n = { ...fn(co), updatedAt: now() }
      await db.companies.put(n)
      await sync.enqueue(companyPath(companyId))
      return n
    })
    push()
    return next
  }

  async function addPlaceholder(companyId, { name = '', title = '', deptPath = [], rank, reportsTo = null, memo = '' } = {}) {
    const ph = { id: newPlaceholderId(), name, title, deptPath, rank: rank ?? rankFor(title), reportsTo, memo }
    await editCompany(companyId, co => ({ ...co, placeholders: [...(co.placeholders || []), ph] }))
    return ph.id
  }
  const updatePlaceholder = (companyId, phId, patch) =>
    editCompany(companyId, co => ({ ...co, placeholders: (co.placeholders || []).map(p => p.id === phId ? { ...p, ...patch, id: phId } : p) }))
  // other placeholders reporting to the removed one fall back to the inferred boss
  const removePlaceholder = (companyId, phId) =>
    editCompany(companyId, co => ({
      ...co,
      placeholders: (co.placeholders || []).filter(p => p.id !== phId).map(p => (p.reportsTo === phId ? { ...p, reportsTo: null } : p))
    }))
  // from: the dept node's source keys (path-qualified, scoped to that branch) or a bare name (every level)
  const setDeptAlias = (companyId, from, to) =>
    editCompany(companyId, co => ({ ...co, deptAliases: withDeptAlias(co.deptAliases, from, to) }))
  // the old name stays an alias, so cards printed with it still match this company
  const renameCompany = (companyId, name) => editCompany(companyId, co => {
    const n = String(name ?? '').trim()
    if (!n) throw new Error('empty company name')
    const aliases = co.aliases || []
    const keep = co.name && co.name !== n && !aliases.includes(co.name) ? [...aliases, co.name] : aliases
    return { ...co, name: n, aliases: keep.filter(a => a !== n) }
  })

  return {
    ocrState, idle, dispose, clearOcrError, clearQuotaGate, quotaGate, device, createCard, runOcr, reread, processPending, validateAi, createCompany, updateCard, deleteCard, assignCompany,
    addPlaceholder, updatePlaceholder, removePlaceholder, setDeptAlias, renameCompany,
    overwriteCard, mergeCards, markNotDuplicate, linkCards
  }
}

// ---- duplicate actions: record building (pure) ----
const list = v => (Array.isArray(v) ? v : [])
const empty = v => v == null || v === '' || (Array.isArray(v) && v.length === 0) ||
  (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)
const OCR_KEYS = ['status', 'ocrBy', 'ocrError', 'rereadFrom']
// handled explicitly; every other key (printed-card fields, future fields) follows the field rule
const SPECIAL = new Set(['id', 'createdAt', 'updatedAt', 'validation', 'tags', 'memo', 'career', 'previousImages', 'notDuplicateOf',
  'linkedCards', 'reportsTo', 'hasBack', 'thumb', 'companyId', 'ocrLock', ...OCR_KEYS])
// every card field must be in one of these two lists (test): printed fields follow the overwrite / merge field rules
export const PRINTED_FIELDS = ['name', 'nameKana', 'nameLatin', 'companyRaw', 'deptPath', 'title', 'rank', 'phones', 'emails', 'address', 'website',
  'ocrSnapshot', 'metAt', 'metPlace']
export const SPECIAL_FIELDS = [...SPECIAL]
const MEMO_SEP = '\n—\n'
export function joinMemo(...memos) {
  const parts = []
  for (const m of memos) for (const p of String(m ?? '').split(MEMO_SEP)) { const s = p.trim(); if (s && !parts.includes(s)) parts.push(s) }
  return parts.join(MEMO_SEP)
}
const otherIds = (ids, ...self) => unionList(...ids).filter(x => !self.includes(x))
// validation of the written record: from the side whose AI result is kept (marked stale when its projection differs)
function validated(src, rec, t) {
  const v = src?.validation && typeof src.validation === 'object' ? src.validation : undefined
  const next = { ...rec }
  if (v) next.validation = v; else delete next.validation
  return withValidation(src, next, t)
}
// old position -> career entry; none when company, department and title did not change (a rescan)
const samePos = (o, n) => (o.companyId || null) === (n.companyId || null) && sameJson(list(o.deptPath), list(n.deptPath)) && (o.title || '') === (n.title || '')
// Entries without `kind` are position changes; { kind: 'info', until, image, replaced } keeps printed values that an
// overwrite replaced while the position stayed the same (nothing on the old card is lost).
export function careerEntry(o, rec, until, image, replaced = null) {
  const hasReplaced = !!replaced && Object.keys(replaced).length > 0
  if ((!o.companyId && empty(o.deptPath) && !o.title) || samePos(o, rec)) {
    return hasReplaced ? { kind: 'info', until, image: image || null, replaced } : null
  }
  const e = { until, companyId: o.companyId || null, deptPath: list(o.deptPath), title: o.title || '', rank: o.rank ?? null, image: image || null }
  if (replaced && Object.keys(replaced).length) e.replaced = replaced
  return e
}
// phones / emails of both cards: newer first, deduplicated by normalised value (digits / lowercase), types kept
const phoneKey = p => { const v = String((p && typeof p === 'object' ? p.value : p) ?? ''); const d = normMobile(v) || v.normalize('NFKC').replace(/\D/g, ''); return d || v.trim() }
const emailKey = e => String(e ?? '').normalize('NFKC').trim().toLowerCase()
function unionBy(key, ...lists) {
  const seen = new Set(), out = []
  for (const l of lists) for (const x of list(l)) { const k = key(x); if (!k || seen.has(k)) continue; seen.add(k); out.push(x) }
  return out
}
// overwritten values that differed (kept in the career entry, so nothing printed on the old card is lost)
const REPLACED = ['name', 'nameKana', 'nameLatin', 'companyRaw', 'address', 'website']
export function overwriteRecord(o, nw, { t, prevImages = [], careerImage = null, until }) {
  const rec = { ...o }
  for (const k of Object.keys(nw)) if (!SPECIAL.has(k) && !empty(nw[k])) rec[k] = nw[k]
  // position: department and title move together (a new card printing only one of them is the new position)
  if (!empty(nw.deptPath) || !empty(nw.title)) {
    rec.deptPath = list(nw.deptPath); rec.title = nw.title || ''
    rec.rank = nw.rank ?? rankFor(nw.title || '')
  }
  rec.phones = unionBy(phoneKey, nw.phones, o.phones)
  rec.emails = unionBy(emailKey, nw.emails, o.emails)
  if (nw.status === 'done') for (const k of OCR_KEYS) { if (k in nw) rec[k] = nw[k]; else delete rec[k] }
  rec.companyId = nw.companyId || o.companyId || null
  const replaced = {}
  for (const k of REPLACED) if (!empty(o[k]) && !sameJson(o[k], rec[k])) replaced[k] = o[k]
  const career = careerEntry(o, rec, until, careerImage, replaced)
  Object.assign(rec, {
    id: o.id, createdAt: o.createdAt, updatedAt: t,
    tags: unionList(o.tags, nw.tags), memo: joinMemo(o.memo, nw.memo),
    thumb: nw.thumb || o.thumb || '', hasBack: !!nw.hasBack,
    reportsTo: samePos(o, rec) && o.reportsTo !== nw.id ? (o.reportsTo ?? null) : null,   // unchanged position keeps the boss; a new one is inferred again by the org chart
    previousImages: unionList(o.previousImages, prevImages, nw.previousImages),
    career: unionCareer(o.career, nw.career, career ? [career] : []),
    notDuplicateOf: otherIds([o.notDuplicateOf, nw.notDuplicateOf], o.id, nw.id),
    linkedCards: otherIds([o.linkedCards, nw.linkedCards], o.id, nw.id)
  })
  delete rec.ocrLock   // a lock is per device / per read, never carried into a finished record
  const hasNewAi = nw.validation?.ai && typeof nw.validation.ai === 'object'
  return validated(hasNewAi ? nw : o, rec, t)
}
export function mergeRecord(k, d, choices, { t, prevImages = [] }) {
  const rec = { ...k }
  // phones / emails may also take 'both': the two lists combined (keep's first, deduplicated like overwrite)
  const both = f => (f === 'phones' ? unionBy(phoneKey, k.phones, d.phones) : unionBy(emailKey, k.emails, d.emails))
  const pick = f => (choices[f] === 'both' && (f === 'phones' || f === 'emails') ? both(f)
    : choices[f] === 'drop' ? d[f] : choices[f] === 'keep' ? k[f] : (empty(k[f]) ? d[f] : k[f]))
  for (const f of new Set([...Object.keys(k), ...Object.keys(d)])) {
    if (SPECIAL.has(f) && f !== 'reportsTo' && f !== 'companyId') continue
    if (f === 'ocrSnapshot') continue
    const v = pick(f)
    if (v === undefined) delete rec[f]; else rec[f] = v
  }
  // rank follows the chosen title unless chosen itself
  if (!choices.rank && choices.title) rec.rank = choices.title === 'drop' ? d.rank ?? rankFor(d.title) : k.rank ?? null
  if (rec.reportsTo === k.id || rec.reportsTo === d.id) rec.reportsTo = null
  delete rec.ocrLock
  Object.assign(rec, {
    id: k.id, createdAt: k.createdAt, updatedAt: t,
    tags: unionList(k.tags, d.tags), memo: joinMemo(k.memo, d.memo),
    previousImages: unionList(k.previousImages, prevImages, d.previousImages),
    career: unionCareer(k.career, d.career),
    notDuplicateOf: otherIds([k.notDuplicateOf, d.notDuplicateOf], k.id, d.id),
    linkedCards: otherIds([k.linkedCards, d.linkedCards], k.id, d.id)
  })
  return validated(k, rec, t)
}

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

// validateAi(card, { signal }) -> { model, results, sources } (services/validateAi.js validateCardAi, bound to a locale).
// Without it no AI validation is queued or written.
export function createRepo({ db, sync, gemini, validateAi: validator = null, now = () => new Date().toISOString(), autoOcr = true }) {
  const push = () => { try { Promise.resolve(sync.push()).catch(() => {}) } catch { /* ignore */ } }
  const tx = fn => db.transaction('rw', db.cards, db.companies, db.images, db.outbox, db.conflicts, fn)

  // ---- OCR / AI-validation state (observable) ----
  let state = { runningId: null, queued: [], error: null, aiRunningId: null, aiQueued: [] }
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
    const card = await db.cards.get(id)
    if (disposed) return
    if (!card || card.status !== 'pending') return
    const ctl = new AbortController()
    controllers.set(id, ctl)
    setState({ runningId: id })
    try {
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
        const n = withValidation(c2, { ...mergeOcr(c2, ocr), companyId: co || null, updatedAt: t }, t)
        if (validator) n.validation = { ...n.validation, ai: pendingAi(n.validation.ai, t) }
        await db.cards.put(n)
        await sync.enqueue(cardPath(id))
        return true
      })
      if (saved) { if (state.error) setState({ error: null }); push(); runAi(id).catch(() => {}) }
    } catch (e) {
      if (ctl.signal.aborted) return
      const kind = e?.kind || 'unknown'
      try {
        const wrote = await tx(async () => {
          const c = await db.cards.get(id)
          if (!c || c.status !== 'pending' || c.ocrError === kind) return false
          await db.cards.put({ ...c, ocrError: kind, updatedAt: now() })
          await sync.enqueue(cardPath(id))
          return true
        })
        if (wrote) push()
      } catch { /* best effort: the card stays pending and is retried */ }
      if (FATAL.has(kind)) { paused = true; setState({ error: kind }); throw e }
    } finally {
      controllers.delete(id)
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
    controllers.forEach(c => c.abort())
    queue.splice(0).forEach(j => j.resolve())
    setState({ queued: [], runningId: null, aiQueued: [], aiRunningId: null })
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
      await db.cards.delete(id)
      await db.images.bulkDelete([imgPath(id, 'front'), imgPath(id, 'back')])
      await sync.enqueue(cardPath(id), 'delete')
      await sync.enqueue(imgPath(id, 'front'), 'delete')
      if (cur.hasBack) await sync.enqueue(imgPath(id, 'back'), 'delete')
      return true
    })
    if (removed) push()
  }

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
    ocrState, idle, dispose, clearOcrError, createCard, runOcr, reread, processPending, validateAi, createCompany, updateCard, deleteCard, assignCompany,
    addPlaceholder, updatePlaceholder, removePlaceholder, setDeptAlias, renameCompany
  }
}

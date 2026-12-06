// src/services/gemini.js
import { matchTitle } from '../lib/rank.js'
import { sameValue } from '../lib/values.js'
import { isDailyQuotaBody } from '../lib/quota.js'
// daily: a 'quota' error whose body says a per-day limit was exceeded (see lib/quota.js); per-minute 429s are not
export class GeminiError extends Error { constructor(kind, status, message, daily = false) { super(message); this.kind = kind; this.status = status; if (daily) this.daily = true } }
const STR = { type: 'STRING' }
export const OCR_SCHEMA = {
  type: 'OBJECT',
  properties: {
    name: STR, nameKana: STR, nameLatin: STR, companyRaw: STR,
    deptPath: { type: 'ARRAY', items: STR }, title: STR, rank: { type: 'INTEGER' },
    phones: { type: 'ARRAY', items: { type: 'OBJECT', properties: { type: { type: 'STRING', enum: ['mobile', 'office', 'fax'] }, value: STR }, required: ['type', 'value'] } },
    emails: { type: 'ARRAY', items: STR }, address: STR, website: STR
  },
  required: ['name', 'companyRaw', 'deptPath', 'title', 'rank', 'phones', 'emails']
}
export const OCR_PROMPT = `You read a business card photo (front, optional back) and return JSON only.
Rules:
- Keep text in the original script (Japanese/Vietnamese/English). Do not translate.
- name: person's full name as printed. nameKana: hiragana reading ONLY for Japanese names (furigana printed or confidently inferable); for any other name use "". nameLatin: romanized name if printed, else "".
- companyRaw: company name exactly as printed.
- deptPath: department split from top level to lowest, e.g. "営業本部 第一営業部 1課" → ["営業本部","第一営業部","1課"]. Do NOT include the job title.
- title: job title only (e.g. "課長"), without department.
- rank: 1 chairman/president/CEO; 2 board/officers/VP/vice president; 3 division/branch head, director; 4 department head (部長, trưởng phòng); 5 section head (課長, manager); 6 team lead (係長, 主任); 7 staff/none.
- phones: type mobile for 携帯/mobile/di động/DĐ, Japanese numbers starting 070/080/090, and Vietnamese mobile numbers (+84 3x/5x/7x/8x/9x or 03x/05x/07x/08x/09x); Japanese 050 IP phones are office; fax for FAX; otherwise office.
- Unknown fields: "" or [].`

// flash-lite last: answers when the flash models hang or are overloaded (2026-12-06: flash timed out, lite ~2 s)
export const DEFAULT_MODELS = ['gemini-3.8-flash', 'gemini-flash-latest', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest']
// OCR answers in seconds; a model that has not answered by then is hung -> next model sooner
export const OCR_TIMEOUT_MS = 40000
// Reduce "thinking" for speed (OCR needs no reasoning). Sent only when the model accepts it.
export const THINKING_CONFIG = { thinkingLevel: 'low' }
const MISSING = /not found|no longer available|not supported for generateContent/i
const BUSY = /high demand|overloaded/i
// 400 messages meaning "JSON mode cannot be combined with tools on this model"
const JSON_MODE = /mime ?type|response_?schema|response_mime|json mode|controlled generation|structured output/i
const sleepMs = ms => new Promise(r => setTimeout(r, ms))

// Classify a Google API error. Kinds: auth, region, busy, quota, model, bad_request, other
// (plus network / timeout / aborted / bad_response raised elsewhere).
export function classifyError(status, body, statusText = '') {
  const e = body?.error || {}
  const msg = e.message || statusText || ''
  const st = String(e.status || '')
  const reasons = (Array.isArray(e.details) ? e.details : []).map(d => d?.reason)
  let kind
  if (/location is not supported/i.test(msg)) kind = 'region'
  else if (reasons.includes('API_KEY_INVALID') || /API key (not valid|expired)/i.test(msg) || status === 401 || status === 403 || st === 'PERMISSION_DENIED' || st === 'UNAUTHENTICATED') kind = 'auth'
  else if ([500, 502, 503, 504].includes(status) || ['UNAVAILABLE', 'INTERNAL', 'DEADLINE_EXCEEDED'].includes(st) || BUSY.test(msg)) kind = 'busy'
  else if (status === 429 || st === 'RESOURCE_EXHAUSTED') kind = 'quota'
  else if (status === 404 || st === 'NOT_FOUND' || MISSING.test(msg)) kind = 'model'
  else if (status === 400) kind = 'bad_request'
  else kind = 'other'
  return new GeminiError(kind, status, msg, kind === 'quota' && isDailyQuotaBody(body))
}

function makeSignal(user, timeoutMs) {
  const t = AbortSignal.timeout(timeoutMs)
  if (!user) return t
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([user, t])
  const ac = new AbortController()
  const fire = s => () => ac.abort(s.reason)
  if (user.aborted) ac.abort(user.reason)
  else { user.addEventListener('abort', fire(user), { once: true }); t.addEventListener('abort', fire(t), { once: true }) }
  return ac.signal
}

export function createGemini({ key, model, fetch = globalThis.fetch.bind(globalThis), sleep = sleepMs, retryDelay = 2000, timeoutMs = 150000 }) {
  const base = 'https://generativelanguage.googleapis.com/v1beta'
  const models = Array.isArray(model) && model.length ? model : model ? [model] : DEFAULT_MODELS
  const noThinking = new Set()
  const noJsonMode = new Set()
  async function call(url, init, userSignal, ms = timeoutMs) {
    if (userSignal?.aborted) throw new GeminiError('aborted', 0, 'aborted')
    let r
    try { r = await fetch(url, { ...init, signal: makeSignal(userSignal, Math.min(timeoutMs, ms ?? Infinity)), headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' } }) }
    catch (e) {
      if (userSignal?.aborted) throw new GeminiError('aborted', 0, 'aborted')
      if (e?.name === 'TimeoutError') throw new GeminiError('timeout', 0, 'request timed out')
      throw new GeminiError('network', 0, e?.message || String(e))
    }
    if (r.ok) return r.json()
    throw classifyError(r.status, await r.json().catch(() => null), r.statusText)
  }
  // One generateContent call on model m. body = request body (generationConfig may be absent).
  // Per-model fallbacks on a 400: drop thinkingConfig; drop JSON mode (responseMimeType + responseSchema) when
  // the model rejects it together with tools (the caller then parses JSON from text).
  async function generate(m, body, { thinking, signal, timeoutMs: ms }) {
    const gc = { ...(body.generationConfig || {}) }
    if (thinking && !noThinking.has(m)) gc.thinkingConfig = THINKING_CONFIG
    if (noJsonMode.has(m)) { delete gc.responseMimeType; delete gc.responseSchema }
    const b = { ...body, generationConfig: gc }
    try { return await call(`${base}/models/${m}:generateContent`, { method: 'POST', body: JSON.stringify(b) }, signal, ms) }
    catch (e) {
      if (e.status !== 400) throw e
      if (gc.thinkingConfig && /thinking/i.test(e.message)) { noThinking.add(m); return generate(m, body, { thinking, signal, timeoutMs: ms }) }
      if (gc.responseMimeType && b.tools && JSON_MODE.test(e.message)) { noJsonMode.add(m); return generate(m, body, { thinking, signal, timeoutMs: ms }) }
      throw e
    }
  }
  async function withRetry(m, body, opts) {
    try { return await generate(m, body, opts) }
    catch (e) { if (e.kind !== 'busy') throw e; await sleep(retryDelay); return generate(m, body, opts) }
  }
  // Shared plumbing (OCR + AI validation): model fallback list, one retry on busy, timeout, abort.
  // parse(json, model) throws GeminiError('bad_response') for an unusable answer (-> next model).
  // nextOnBadRequest: a 400 bad_request (not auth/region) tries the next model too (AI validation: a model may not
  // support grounding); the last one is thrown when every model failed. Resolves { value, model }.
  async function callGemini({ body, parse, thinking = false, signal, nextOnBadRequest = false, timeoutMs: ms }) {
    let busy = null, quota = null, net = null, last = null, allDaily = true
    for (const m of models) {
      try { return { value: parse(await withRetry(m, body, { thinking, signal, timeoutMs: ms }), m), model: m } }
      catch (e) {
        // daily = every model that answered (a missing model did not) failed with a per-day quota error
        if (e.kind !== 'model' && !(e.kind === 'quota' && e.daily)) allDaily = false
        if (e.kind === 'busy' || e.kind === 'timeout') busy = e // timeout: next model, never retried on the same one
        else if (e.kind === 'quota') quota = e // quotas are per model: try the next one
        else if (e.kind === 'network') net = e // a hung request the browser/OS dropped: try the next model
        else if (e.kind !== 'model' && e.kind !== 'bad_response' && !(nextOnBadRequest && e.kind === 'bad_request')) throw e
        last = e
      }
    }
    if (busy) throw busy.kind === 'busy' ? busy : new GeminiError('busy', 0, busy.message)
    // daily only when every answering model said "per day" (a per-minute 429, bad response, ... = retry soon)
    if (quota) throw new GeminiError('quota', quota.status, quota.message, allDaily && !!quota.daily)
    if (net) throw net
    throw last
  }
  function parse(j) {
    const c = j?.candidates?.[0]
    const text = c?.content?.parts?.map(p => p.text || '').join('')
    if (!text || (c.finishReason && !['STOP', 'MAX_TOKENS'].includes(c.finishReason))) throw new GeminiError('bad_response', 200, 'empty or blocked response')
    let out
    try { out = sanitizeOcr(JSON.parse(text)) } catch { throw new GeminiError('bad_response', 200, 'unparseable response') }
    if (!out.name && !out.companyRaw && !out.phones.length && !out.emails.length) throw new GeminiError('bad_response', 200, 'nothing recognised')
    return out
  }
  return {
    models,
    callGemini,
    ping: () => call(`${base}/models?pageSize=1`, { method: 'GET' }),
    async extract(images, { signal } = {}) {
      const parts = [{ text: OCR_PROMPT }]
      images.forEach((i, n) => parts.push({ text: `Image ${n + 1} = ${n === 0 ? 'front' : 'back'}` }, { inlineData: { mimeType: i.mimeType, data: i.data } }))
      const body = { contents: [{ role: 'user', parts }], generationConfig: { responseMimeType: 'application/json', responseSchema: OCR_SCHEMA, temperature: 0 } }
      return (await callGemini({ body, parse, thinking: true, signal, timeoutMs: OCR_TIMEOUT_MS })).value
    }
  }
}
const s = v => (typeof v === 'string' ? v.trim() : '')
const arr = v => (Array.isArray(v) ? v : [])
export function sanitizeOcr(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new TypeError('OCR result is not an object')
  const title = s(o.title)
  const n = Number(o.rank)
  const modelRank = Number.isInteger(n) && n >= 1 && n <= 7 ? n : null
  const m = matchTitle(title)
  const rank = m.entry ? m.entry.rank : (modelRank ?? m.rank) // dictionary wins over the model
  return {
    name: s(o.name), nameKana: s(o.nameKana), nameLatin: s(o.nameLatin), companyRaw: s(o.companyRaw),
    deptPath: arr(o.deptPath).map(s).filter(Boolean), title, rank,
    phones: arr(o.phones).map(p => ({ type: ['mobile', 'office', 'fax'].includes(p?.type) ? p.type : 'office', value: s(p?.value) })).filter(p => p.value),
    emails: arr(o.emails).map(s).filter(Boolean), address: s(o.address), website: s(o.website)
  }
}
export const OCR_FIELDS = ['name', 'nameKana', 'nameLatin', 'companyRaw', 'deptPath', 'title', 'rank', 'phones', 'emails', 'address', 'website']
const empty = v => v == null || v === '' || (Array.isArray(v) && v.length === 0)
// Pending cards must be created with `rank: null` (not 7) so the OCR rank can fill it.
// ocrSnapshot keeps the raw OCR output for later "AI-filled" badges.
// On a re-read (card.rereadFrom = the previous ocrSnapshot) a field that still holds the previous OCR value is
// replaced too; fields the user edited are kept. rereadFrom is removed.
export function mergeOcr(card, ocr) {
  const { rereadFrom, ...out } = card
  const stale = f => rereadFrom && typeof rereadFrom === 'object' && !empty(rereadFrom[f]) && sameValue(card[f], rereadFrom[f])
  for (const f of OCR_FIELDS) if ((empty(card[f]) || stale(f)) && !empty(ocr[f])) out[f] = ocr[f]
  const ocrSnapshot = Object.fromEntries(OCR_FIELDS.map(f => [f, ocr[f]]))
  return { ...out, status: 'done', ocrBy: 'gemini', ocrError: null, ocrSnapshot }
}

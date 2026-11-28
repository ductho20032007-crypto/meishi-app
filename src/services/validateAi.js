// src/services/validateAi.js — AI validation A1–A7 (spec §2): Gemini + Google Search grounding.
// Privacy: the request is built ONLY from aiProjection(card) (company-level fields, email DOMAINS, office/fax numbers);
// person names, mobiles, email local parts, memo, tags and images are never sent.
import { aiProjection } from '../lib/validationState.js'
import { GeminiError } from './gemini.js'

export const AI_CODES = ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7']
export const AI_LEVELS = ['ok', 'warn', 'error', 'unknown']
export const AI_RESULT_FIELDS = ['company', 'website', 'emails', 'address', 'phones', 'deptPath']
// A1–A6 check one field each; A7 (suspected OCR misread) may concern any of them
const CODE_FIELD = { A1: 'company', A2: 'website', A3: 'emails', A4: 'address', A5: 'phones', A6: 'deptPath' }
const LANG = { ja: 'Japanese', vi: 'Vietnamese', en: 'English' }
const MAX_MESSAGE = 500, MAX_SUGGESTION = 300, MAX_TITLE = 200, MAX_SOURCES = 5, MAX_ALL_SOURCES = 20, MAX_RESULTS = 30

const STR = { type: 'STRING' }
export const AI_SCHEMA = {
  type: 'OBJECT',
  properties: {
    results: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          code: { type: 'STRING', enum: AI_CODES }, field: { type: 'STRING', enum: AI_RESULT_FIELDS },
          level: { type: 'STRING', enum: AI_LEVELS }, message: STR, suggestion: { type: 'STRING', nullable: true },
          sources: { type: 'ARRAY', items: { type: 'OBJECT', properties: { title: STR, url: STR } } }
        },
        required: ['code', 'field', 'level', 'message']
      }
    }
  },
  required: ['results']
}

export function aiPrompt(locale) {
  const lang = LANG[locale] || LANG.en
  return `You verify the company information printed on a business card, using Google Search.
You receive ONLY company-level data (JSON below). Never search for, guess or mention any individual person.
Checks (one result per check that has data; skip a check whose field is absent):
- A1 field "company": the company exists; its official/legal name and standard spelling.
- A2 field "website": the website is the company's official site.
- A3 field "emails": each email domain is a domain the company actually uses.
- A4 field "address": the address exists, matches a published head office/branch, and the postal code matches the address.
- A5 field "phones": the office/fax numbers match published main/branch numbers.
- A6 field "deptPath": the departments appear in the company's public organisation (not found = "unknown", not an error).
- A7 (field = the affected field): a value looks like an OCR misread (e.g. 0/O, 1/l, rn/m, a wrong kanji) - give the corrected value.
Levels: "ok" = confirmed by a source; "warn" = differs slightly or is doubtful; "error" = clearly wrong per a reliable source;
"unknown" = not enough information found. Be conservative: use "unknown" when nothing reliable is found and never invent facts,
names, numbers or URLs.
"message": one or two short sentences in ${lang}. "suggestion": the corrected value for the field as it should be written
on the card (a single string; for emails/phones the corrected domain or number), or null. "sources": web pages you relied on
({"title","url"}, https only), or [].
Output JSON only, no prose, exactly:
{"results":[{"code":"A1","field":"company","level":"ok|warn|error|unknown","message":"...","suggestion":null,"sources":[{"title":"...","url":"https://..."}]}]}`
}

const nonEmpty = v => (Array.isArray(v) ? v.length > 0 : !!v)
// the projection without empty fields (what is sent)
function payload(card) {
  return Object.fromEntries(Object.entries(aiProjection(card)).filter(([, v]) => nonEmpty(v)))
}
export const hasAiData = card => Object.keys(payload(card)).length > 0

export function buildAiRequest(card, { locale } = {}) {
  const data = payload(card)
  return {
    contents: [{ role: 'user', parts: [{ text: `${aiPrompt(locale)}\n\nCompany data (JSON):\n${JSON.stringify(data, null, 1)}` }] }],
    tools: [{ googleSearch: {} }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: AI_SCHEMA }
  }
}

// First complete {...} block in a model answer (``` fences and surrounding prose allowed), or null.
export function extractJson(text) {
  const t = String(text ?? '')
  try { return JSON.parse(t.trim()) } catch { /* fall through */ }
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenced) { try { return JSON.parse(fenced[1].trim()) } catch { /* fall through */ } }
  for (let start = t.indexOf('{'); start >= 0; start = t.indexOf('{', start + 1)) {
    let depth = 0, inStr = false, esc = false
    for (let i = start; i < t.length; i++) {
      const ch = t[i]
      if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue }
      if (ch === '"') inStr = true
      else if (ch === '{') depth++
      else if (ch === '}' && --depth === 0) {
        try { return JSON.parse(t.slice(start, i + 1)) } catch { break }
      }
    }
  }
  return null
}

const str = v => (typeof v === 'string' ? v.trim() : '')
const bad = msg => new GeminiError('bad_response', 200, msg)
function httpsUrl(u) {
  const s = str(u)
  if (!s) return null
  try { const x = new URL(s); return x.protocol === 'https:' ? x.href : null } catch { return null }
}
function sanitizeSources(list, max) {
  const out = [], seen = new Set()
  for (const s of Array.isArray(list) ? list : []) {
    const url = httpsUrl(s?.url ?? s?.uri)
    if (!url || seen.has(url)) continue
    seen.add(url)
    out.push({ title: str(s.title).slice(0, MAX_TITLE) || new URL(url).hostname, url })
    if (out.length >= max) break
  }
  return out
}

// Model JSON (+ grounding chunks) -> { results, sources }. Throws GeminiError('bad_response') for garbled answers.
export function sanitizeAiResult(obj, groundingChunks = []) {
  const raw = Array.isArray(obj) ? obj : obj && typeof obj === 'object' ? obj.results : undefined
  if (!Array.isArray(raw)) throw bad('no results list')
  const results = []
  for (const r of raw) {
    if (!r || typeof r !== 'object' || !AI_CODES.includes(r.code) || !AI_LEVELS.includes(r.level)) continue
    const field = CODE_FIELD[r.code] || (AI_RESULT_FIELDS.includes(r.field) ? r.field : null)
    if (!field) continue
    const sug = str(r.suggestion)
    results.push({
      code: r.code, field, level: r.level,
      message: str(r.message).slice(0, MAX_MESSAGE),
      suggestion: sug && sug.length <= MAX_SUGGESTION ? sug : null,
      sources: sanitizeSources(r.sources, MAX_SOURCES)
    })
    if (results.length >= MAX_RESULTS) break
  }
  if (raw.length && !results.length) throw bad('no valid result')
  const grounding = (Array.isArray(groundingChunks) ? groundingChunks : []).map(c => c?.web).filter(Boolean)
  const sources = sanitizeSources([...grounding, ...results.flatMap(r => r.sources)], MAX_ALL_SOURCES)
  return { results, sources }
}

// generateContent JSON -> { results, sources }
export function parseAiResponse(json) {
  const c = json?.candidates?.[0]
  const text = (c?.content?.parts || []).filter(p => !p?.thought).map(p => p?.text || '').join('')
  if (!text || (c.finishReason && !['STOP', 'MAX_TOKENS'].includes(c.finishReason))) throw bad('empty or blocked response')
  const obj = extractJson(text)
  if (obj == null) throw bad('unparseable response')
  return sanitizeAiResult(obj, c.groundingMetadata?.groundingChunks)
}

// One AI validation with the gemini instance's fallback models / retry / timeout. Resolves { model, results, sources };
// a card without company-level data resolves empty without any request. Rejects with a GeminiError (kind).
export async function validateCardAi(gemini, card, { locale, signal } = {}) {
  if (!hasAiData(card)) return { model: null, results: [], sources: [] }
  const { value, model } = await gemini.callGemini({ body: buildAiRequest(card, { locale }), parse: parseAiResponse, signal })
  return { model, ...value }
}

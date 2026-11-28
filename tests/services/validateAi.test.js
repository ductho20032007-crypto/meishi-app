import { describe, it, expect, vi } from 'vitest'
import { createGemini } from '../../src/services/gemini.js'
import { buildAiRequest, extractJson, sanitizeAiResult, parseAiResponse, validateCardAi, hasAiData } from '../../src/services/validateAi.js'

// fictional card
const CARD = {
  id: 'c1', status: 'done', name: '山田 太郎', nameKana: 'やまだ たろう', nameLatin: 'Taro Yamada', title: '課長', rank: 5,
  companyRaw: 'ABC商事株式会社', deptPath: ['営業本部', '第一営業部'], website: 'https://www.abc-shoji.example.jp',
  emails: ['yamada.taro@abc-shoji.example.jp', 'SECRETLOCAL@Mail.ABC-shoji.example.jp'],
  phones: [{ type: 'mobile', value: '090-1111-2222' }, { type: 'office', value: '03-1234-5678' }, { type: 'fax', value: '03-1234-5679' }],
  address: '〒100-0001 東京都千代田区千代田1-1-1', memo: 'MEMO-PRIVATE-NOTE', tags: ['TAG-PRIVATE'], metPlace: 'PLACE-PRIVATE',
  thumb: 'data:image/jpeg;base64,THUMBPRIVATEDATA', hasBack: true, reportsTo: 'c0-PRIVATE-REF'
}
const resp = (text, extra = {}) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP', ...extra }] }), { status: 200 })
const err = (status, message, extra = {}) => new Response(JSON.stringify({ error: { message, ...extra } }), { status })
const modelOf = c => c[0].match(/models\/([^:]+):/)[1]
const R = (o = {}) => ({ code: 'A1', field: 'company', level: 'ok', value: null, message: 'exists', suggestion: null, sources: [], ...o })

describe('buildAiRequest', () => {
  it('contains only company-level data (no person, mobile, email local part, memo, tags, images)', () => {
    const body = buildAiRequest(CARD, { locale: 'ja' })
    const s = JSON.stringify(body)
    for (const bad of ['山田', '太郎', 'やまだ', 'たろう', 'Taro', 'Yamada', 'yamada', '課長', '090-1111-2222', '09011112222', '1111-2222',
      'SECRETLOCAL', 'secretlocal', 'MEMO-PRIVATE', 'TAG-PRIVATE', 'PLACE-PRIVATE', 'THUMBPRIVATEDATA', 'inlineData', 'c0-PRIVATE-REF']) {
      expect(s, bad).not.toContain(bad)
    }
    for (const good of ['ABC商事株式会社', 'abc-shoji.example.jp', 'mail.abc-shoji.example.jp', '03-1234-5678', '03-1234-5679', '東京都千代田区千代田1-1-1', '営業本部', '第一営業部', 'https://www.abc-shoji.example.jp']) {
      expect(s, good).toContain(good)
    }
    expect(body.tools).toEqual([{ googleSearch: {} }])
    expect(body.generationConfig.responseMimeType).toBe('application/json')
  })
  it('writes the messages language from the UI locale; empty fields are left out', () => {
    expect(JSON.stringify(buildAiRequest(CARD, { locale: 'vi' }))).toContain('Vietnamese')
    expect(JSON.stringify(buildAiRequest(CARD, { locale: 'en' }))).toContain('English')
    const text = buildAiRequest({ companyRaw: 'X Corp', phones: [{ type: 'mobile', value: '0912345678' }] }, { locale: 'ja' }).contents[0].parts[0].text
    expect(text).toContain('Japanese')
    expect(text).not.toContain('0912345678')
    expect(JSON.parse(text.split('Company data (JSON):')[1])).toEqual({ companyRaw: 'X Corp' })
  })
  it('hasAiData is false when the card has no company-level data', () => {
    expect(hasAiData({ name: 'A', phones: [{ type: 'mobile', value: '090' }], emails: [] })).toBe(false)
    expect(hasAiData({ emails: ['a@x.jp'] })).toBe(true)
  })
})

describe('extractJson', () => {
  it('parses bare, fenced and embedded JSON', () => {
    expect(extractJson('{"results":[]}')).toEqual({ results: [] })
    expect(extractJson('```json\n{"results":[1]}\n```')).toEqual({ results: [1] })
    expect(extractJson('Here you go:\n{"results":[{"message":"a } b {"}]}\nThanks {x}')).toEqual({ results: [{ message: 'a } b {' }] })
    expect(extractJson('nothing here')).toBe(null)
    expect(extractJson('{"results":[')).toBe(null)
  })
})

describe('sanitizeAiResult', () => {
  it('keeps allowed codes / levels, canonical fields, trims long text, https-only deduped sources (max 5)', () => {
    const many = Array.from({ length: 8 }, (_, i) => ({ title: `t${i}`, url: `https://s${i}.example.com/` }))
    const out = sanitizeAiResult({
      results: [
        R({ message: ' ok ', sources: [{ title: 'Corp', url: 'https://corp.example.jp/' }, { title: 'dup', url: 'https://corp.example.jp/' }, { title: 'x', url: 'http://insecure.example/' }, { url: 'javascript:alert(1)' }] }),
        R({ code: 'A2', field: 'company', level: 'warn', message: 'x'.repeat(600), suggestion: 'y'.repeat(301) }),
        R({ code: 'A3', field: 'emails', level: 'error', suggestion: '  abc.example.jp ', sources: many }),
        R({ code: 'A7', field: 'address', level: 'unknown', suggestion: '' }),
        R({ code: 'A8' }), R({ level: 'fatal' }), R({ code: 'A7', field: 'name' }), 'junk', null
      ]
    }, [{ web: { uri: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA', title: 'abc.example.jp' } }, { web: { uri: 'ftp://x' } }, {}])
    expect(out.results).toHaveLength(4)
    expect(out.results[0]).toEqual({ code: 'A1', field: 'company', level: 'ok', value: null, message: 'ok', suggestion: null, sources: [{ title: 'Corp', url: 'https://corp.example.jp/' }] })
    expect(out.results[1]).toMatchObject({ code: 'A2', field: 'website', level: 'warn', suggestion: null })
    expect(out.results[1].message).toHaveLength(500)
    expect(out.results[2]).toMatchObject({ suggestion: 'abc.example.jp' })
    expect(out.results[2].sources).toHaveLength(5)
    expect(out.results[3]).toMatchObject({ code: 'A7', field: 'address', level: 'unknown', suggestion: null, sources: [] })
    expect(out.sources[0]).toEqual({ title: 'abc.example.jp', url: 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/AAA' })
    expect(out.sources.map(s => s.url)).toContain('https://corp.example.jp/')
    expect(out.sources.every(s => s.url.startsWith('https://'))).toBe(true)
    expect(new Set(out.sources.map(s => s.url)).size).toBe(out.sources.length)
  })
  it('throws bad_response for garbled answers; an empty results list is fine', () => {
    for (const bad of [null, 'x', { foo: 1 }, { results: 'x' }, { results: [R({ code: 'Z9' }), 'junk'] }]) {
      expect(() => sanitizeAiResult(bad), JSON.stringify(bad)).toThrow(expect.objectContaining({ kind: 'bad_response' }))
    }
    expect(sanitizeAiResult({ results: [] })).toEqual({ results: [], sources: [] })
  })
  it('parseAiResponse reads text parts (skipping thoughts) and grounding chunks; blocked -> bad_response', () => {
    const json = {
      candidates: [{
        finishReason: 'STOP',
        content: { parts: [{ text: 'thinking {"results":"no"}', thought: true }, { text: '```json\n{"results":[' }, { text: JSON.stringify(R()) + ']}\n```' }] },
        groundingMetadata: { groundingChunks: [{ web: { uri: 'https://g.example/1', title: 'G' } }] }
      }]
    }
    expect(parseAiResponse(json)).toEqual({ results: [R({ sources: [] })], sources: [{ title: 'G', url: 'https://g.example/1' }], hasSearchEntryPoint: false, searchEntryPoint: null })
    expect(() => parseAiResponse({ candidates: [{ finishReason: 'SAFETY', content: { parts: [{ text: '{}' }] } }] })).toThrow(expect.objectContaining({ kind: 'bad_response' }))
    expect(() => parseAiResponse({ candidates: [] })).toThrow(expect.objectContaining({ kind: 'bad_response' }))
  })
})

describe('validateCardAi', () => {
  const answer = JSON.stringify({ results: [R({ message: '登記あり' })] })
  it('sends googleSearch + JSON mode, returns model, results and sources', async () => {
    const fetch = vi.fn().mockResolvedValue(resp(answer, { groundingMetadata: { groundingChunks: [{ web: { uri: 'https://g.example/a', title: 'A' } }] } }))
    const g = createGemini({ key: 'K', model: 'gemini-x', fetch })
    const r = await validateCardAi(g, CARD, { locale: 'ja' })
    expect(r).toEqual({ model: 'gemini-x', results: [R({ message: '登記あり' })], sources: [{ title: 'A', url: 'https://g.example/a' }], hasSearchEntryPoint: false, searchEntryPoint: null })
    const body = JSON.parse(fetch.mock.calls[0][1].body)
    expect(body.tools).toEqual([{ googleSearch: {} }])
    expect(body.generationConfig.responseMimeType).toBe('application/json')
    expect(body.generationConfig.thinkingConfig).toBeUndefined()
    expect(fetch.mock.calls[0][1].body).not.toContain('yamada')
  })
  it('model rejecting JSON mode with tools -> retried without it (remembered), JSON parsed from fenced text', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(err(400, 'Tool use with a response mime type: \'application/json\' is unsupported', { status: 'INVALID_ARGUMENT' }))
      .mockImplementation(async () => resp('```json\n' + answer + '\n```'))
    const g = createGemini({ key: 'K', model: 'gemini-x', fetch })
    expect((await validateCardAi(g, CARD, { locale: 'ja' })).results).toHaveLength(1)
    const second = JSON.parse(fetch.mock.calls[1][1].body)
    expect(second.generationConfig.responseMimeType).toBeUndefined()
    expect(second.generationConfig.responseSchema).toBeUndefined()
    expect(second.tools).toEqual([{ googleSearch: {} }])
    await validateCardAi(g, CARD, { locale: 'ja' })
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(JSON.parse(fetch.mock.calls[2][1].body).generationConfig.responseMimeType).toBeUndefined()
  })
  it('falls back to the next model on quota / busy / garbled answers; all quota -> quota', async () => {
    const sleep = vi.fn().mockResolvedValue()
    const fetch = vi.fn(async (url) => {
      const m = url.match(/models\/([^:]+):/)[1]
      if (m === 'a') return err(429, 'quota', { status: 'RESOURCE_EXHAUSTED' })
      if (m === 'b') return resp('I could not find anything.')
      return resp(answer)
    })
    const g = createGemini({ key: 'K', model: ['a', 'b', 'c'], fetch, sleep })
    expect((await validateCardAi(g, CARD, { locale: 'en' })).model).toBe('c')
    expect(fetch.mock.calls.map(modelOf)).toEqual(['a', 'b', 'c'])
    const q = createGemini({ key: 'K', model: ['a', 'b'], fetch: vi.fn(async () => err(429, 'quota', { status: 'RESOURCE_EXHAUSTED' })), sleep })
    await expect(validateCardAi(q, CARD, { locale: 'en' })).rejects.toMatchObject({ kind: 'quota' })
    const auth = createGemini({ key: 'K', model: ['a', 'b'], fetch: vi.fn(async () => err(400, 'API key not valid', { details: [{ reason: 'API_KEY_INVALID' }] })), sleep })
    await expect(validateCardAi(auth, CARD, { locale: 'en' })).rejects.toMatchObject({ kind: 'auth' })
  })
  it('no company-level data -> empty result without calling Gemini', async () => {
    const fetch = vi.fn()
    const g = createGemini({ key: 'K', model: 'gemini-x', fetch })
    expect(await validateCardAi(g, { name: 'A', phones: [{ type: 'mobile', value: '090-1111-2222' }] }, { locale: 'ja' })).toEqual({ model: null, results: [], sources: [], hasSearchEntryPoint: false, searchEntryPoint: null })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('passes the abort signal through', async () => {
    const ac = new AbortController()
    ac.abort()
    const g = createGemini({ key: 'K', model: 'gemini-x', fetch: vi.fn() })
    await expect(validateCardAi(g, CARD, { locale: 'ja', signal: ac.signal })).rejects.toMatchObject({ kind: 'aborted' })
  })
})

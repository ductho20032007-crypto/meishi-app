// Task 5 review regressions: privacy filter, sanitize hardening, error isolation.
import { describe, it, expect, vi } from 'vitest'
import { aiProjection } from '../../src/lib/validationState.js'
import { createGemini } from '../../src/services/gemini.js'
import { buildAiRequest, sanitizeAiResult, parseAiResponse, extractJson, validateCardAi, searchEntryPointOf, MAX_SEARCH_ENTRY_POINT } from '../../src/services/validateAi.js'

const err = (status, message, extra = {}) => new Response(JSON.stringify({ error: { message, ...extra } }), { status })
const resp = (text, extra = {}) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP', ...extra }] }), { status: 200 })
const R = (o = {}) => ({ code: 'A1', field: 'company', level: 'ok', message: 'm', suggestion: null, sources: [], ...o })

describe('C1: email domains', () => {
  it('only a well-formed domain after the last @ (cut at whitespace > ) , ;); anything else dropped, never repaired', () => {
    const d = emails => aiProjection({ emails }).emailDomains
    expect(d(['taro@abc.co.jp tel 090-1111-2222'])).toEqual(['abc.co.jp'])
    expect(d(['x@abc.co.jp (yamada taro)'])).toEqual(['abc.co.jp'])
    expect(d(['x@abc.co.jp\n山田太郎'])).toEqual(['abc.co.jp'])
    expect(d(['x@abc.co.jp>'])).toEqual(['abc.co.jp'])
    expect(d(['yamada taro <taro@abc.co.jp>', 'TARO＠ABC.CO.JP', 'a@abc.co.jp, b@xyz.jp'])).toEqual(['abc.co.jp', 'xyz.jp'])
    expect(d(['taro@', '@', 'taro@abc', 'x@abc.co.jp(yamada)', 'x@abc..jp', 'x@-abc.jp', 'x@abc.co.j'])).toEqual([])
    expect(d(['taro@例え.jp'])).toEqual(['例え.jp'])
  })
  it('nothing of the trailing text reaches the request body', () => {
    const s = JSON.stringify(buildAiRequest({ companyRaw: 'ABC', emails: ['taro@abc.co.jp tel 090-1111-2222', 'x@abc.co.jp (yamada taro)', 'x@abc.co.jp\n山田太郎', 'x@abc.co.jp>'] }, { locale: 'en' }))
    for (const bad of ['090', '1111', 'yamada', 'taro', '山田', 'tel ']) expect(s, bad).not.toContain(bad)
  })
})

describe('C1: phones', () => {
  const p = phones => aiProjection({ phones }).phones
  it('only explicit office/fax (or untyped) parts that are not mobile-shaped, normalised without labels', () => {
    expect(p([{ type: 'office', value: '03-1234-5678' }])).toEqual(['03-1234-5678'])
    expect(p([{ type: 'mobile', value: '090-0000-0000' }, { type: 'Mobile', value: '070-3333-2222' }])).toEqual([])
    expect(p([{ type: 'office', value: '090-9999-8888' }, { type: 'fax', value: '+81 80-1234-5678' }])).toEqual([])
    expect(p([{ value: '080-7777-6666' }, { value: '06-6123-4567' }])).toEqual(['06-6123-4567'])
    expect(p([{ type: 'office', value: 'TEL 03-1234-5678 / 携帯 090-5555-4444' }])).toEqual(['03-1234-5678'])
    expect(p([{ type: 'fax', value: '0912 345 678' }])).toEqual([])
    expect(p([{ type: 'office', value: '携帯 090-1234-5678' }, { type: 'office', value: 'TEL: 03-1234-5678(代)' }])).toEqual(['03-1234-5678'])
    expect(p([{ type: 'home', value: '03-9999-0000' }])).toEqual([])
  })
  it('judged in the card country: VN mobiles dropped, VN landlines / 1900 service numbers kept', () => {
    const vn = phones => aiProjection({ address: 'Quận Cầu Giấy, Hà Nội', phones }).phones
    expect(vn([{ type: 'office', value: '0912 345 678' }, { type: 'fax', value: '+84 98 765 4321' }])).toEqual([])
    expect(vn([{ type: 'office', value: '024 3825 1234' }, { type: 'office', value: 'Hotline: 1900 1234' }])).toEqual(['024 3825 1234', '1900 1234'])
    expect(vn([{ type: 'office', value: '0912 345 678 / 0987 654 321' }])).toEqual([])
    expect(vn([{ type: 'fax', value: '090-1234-5678' }])).toEqual([])          // JP mobile on a VN card
    // JP card: a VN mobile written without JP hyphens / parentheses is dropped (so is an unformatted JP landline: privacy first)
    const jp = phones => aiProjection({ address: '東京都千代田区1-1', phones }).phones
    expect(jp([{ type: 'fax', value: '0912 345 678' }, { type: 'office', value: '0312345678' }, { type: 'office', value: '092-123-4567' }, { type: 'office', value: '(03) 1234-5678' }]))
      .toEqual(['092-123-4567', '(03) 1234-5678'])
  })
})

describe('C1: full request privacy', () => {
  it('a card stuffed with person data in every position leaks none of it', () => {
    const card = {
      name: '山田太郎', nameKana: 'やまだたろう', nameLatin: 'Taro Yamada', title: '課長', memo: 'memoSECRET', tags: ['tagSECRET'], metPlace: 'placeSECRET',
      thumb: 'data:image/jpeg;base64,THUMB', companyRaw: 'ABC商事',
      emails: ['yamada.taro@abc.co.jp', 'taro@abc.co.jp tel 090-1111-2222', '山田太郎 <taro@abc.co.jp>', 'x@abc.co.jp (Taro Yamada)', 'x@abc.co.jp\nやまだたろう'],
      phones: [{ type: 'mobile', value: '090-2222-3333' }, { type: 'office', value: '080-4444-5555' }, { value: '070-6666-7777' },
        { type: 'office', value: 'TEL 03-1234-5678 / 携帯 090-8888-9999' }, { type: 'fax', value: '0912 345 678' }, { type: 'office', value: '+81 90 1212 3434' }],
      address: '東京都千代田区1-1', deptPath: ['営業部'], website: 'https://abc.co.jp'
    }
    const s = JSON.stringify(buildAiRequest(card, { locale: 'ja' }))
    for (const bad of ['山田', '太郎', 'やまだ', 'たろう', 'Taro', 'Yamada', 'yamada', 'taro', '課長', 'SECRET', 'THUMB',
      '2222', '3333', '4444', '5555', '6666', '7777', '8888', '9999', '0912', '345 678', '1212', '3434', '090', '080', '070']) {
      expect(s, bad).not.toContain(bad)
    }
    expect(s).toContain('03-1234-5678')
    expect(s).toContain('abc.co.jp')
  })
})

describe('I3: sources and text hardening', () => {
  it('rejects credentials and over-long URLs; strips control / bidi characters', () => {
    const out = sanitizeAiResult({
      results: [R({
        message: 'a‮evil\u0007\nline⁦x⁩', suggestion: 'ok‏‭fix', sources: [
          { title: 't‮1', url: 'https://user:pw@evil.example/' }, { url: 'https://user@evil.example/' },
          { url: 'https://a.example/' + 'x'.repeat(2100) }, { title: 'good', url: 'https://good.example/' }
        ]
      })]
    }, [{ web: { uri: 'https://u:p@g.example/', title: 'x' } }])
    expect(out.results[0].sources).toEqual([{ title: 'good', url: 'https://good.example/' }])
    expect(out.sources).toEqual([{ title: 'good', url: 'https://good.example/' }])
    expect(out.results[0].message).toBe('aevil linex')
    expect(out.results[0].suggestion).not.toMatch(/[‪-‮⁦-⁩]/)
  })
})

describe('I4: value of array-field results', () => {
  const sent = { emailDomains: ['abc.co.jp'], phones: ['03-1234-5678'], deptPath: ['営業部', '第一課'] }
  it('kept only when it equals an item that was sent', () => {
    const out = sanitizeAiResult({
      results: [
        R({ code: 'A3', field: 'emails', value: 'abc.co.jp' }), R({ code: 'A3', field: 'emails', value: 'other.jp' }),
        R({ code: 'A5', field: 'phones', value: ' 03-1234-5678 ' }), R({ code: 'A6', field: 'deptPath', value: '第一課' }),
        R({ code: 'A7', field: 'deptPath', value: '営業本部' }), R({ code: 'A1', field: 'company', value: 'ABC' })
      ]
    }, [], sent)
    expect(out.results.map(r => r.value)).toEqual(['abc.co.jp', null, '03-1234-5678', '第一課', null, null])
  })
  it('the request asks for value; validateCardAi checks it against the sent payload', async () => {
    const card = { companyRaw: 'ABC', deptPath: ['営業部'] }
    expect(buildAiRequest(card, { locale: 'en' }).contents[0].parts[0].text).toMatch(/"value"/)
    const fetch = vi.fn(async () => resp(JSON.stringify({ results: [R({ code: 'A6', field: 'deptPath', value: '営業部' })] })))
    const r = await validateCardAi(createGemini({ key: 'K', model: 'm', fetch }), card, { locale: 'en' })
    expect(r.results[0].value).toBe('営業部')
  })
})

describe('M2 / M7', () => {
  it('extractJson prefers the first object containing results', () => {
    expect(extractJson('x {"a": "}{"} y {"results":[]}')).toEqual({ results: [] })
    expect(extractJson('{"note":1} then {"results":[1]}')).toEqual({ results: [1] })
    expect(extractJson('{"note":1}')).toEqual({ note: 1 })
  })
  it('keeps the search entry point HTML (Google Search Suggestions) up to 32 KB; larger -> dropped, presence still recorded', () => {
    const j = html => ({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"results":[]}' }] }, groundingMetadata: { searchEntryPoint: { renderedContent: html } } }] })
    const out = parseAiResponse(j('<style>x</style><div>chips</div>'))
    expect(out.hasSearchEntryPoint).toBe(true)
    expect(out.searchEntryPoint).toBe('<style>x</style><div>chips</div>')
    expect(MAX_SEARCH_ENTRY_POINT).toBe(32768)
    const exact = 'a'.repeat(32768)
    expect(parseAiResponse(j(exact)).searchEntryPoint).toBe(exact)
    const big = parseAiResponse(j('a'.repeat(32769)))
    expect(big.hasSearchEntryPoint).toBe(true)
    expect(big.searchEntryPoint).toBe(null)
    // multi-byte: 11000 x 3-byte chars = 33000 bytes > 32 KB although length < 32768
    expect(parseAiResponse(j('検'.repeat(11000))).searchEntryPoint).toBe(null)
    expect(searchEntryPointOf({ searchEntryPoint: { renderedContent: 42 } })).toBe(null)
    const none = parseAiResponse({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"results":[]}' }] } }] })
    expect(none.hasSearchEntryPoint).toBe(false)
    expect(none.searchEntryPoint).toBe(null)
  })
})

describe('I1: AI 400s', () => {
  it('a non-auth 400 tries the next model; all failing -> bad_request', async () => {
    const card = { companyRaw: 'ABC' }
    const fetch = vi.fn(async url => (url.includes('/m1:') ? err(400, 'Search Grounding is not supported.', { status: 'INVALID_ARGUMENT' }) : resp('{"results":[]}')))
    const r = await validateCardAi(createGemini({ key: 'K', model: ['m1', 'm2'], fetch }), card, { locale: 'en' })
    expect(r.model).toBe('m2')
    const all = vi.fn(async () => err(400, 'Controlled generation is not supported with google_search tool.', { status: 'INVALID_ARGUMENT' }))
    await expect(validateCardAi(createGemini({ key: 'K', model: ['m1', 'm2'], fetch: all }), card, { locale: 'en' })).rejects.toMatchObject({ kind: 'bad_request' })
    expect(all.mock.calls.length).toBe(4)   // each model: JSON mode, then without it
    const auth = vi.fn(async () => err(400, 'API key not valid', { details: [{ reason: 'API_KEY_INVALID' }] }))
    await expect(validateCardAi(createGemini({ key: 'K', model: ['m1', 'm2'], fetch: auth }), card, { locale: 'en' })).rejects.toMatchObject({ kind: 'auth' })
    expect(auth).toHaveBeenCalledTimes(1)
  })
  it('OCR still stops at the first bad_request (unchanged)', async () => {
    const fetch = vi.fn(async () => err(400, 'Invalid argument', { status: 'INVALID_ARGUMENT' }))
    await expect(createGemini({ key: 'K', model: ['m1', 'm2'], fetch }).extract([])).rejects.toMatchObject({ kind: 'bad_request' })
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})

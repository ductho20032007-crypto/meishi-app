import { describe, it, expect } from 'vitest'
import {
  collectEntries, entriesFor, worstLevel, summarize, cardLevel, createLevelMemo, buildApply, localParams, aiShown, safeHref, sourceLabel,
  searchSuggestionsDoc, hintsByField
} from '../../src/lib/validationView.js'
import { validateLocal } from '../../src/lib/validate.js'

const L = (o = {}) => ({ code: 'L1', field: 'emails', index: 0, level: 'ok', key: 'validate.L1.ok', params: {}, suggestion: null, ...o })
const A = (o = {}) => ({ code: 'A2', field: 'website', level: 'ok', value: null, message: 'm', suggestion: null, sources: [], ...o })
const CARD = {
  id: 'c1', status: 'done', updatedAt: '2026-11-28T00:00:00Z', companyRaw: 'ABC商事', website: 'https://abc.example.jp',
  emails: ['taro@abc.example.jp', 'hanako@ABC.example.jp', 'x@other.example'], deptPath: ['営業本部', '第一営業部'],
  phones: [{ type: 'mobile', value: '090-1111-2222' }, { type: 'office', value: 'TEL 03-1234-5678 (代)' }], address: '東京都千代田区1-1', title: '課長', rank: 5
}

describe('collectEntries / entriesFor', () => {
  it('merges local + AI; AI emails value -> indices of matching domains; phones value -> cleaned match; stale AI excluded unless asked', () => {
    const ai = { status: 'done', stale: false, results: [A({ code: 'A3', field: 'emails', value: 'abc.example.jp', level: 'warn' }), A({ code: 'A5', field: 'phones', value: '03-1234-5678', level: 'error' }),
      A({ code: 'A6', field: 'deptPath', value: '第一営業部', level: 'unknown' }), A({ code: 'A3', field: 'emails', value: null, level: 'warn' })] }
    const e = collectEntries({ ...CARD, validation: { ai } }, [L({ index: 2, level: 'warn' }), L({ code: 'L3', index: undefined, level: 'warn' })])
    const aiE = e.filter(x => x.src === 'ai')
    expect(aiE.map(x => x.indices)).toEqual([[0, 1], [1], null, null])
    expect(entriesFor(e, 'emails', 0).map(x => x.code)).toEqual(['L3', 'A3', 'A3'])
    expect(entriesFor(e, 'emails', 2).map(x => x.code)).toEqual(['L1', 'L3', 'A3'])
    expect(entriesFor(e, 'phones', 1).map(x => x.code)).toEqual(['A5'])
    expect(entriesFor(e, 'phones').length).toBe(1)
    expect(collectEntries({ ...CARD, validation: { ai: { ...ai, stale: true } } }, []).length).toBe(0)
    expect(collectEntries({ ...CARD, validation: { ai: { ...ai, stale: true } } }, [], { staleAi: true }).length).toBe(4)
  })
  it('AI value that matches no item -> no indices (field-level)', () => {
    const e = collectEntries({ ...CARD, validation: { ai: { status: 'done', results: [A({ code: 'A3', field: 'emails', value: 'gone.example' })] } } }, [])
    expect(e[0].indices).toBe(null)
  })
})

describe('levels', () => {
  it('worstLevel ignores unknown; summarize counts warn/error', () => {
    expect(worstLevel([{ level: 'ok' }, { level: 'unknown' }])).toBe('ok')
    expect(worstLevel([{ level: 'unknown' }])).toBe(null)
    expect(worstLevel([{ level: 'warn' }, { level: 'error' }])).toBe('error')
    expect(summarize([{ level: 'warn' }, { level: 'error' }, { level: 'warn' }, { level: 'ok' }, { level: 'unknown' }])).toEqual({ errors: 1, warnings: 2 })
  })
  it('cardLevel: live local + non-stale AI; pending cards null', () => {
    const c = { ...CARD, emails: ['taro@abc,example.jp'] }
    expect(cardLevel(c)).toBe('error')
    expect(cardLevel({ ...CARD, emails: ['taro@abc.example.jp'], phones: [], address: '', title: '', rank: null })).toBe(null)
    const warnAi = { status: 'done', stale: false, results: [A({ level: 'warn' })] }
    const base = { ...CARD, emails: ['taro@abc.example.jp'], phones: [], address: '', title: '', rank: null }
    expect(cardLevel({ ...base, validation: { ai: warnAi } })).toBe('warn')
    expect(cardLevel({ ...base, validation: { ai: { ...warnAi, stale: true } } })).toBe(null)
    expect(cardLevel({ ...c, status: 'pending' })).toBe(null)
  })
  it('createLevelMemo recomputes only when updatedAt / ai changes', () => {
    let calls = 0
    const memo = createLevelMemo(c => { calls++; return cardLevel(c) })
    const c = { ...CARD, emails: ['taro@abc,example.jp'] }
    expect(memo(c)).toBe('error'); expect(memo({ ...c })).toBe('error')
    expect(calls).toBe(1)
    expect(memo({ ...c, emails: ['taro@abc.example.jp'], updatedAt: '2026-11-29T00:00:00Z' })).not.toBe('error')
    expect(calls).toBe(2)
  })
})

describe('buildApply — local', () => {
  it('scalar field', () => {
    const r = buildApply(CARD, { src: 'local', code: 'L6', field: 'address', suggestion: '〒100-0001 東京' })
    expect(r.patch).toEqual({ address: '〒100-0001 東京' })
    expect(r.changes).toEqual([{ field: 'address', from: '東京都千代田区1-1', to: '〒100-0001 東京' }])
  })
  it('email at index (full-width fix)', () => {
    const c = { ...CARD, emails: ['a@b.jp', 'ｔａｒｏ＠abc.example.jp'] }
    const r = buildApply(c, { src: 'local', code: 'L1', field: 'emails', index: 1, suggestion: 'taro@abc.example.jp' })
    expect(r.patch).toEqual({ emails: ['a@b.jp', 'taro@abc.example.jp'] })
    expect(r.changes).toEqual([{ field: 'emails', from: 'ｔａｒｏ＠abc.example.jp', to: 'taro@abc.example.jp' }])
    expect(c.emails[1]).toBe('ｔａｒｏ＠abc.example.jp')   // not mutated
  })
  it('phone object at index; combined split ARRAY spliced in place', () => {
    const r = buildApply(CARD, { src: 'local', code: 'L4', field: 'phones', index: 0, suggestion: { type: 'office', value: '090-1111-2222' } })
    expect(r.patch.phones[0]).toEqual({ type: 'office', value: '090-1111-2222' })
    expect(r.changes[0]).toEqual({ field: 'phones', from: '090-1111-2222', to: '090-1111-2222', fromType: 'mobile', toType: 'office' })
    const parts = [{ type: 'office', value: '03-1234-5678' }, { type: 'fax', value: '03-1234-5679' }]
    const s = buildApply(CARD, { src: 'local', code: 'L4', field: 'phones', index: 1, suggestion: parts })
    expect(s.patch.phones).toEqual([CARD.phones[0], ...parts])
    expect(s.changes[0].to).toBe('03-1234-5678 / 03-1234-5679')
  })
  it('L7 rank number; title string', () => {
    expect(buildApply(CARD, { src: 'local', code: 'L7', field: 'rank', suggestion: 4 }).patch).toEqual({ rank: 4 })
    expect(buildApply(CARD, { src: 'local', code: 'L7', field: 'title', suggestion: '部長' }).patch).toEqual({ title: '部長' })
  })
  it('no suggestion / out-of-range index / unchanged -> null', () => {
    expect(buildApply(CARD, { src: 'local', field: 'address', suggestion: null })).toBe(null)
    expect(buildApply(CARD, { src: 'local', field: 'emails', index: 9, suggestion: 'a@b.jp' })).toBe(null)
    expect(buildApply(CARD, { src: 'local', field: 'address', suggestion: CARD.address })).toBe(null)
    expect(buildApply(CARD, { src: 'local', field: 'notAField', suggestion: 'x' })).toBe(null)
  })
  it('works with real validateLocal output for every suggestion kind', () => {
    const card = { emails: ['taro＠abc.co.jp'], phones: [{ type: 'office', value: 'TEL 03-1234-5678 / FAX 03-1234-5679' }], nameKana: 'ヤマダ', address: '〒1000001 東京都千代田区', title: '課長', rank: 2 }
    const out = validateLocal(card).filter(r => r.suggestion != null)
    expect(out.length).toBeGreaterThanOrEqual(4)
    for (const r of out) expect(buildApply(card, { src: 'local', ...r }), r.key).not.toBe(null)
  })
})

describe('buildApply — AI', () => {
  const ai = o => ({ src: 'ai', ...A(o) })
  it('scalar: company -> companyRaw, website, address', () => {
    expect(buildApply(CARD, ai({ code: 'A1', field: 'company', suggestion: 'ABC商事株式会社' })).patch).toEqual({ companyRaw: 'ABC商事株式会社' })
    const w = buildApply(CARD, ai({ field: 'website', suggestion: 'https://www.abc.example.jp' }))
    expect(w.patch).toEqual({ website: 'https://www.abc.example.jp' })
    expect(w.changes).toEqual([{ field: 'website', from: 'https://abc.example.jp', to: 'https://www.abc.example.jp' }])
    expect(buildApply(CARD, ai({ code: 'A4', field: 'address', suggestion: '東京都千代田区1-1-1' })).patch).toEqual({ address: '東京都千代田区1-1-1' })
  })
  it('emails: replaces the domain of every email with that domain, keeps local parts', () => {
    const r = buildApply(CARD, ai({ code: 'A3', field: 'emails', value: 'abc.example.jp', suggestion: 'abc-corp.example.jp' }))
    expect(r.patch).toEqual({ emails: ['taro@abc-corp.example.jp', 'hanako@abc-corp.example.jp', 'x@other.example'] })
    expect(r.changes.length).toBe(2)
    // suggestion written as an address or with '@' -> domain part
    expect(buildApply(CARD, ai({ code: 'A3', field: 'emails', value: 'abc.example.jp', suggestion: 'info@abc-corp.example.jp' })).patch.emails[0]).toBe('taro@abc-corp.example.jp')
    // trailing text after the address kept
    const c = { ...CARD, emails: ['taro@abc.example.jp (Taro)'] }
    expect(buildApply(c, ai({ code: 'A7', field: 'emails', value: 'abc.example.jp', suggestion: 'abd.example.jp' })).patch.emails).toEqual(['taro@abd.example.jp (Taro)'])
  })
  it('emails: no value / no match / not a domain -> null', () => {
    expect(buildApply(CARD, ai({ code: 'A3', field: 'emails', value: null, suggestion: 'x.example' }))).toBe(null)
    expect(buildApply(CARD, ai({ code: 'A3', field: 'emails', value: 'zzz.example', suggestion: 'x.example' }))).toBe(null)
    expect(buildApply(CARD, ai({ code: 'A3', field: 'emails', value: 'abc.example.jp', suggestion: 'not a domain' }))).toBe(null)
  })
  it('phones: item whose cleaned value equals value (type kept)', () => {
    const r = buildApply(CARD, ai({ code: 'A5', field: 'phones', value: '03-1234-5678', suggestion: '03-1234-5600' }))
    expect(r.patch.phones).toEqual([CARD.phones[0], { type: 'office', value: 'TEL 03-1234-5600 (代)' }])
    expect(buildApply(CARD, ai({ code: 'A5', field: 'phones', value: '06-0000-0000', suggestion: '03-1' }))).toBe(null)
    expect(buildApply(CARD, ai({ code: 'A5', field: 'phones', value: null, suggestion: '03-1' }))).toBe(null)
  })
  it('deptPath: segment equal to value', () => {
    const r = buildApply(CARD, ai({ code: 'A7', field: 'deptPath', value: '第一営業部', suggestion: '第1営業部' }))
    expect(r.patch).toEqual({ deptPath: ['営業本部', '第1営業部'] })
    expect(buildApply(CARD, ai({ code: 'A6', field: 'deptPath', value: '総務部', suggestion: 'x' }))).toBe(null)
  })
})

describe('display helpers', () => {
  const t = (k, p) => (p ? `${k}:${JSON.stringify(p)}` : k)
  it('localParams maps country and rank params', () => {
    expect(localParams({ value: '1', country: 'JP' }, t, 'en')).toEqual({ value: '1', country: 'validate.country.JP' })
    expect(localParams({ rank: 2, expected: 4, title: '課長' }, t, 'ja')).toEqual({ rank: '2 · 役員・取締役', expected: '4 · 部長クラス', title: '課長' })
  })
  it('safeHref https only; sourceLabel title or hostname', () => {
    expect(safeHref('https://a.example/x')).toBe('https://a.example/x')
    expect(safeHref('http://a.example')).toBe(null)
    expect(safeHref('javascript:alert(1)')).toBe(null)
    expect(safeHref('https://u:p@a.example')).toBe(null)
    expect(sourceLabel({ title: '', url: 'https://www.a.example/x' })).toBe('www.a.example')
    expect(sourceLabel({ title: 'T', url: 'https://a.example' })).toBe('T')
  })
  it('aiShown: hides unknown-only noise? no — keeps all, ok last', () => {
    expect(aiShown([{ level: 'ok' }, { level: 'error' }, { level: 'unknown' }, { level: 'warn' }]).map(x => x.level)).toEqual(['error', 'warn', 'unknown', 'ok'])
  })
  it('searchSuggestionsDoc wraps the HTML with a base target and no scripts allowed by CSP', () => {
    const d = searchSuggestionsDoc('<div class="chip"><a href="https://www.google.com/search?q=x">x</a></div>')
    expect(d).toContain('<base target="_blank">')
    expect(d).toContain("script-src 'none'")
    expect(d).toContain('chip')
    expect(searchSuggestionsDoc('')).toBe(null)
  })
  it('hintsByField: worst warn/error per field/index (edit form)', () => {
    const h = hintsByField([L({ index: 0, level: 'ok' }), L({ index: 1, level: 'warn', key: 'w' }), L({ index: 1, level: 'error', key: 'e' }), L({ code: 'L6', field: 'address', index: undefined, level: 'warn', key: 'a' })])
    expect(h['emails:1'].key).toBe('e')
    expect(h['emails:0']).toBeUndefined()
    expect(h.address.key).toBe('a')
  })
})

describe('groups', () => {
  it('problemGroups lists groups with warn/error in display order', async () => {
    const { problemGroups, groupEntries } = await import('../../src/lib/validationView.js')
    const e = [L({ level: 'warn' }), L({ code: 'L7', field: 'rank', index: undefined, level: 'error' }), L({ code: 'L8', field: 'nameKana', index: undefined, level: 'ok' })]
    expect(problemGroups(e)).toEqual([{ group: 'title', level: 'error', errors: 1, warnings: 0 }, { group: 'emails', level: 'warn', errors: 0, warnings: 1 }])
    expect(groupEntries(e, 'name').length).toBe(1)
  })
})

describe('buildApply — AI safety (review I2/I3)', () => {
  const ai = o => ({ src: 'ai', ...A(o) })
  it('no Apply for stale AI results', () => {
    const c = { ...CARD, validation: { ai: { stale: true } } }
    expect(buildApply(c, ai({ field: 'website', suggestion: 'https://www.abc.example.jp' }))).toBe(null)
    expect(buildApply(c, ai({ code: 'A3', field: 'emails', value: 'abc.example.jp', suggestion: 'abd.example.jp' }))).toBe(null)
    // local suggestions are unaffected
    expect(buildApply(c, { src: 'local', code: 'L6', field: 'address', suggestion: 'x' })).not.toBe(null)
  })
  it('website: javascript:/data:/prose rejected; https added when missing; http(s) kept', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'The official site is abc.com', 'call the HQ', 'ftp://abc.example.jp', 'https://']) {
      expect(buildApply(CARD, ai({ field: 'website', suggestion: bad })), bad).toBe(null)
    }
    expect(buildApply(CARD, ai({ field: 'website', suggestion: 'www.abc.example.jp' })).patch).toEqual({ website: 'https://www.abc.example.jp' })
    expect(buildApply(CARD, ai({ field: 'website', suggestion: 'http://abc2.example.jp/' })).patch).toEqual({ website: 'http://abc2.example.jp/' })
  })
  it('phones: prose rejected; label / annotation / type of the original kept', () => {
    const c = { ...CARD, phones: [{ type: 'office', value: 'TEL 03-1234-5678 (代表)' }] }
    expect(buildApply(c, ai({ code: 'A5', field: 'phones', value: '03-1234-5678', suggestion: 'call the HQ' }))).toBe(null)
    expect(buildApply(c, ai({ code: 'A5', field: 'phones', value: '03-1234-5678', suggestion: '03-1234-56ab' }))).toBe(null)
    expect(buildApply(c, ai({ code: 'A5', field: 'phones', value: '03-1234-5678', suggestion: '03-1234-9999' })).patch.phones)
      .toEqual([{ type: 'office', value: 'TEL 03-1234-9999 (代表)' }])
  })
  it('deptPath / companyRaw / address: single line, length limits, no control chars', () => {
    expect(buildApply(CARD, ai({ code: 'A7', field: 'deptPath', value: '第一営業部', suggestion: '第1\n営業部' }))).toBe(null)
    expect(buildApply(CARD, ai({ code: 'A7', field: 'deptPath', value: '第一営業部', suggestion: 'x'.repeat(101) }))).toBe(null)
    expect(buildApply(CARD, ai({ code: 'A7', field: 'deptPath', value: '第一営業部', suggestion: 'x'.repeat(100) }))).not.toBe(null)
    expect(buildApply(CARD, ai({ code: 'A1', field: 'company', suggestion: 'A\u0007B' }))).toBe(null)
    expect(buildApply(CARD, ai({ code: 'A1', field: 'company', suggestion: 'x'.repeat(301) }))).toBe(null)
    expect(buildApply(CARD, ai({ code: 'A4', field: 'address', suggestion: '東京都\u2028千代田区' }))).toBe(null)
    expect(buildApply(CARD, ai({ code: 'A4', field: 'address', suggestion: 'x'.repeat(300) }))).not.toBe(null)
  })
  it('sameChanges / widthOnly helpers', async () => {
    const { sameChanges, widthOnly } = await import('../../src/lib/validationView.js')
    const a = buildApply(CARD, ai({ field: 'website', suggestion: 'https://www.abc.example.jp' }))
    expect(sameChanges(a, buildApply(CARD, ai({ field: 'website', suggestion: 'https://www.abc.example.jp' })))).toBe(true)
    expect(sameChanges(a, null)).toBe(false)
    expect(sameChanges(a, buildApply({ ...CARD, website: 'x.example' }, ai({ field: 'website', suggestion: 'https://www.abc.example.jp' })))).toBe(false)
    expect(widthOnly({ from: 'ｔａｒｏ＠abc.jp', to: 'taro@abc.jp' })).toBe(true)
    expect(widthOnly({ from: 'taro@abc.jp', to: 'taro@abd.jp' })).toBe(false)
  })
})

describe('buildApply — AI website equal to the current site (Task 7 follow-up)', () => {
  const ai = o => ({ src: 'ai', ...A(o) })
  it('same host and path, ignoring scheme / trailing slash / case -> no Apply', () => {
    const c = { ...CARD, website: 'https://abc.example.jp/' }
    for (const s of ['http://abc.example.jp', 'abc.example.jp/', 'HTTPS://ABC.example.jp', 'https://abc.example.jp']) {
      expect(buildApply(c, ai({ field: 'website', suggestion: s })), s).toBe(null)
    }
    const p = { ...CARD, website: 'abc.example.jp/en/' }
    expect(buildApply(p, ai({ field: 'website', suggestion: 'https://abc.example.jp/en' }))).toBe(null)
  })
  it('another path, host (www) or domain still offers Apply', () => {
    expect(buildApply(CARD, ai({ field: 'website', suggestion: 'https://abc.example.jp/en' }))).not.toBe(null)
    expect(buildApply(CARD, ai({ field: 'website', suggestion: 'https://www.abc.example.jp' }))).not.toBe(null)
    expect(buildApply(CARD, ai({ field: 'website', suggestion: 'https://abc.example.com' }))).not.toBe(null)
  })
})

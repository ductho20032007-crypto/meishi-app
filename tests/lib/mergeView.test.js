import { describe, it, expect } from 'vitest'
import {
  olderNewer, notReady, sameCompany, dupErrorKey, overwriteSummary, MERGE_FIELDS, mergeRows, defaultSelection, choose, buildChoices,
  combinedPreview, displayValue
} from '../../src/lib/mergeView.js'
import { PRINTED_FIELDS, mergeRecord } from '../../src/services/repo.js'

const card = (o = {}) => ({
  id: 'x', status: 'done', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', name: '山田 太郎', companyId: 'co1', companyRaw: 'ABC商事',
  deptPath: [], title: '', rank: 7, phones: [], emails: [], address: '', website: '', tags: [], memo: '', metAt: '', metPlace: '', hasBack: false, ...o
})
const OLD = card({ id: 'old', metAt: '2025-04-01', deptPath: ['営業本部', '第一営業部'], title: '課長', rank: 5, emails: ['taro@abc.jp'],
  phones: [{ type: 'mobile', value: '090-1111-2222' }], address: '東京都千代田区1-1', hasBack: true, tags: ['a'], memo: 'old' })
const NEW = card({ id: 'new', metAt: '2026-11-01', deptPath: ['営業本部'], title: '部長', rank: 4, emails: ['taro@abc.jp', 'yamada@abc.jp'],
  phones: [{ type: 'office', value: '03-1234-5678' }], address: '', tags: ['b'], memo: 'new' })

describe('olderNewer / notReady / sameCompany / dupErrorKey', () => {
  it('older by metAt, then createdAt, then id; argument order irrelevant', () => {
    expect(olderNewer(NEW, OLD)).toEqual({ older: OLD, newer: NEW })
    expect(olderNewer(OLD, NEW).older.id).toBe('old')
    const a = card({ id: 'a', metAt: '2026-01-01', createdAt: '2026-02-01' }), b = card({ id: 'b', metAt: '2026-01-01', createdAt: '2026-01-05' })
    expect(olderNewer(a, b).older.id).toBe('b')
    // no date met -> the day it was added counts as the date
    const c = card({ id: 'c', metAt: '', createdAt: '2026-01-01T00:00:00Z' }), d = card({ id: 'd', metAt: '2020-01-01' })
    expect(olderNewer(c, d).older.id).toBe('d')
    const e = card({ id: 'e', metAt: '', createdAt: '2019-05-01T00:00:00Z' })
    expect(olderNewer(d, e).older.id).toBe('e')
  })
  it('notReady: pending, rereadFrom, missing', () => {
    expect(notReady(card())).toBe(false)
    expect(notReady(card({ status: 'pending' }))).toBe(true)
    expect(notReady(card({ rereadFrom: 'x' }))).toBe(true)
    expect(notReady(null)).toBe(true)
  })
  it('sameCompany: companyId, or printed name when neither has an id', () => {
    expect(sameCompany(OLD, NEW)).toBe(true)
    expect(sameCompany(OLD, card({ companyId: 'co2' }))).toBe(false)
    expect(sameCompany(card({ companyId: null }), card({ companyId: null, companyRaw: 'ＡＢＣ商事' }))).toBe(true)
    expect(sameCompany(card({ companyId: null }), card({ companyId: 'co1' }))).toBe(false)
    expect(sameCompany(card({ companyId: null, companyRaw: '' }), card({ companyId: null, companyRaw: '' }))).toBe(false)
  })
  it('dupErrorKey', () => {
    expect(dupErrorKey('pending')).toBe('dup.error.pending')
    expect(dupErrorKey('changed')).toBe('dup.error.changed')
    expect(dupErrorKey('notfound')).toBe('dup.error.notfound')
    expect(dupErrorKey('image_unavailable')).toBe('errors.image_unavailable')
    expect(dupErrorKey('network')).toBe('errors.network')
    expect(dupErrorKey('weird')).toBe('errors.other')
  })
})

describe('overwriteSummary', () => {
  it('rows old -> new for the changed summary fields; career, previous images, combined contacts', () => {
    const s = overwriteSummary(OLD, NEW, { companyName: id => (id === 'co1' ? 'ABC株式会社' : '') })
    expect(s.keepId).toBe('old')
    expect(s.removeId).toBe('new')
    expect(s.rows).toEqual([
      { field: 'deptPath', from: ['営業本部', '第一営業部'], to: ['営業本部'] },
      { field: 'title', from: '課長', to: '部長' },
      { field: 'rank', from: 5, to: 4 }
    ])   // address: empty on the new card -> kept, not listed
    expect(s.career).toBe('position')
    expect(s.prevImages).toBe(2)
    expect(s.combined).toBe(true)
    expect(s.phones).toBe(2)
    expect(s.emails).toBe(2)
  })
  it('same position, new address -> info entry; company change listed with names', () => {
    const s = overwriteSummary({ ...OLD, hasBack: false }, { ...NEW, deptPath: OLD.deptPath, title: '課長', rank: 5, address: '大阪府', phones: [], emails: [] })
    expect(s.rows).toEqual([{ field: 'address', from: '東京都千代田区1-1', to: '大阪府' }])
    expect(s.career).toBe('info')
    expect(s.prevImages).toBe(1)
    const m = overwriteSummary(OLD, { ...NEW, companyId: 'co2', companyRaw: 'XYZ' }, { companyName: id => ({ co1: 'ABC', co2: 'XYZ社' })[id] })
    expect(m.rows[0]).toEqual({ field: 'company', from: 'ABC', to: 'XYZ社' })
  })
  it('nothing changes -> no rows, no career entry, no combination', () => {
    const s = overwriteSummary(OLD, { ...OLD, id: 'new', metAt: '2026-01-01', hasBack: false })
    expect(s.rows).toEqual([])
    expect(s.career).toBe(null)
    expect(s.combined).toBe(false)
  })
})

describe('merge rows / selection / choices', () => {
  it('MERGE_FIELDS = printed fields except ocrSnapshot, company as one row', () => {
    expect(MERGE_FIELDS).toEqual(PRINTED_FIELDS.filter(f => f !== 'ocrSnapshot').map(f => (f === 'companyRaw' ? 'company' : f)))
  })
  it('rows: both empty skipped, identical (trim / case for emails) not selectable, phones / emails can be combined', () => {
    const rows = mergeRows(NEW, { ...OLD, emails: ['TARO@abc.jp ', 'Yamada@abc.jp'], website: '' })
    const by = Object.fromEntries(rows.map(r => [r.field, r]))
    expect(by.website).toBeUndefined()
    expect(by.name.same).toBe(true)
    expect(by.company).toMatchObject({ same: true, keep: { id: 'co1', raw: 'ABC商事' } })
    expect(by.emails.same).toBe(true)
    expect(by.phones).toMatchObject({ same: false, canBoth: true })
    expect(by.address).toMatchObject({ same: false, canBoth: false, keep: '', drop: '東京都千代田区1-1' })
    expect(by.title).toMatchObject({ keep: '部長', drop: '課長' })
  })
  it('default: keep value, empty -> drop, both lists -> both, rank follows title; choose moves rank with title', () => {
    const rows = mergeRows(NEW, OLD)
    const sel = defaultSelection(rows)
    expect(sel).toMatchObject({ title: 'keep', rank: 'keep', address: 'drop', phones: 'both', emails: 'both', deptPath: 'keep', metAt: 'keep' })
    expect(sel.name).toBeUndefined()
    const s2 = choose(sel, 'title', 'drop')
    expect(s2).toMatchObject({ title: 'drop', rank: 'drop' })
    expect(choose(s2, 'rank', 'keep')).toMatchObject({ title: 'drop', rank: 'keep' })
    const rowsNoTitle = mergeRows(card({ title: '', rank: 3 }), card({ title: '', rank: 5 }))
    expect(defaultSelection(rowsNoTitle)).toEqual({ rank: 'keep' })
  })
  it('buildChoices: company -> companyId + companyRaw; rank omitted while it follows; result fed to mergeRecord', () => {
    const k = { ...NEW, companyId: 'co2', companyRaw: 'XYZ' }
    const rows = mergeRows(k, OLD)
    let sel = choose(defaultSelection(rows), 'title', 'drop')
    sel = choose(sel, 'company', 'drop')
    const ch = buildChoices(rows, sel)
    expect(ch).toMatchObject({ title: 'drop', companyId: 'drop', companyRaw: 'drop', phones: 'both', address: 'drop' })
    expect('rank' in ch).toBe(false)
    const rec = mergeRecord(k, OLD, ch, { t: 'T' })
    expect(rec).toMatchObject({ title: '課長', rank: 5, companyId: 'co1', companyRaw: 'ABC商事', address: '東京都千代田区1-1' })
    expect(rec.phones).toEqual([{ type: 'office', value: '03-1234-5678' }, { type: 'mobile', value: '090-1111-2222' }])
    expect(buildChoices(rows, { ...sel, rank: 'keep' }).rank).toBe('keep')
    expect(buildChoices(rows, { name: 'drop', phones: 'nope' })).toEqual({})   // name not selectable, bad value ignored
  })
  it('combinedPreview: tags union, memo joined', () => {
    expect(combinedPreview(NEW, OLD)).toEqual({ tags: ['b', 'a'], memo: 'new\n—\nold' })
  })
  it('displayValue: emails one per line, company name + printed name, phones / dept / rank via formatValue', () => {
    const o = { empty: '—', phoneType: t => t.toUpperCase(), rankLabel: n => `${n} · R`, companyName: id => ({ co1: 'ABC株式会社' })[id] }
    expect(displayValue('emails', ['a@x.jp', 'b@x.jp'], o)).toBe('a@x.jp\nb@x.jp')
    expect(displayValue('company', { id: 'co1', raw: 'ABC商事' }, o)).toBe('ABC株式会社\nABC商事')
    expect(displayValue('company', { id: 'co1', raw: 'ABC株式会社' }, o)).toBe('ABC株式会社')
    expect(displayValue('company', { id: null, raw: 'XYZ' }, o)).toBe('XYZ')
    expect(displayValue('company', null, o)).toBe('—')
    expect(displayValue('phones', [{ type: 'mobile', value: '090' }], o)).toBe('MOBILE 090')
    expect(displayValue('deptPath', ['A', 'B'], o)).toBe('A › B')
    expect(displayValue('rank', 4, o)).toBe('4 · R')
    expect(displayValue('address', '', o)).toBe('—')
    expect(displayValue('metAt', '2026-10-01', { ...o, date: d => `D:${d}` })).toBe('D:2026-10-01')
    expect(displayValue('metAt', '2026-10-01', o)).toBe('2026-10-01')
    expect(displayValue('metAt', '', { ...o, date: d => `D:${d}` })).toBe('—')
  })
})

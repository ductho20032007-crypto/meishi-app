import { describe, it, expect } from 'vitest'
import { withValidation, aiProjection, reconcileValidation, AI_FIELDS } from '../../src/lib/validationState.js'
import { mergeRecords } from '../../src/lib/merge.js'
import { validateLocal } from '../../src/lib/validate.js'

const ai = (at = 'T1', stale = false) => ({ at, status: 'done', stale, results: [] })
const base = withValidation(null, {
  id: 'c', name: 'A', address: '東京都港区', emails: ['taro@abc.co.jp'],
  phones: [{ type: 'office', value: '03-1234-5678' }, { type: 'mobile', value: '090-1111-2222' }], memo: '', tags: [], validation: { ai: ai() }
}, 'T1')

describe('aiProjection (what the AI request would contain)', () => {
  it('company-level only: email domains, office/fax values, no mobiles / local parts / names', () => {
    expect(aiProjection(base)).toEqual({
      companyRaw: '', website: '', emailDomains: ['abc.co.jp'], address: '東京都港区', phones: ['03-1234-5678'], deptPath: []
    })
    expect(aiProjection(undefined)).toMatchObject({ emailDomains: [], phones: [] })
    expect(AI_FIELDS).toEqual(['companyRaw', 'website', 'emails', 'address', 'phones', 'deptPath'])
  })
})

describe('withValidation', () => {
  it('M1: keeps the previous local (and its at) when results are unchanged', () => {
    const n = withValidation(base, { ...base, memo: 'x' }, 'T2')
    expect(n.validation.local).toBe(base.validation.local)
    expect(n.validation.local.at).toBe('T1')
    const m = withValidation(base, { ...base, name: 'A3' }, 'T2')
    expect(m.validation.local.at).toBe('T2')
  })
  it('M2: stale only when the AI projection changes', () => {
    const st = patch => withValidation(base, { ...base, ...patch }, 'T2').validation.ai.stale
    expect(st({ emails: ['hanako@abc.co.jp'] })).toBe(false)                                   // local part
    expect(st({ phones: [base.phones[0], { type: 'mobile', value: '080-9999-9999' }] })).toBe(false)   // mobile
    expect(st({ phones: [{ type: 'fax', value: '03-1234-5678' }, base.phones[1]] })).toBe(false)       // office -> fax, same value
    expect(st({ name: 'B', title: '部長' })).toBe(false)
    expect(st({ emails: ['taro@xyz.co.jp'] })).toBe(true)
    expect(st({ phones: [{ type: 'office', value: '03-9999-9999' }] })).toBe(true)
    expect(st({ address: '大阪市' })).toBe(true)
    expect(st({ deptPath: ['営業部'] })).toBe(true)
  })
})

describe('reconcileValidation / mergeRecords (deterministic, merge-consistent)', () => {
  it('scenario 1: concurrent memo / tags edits -> no conflict, local.at = newest, results of the merged card', () => {
    const A = withValidation(base, { ...base, memo: 'x', updatedAt: 'T2' }, 'T2')
    const B = withValidation(base, { ...base, tags: ['t'], updatedAt: 'T3' }, 'T3')
    const r = mergeRecords(base, A, B)
    expect(r.conflicts).toEqual([])
    expect(r.merged.validation.local.results).toEqual(validateLocal(r.merged))
  })
  it('scenario 2: local results are recomputed from the merged fields', () => {
    const A = withValidation(base, { ...base, phones: [{ type: 'office', value: '090-1111-2222' }] }, 'T2')
    const B = withValidation(base, { ...base, address: '大阪府大阪市北区' }, 'T3')
    const r = mergeRecords(base, A, B)
    expect(r.merged.phones[0].value).toBe('090-1111-2222')
    expect(r.merged.address).toBe('大阪府大阪市北区')
    expect(r.merged.validation.local).toEqual({ at: 'T3', results: validateLocal(r.merged) })
    expect(r.merged.validation.local.results.find(x => x.code === 'L4').key).toBe('validate.L4.typeMobile')
  })
  it('scenario 3: a fresh AI result from one side is stale against the other side\'s address edit', () => {
    const A = { ...base, validation: { ...base.validation, ai: ai('T4') } }
    const B = withValidation(base, { ...base, address: '大阪府大阪市北区' }, 'T3')
    const r = mergeRecords(base, A, B)
    expect(r.merged.address).toBe('大阪府大阪市北区')
    expect(r.merged.validation.ai).toEqual({ ...ai('T4'), stale: true })
  })
  it('the AI winner is not stale when its own fields are what was merged', () => {
    const A = { ...base, memo: 'm', validation: { ...base.validation, ai: ai('T4') } }
    const B = { ...base, tags: ['x'] }
    expect(mergeRecords(base, A, B).merged.validation.ai).toEqual(ai('T4'))
  })
  it('both devices compute the same merged validation (commutative)', () => {
    const A = withValidation(base, { ...base, name: 'A1', address: '大阪府大阪市北区' }, 'T2')
    const B = withValidation(base, { ...base, memo: 'B', validation: { ...base.validation, ai: ai('T5') } }, 'T3')
    const ab = mergeRecords(base, A, B).merged.validation, ba = mergeRecords(base, B, A).merged.validation
    expect(ab).toEqual(ba)
  })
  it('records without validation on both sides (companies, v1 cards) are left alone', () => {
    const r = mergeRecords(null, { id: 'x', name: 'A' }, { id: 'x', name: 'A', memo: 'm' })
    expect('validation' in r.merged).toBe(false)
    expect(reconcileValidation({}, {}, { a: 1 })).toBeUndefined()
  })
})

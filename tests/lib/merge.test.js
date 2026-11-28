// tests/lib/merge.test.js
import { it, expect, describe } from 'vitest'
import { merge3, mergeRecords } from '../../src/lib/merge.js'
const base = { id: 'a', name: 'A', memo: '', tags: [], updatedAt: '1' }
it('takes non-overlapping changes from both sides', () => {
  const r = merge3(base, { ...base, memo: 'local', updatedAt: '2' }, { ...base, tags: ['x'], updatedAt: '3' })
  expect(r.conflicts).toEqual([])
  expect(r.merged).toMatchObject({ memo: 'local', tags: ['x'], updatedAt: '3' })
})
it('reports same-field conflicts', () => {
  const r = merge3(base, { ...base, name: 'L' }, { ...base, name: 'R' })
  expect(r.conflicts).toEqual(['name'])
})
it('no base: identical fields fine, differing fields conflict', () => {
  expect(merge3(null, { a: 1, b: 2 }, { a: 1, b: 3 }).conflicts).toEqual(['b'])
})
it('unions tags when both sides changed', () => {
  const r = merge3(base, { ...base, tags: ['a', 'b'] }, { ...base, tags: ['b', 'c'] })
  expect(r.conflicts).toEqual([])
  expect(r.merged.tags).toEqual(['a', 'b', 'c'])
})
it('tags union respects deletions relative to base', () => {
  const r = merge3({ ...base, tags: ['a'] }, { ...base, tags: ['b'] }, { ...base, tags: ['a', 'c'] })
  expect(r.conflicts).toEqual([])
  expect(r.merged.tags).toEqual(['b', 'c'])
})

describe('mergeRecords (internal fields auto-resolved)', () => {
  const b = { id: 'a', name: 'A', status: 'pending', ocrBy: null, ocrError: 'quota', ocrSnapshot: null, thumb: '', hasBack: false, createdAt: '1', updatedAt: '1' }
  it('takes OCR state from a done remote', () => {
    const r = mergeRecords(b, { ...b, status: 'pending', ocrError: 'busy', rereadFrom: { name: 'x' } }, { ...b, status: 'done', ocrBy: 'gemini', ocrError: null, ocrSnapshot: { name: 'R' } })
    expect(r.conflicts).toEqual([])
    expect(r.merged).toMatchObject({ status: 'done', ocrBy: 'gemini', ocrError: null, ocrSnapshot: { name: 'R' } })
  })
  it('keeps local OCR state when the remote is not done', () => {
    const r = mergeRecords(b, { ...b, status: 'done', ocrBy: 'gemini', ocrSnapshot: { n: 1 }, ocrError: null }, { ...b, ocrError: 'busy' })
    expect(r.conflicts).toEqual([])
    expect(r.merged).toMatchObject({ status: 'done', ocrBy: 'gemini', ocrSnapshot: { n: 1 }, ocrError: null })
  })
  it('thumb / hasBack prefer non-empty; createdAt never conflicts', () => {
    const r = mergeRecords(b, { ...b, thumb: 'data:l', hasBack: false, createdAt: '0' }, { ...b, thumb: '', hasBack: true, createdAt: '2' })
    expect(r.conflicts).toEqual([])
    expect(r.merged).toMatchObject({ thumb: 'data:l', hasBack: true })
  })
  it('user fields still conflict', () => {
    expect(mergeRecords(b, { ...b, name: 'L' }, { ...b, name: 'R' }).conflicts).toEqual(['name'])
  })
})

describe('mergeRecords: validation (app-managed, newer `at` per sub-key)', () => {
  const b = { id: 'a', name: 'A', updatedAt: '1' }
  const loc = at => ({ at, results: [{ code: 'L1', at }] })
  const ai = (at, stale = false) => ({ at, model: 'm', status: 'done', stale, results: [] })
  it('both sides changed: each of local / ai from the side with the newer at, never a conflict', () => {
    const r = mergeRecords({ ...b, validation: { local: loc('1') } },
      { ...b, validation: { local: loc('3'), ai: ai('2') } },
      { ...b, validation: { local: loc('2'), ai: ai('4') } })
    expect(r.conflicts).toEqual([])
    expect(r.merged.validation).toEqual({ local: loc('3'), ai: ai('4') })
  })
  it('a missing sub-key loses; missing validation on one side', () => {
    expect(mergeRecords(null, { ...b, validation: { local: loc('1') } }, { ...b, validation: { ai: ai('0') } }).merged.validation)
      .toEqual({ local: loc('1'), ai: ai('0') })
    const r = mergeRecords(null, { ...b }, { ...b, validation: { local: loc('1') } })
    expect(r.conflicts).toEqual([])
    expect(r.merged.validation).toEqual({ local: loc('1') })
    expect(mergeRecords(null, { ...b, validation: { local: loc('1') } }, { ...b }).merged.validation).toEqual({ local: loc('1') })
  })
  it('same at: local wins but a stale flag from either side is kept', () => {
    const r = mergeRecords(null, { ...b, validation: { local: loc('1'), ai: ai('5') } }, { ...b, validation: { local: loc('1'), ai: ai('5', true) } })
    expect(r.merged.validation.ai.stale).toBe(true)
  })
  it('user field conflicts are still reported next to it', () => {
    const r = mergeRecords(b, { ...b, name: 'L', validation: { local: loc('2') } }, { ...b, name: 'R', validation: { local: loc('3') } })
    expect(r.conflicts).toEqual(['name'])
    expect(r.merged.validation).toEqual({ local: loc('3') })
  })
})

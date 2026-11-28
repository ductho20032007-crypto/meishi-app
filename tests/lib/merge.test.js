// tests/lib/merge.test.js
import { it, expect, describe } from 'vitest'
import { merge3, mergeRecords } from '../../src/lib/merge.js'
import { validateLocal } from '../../src/lib/validate.js'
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

describe('mergeRecords: validation (app-managed, never a conflict)', () => {
  const b = { id: 'a', name: 'A', updatedAt: '1' }
  const loc = at => ({ at, results: [{ code: 'L1', at }] })
  const ai = (at, stale = false) => ({ at, model: 'm', status: 'done', stale, results: [] })
  const fresh = (rec, at) => ({ at, results: validateLocal(rec) })
  it('ai from the side with the newer at; local recomputed from the merged record with the newest at', () => {
    const r = mergeRecords({ ...b, validation: { local: loc('1') } },
      { ...b, validation: { local: loc('3'), ai: ai('2') } },
      { ...b, validation: { local: loc('2'), ai: ai('4') } })
    expect(r.conflicts).toEqual([])
    expect(r.merged.validation).toEqual({ local: fresh(r.merged, '3'), ai: ai('4') })
  })
  it('a missing sub-key loses; missing validation on one side', () => {
    expect(mergeRecords(null, { ...b, validation: { local: loc('1') } }, { ...b, validation: { ai: ai('0') } }).merged.validation.ai).toEqual(ai('0'))
    const r = mergeRecords(null, { ...b }, { ...b, validation: { local: loc('1') } })
    expect(r.conflicts).toEqual([])
    expect(r.merged.validation).toEqual({ local: fresh(r.merged, '1') })
  })
  it('same at: local wins but a stale flag from either side is kept', () => {
    const r = mergeRecords(null, { ...b, validation: { local: loc('1'), ai: ai('5') } }, { ...b, validation: { local: loc('1'), ai: ai('5', true) } })
    expect(r.merged.validation.ai.stale).toBe(true)
  })
  it('user field conflicts are still reported next to it', () => {
    const r = mergeRecords(b, { ...b, name: 'L', validation: { local: loc('2') } }, { ...b, name: 'R', validation: { local: loc('3') } })
    expect(r.conflicts).toEqual(['name'])
    expect(r.merged.validation.local.at).toBe('3')
  })
})

describe('v1.1 duplicate fields: union policy', () => {
  const b = { id: 'a', name: 'A', notDuplicateOf: ['x'], linkedCards: [], previousImages: [], career: [], updatedAt: '1' }
  it('notDuplicateOf / linkedCards / previousImages union when both sides changed (no conflict)', () => {
    const l = { ...b, notDuplicateOf: ['x', 'y'], linkedCards: ['l1'], previousImages: ['images/a-prev-1.jpg'], updatedAt: '2' }
    const r = { ...b, notDuplicateOf: ['x', 'z'], linkedCards: ['l2'], previousImages: ['images/a-prev-2.jpg'], updatedAt: '3' }
    const { merged, conflicts } = mergeRecords(b, l, r)
    expect(conflicts).toEqual([])
    expect(merged.notDuplicateOf).toEqual(['x', 'y', 'z'])
    expect(merged.linkedCards).toEqual(['l1', 'l2'])
    expect(merged.previousImages).toEqual(['images/a-prev-1.jpg', 'images/a-prev-2.jpg'])
  })
  it('union also without base, and never drops an entry one side still has', () => {
    const { merged, conflicts } = mergeRecords(b, { ...b, previousImages: ['p1'] }, { ...b, previousImages: [] })
    expect(conflicts).toEqual([])
    expect(merged.previousImages).toEqual(['p1'])
    expect(mergeRecords(null, { id: 'a', linkedCards: ['q'] }, { id: 'a', linkedCards: ['r'] }).merged.linkedCards).toEqual(['q', 'r'])
  })
  it('career: union by until|title|deptPath, sorted by until', () => {
    const e1 = { until: '2025-04-01', companyId: 'c', deptPath: ['営業本部', '第一営業部'], title: '課長', rank: 5, image: null }
    const e2 = { until: '2024-01-01', companyId: 'c', deptPath: ['営業本部'], title: '係長', rank: 6, image: 'images/a-prev-1.jpg' }
    const e1b = { ...e1, image: 'images/a-prev-2.jpg' }   // same key -> one entry (local first)
    const { merged, conflicts } = mergeRecords(b, { ...b, career: [e1] }, { ...b, career: [e1b, e2] })
    expect(conflicts).toEqual([])
    expect(merged.career).toEqual([e2, e1])
  })
  it('v1 records (no such fields) stay without them', () => {
    const v1 = { id: 'a', name: 'A', updatedAt: '1' }
    const { merged } = mergeRecords(v1, { ...v1, name: 'B', updatedAt: '2' }, v1)
    expect('career' in merged || 'linkedCards' in merged).toBe(false)
  })
})

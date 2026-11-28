import { it, expect } from 'vitest'
import { conflictFields, formatValue, fieldKey } from '../../src/lib/conflicts.js'

it('conflictFields: field list, remote / local deletion', () => {
  const local = { name: 'A' }, remote = { name: 'B' }
  expect(conflictFields({ fields: ['name', 'memo'], local, remote })).toEqual({ deleted: null, fields: ['name', 'memo'], local, remote })
  expect(conflictFields({ fields: ['*deleted'], local, remote: null })).toMatchObject({ deleted: 'remote', fields: [] })
  expect(conflictFields({ fields: ['*deleted-local'], local: null, remote })).toMatchObject({ deleted: 'local', fields: [] })
  expect(conflictFields(null)).toEqual({ deleted: null, fields: [], local: null, remote: null })
})

it('formatValue renders each field kind', () => {
  const o = { empty: '(empty)', phoneType: t => ({ mobile: 'Mobile' })[t] || t, companyName: id => (id === 'c1' ? 'ABC' : id) }
  expect(formatValue('memo', '', o)).toBe('(empty)')
  expect(formatValue('emails', [], o)).toBe('(empty)')
  expect(formatValue('companyId', 'c1', o)).toBe('ABC')
  expect(formatValue('deptPath', ['営業本部', '第一営業部'], o)).toBe('営業本部 › 第一営業部')
  expect(formatValue('phones', [{ type: 'mobile', value: '090' }, { type: 'fax', value: '03' }], o)).toBe('Mobile 090\nfax 03')
  expect(formatValue('tags', ['a', 'b'], o)).toBe('#a #b')
  expect(formatValue('emails', ['a@x', 'b@x'], o)).toBe('a@x, b@x')
  expect(formatValue('rank', 5, o)).toBe('5')
  expect(formatValue('thumb', 'data:image/jpeg;base64,xx', o)).toBe('[image]')
  expect(formatValue('memo', 'x'.repeat(300), o)).toHaveLength(160)
  expect(formatValue('ocrSnapshot', { a: 1 }, o)).toBe('{"a":1}')
})

it('hides internal fields, labels and formats ids / rank / aliases', () => {
  expect(conflictFields({ fields: ['name', 'ocrSnapshot', 'thumb', 'status', 'rereadFrom'], local: {}, remote: {} }).fields).toEqual(['name'])
  expect(fieldKey('companyId')).toBe('field.company')
  expect(fieldKey('name', true)).toBe('field.companyName')
  expect(fieldKey('memo')).toBe('field.memo')
  const o = { personName: id => (id === 'p1' ? '佐藤' : id), rankLabel: n => `${n} · Section` }
  expect(formatValue('reportsTo', 'p1', o)).toBe('佐藤')
  expect(formatValue('rank', 5, o)).toBe('5 · Section')
  expect(formatValue('deptAliases', { '第1営業部': '第一営業部' }, o)).toBe('第1営業部 → 第一営業部')
  expect(formatValue('thumb', 'data:image/jpeg;base64,x', { image: '(ảnh)' })).toBe('(ảnh)')
})

it('validation never appears in the conflict dialog field list', () => {
  expect(conflictFields({ fields: ['validation', 'name'], local: {}, remote: {} }).fields).toEqual(['name'])
})

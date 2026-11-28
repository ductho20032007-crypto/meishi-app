// Regressions from the Task 4 review (realistic cards that produced false positives).
import { describe, it, expect } from 'vitest'
import { validateLocal } from '../../src/lib/validate.js'

const card = (o = {}) => ({
  name: '', nameKana: '', nameLatin: '', companyRaw: '', deptPath: [], title: '', rank: null,
  phones: [], emails: [], address: '', website: '', ...o
})
const by = (rs, code) => rs.filter(r => r.code === code)
const P = (value, type = 'office') => ({ type, value })
const L4 = o => by(validateLocal(card(o)), 'L4')
const L5 = o => by(validateLocal(card(o)), 'L5')
const r = (o, code) => by(validateLocal(card(o)), code)

describe('phones', () => {
  it('I1: JP 0800 toll-free is 11 digits and not mobile', () => {
    expect(L4({ address: '福岡県福岡市博多区1-1', phones: [P('0800-123-4567')] })[0]).toMatchObject({ level: 'ok' })
    expect(L4({ address: '東京都', phones: [P('0800-123-4567', 'mobile')] })[0]).toMatchObject({ key: 'validate.L4.typeNotMobile' })
  })
  it('I2: VN 1800/1900 service numbers are valid, not mobile, no L5 (also without context / on a JP card)', () => {
    const o = { address: 'Hà Nội, Việt Nam', phones: [P('1900 1234'), P('1800 6789'), P('1900 54 54 54'), P('1900 1234', 'mobile')] }
    expect(L4(o).map(x => x.key)).toEqual(['validate.L4.ok', 'validate.L4.ok', 'validate.L4.ok', 'validate.L4.typeNotMobile'])
    expect(L5(o)).toEqual([])
    expect(L4({ phones: [P('1900 1234')], emails: ['a@b.vn'] })[0]).toMatchObject({ level: 'ok', params: { country: 'VN' } })
    expect(L4({ address: '東京都千代田区', phones: [P('1900 1234')] })[0]).toMatchObject({ level: 'ok', params: { country: 'VN' } })
  })
  it('I3: labels and annotations are stripped before parsing', () => {
    for (const v of ['TEL: 03-1234-5678', 'Tel. 03-1234-5678', '電話：03-1234-5678', 'FAX 03-1234-5678', '03-1234-5678(代)', '03-1234-5678（代表）',
      '03-1234-5678(直通)', '03-1234-5678(内線 234)', '03-1234-5678 (ext. 12)', '03-1234-5678 内線123']) {
      expect(L4({ address: '東京都新宿区西新宿2-8-1', phones: [P(v)] })[0], v).toMatchObject({ level: 'ok' })
    }
    for (const [v, t] of [['ĐT: 024 3825 1234', 'office'], ['Hotline: 1900 1234', 'office'], ['Mobile: 0912 345 678', 'mobile'], ['DĐ: 0912 345 678', 'mobile'], ['携帯：090-1234-5678', 'mobile']]) {
      expect(L4({ address: v.startsWith('携') ? '東京都' : 'Hà Nội', phones: [P(v, t)] })[0], v).toMatchObject({ level: 'ok' })
    }
  })
  it('I3: "TEL … / FAX …" in one value -> warn with a split suggestion (array of phones)', () => {
    const x = L4({ address: '東京都新宿区', phones: [P('TEL 03-1234-5678 / FAX 03-1234-5679')] })
    expect(x).toHaveLength(1)
    expect(x[0]).toMatchObject({
      level: 'warn', key: 'validate.L4.combined', index: 0,
      suggestion: [{ type: 'office', value: '03-1234-5678' }, { type: 'fax', value: '03-1234-5679' }]
    })
    expect(L4({ address: '東京都新宿区', phones: [P('TEL 03-1234-5678 FAX 03-1234-5679')] })[0].suggestion).toHaveLength(2)
    expect(L4({ address: '東京都新宿区', phones: [P('03-1234-5678 / 090-1111-2222')] })[0].suggestion)
      .toEqual([{ type: 'office', value: '03-1234-5678' }, { type: 'mobile', value: '090-1111-2222' }])
    expect(L4({ address: '東京都新宿区', phones: [P('03-1234-5678/5679')] })[0].key).not.toBe('validate.L4.combined')
  })
  it('I4: address beats a foreign phone on the card; a plausibly foreign number is judged by its own country', () => {
    const mixed = L4({ name: 'Nguyễn Văn An', address: '東京都千代田区1-1', phones: [P('03-1234-5678'), P('+84 912 345 678', 'mobile')] })
    expect(mixed.map(x => [x.level, x.params.country])).toEqual([['ok', 'JP'], ['ok', 'VN']])
    const vnCard = L4({ name: '山田太郎', address: 'Tòa nhà ABC, Quận 1, TP.HCM', phones: [P('028 3823 4567'), P('090-1234-5678', 'mobile')] })
    expect(vnCard.map(x => [x.level, x.params.country])).toEqual([['ok', 'VN'], ['ok', 'JP']])
    expect(L4({ address: '東京都', phones: [P('090-1234-567', 'mobile')] })[0].key).toBe('validate.L4.digits')   // still an error
  })
  it('M5: old VN 04 / 08 landlines -> warn with 024 / 028', () => {
    expect(L4({ address: 'Hà Nội', phones: [P('04 3823 4567')] })[0])
      .toMatchObject({ level: 'warn', key: 'validate.L4.oldArea', suggestion: { type: 'office', value: '024 3823 4567' } })
    expect(L4({ address: 'Quận 1, TP. Hồ Chí Minh', phones: [P('(08) 3823 4567')] })[0])
      .toMatchObject({ key: 'validate.L4.oldArea', suggestion: { type: 'office', value: '(028) 3823 4567' } })
    expect(L4({ address: 'Hà Nội', phones: [P('+84 4 3823 4567', 'fax')] })[0].suggestion).toEqual({ type: 'fax', value: '+84 24 3823 4567' })
    expect(L4({ address: 'Quận 1, TP. Hồ Chí Minh', phones: [P('0838 234 567', 'mobile')] })[0].level).toBe('ok')   // 083x is a mobile prefix now
  })
  it('M3: VN address city = the LAST city named; JP = the first', () => {
    expect(L5({ address: 'Xa lộ Hà Nội, TP. Thủ Đức, TP. Hồ Chí Minh', phones: [P('028 3823 4567')] })[0].level).toBe('ok')
    expect(L5({ address: 'Đường Đà Nẵng, Ngô Quyền, Hải Phòng', phones: [P('0225 3123 456', 'fax')] })[0].level).toBe('ok')
    expect(L5({ address: '〒530-0001 大阪府大阪市北区梅田1-1（本社：東京都千代田区）', phones: [P('06-1234-5678')] })[0].level).toBe('ok')
  })
  it('M4: nested JP codes — a separated first group is the exact code; unseparated nested prefixes are skipped', () => {
    expect(L5({ address: '福岡県福岡市博多区1-1', phones: [P('092-123-4567')] })[0].level).toBe('ok')
    expect(L5({ address: '福岡県福岡市博多区1-1', phones: [P('0920-12-3456')] })).toEqual([])   // 0920 = Iki, not Fukuoka
    expect(L5({ address: '東京都千代田区', phones: [P('0920-12-3456')] })).toEqual([])
    expect(L5({ address: '東京都千代田区', phones: [P('0921234567')] })).toEqual([])             // unseparated, 092 has sub-codes
    expect(L5({ address: '大阪府大阪市北区', phones: [P('0312345678')] })[0].level).toBe('warn') // 03 has none
    expect(L5({ address: '大阪府大阪市北区', phones: [P('+81 3 1234 5678')] })[0].level).toBe('warn')
    expect(L5({ address: '東京都港区', phones: [P('03(1234)5678')] })[0].level).toBe('ok')
  })
})

describe('names, title, address, email', () => {
  it('I5: ・ ･ ＝ = allowed in kana and kept in the suggestion', () => {
    expect(r({ nameKana: 'まいける・じょーだん' }, 'L8')[0].level).toBe('ok')
    expect(r({ nameKana: 'まいける＝じょーだん' }, 'L8')[0].level).toBe('ok')
    expect(r({ name: '山田', nameKana: 'マイケル･ジョーダン' }, 'L8').find(x => x.field === 'nameKana').suggestion).toBe('まいける・じょーだん')
  })
  it('I5: katakana reading is fine for a katakana or Latin name', () => {
    expect(r({ name: 'ジョン・スミス', nameKana: 'ジョン・スミス' }, 'L8').find(x => x.field === 'nameKana').level).toBe('ok')
    expect(r({ name: 'Nguyễn Văn An', nameKana: 'グエン・ヴァン・アン' }, 'L8').find(x => x.field === 'nameKana').level).toBe('ok')
    expect(r({ name: '山田 太郎', nameKana: 'ヤマダ タロウ' }, 'L8').find(x => x.field === 'nameKana').level).toBe('warn')
  })
  it('M5: comma allowed in Latin names', () => {
    expect(r({ nameLatin: 'YAMADA, Taro' }, 'L8')[0].level).toBe('ok')
  })
  it('M5: Latin title containing a one-word dept is fine; otherwise the rest of the title is suggested', () => {
    expect(r({ title: 'Sales Manager', rank: 5, deptPath: ['Sales'] }, 'L7').find(x => x.field === 'title').level).toBe('ok')
    expect(r({ title: 'Senior Manager, Sales Dept.', deptPath: ['Sales Dept.'] }, 'L7').find(x => x.field === 'title').suggestion).toBe('Senior Manager')
  })
  it('M5: VN trailing postal code not after số / No. / house-number words', () => {
    expect(r({ address: 'Hà Nội, ngõ 12, số 34567' }, 'L6')).toEqual([])
    expect(r({ address: 'Hà Nội, No. 34567' }, 'L6')).toEqual([])
    expect(r({ address: 'Số 1 Đại Cồ Việt, Hai Bà Trưng, Hà Nội 11615' }, 'L6')[0].level).toBe('ok')
  })
  it('M5: internationalised (Unicode) domains are a warning at most', () => {
    expect(r({ emails: ['info@例え.jp'] }, 'L1')[0]).toMatchObject({ level: 'warn', key: 'validate.L1.idn', suggestion: null })
  })
})

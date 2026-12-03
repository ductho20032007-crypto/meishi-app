import { describe, it, expect } from 'vitest'
import { normEmail, normMobile, normName, normKana, normLatin, cardMobiles, findDuplicates, duplicateIndex, LEVELS, ageKey } from '../../src/lib/duplicates.js'

describe('ageKey (order of candidates)', () => {
  it('date met, else the day added; then createdAt, id', () => {
    const k = (o) => ageKey({ id: 'x', ...o })
    expect(k({ metAt: '', createdAt: '2026-03-01T10:00:00Z' }) > k({ metAt: '2025-01-01', createdAt: '2026-04-01T00:00:00Z' })).toBe(true)
    expect(k({ metAt: '', createdAt: '2020-03-01T10:00:00Z' }) < k({ metAt: '2025-01-01' })).toBe(true)
    const self = { id: 's', name: '山田 太郎', companyId: 'co', status: 'done', emails: ['t@a.jp'] }
    const metOld = { id: 'a', name: '山田 太郎', companyId: 'co', status: 'done', emails: ['t@a.jp'], metAt: '2024-01-01', createdAt: '2026-05-01T00:00:00Z' }
    const addedNew = { id: 'b', name: '山田 太郎', companyId: 'co', status: 'done', emails: ['t@a.jp'], metAt: '', createdAt: '2026-02-01T00:00:00Z' }
    expect(findDuplicates(self, [self, metOld, addedNew]).map(m => m.id)).toEqual(['b', 'a'])   // newest first
  })
})

let seq = 0
const card = (o = {}) => ({
  id: o.id || `c${++seq}`, status: 'done', name: '', nameKana: '', nameLatin: '', companyId: null, companyRaw: '',
  phones: [], emails: [], metAt: '', createdAt: '2026-01-01T00:00:00Z', ...o
})

describe('normalisers', () => {
  it('normEmail: trim, NFKC, lowercase, mailto stripped; garbage -> empty', () => {
    expect(normEmail('  Taro@ABC.example.JP ')).toBe('taro@abc.example.jp')
    expect(normEmail('ｔａｒｏ＠abc.example.jp')).toBe('taro@abc.example.jp')
    expect(normEmail('mailto:x@y.jp')).toBe('x@y.jp')
    expect(normEmail('no-at-sign')).toBe('')
    expect(normEmail(null)).toBe('')
  })
  it('normMobile: country-aware via parsePhone, digits only', () => {
    expect(normMobile('+81 90-1234-5678')).toBe('09012345678')
    expect(normMobile('090 (1234) 5678')).toBe('09012345678')
    expect(normMobile('+84 912 345 678')).toBe('0912345678')
    expect(normMobile('0912.345.678')).toBe('0912345678')
    expect(normMobile('携帯 090-1234-5678')).toBe('09012345678')
    expect(normMobile('+1 415 555 0100')).toBe('+14155550100')
    expect(normMobile('12-3')).toBe('')
    expect(normMobile('')).toBe('')
  })
  it('normName: NFKC, no spaces, Vietnamese diacritics stripped, lowercase; kana dakuten kept', () => {
    expect(normName('山田　太郎')).toBe('山田太郎')
    expect(normName('Nguyễn Văn Đức')).toBe(normName('nguyen van duc'))
    expect(normName('NGUYEN VAN DUC')).toBe(normName('Đức Nguyễn Văn'))
    expect(normName('ガ')).not.toBe(normName('カ'))
  })
  it('normKana: hiragana = katakana, half-width = full-width, spaces / dots ignored', () => {
    expect(normKana('やまだ たろう')).toBe(normKana('ヤマダ・タロウ'))
    expect(normKana('ﾔﾏﾀﾞ ﾀﾛｳ')).toBe(normKana('ヤマダ タロウ'))
    expect(normKana('ヤマダ')).not.toBe(normKana('ヤマタ'))
  })
  it('normLatin: diacritics, case, punctuation, token order ignored', () => {
    expect(normLatin('Taro YAMADA')).toBe(normLatin('Yamada, Taro'))
    expect(normLatin('Nguyễn Văn A')).toBe(normLatin('NGUYEN VAN A'))
  })
  it('cardMobiles: mobile-typed or mobile-labelled; office / fax never', () => {
    expect(cardMobiles({ phones: [
      { type: 'mobile', value: '090-1111-2222' }, { type: 'office', value: '03-1234-5678' }, { type: 'fax', value: '090-9999-9999' },
      { value: '080-3333-4444' }, { type: 'office', value: '携帯 070-5555-6666' }
    ] })).toEqual(['09011112222', '08033334444', '07055556666'])
    expect(cardMobiles({})).toEqual([])
  })
})

describe('findDuplicates', () => {
  it('certain: same email (normalised) and same mobile', () => {
    const a = card({ emails: ['Taro@ABC.jp'] })
    const b = card({ emails: ['taro@abc.jp '] })
    const m = card({ phones: [{ type: 'mobile', value: '+81 90-1234-5678' }] })
    const n = card({ phones: [{ type: 'mobile', value: '09012345678' }] })
    expect(findDuplicates(a, [a, b, m, n])).toEqual([{ id: b.id, level: 'certain', reasons: ['email'] }])
    expect(findDuplicates(m, [a, b, m, n])).toEqual([{ id: n.id, level: 'certain', reasons: ['mobile'] }])
  })
  it('office / fax numbers never count', () => {
    const a = card({ phones: [{ type: 'office', value: '03-1234-5678' }, { type: 'fax', value: '03-1234-5679' }] })
    const b = card({ phones: [{ type: 'office', value: '03-1234-5678' }, { type: 'fax', value: '03-1234-5679' }] })
    expect(findDuplicates(a, [a, b])).toEqual([])
  })
  it('likely: same name / kana / latin and same company; possible: same name, other company', () => {
    const a = card({ name: '山田 太郎', nameKana: 'ヤマダ タロウ', nameLatin: 'Taro Yamada', companyId: 'co1' })
    const b = card({ name: '山田太郎', companyId: 'co1' })
    const k = card({ name: '山田太朗', nameKana: 'やまだ たろう', companyId: 'co1' })   // OCR misread kanji
    const l = card({ name: '', nameLatin: 'YAMADA Taro', companyId: 'co1' })
    const o = card({ name: '山田太郎', companyId: 'co2' })
    const kOther = card({ nameKana: 'ヤマダタロウ', companyId: 'co2' })              // kana alone, other company: nothing
    const r = findDuplicates(a, [a, b, k, l, o, kOther])
    expect(r.find(x => x.id === b.id)).toEqual({ id: b.id, level: 'likely', reasons: ['name+company'] })
    expect(r.find(x => x.id === k.id)).toEqual({ id: k.id, level: 'likely', reasons: ['kana+company'] })
    expect(r.find(x => x.id === l.id)).toEqual({ id: l.id, level: 'likely', reasons: ['latin+company'] })
    expect(r.find(x => x.id === o.id)).toEqual({ id: o.id, level: 'possible', reasons: ['name'] })
    expect(r.find(x => x.id === kOther.id)).toBeUndefined()
    expect(r.at(-1).id).toBe(o.id)
  })
  it('same company by normalised companyRaw when companyId is missing', () => {
    const a = card({ name: 'Nguyễn Văn A', companyRaw: 'Công ty TNHH ABC' })
    const b = card({ name: 'Nguyen Van A', companyRaw: 'ABC Co., Ltd.' })
    expect(findDuplicates(a, [a, b])).toEqual([{ id: b.id, level: 'likely', reasons: ['name+company'] }])
  })
  it('several reasons -> best level, all reasons; sorted by level then newest (metAt, createdAt)', () => {
    const a = card({ name: '山田太郎', companyId: 'co1', emails: ['t@x.jp'] })
    const old = card({ name: '山田太郎', companyId: 'co1', emails: ['t@x.jp'], metAt: '2025-01-01' })
    const neu = card({ name: '山田太郎', companyId: 'co1', emails: ['t@x.jp'], metAt: '2026-05-01' })
    const p = card({ name: '山田太郎', companyId: 'co9', metAt: '2026-12-01' })
    const r = findDuplicates(a, [p, old, a, neu])
    expect(r.map(x => x.id)).toEqual([neu.id, old.id, p.id])
    expect(r[0]).toEqual({ id: neu.id, level: 'certain', reasons: ['email', 'name+company'] })
    expect(LEVELS).toEqual(['certain', 'likely', 'possible'])
  })
  it('excludes self, notDuplicateOf / linkedCards in either direction, pending cards without data', () => {
    const a = card({ id: 'A', emails: ['t@x.jp'], notDuplicateOf: ['B'] })
    const b = card({ id: 'B', emails: ['t@x.jp'] })
    const c = card({ id: 'C', emails: ['t@x.jp'], linkedCards: ['A'] })
    const d = card({ id: 'D', emails: ['t@x.jp'] })
    const e = card({ id: 'E', status: 'pending' })
    expect(findDuplicates(a, [a, b, c, d, e]).map(x => x.id)).toEqual(['D'])
    expect(findDuplicates(b, [a, b, c, d, e]).map(x => x.id).sort()).toEqual(['C', 'D'])
    // a pending card that keeps its data (Read again) still counts
    const f = card({ id: 'F', status: 'pending', emails: ['t@x.jp'] })
    expect(findDuplicates(d, [d, f]).map(x => x.id)).toEqual(['F'])
  })
  it('v1 cards (no v1.1 fields, missing arrays) work', () => {
    const v1a = { id: 'v1a', status: 'done', name: '山田太郎', companyId: 'co1', emails: ['t@x.jp'], phones: [], createdAt: '1' }
    const v1b = { id: 'v1b', status: 'done', name: '山田太郎', companyId: 'co1', createdAt: '2' }
    expect(findDuplicates(v1a, [v1a, v1b])).toEqual([{ id: 'v1b', level: 'likely', reasons: ['name+company'] }])
    expect(duplicateIndex([v1a, v1b]).get('v1b')).toEqual([{ id: 'v1a', level: 'likely', reasons: ['name+company'] }])
  })
})

describe('duplicateIndex', () => {
  it('maps every card with candidates to the same result as findDuplicates', () => {
    const cards = [
      card({ id: 'A', name: '山田太郎', companyId: 'co1', emails: ['t@x.jp'] }),
      card({ id: 'B', name: '山田 太郎', companyId: 'co1' }),
      card({ id: 'C', name: '山田太郎', companyId: 'co2', notDuplicateOf: ['A'] }),
      card({ id: 'D', name: '佐藤花子' })
    ]
    const idx = duplicateIndex(cards)
    for (const c of cards) expect(idx.get(c.id) || []).toEqual(findDuplicates(c, cards))
    expect(idx.has('D')).toBe(false)
  })
  it('2,000 cards in < 200 ms', () => {
    const cards = []
    for (let i = 0; i < 2000; i++) {
      cards.push(card({
        id: `p${i}`, name: `名前${i % 1500}`, nameKana: `カナ${i % 1700}`, nameLatin: `Name ${i % 1800}`, companyId: `co${i % 40}`,
        emails: [`u${i % 1900}@x${i % 40}.jp`], phones: [{ type: 'mobile', value: `090-${String(1000 + (i % 1950)).padStart(4, '0')}-0000` }, { type: 'office', value: '03-1234-5678' }]
      }))
    }
    // best of 3 (the first run also pays JIT warm-up; the suite runs files in parallel workers)
    let ms = Infinity, idx
    for (let r = 0; r < 3; r++) { const t0 = performance.now(); idx = duplicateIndex(cards); ms = Math.min(ms, performance.now() - t0) }
    expect(idx.size).toBeGreaterThan(0)
    expect(ms).toBeLessThan(process.env.CI ? 800 : 200)   // shared CI runners: x4
  })
})

describe('review I4 / minors: fewer false positives, no quadratic worst case', () => {
  it('role addresses (info@, sales@, お問い合わせ…) give no email reason', () => {
    for (const local of ['info', 'Sales', 'contact', 'support', 'toiawase', 'otoiawase', 'no-reply', 'noreply', 'ir', 'cs', 'eigyo', 'saiyo']) {
      const a = card({ name: '佐藤一郎', emails: [`${local}@abc.jp`] })
      const b = card({ name: '鈴木花子', emails: [`${local.toUpperCase()}@abc.jp`] })
      expect(findDuplicates(a, [a, b]), local).toEqual([])
    }
  })
  it('an email / mobile shared by more than 5 cards is a shared address: no reason', () => {
    const cards = Array.from({ length: 6 }, (_, i) => card({ id: `s${i}`, name: `人${i}号`, emails: ['team@abc.jp'], phones: [{ type: 'mobile', value: '090-1234-5678' }] }))
    expect(findDuplicates(cards[0], cards)).toEqual([])
    expect(findDuplicates(cards[0], cards.slice(0, 5)).map(x => x.level)).toEqual(['certain', 'certain', 'certain', 'certain'])
  })
  it('same email but both names present and different -> likely, not certain', () => {
    const a = card({ name: '佐藤一郎', emails: ['t.sato@abc.jp'] })
    const b = card({ name: '鈴木花子', emails: ['t.sato@abc.jp'] })
    const c = card({ name: '', emails: ['t.sato@abc.jp'] })
    const r = findDuplicates(a, [a, b, c])
    expect(r.find(x => x.id === b.id)).toEqual({ id: b.id, level: 'likely', reasons: ['email'] })
    expect(r.find(x => x.id === c.id).level).toBe('certain')
  })
  it('honorifics at the ends of names are ignored', () => {
    expect(normName('山田太郎 様')).toBe(normName('山田太郎'))
    expect(normName('山田太郎さん')).toBe(normName('山田太郎'))
    expect(normName('Mr. Taro Yamada')).toBe(normName('Taro Yamada'))
    expect(normName('Ông Nguyễn Văn An')).toBe(normName('Nguyen Van An'))
    expect(normName('Chị Lan')).toBe(normName('Lan'))
  })
  it('Latin-script names in `name` match in any word order; CJK names unchanged', () => {
    const a = card({ name: 'Nguyễn Văn An', companyRaw: 'FPT' })
    const b = card({ name: 'An Nguyen Van', companyRaw: 'FPT' })
    expect(findDuplicates(a, [a, b])).toEqual([{ id: b.id, level: 'likely', reasons: ['name+company'] }])
    expect(normName('山田太郎')).toBe('山田太郎')
  })
  it('an untyped VN national mobile matches the +84 form of a mobile', () => {
    const a = card({ name: 'x1', phones: ['+84 912 345 678'] })
    const b = card({ name: 'x2', phones: ['0912345678'] })
    expect(findDuplicates(a, [a, b]).map(x => x.reasons)).toEqual([['mobile']])
    // two untyped national numbers in that shape alone (could be JP landlines) do not match each other
    const c = card({ name: 'x3', phones: ['0921234567'] })
    const d = card({ name: 'x4', phones: ['0921234567'] })
    expect(findDuplicates(c, [c, d])).toEqual([])
  })
  it('duplicateIndex({ levels }) keeps only those levels (list chip)', () => {
    const a = card({ id: 'A', name: '山田太郎', companyId: 'co1' })
    const b = card({ id: 'B', name: '山田太郎', companyId: 'co2' })
    expect(duplicateIndex([a, b]).size).toBe(2)
    expect(duplicateIndex([a, b], { levels: ['certain', 'likely'] }).size).toBe(0)
  })
  it('2,000 cards sharing info@ / one kana / one name: fast', () => {
    const mk = o => Array.from({ length: 2000 }, (_, i) => card({ id: `q${i}`, name: `名${i}`, companyId: `co${i % 200}`, ...o(i) }))
    for (const cards of [mk(() => ({ emails: ['info@big.co.jp'] })), mk(() => ({ emails: ['team@big.co.jp'], phones: [{ type: 'mobile', value: '090-1234-5678' }] })),
      mk(() => ({ nameKana: 'ヤマダ' })), mk(() => ({ name: '山田太郎' }))]) {
      let ms = Infinity
      for (let r = 0; r < 2; r++) { const t0 = performance.now(); duplicateIndex(cards); ms = Math.min(ms, performance.now() - t0) }
      expect(ms).toBeLessThan(process.env.CI ? 1200 : 300)   // shared CI runners: x4
    }
  })
})

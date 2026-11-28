import { describe, it, expect } from 'vitest'
import { validateLocal, toHiragana, websiteDomain, parsePhone } from '../../src/lib/validate.js'
import en from '../../src/i18n/en.json'

const card = (o = {}) => ({
  name: '', nameKana: '', nameLatin: '', companyRaw: '', deptPath: [], title: '', rank: null,
  phones: [], emails: [], address: '', website: '', ...o
})
const by = (rs, code) => rs.filter(r => r.code === code)
const one = (rs, code) => { const x = by(rs, code); expect(x).toHaveLength(1); return x[0] }
const at = k => k.split('.').reduce((o, x) => o?.[x], en)

describe('shape', () => {
  it('empty card -> no results; missing fields tolerated', () => {
    expect(validateLocal(card())).toEqual([])
    expect(validateLocal({})).toEqual([])
    expect(validateLocal(null)).toEqual([])
  })
  it('every result has the documented shape and an existing i18n key with matching params', () => {
    const rs = validateLocal(card({
      name: '山田 太郎', nameKana: 'ヤマダ タロウ', nameLatin: 'Taro Yamada', title: '営業部長', rank: 5, deptPath: ['営業部'],
      emails: ['taro@abc.co.jp', 'x＠abc.co.jp', 'bad@', 'a@gmail.com'], website: 'https://www.abc.co.jp/',
      phones: [{ type: 'office', value: '03-1234-5678' }, { type: 'office', value: '090-1234-5678' }, { type: 'fax', value: '06-1234-567' }],
      address: '〒1000005 東京都千代田区丸の内1-1-1'
    }))
    expect(rs.length).toBeGreaterThan(10)
    for (const r of rs) {
      expect(r.code).toMatch(/^L[1-8]$/)
      expect(['ok', 'warn', 'error']).toContain(r.level)
      expect(typeof r.field).toBe('string')
      expect(r.key).toMatch(new RegExp(`^validate\\.${r.code}\\.`))
      expect(typeof at(r.key)).toBe('string')
      expect(r).toHaveProperty('suggestion')
      const ph = [...at(r.key).matchAll(/\{(\w+)\}/g)].map(m => m[1])
      for (const p of ph) expect(r.params).toHaveProperty(p)
      if (['emails', 'phones'].includes(r.field) && r.code !== 'L3') expect(Number.isInteger(r.index)).toBe(true)
    }
    expect(JSON.parse(JSON.stringify(rs))).toEqual(rs)   // plain data (stored in the card JSON)
  })
})

describe('L1 email format + OCR misreads', () => {
  it.each([
    ['taro.yamada@abc.co.jp', 'ok', null],
    ['a+b@sub.example.com', 'ok', null],
    ['taro＠ａｂｃ．co.jp', 'error', 'taro@abc.co.jp'],          // full-width
    ['taro@abc,co,jp', 'error', 'taro@abc.co.jp'],               // ',' instead of '.'
    ['taro @ abc.co.jp', 'error', 'taro@abc.co.jp'],             // spaces
    ['taro@abc.corn', 'warn', 'taro@abc.com'],                   // rn read for m in the TLD
    ['taro@abc.c0.jp', 'warn', 'taro@abc.co.jp'],                // 0 read for o
    ['taro@abc.co.jp.', 'error', 'taro@abc.co.jp'],              // trailing dot
    ['taro@abc', 'error', null],
    ['@abc.co.jp', 'error', null],
    ['taro@@abc.co.jp', 'error', null],
    ['ta..ro@abc.co.jp', 'error', null]
  ])('%s -> %s (%s)', (e, level, suggestion) => {
    const r = one(validateLocal(card({ emails: [e] })), 'L1')
    expect(r).toMatchObject({ field: 'emails', index: 0, level, suggestion })
    expect(r.params.value).toBe(e)
  })
  it('domain one OCR swap away from the website domain -> suggestion with the website domain', () => {
    for (const [e, w, fix] of [
      ['taro@exarnple.co.jp', 'example.co.jp', 'taro@example.co.jp'],   // rn / m
      ['taro@examp1e.com', 'www.example.com', 'taro@example.com'],      // 1 / l
      ['taro@g0odcorp.vn', 'http://goodcorp.vn', 'taro@goodcorp.vn'],  // 0 / o
      ['taro@jp.exarnple.com', 'example.com', 'taro@jp.example.com']    // subdomain kept
    ]) {
      const r = one(validateLocal(card({ emails: [e], website: w })), 'L1')
      expect(r).toMatchObject({ level: 'warn', key: 'validate.L1.suspectFix', suggestion: fix })
    }
  })
  it('a digit between letters of the domain is suspicious even without a website', () => {
    expect(one(validateLocal(card({ emails: ['a@g0ogle-corp.com'] })), 'L1')).toMatchObject({ level: 'warn', key: 'validate.L1.suspect', suggestion: null })
    expect(one(validateLocal(card({ emails: ['taro1985@abc.co.jp'] })), 'L1').level).toBe('ok')   // local part is not judged
    expect(one(validateLocal(card({ emails: ['a@web2.jp'] })), 'L1').level).toBe('ok')
  })
  it('several emails: one entry each, with index; empty strings skipped', () => {
    const rs = by(validateLocal(card({ emails: ['a@x.jp', '', 'b@x,jp'] })), 'L1')
    expect(rs.map(r => [r.index, r.level])).toEqual([[0, 'ok'], [2, 'error']])
  })
})

describe('L2 email domain vs website', () => {
  it.each([
    ['taro@abc.co.jp', 'https://www.abc.co.jp/company/', 'ok'],
    ['taro@abc.co.jp', 'abc.co.jp', 'ok'],
    ['taro@jp.abc.com', 'www.abc.com', 'ok'],          // subdomain
    ['taro@abc.com', 'global.abc.com', 'ok'],          // parent
    ['taro@ABC.CO.JP', 'http://abc.co.jp:8080', 'ok'],
    ['taro@xyz.co.jp', 'www.abc.co.jp', 'warn'],
    ['taro@bc.co.jp', 'abc.co.jp', 'warn']             // suffix but not a subdomain
  ])('%s vs %s -> %s', (e, w, level) => {
    expect(one(validateLocal(card({ emails: [e], website: w })), 'L2')).toMatchObject({ field: 'emails', index: 0, level })
  })
  it('free mail providers get their own message', () => {
    expect(one(validateLocal(card({ emails: ['taro@gmail.com'], website: 'abc.co.jp' })), 'L2')).toMatchObject({ level: 'warn', key: 'validate.L2.freeMail' })
  })
  it('skipped without website or for invalid emails', () => {
    expect(by(validateLocal(card({ emails: ['a@abc.jp'] })), 'L2')).toEqual([])
    expect(by(validateLocal(card({ emails: ['bad'], website: 'abc.jp' })), 'L2')).toEqual([])
    expect(by(validateLocal(card({ emails: ['a@abc.jp'], website: 'not a url' })), 'L2')).toEqual([])
  })
  it('websiteDomain', () => {
    expect(websiteDomain('HTTPS://WWW.Abc.co.jp/x?y#z')).toBe('abc.co.jp')
    expect(websiteDomain('ｗｗｗ．abc．com')).toBe('abc.com')
    expect(websiteDomain('')).toBeNull()
  })
})

describe('L3 all emails on the same domain', () => {
  it('one email -> no check; same / related domains -> ok; different -> warn', () => {
    expect(by(validateLocal(card({ emails: ['a@abc.jp'] })), 'L3')).toEqual([])
    expect(one(validateLocal(card({ emails: ['a@abc.jp', 'b@ABC.jp', 'c@jp.abc.jp'] })), 'L3')).toMatchObject({ field: 'emails', level: 'ok' })
    const r = one(validateLocal(card({ emails: ['a@abc.jp', 'b@xyz.jp'] })), 'L3')
    expect(r).toMatchObject({ level: 'warn', key: 'validate.L3.mixed', suggestion: null })
    expect(r.params.domains).toBe('abc.jp, xyz.jp')
  })
  it('invalid emails are ignored', () => {
    expect(by(validateLocal(card({ emails: ['a@abc.jp', 'garbage'] })), 'L3')).toEqual([])
  })
})

describe('parsePhone', () => {
  it.each([
    ['03-1234-5678', { intl: null, national: '0312345678' }],
    ['+81 3-1234-5678', { intl: 'JP', national: '0312345678' }],
    ['+81 (0)3 1234 5678', { intl: 'JP', national: '0312345678' }],
    ['0081-90-1234-5678', { intl: 'JP', national: '09012345678' }],
    ['+84 912 345 678', { intl: 'VN', national: '0912345678' }],
    ['(+84) 24 3825 1234', { intl: 'VN', national: '02438251234' }],
    ['＋８１　９０－１２３４－５６７８', { intl: 'JP', national: '09012345678' }],
    ['03-1234-5678 内線 123', { intl: null, national: '0312345678' }],
    ['03-1234-5678 ext. 12', { intl: null, national: '0312345678' }],
    ['+1 212 555 0100', { intl: 'other', national: null }]
  ])('%s', (v, exp) => expect(parsePhone(v)).toMatchObject(exp))
  it('OCR letters O / l in a number', () => {
    expect(parsePhone('O3-l234-5678')).toMatchObject({ bad: true, fixed: '03-1234-5678' })
    expect(parsePhone('03-ABCD-5678')).toMatchObject({ bad: true, fixed: null })
  })
})

describe('L4 phones', () => {
  const jp = { address: '東京都千代田区丸の内1-1-1' }
  const vn = { address: '123 Láng Hạ, Đống Đa, Hà Nội' }
  it.each([
    // [phone, context, level, key, suggestion]
    [{ type: 'office', value: '03-1234-5678' }, jp, 'ok', 'validate.L4.ok', null],
    [{ type: 'mobile', value: '090-1234-5678' }, jp, 'ok', 'validate.L4.ok', null],
    [{ type: 'office', value: '050-1234-5678' }, jp, 'ok', 'validate.L4.ok', null],     // IP phone = office
    [{ type: 'office', value: '0120-123-456' }, jp, 'ok', 'validate.L4.ok', null],
    [{ type: 'office', value: '03-1234-567' }, jp, 'error', 'validate.L4.digits', null],
    [{ type: 'mobile', value: '090-1234-567' }, jp, 'error', 'validate.L4.digits', null],
    [{ type: 'office', value: '090-1234-5678' }, jp, 'warn', 'validate.L4.typeMobile', { type: 'mobile', value: '090-1234-5678' }],
    [{ type: 'fax', value: '080-1234-5678' }, jp, 'warn', 'validate.L4.typeMobile', { type: 'mobile', value: '080-1234-5678' }],
    [{ type: 'mobile', value: '03-1234-5678' }, jp, 'warn', 'validate.L4.typeNotMobile', { type: 'office', value: '03-1234-5678' }],
    [{ type: 'mobile', value: '050-1234-5678' }, jp, 'warn', 'validate.L4.typeNotMobile', { type: 'office', value: '050-1234-5678' }],
    [{ type: 'office', value: '+81 3-1234-5678' }, vn, 'ok', 'validate.L4.ok', null],    // own +81 beats the context
    [{ type: 'mobile', value: '+81 90 1234 5678' }, {}, 'ok', 'validate.L4.ok', null],
    [{ type: 'mobile', value: '+81 90 1234 567' }, {}, 'error', 'validate.L4.digits', null],
    [{ type: 'mobile', value: '０９０－１２３４－５６７８' }, jp, 'ok', 'validate.L4.ok', null],  // full-width digits
    [{ type: 'mobile', value: '0912 345 678' }, vn, 'ok', 'validate.L4.ok', null],
    [{ type: 'mobile', value: '+84 912 345 678' }, {}, 'ok', 'validate.L4.ok', null],
    [{ type: 'mobile', value: '0353 456 789' }, vn, 'ok', 'validate.L4.ok', null],
    [{ type: 'office', value: '024 3825 1234' }, vn, 'ok', 'validate.L4.ok', null],      // VN landline 11 digits
    [{ type: 'office', value: '0236 382 5123' }, vn, 'ok', 'validate.L4.ok', null],
    [{ type: 'office', value: '024 3825 123' }, vn, 'error', 'validate.L4.digits', null],
    [{ type: 'mobile', value: '0912 345 6789' }, vn, 'error', 'validate.L4.digits', null],
    [{ type: 'office', value: '0912 345 678' }, vn, 'warn', 'validate.L4.typeMobile', { type: 'mobile', value: '0912 345 678' }],
    [{ type: 'mobile', value: '024 3825 1234' }, vn, 'warn', 'validate.L4.typeNotMobile', { type: 'office', value: '024 3825 1234' }],
    [{ type: 'mobile', value: '0123 456 7890' }, vn, 'error', 'validate.L4.prefix', null],   // pre-2018 11-digit mobile
    [{ type: 'office', value: 'O3-l234-5678' }, jp, 'error', 'validate.L4.charsFix', { type: 'office', value: '03-1234-5678' }],
    [{ type: 'office', value: '03-ABCD-5678' }, jp, 'error', 'validate.L4.chars', null],
    [{ type: 'office', value: '3-1234-5678' }, jp, 'error', 'validate.L4.prefix', null]
  ])('%o in %o -> %s %s', (phone, ctx, level, key, suggestion) => {
    const rs = by(validateLocal(card({ ...ctx, phones: [phone] })), 'L4')
    expect(rs[0]).toMatchObject({ field: 'phones', index: 0, level, key, suggestion })
    expect(rs).toHaveLength(1)
  })
  it('country detection without address: other +81/+84 phones, name / company script, TLD, number shape', () => {
    const lv = (o, v, type = 'office') => one(validateLocal(card({ ...o, phones: [{ type, value: v }] })), 'L4')
    // 03-xxxx-xxxx (10 digits) is JP Tokyo or a VN 03x mobile: context decides
    const two = rs => by(rs, 'L4').map(r => r.params.country)
    expect(two(validateLocal(card({ phones: [{ type: 'mobile', value: '+84 912 345 678' }, { type: 'office', value: '0312345678' }] })))).toEqual(['VN', 'VN'])
    expect(lv({ companyRaw: '株式会社ABC' }, '0312345678').params.country).toBe('JP')
    expect(lv({ companyRaw: 'Công ty Cổ phần ABC' }, '0312345678', 'mobile').params.country).toBe('VN')
    expect(by(validateLocal(card({ name: 'Nguyễn Văn An', phones: [{ type: 'mobile', value: '0312345678' }] })), 'L4')).toEqual([])  // a person's name says nothing about the number
    expect(lv({ website: 'abc.vn' }, '0312345678', 'mobile').params.country).toBe('VN')
    expect(lv({ emails: ['a@abc.co.jp'] }, '0312345678').params.country).toBe('JP')
    expect(lv({}, '090-1234-5678', 'mobile').params.country).toBe('JP')   // 11 digits 090 -> JP mobile
    expect(lv({}, '024 3825 1234').params.country).toBe('VN')             // 11 digits 02 -> VN landline
    expect(lv({}, '04-2123-4567').params.country).toBe('JP')               // 04 is not a VN prefix
    expect(by(validateLocal(card({ phones: [{ type: 'office', value: '0312345678' }] })), 'L4')).toEqual([])  // ambiguous: skipped
  })
  it('foreign numbers and empty values are skipped; several phones keep their index', () => {
    expect(by(validateLocal(card({ phones: [{ type: 'office', value: '+1 212 555 0100' }, { type: 'office', value: '' }] })), 'L4')).toEqual([])
    const rs = by(validateLocal(card({ ...jp, phones: [{ type: 'office', value: '+1 212 555 0100' }, { type: 'mobile', value: '090-1234-5678' }] })), 'L4')
    expect(rs.map(r => r.index)).toEqual([1])
  })
})

describe('L5 area code vs address city', () => {
  const v = (address, value, type = 'office') => by(validateLocal(card({ address, phones: [{ type, value }] })), 'L5')
  it.each([
    ['東京都千代田区丸の内1-1-1', '03-1234-5678', 'ok'],
    ['大阪府大阪市北区梅田1-1', '06-1234-5678', 'ok'],
    ['大阪府大阪市北区梅田1-1', '03-1234-5678', 'warn'],
    ['愛知県名古屋市中村区名駅1-1', '052-123-4567', 'ok'],
    ['神奈川県横浜市西区', '03-1234-5678', 'warn'],
    ['Shinjuku-ku, Tokyo', '+81 3 1234 5678', 'ok'],
    ['Tầng 5, Đống Đa, Hà Nội', '024 3825 1234', 'ok'],
    ['Quận 1, TP. Hồ Chí Minh', '024 3825 1234', 'warn'],
    ['Thủ Dầu Một, TP. Hồ Chí Minh', '0274 382 5123', 'ok'],   // former Bình Dương code after the 2025 merger
    ['Hải Châu, Đà Nẵng', '+84 236 382 5123', 'ok']
  ])('%s + %s -> %s', (a, p, level) => {
    const rs = v(a, p)
    expect(rs).toHaveLength(1)
    expect(rs[0]).toMatchObject({ field: 'phones', index: 0, level })
    if (level === 'warn') expect(rs[0]).toMatchObject({ key: 'validate.L5.mismatch', suggestion: null })
  })
  it('warns only when both sides are recognised; mobiles are not checked', () => {
    expect(v('東京都八王子市', '06-1234-5678')).toEqual([])          // address city unknown
    expect(v('大阪府大阪市北区', '042-123-4567')).toEqual([])         // code not listed
    expect(v('大阪府大阪市北区', '090-1234-5678', 'mobile')).toEqual([])
    expect(v('', '03-1234-5678')).toEqual([])
    expect(v('大阪府大阪市北区', '03-1234-567')).toEqual([])          // invalid number: L4 reports it
  })
  it('params carry the city labels', () => {
    expect(v('大阪府大阪市北区', '03-1234-5678')[0].params).toMatchObject({ phoneArea: '東京23区', addressArea: '大阪市' })
  })
})

describe('L6 postal code', () => {
  const r = a => by(validateLocal(card({ address: a })), 'L6')
  it.each([
    ['〒100-0005 東京都千代田区丸の内1-1-1', 'ok', null],
    ['〒1000005 東京都千代田区丸の内1-1-1', 'warn', '〒100-0005 東京都千代田区丸の内1-1-1'],
    ['〒１００－０００５　東京都千代田区', 'warn', '〒100-0005　東京都千代田区'],
    ['100-0005 東京都千代田区丸の内1-1-1', 'warn', '〒100-0005 東京都千代田区丸の内1-1-1'],
    ['〒 100-0005 東京都千代田区', 'warn', '〒100-0005 東京都千代田区'],
    ['〒100-005 東京都千代田区', 'error', null],
    ['〒10-00005 東京都千代田区', 'error', null],
    ['123 Láng Hạ, Đống Đa, Hà Nội 100000, Việt Nam', 'ok', null],
    ['123 Láng Hạ, Đống Đa, Hà Nội 11500', 'ok', null],                  // 5-digit codes since 2018
    ['123 Láng Hạ, Hà Nội. Mã bưu chính: 1000', 'error', null]
  ])('%s -> %s', (a, level, suggestion) => {
    const x = r(a)
    expect(x).toHaveLength(1)
    expect(x[0]).toMatchObject({ field: 'address', level, suggestion })
  })
  it('no postal code -> no entry (house numbers are not postal codes)', () => {
    expect(r('東京都千代田区丸の内1-1-1')).toEqual([])
    expect(r('2-8-1 Nishi-Shinjuku, Shinjuku-ku, Tokyo')).toEqual([])
    expect(r('Tầng 5, 123 Láng Hạ, Hà Nội')).toEqual([])
    expect(r('')).toEqual([])
  })
})

describe('L7 title vs rank / deptPath', () => {
  const r = o => by(validateLocal(card(o)), 'L7')
  it('rank matches the dictionary', () => {
    expect(r({ title: '部長', rank: 4 })).toEqual([expect.objectContaining({ field: 'rank', level: 'ok', key: 'validate.L7.ok' })])
    expect(r({ title: '部長', rank: 5 })).toEqual([expect.objectContaining({ field: 'rank', level: 'warn', key: 'validate.L7.rank', suggestion: 4, params: { title: '部長', rank: 5, expected: 4 } })])
    expect(r({ title: 'Department Manager', rank: 2 })[0]).toMatchObject({ level: 'warn', suggestion: 4 })
  })
  it('no dictionary entry or no rank -> no rank check', () => {
    expect(r({ title: 'Chief Happiness Officer', rank: 7 })).toEqual([])
    expect(r({ title: '部長', rank: null })).toEqual([])
    expect(r({ title: '', rank: 3 })).toEqual([])
  })
  it.each([
    [['営業本部', '営業部'], '営業部長', '部長'],
    [['営業本部'], '営業本部長', '本部長'],
    [['東京支店'], '東京支店長', '支店長'],
    [['営業部'], '営業部 部長代理', '部長代理'],
    [['Sales Department'], 'Sales Department Manager', 'Department Manager'],
    [['営業部'], '営業部 シニアエキスパート', 'シニアエキスパート']
  ])('deptPath %o in title %s -> suggest %s', (deptPath, title, sug) => {
    const x = r({ deptPath, title }).find(e => e.field === 'title')
    expect(x).toMatchObject({ level: 'warn', key: 'validate.L7.deptInTitle', suggestion: sug })
  })
  it('title that is itself a dictionary title, or without dept words -> ok', () => {
    expect(r({ deptPath: ['事業部'], title: '事業部長' }).find(e => e.field === 'title')).toMatchObject({ level: 'ok' })
    expect(r({ deptPath: ['営業部'], title: '課長' }).find(e => e.field === 'title')).toMatchObject({ level: 'ok', key: 'validate.L7.deptOk' })
    expect(r({ deptPath: [], title: '課長' }).find(e => e.field === 'title')).toBeUndefined()
  })
})

describe('L8 names', () => {
  const r = o => by(validateLocal(card(o)), 'L8')
  it.each([
    [{ nameKana: 'やまだ たろう' }, 'nameKana', 'ok', null],
    [{ nameKana: 'さとう　ゆーき' }, 'nameKana', 'ok', null],
    [{ nameKana: 'ヤマダ タロウ' }, 'nameKana', 'warn', 'やまだ たろう'],
    [{ nameKana: 'ﾔﾏﾀﾞ ﾀﾛｳ' }, 'nameKana', 'warn', 'やまだ たろう'],
    [{ nameKana: 'やまだ太郎' }, 'nameKana', 'error', null],
    [{ nameKana: 'yamada' }, 'nameKana', 'error', null],
    [{ nameLatin: 'Taro Yamada' }, 'nameLatin', 'ok', null],
    [{ nameLatin: 'Nguyễn Văn Ánh' }, 'nameLatin', 'ok', null],
    [{ nameLatin: "Seán O'Brien-Smith Jr." }, 'nameLatin', 'ok', null],
    [{ nameLatin: 'ＴＡＲＯ ＹＡＭＡＤＡ' }, 'nameLatin', 'warn', 'TARO YAMADA'],
    [{ nameLatin: 'Taro 山田' }, 'nameLatin', 'warn', null],
    [{ nameLatin: 'Taro2 Yamada' }, 'nameLatin', 'warn', null],
    [{ name: '山田 太郎' }, 'name', 'ok', null],
    [{ name: 'Nguyễn Văn An' }, 'name', 'ok', null],
    [{ name: '山田 太郎3' }, 'name', 'warn', null],
    [{ name: '山田@太郎' }, 'name', 'warn', null],
    [{ name: '山田 ３郎' }, 'name', 'warn', null]
  ])('%o -> %s %s', (o, field, level, suggestion) => {
    const x = r(o)
    expect(x).toHaveLength(1)
    expect(x[0]).toMatchObject({ field, level, suggestion })
  })
  it('toHiragana', () => {
    expect(toHiragana('ヴァイオリン・ヶ')).toBe('ゔぁいおりん・ゖ')
  })
})

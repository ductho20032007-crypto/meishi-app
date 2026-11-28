import { describe, it, expect } from 'vitest'
import { AREAS, areaForPhone, areaForAddress } from '../../src/data/areaCodes.js'

describe('areaForPhone (longest prefix)', () => {
  it.each([
    ['0312345678', 'JP', 'tokyo23'],
    ['0661234567', 'JP', 'osaka'],
    ['0521234567', 'JP', 'nagoya'],
    ['0112345678', 'JP', 'sapporo'],
    ['0921234567', 'JP', 'fukuoka'],
    ['0451234567', 'JP', 'yokohama'],
    ['0441234567', 'JP', 'kawasaki'],
    ['0751234567', 'JP', 'kyoto'],
    ['0781234567', 'JP', 'kobe'],
    ['0221234567', 'JP', 'sendai'],
    ['0821234567', 'JP', 'hiroshima'],
    ['0481234567', 'JP', 'saitama'],
    ['02438251234', 'VN', 'hanoi'],
    ['02838251234', 'VN', 'hcm'],
    ['02743825123', 'VN', 'hcm'],
    ['02363825123', 'VN', 'danang'],
    ['02253825123', 'VN', 'haiphong'],
    ['02923825123', 'VN', 'cantho']
  ])('%s (%s) -> %s', (n, c, id) => expect(areaForPhone(n, c)?.id).toBe(id))
  it('unlisted codes and wrong country -> null', () => {
    expect(areaForPhone('0422123456', 'JP')).toBeNull()      // 042 (Tama) not listed
    expect(areaForPhone('0120123456', 'JP')).toBeNull()      // free dial, not 011
    expect(areaForPhone('02438251234', 'JP')).toBeNull()
    expect(areaForPhone('0312345678', 'VN')).toBeNull()
  })
})

describe('areaForAddress', () => {
  it.each([
    ['〒100-0005 東京都千代田区丸の内1-1-1', 'tokyo23'],
    ['東京都港区芝公園4-2-8', 'tokyo23'],
    ['新宿区西新宿2-8-1', 'tokyo23'],
    ['大阪府大阪市北区梅田1-1', 'osaka'],
    ['愛知県名古屋市中村区名駅1-1', 'nagoya'],
    ['神奈川県横浜市西区みなとみらい2-2-1', 'yokohama'],
    ['神奈川県川崎市幸区堀川町', 'kawasaki'],
    ['埼玉県さいたま市大宮区', 'saitama'],
    ['2-8-1 Nishi-Shinjuku, Shinjuku-ku, Tokyo', 'tokyo23'],
    ['Umeda, Kita-ku, Osaka City', 'osaka'],
    ['１２３ Kobe', 'kobe'],
    ['Tầng 5, 123 Láng Hạ, Đống Đa, Hà Nội', 'hanoi'],
    ['12 Nguyễn Huệ, Quận 1, TP. Hồ Chí Minh', 'hcm'],
    ['Thủ Dầu Một, Bình Dương', 'hcm'],
    ['Hai Chau, Da Nang, Vietnam', 'danang'],
    ['Ninh Kiều, Cần Thơ', 'cantho']
  ])('%s -> %s', (a, id) => expect(areaForAddress(a)?.id).toBe(id))
  it('ambiguous ward names outside 東京都 and unknown cities -> not Tokyo / null', () => {
    expect(areaForAddress('北区梅田1-1')).toBeNull()                 // 北区 exists in Osaka, Kobe, Sapporo...
    expect(areaForAddress('福岡県福岡市中央区天神')?.id).toBe('fukuoka')
    expect(areaForAddress('東京都八王子市')).toBeNull()
    expect(areaForAddress('')).toBeNull()
    expect(areaForAddress(undefined)).toBeNull()
    expect(areaForAddress('Hà Nội', 'JP')).toBeNull()
  })
  it('every entry is well formed', () => {
    for (const a of AREAS) {
      expect(['JP', 'VN']).toContain(a.country)
      expect(a.codes.every(c => /^0\d{1,3}$/.test(c))).toBe(true)
      expect(a.label).toBeTruthy()
      expect(a.names.length).toBeGreaterThan(0)
    }
  })
})

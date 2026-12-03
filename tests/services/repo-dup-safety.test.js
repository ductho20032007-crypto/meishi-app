// @vitest-environment node
// Review regressions (Task 7): duplicate actions and deletes never lose images or card information, whatever
// order uploads fail / conflicts are resolved in.
import { describe, it, expect } from 'vitest'
import { setup, base, seed, seedSynced, img, text, b64, json64, unjson64, remoteText, offline, settle, remoteHas, GitHubError } from './dupHarness.js'

const OLD = base({ id: 'old', title: '課長', deptPath: ['営業本部', '第一営業部'], metAt: '2025-04-01', emails: ['t@abc.jp'], hasBack: true })
const N1 = base({ id: 'n1', title: '部長', deptPath: ['営業本部'], metAt: '2026-11-01', emails: ['t@abc.jp'], createdAt: '2026-11-01T00:00:00.000Z' })
const N2 = base({ id: 'n2', title: '本部長', deptPath: ['営業本部'], metAt: '2026-11-20', emails: ['t@abc.jp'], createdAt: '2026-11-20T00:00:00.000Z' })

describe('P1: two offline overwrites, the first copy upload keeps failing', () => {
  it('the remote old front is never replaced before OLD-F is uploaded (after lists are merged on re-enqueue)', async () => {
    const s = setup()
    await seedSynced(s, [[OLD, { front: 'OLD-F', back: 'OLD-B' }], [N1, { front: 'N1-F' }], [N2, { front: 'N2-F' }]])
    const on = offline(s.gh)
    await s.repo.overwriteCard('old', 'n1')
    await s.repo.overwriteCard('old', 'n2')
    await settle(); on()
    const front = await s.db.outbox.where('path').equals('images/old-front.jpg').first()
    expect(front.after).toEqual(expect.arrayContaining(['images/old-prev-1.jpg', 'images/old-prev-2.jpg', 'images/old-prev-3.jpg']))
    const put = s.gh.putFile
    s.gh.putFile = async (p, ...r) => { if (p === 'images/old-prev-1.jpg') throw new GitHubError('server5xx', 500, ''); return put(p, ...r) }
    await s.sync.push()
    expect(remoteHas(s.gh, 'OLD-F').length).toBeGreaterThan(0)
    expect(remoteText(s.gh, 'images/old-front.jpg')).toBe('OLD-F')
    s.gh.putFile = put
    await s.sync.push()
    expect(remoteText(s.gh, 'images/old-front.jpg')).toBe('N2-F')
    for (const c of ['OLD-F', 'OLD-B', 'N1-F']) expect(remoteHas(s.gh, c).length, c).toBeGreaterThan(0)
    expect(JSON.stringify((await s.db.outbox.toArray()).map(r => [r.path, r.op, r.state, r.after]))).toBe('[]')
  })
  it('held() ignores a dependency that itself waits for this item (no cycle deadlock)', async () => {
    const s = setup()
    await s.db.images.bulkPut([{ path: 'images/a-front.jpg', blob: img('A') }, { path: 'images/a-prev-1.jpg', blob: img('B') }])
    await s.sync.enqueue('images/a-front.jpg', 'put', { after: ['images/a-prev-1.jpg'] })
    await s.sync.enqueue('images/a-prev-1.jpg', 'put', { after: ['images/a-front.jpg'] })
    await s.sync.push()
    expect(await s.db.outbox.count()).toBe(0)
  })
})

describe('P2 / P10: overwrite offline, another device deletes the old card, the user accepts the deletion', () => {
  for (const failCopies of [false, true]) {
    it(`the new card (record + image) survives remotely and comes back on pull (copy uploads ${failCopies ? 'failing' : 'ok'})`, async () => {
      const s = setup()
      await seedSynced(s, [[{ ...OLD, hasBack: false }, { front: 'OLD-F' }], [N1, { front: 'N1-F' }]])
      const on = offline(s.gh)
      await s.repo.overwriteCard('old', 'n1'); await settle(); on()
      for (const p of ['cards/old.json', 'images/old-front.jpg']) s.gh.files.delete(p)
      const put = s.gh.putFile
      if (failCopies) s.gh.putFile = async (p, ...r) => { if (p.includes('-prev-')) throw new GitHubError('server5xx', 500, ''); return put(p, ...r) }
      await s.sync.push()
      expect((await s.db.conflicts.get('cards/old.json')).fields).toEqual(['*deleted'])
      expect(s.gh.files.has('cards/n1.json')).toBe(true)
      await s.sync.resolve('cards/old.json', 'remote')
      s.gh.putFile = put
      await s.sync.push()
      expect(s.gh.files.has('cards/n1.json')).toBe(true)
      expect(remoteText(s.gh, 'images/n1-front.jpg')).toBe('N1-F')
      await s.sync.pull()
      expect((await s.db.cards.get('n1'))?.title).toBe('部長')
      expect(await text(await s.sync.getImage('images/n1-front.jpg'))).toBe('N1-F')
    })
  }
  it('a put whose local blob is gone is an error (not success) while another item waits for it', async () => {
    const s = setup()
    s.gh.files.set('images/x-front.jpg', { sha: 'x1', content: b64('X') })
    await s.db.files.put({ path: 'images/x-front.jpg', sha: 'x1', base: null })
    await s.sync.enqueue('images/a-prev-1.jpg')            // no blob on this device
    await s.sync.enqueue('images/x-front.jpg', 'delete', { after: ['images/a-prev-1.jpg'] })
    await s.sync.push()
    expect((await s.db.outbox.where('path').equals('images/a-prev-1.jpg').first())?.state).toBe('error')
    expect(s.gh.files.has('images/x-front.jpg')).toBe(true)
  })
})

describe('P4 (C1): deleteCard waits for the card for EVERY image, incl. previous images of another id', () => {
  it('keep cloud restores the card and d-prev-1 still exists remotely', async () => {
    const s = setup()
    const K = base({ id: 'k', previousImages: ['images/d-prev-1.jpg', 'images/k-prev-1.jpg'] })
    await seedSynced(s, [[K, { front: 'K-F', 'prev-1': 'KP1' }]])
    await s.db.images.put({ path: 'images/d-prev-1.jpg', blob: img('DP1') }); await s.sync.enqueue('images/d-prev-1.jpg'); await s.sync.push()
    const rem = unjson64(s.gh.files.get('cards/k.json').content)
    s.gh.files.set('cards/k.json', { sha: 'other', content: json64({ ...rem, memo: 'edited elsewhere' }) })
    const on = offline(s.gh)
    await s.repo.deleteCard('k'); await settle(); on()
    for (const p of ['images/k-front.jpg', 'images/k-prev-1.jpg', 'images/d-prev-1.jpg']) {
      expect((await s.db.outbox.where('path').equals(p).first())?.after, p).toEqual(['cards/k.json'])
    }
    await s.sync.push()
    expect(s.gh.files.has('images/d-prev-1.jpg')).toBe(true)
    await s.sync.resolve('cards/k.json', 'remote')
    await s.sync.push()
    expect((await s.db.cards.get('k')).memo).toBe('edited elsewhere')
    for (const p of ['images/k-front.jpg', 'images/k-prev-1.jpg', 'images/d-prev-1.jpg']) expect(s.gh.files.has(p), p).toBe(true)
  })
})

describe('P5 (I3): only finished cards can be overwritten / merged away', () => {
  it('pending (not OCR-read) or being re-read -> kind pending, nothing written', async () => {
    const s = setup()
    await seed(s.db, OLD, { front: 'OLD-F', back: 'OLD-B' })
    await seed(s.db, base({ id: 'p', status: 'pending', name: '' }), { front: 'P-F' })
    await seed(s.db, base({ id: 'r', rereadFrom: { name: 'x' } }), { front: 'R-F' })
    await expect(s.repo.overwriteCard('old', 'p')).rejects.toMatchObject({ kind: 'pending' })
    await expect(s.repo.overwriteCard('old', 'r')).rejects.toMatchObject({ kind: 'pending' })
    await expect(s.repo.mergeCards('old', 'p')).rejects.toMatchObject({ kind: 'pending' })
    expect(await s.db.outbox.count()).toBe(0)
    expect((await s.db.cards.get('old')).title).toBe('課長')
  })
})

describe('P9 (I5): another device overwrote the same image meanwhile', () => {
  it('the remote blob is saved as another previous image of the card before ours replaces it', async () => {
    const s = setup()
    await seedSynced(s, [[OLD, { front: 'OLD-F', back: 'OLD-B' }], [N1, { front: 'N1-F' }]])
    const rem = unjson64(s.gh.files.get('cards/old.json').content)
    s.gh.files.set('cards/old.json', { sha: 'other', content: json64({ ...rem, memo: 'remote memo', previousImages: ['images/old-prev-1.jpg', 'images/old-prev-2.jpg'] }) })
    s.gh.files.set('images/old-front.jpg', { sha: 'bf', content: b64('B-NEW-F') })
    s.gh.files.set('images/old-prev-1.jpg', { sha: 'bp1', content: b64('B-PREV-1') })   // differs from ours (OLD-F)
    s.gh.files.set('images/old-prev-2.jpg', { sha: 'bp2', content: b64('OLD-B') })
    const on = offline(s.gh)
    await s.repo.overwriteCard('old', 'n1'); await settle(); on()
    await s.sync.push()   // one run: rows queued during it (kept remote images, the re-queued card) are pushed too
    expect(await s.db.outbox.count()).toBe(0)
    expect((await s.db.cards.get('old')).memo).toBe('remote memo')
    for (const c of ['B-NEW-F', 'B-PREV-1', 'OLD-F', 'OLD-B', 'N1-F']) expect(remoteHas(s.gh, c).length, c).toBeGreaterThan(0)
    expect(remoteText(s.gh, 'images/old-front.jpg')).toBe('N1-F')
    const prev = (await s.db.cards.get('old')).previousImages
    for (const c of ['B-NEW-F', 'B-PREV-1']) expect(prev).toContain(remoteHas(s.gh, c)[0])
    expect(prev).toEqual(expect.arrayContaining(['images/old-prev-1.jpg', 'images/old-prev-2.jpg']))
  })
})

describe('decision (a): merge keeps front AND back of the dropped card by default', () => {
  it('keepOldImage defaults to true; both images become previous images', async () => {
    const s = setup()
    await seed(s.db, base({ id: 'k' }), { front: 'K-F' })
    await seed(s.db, base({ id: 'd', hasBack: true }), { front: 'D-F', back: 'D-B' })
    await s.repo.mergeCards('k', 'd')
    const c = await s.db.cards.get('k')
    expect(c.previousImages).toEqual(['images/k-prev-1.jpg', 'images/k-prev-2.jpg'])
    expect(await text((await s.db.images.get('images/k-prev-1.jpg')).blob)).toBe('D-F')
    expect(await text((await s.db.images.get('images/k-prev-2.jpg')).blob)).toBe('D-B')
    await seed(s.db, base({ id: 'e', hasBack: true }), { front: 'E-F', back: 'E-B' })
    await s.repo.mergeCards('k', 'e', {}, { keepOldImage: false })
    expect((await s.db.cards.get('k')).previousImages).toHaveLength(2)
  })
})

describe('decision (d): overwrite merges phones / emails and records replaced values', () => {
  it('phones + emails united (newer first, deduped by normalised value, types kept); career.replaced; deptPath + title together', async () => {
    const s = setup()
    const o = base({ id: 'o', title: '課長', rank: 5, deptPath: ['営業本部', '第一営業部'], address: '東京都千代田区1-1', website: 'https://abc.jp',
      phones: [{ type: 'mobile', value: '090-1111-2222' }, { type: 'office', value: '03-1111-1111' }], emails: ['Taro@ABC.jp', 'old@abc.jp'], hasBack: false })
    const nw = base({ id: 'nw', title: '', deptPath: ['経営企画部'], address: '大阪府大阪市1-1', website: 'https://abc.jp', metAt: '2026-11-01',
      phones: [{ type: 'office', value: '06-2222-2222' }, { type: 'mobile', value: '+81 90-1111-2222' }], emails: ['taro@abc.jp'] })
    await seed(s.db, o, { front: 'O-F' }); await seed(s.db, nw, { front: 'N-F' })
    await s.repo.overwriteCard('o', 'nw')
    const c = await s.db.cards.get('o')
    expect(c.phones).toEqual([{ type: 'office', value: '06-2222-2222' }, { type: 'mobile', value: '+81 90-1111-2222' }, { type: 'office', value: '03-1111-1111' }])
    expect(c.emails).toEqual(['taro@abc.jp', 'old@abc.jp'])
    expect(c.deptPath).toEqual(['経営企画部'])
    expect(c.title).toBe('')                          // title follows the newer card's position
    expect(c.career.at(-1)).toMatchObject({ until: '2026-11-01', title: '課長', deptPath: ['営業本部', '第一営業部'], replaced: { address: '東京都千代田区1-1' } })
    expect(c.career.at(-1).replaced).not.toHaveProperty('website')
  })
  it('no career entry when company, dept and title are unchanged (a rescan)', async () => {
    const s = setup()
    await seed(s.db, { ...OLD, hasBack: false }, { front: 'OLD-F' })
    await seed(s.db, { ...N1, title: '課長', deptPath: ['営業本部', '第一営業部'] }, { front: 'N1-F' })
    await s.repo.overwriteCard('old', 'n1')
    expect((await s.db.cards.get('old')).career).toEqual([])
  })
})

describe('minor: running jobs are aborted only after the action committed', () => {
  it('a failed overwrite leaves the AI check of the new card running; a successful one aborts it', async () => {
    let signal
    const s = setup({ validateAi: (_c, o) => { signal = o.signal; return new Promise(() => {}) } })
    await seed(s.db, OLD, { front: 'OLD-F' })                   // back missing -> unavailable
    await seed(s.db, { ...N1, companyRaw: 'ABC', website: 'https://abc.jp' }, { front: 'N1-F' })
    s.repo.validateAi('n1')
    for (let i = 0; i < 100 && !signal; i++) await settle()
    expect(signal).toBeTruthy()
    await expect(s.repo.overwriteCard('old', 'n1')).rejects.toMatchObject({ kind: 'image_unavailable' })
    expect(signal.aborted).toBe(false)
    await s.db.images.put({ path: 'images/old-back.jpg', blob: img('OLD-B') })
    await s.repo.overwriteCard('old', 'n1')
    expect(signal.aborted).toBe(true)
  })
})

describe('every card field is classified for overwrite / merge', () => {
  it('fields of a new card + v1.1 fields are either printed fields or listed bookkeeping fields', async () => {
    const { PRINTED_FIELDS, SPECIAL_FIELDS } = await import('../../src/services/repo.js')
    const s = setup()
    const id = await s.repo.createCard({ front: img('F') })
    const keys = new Set([...Object.keys(await s.db.cards.get(id)), 'ocrSnapshot', 'rereadFrom', 'notDuplicateOf', 'linkedCards', 'previousImages', 'career', 'ocrLock'])
    const unknown = [...keys].filter(k => !PRINTED_FIELDS.includes(k) && !SPECIAL_FIELDS.includes(k))
    expect(unknown).toEqual([])
  })
})

describe('R1: position unchanged but printed info replaced -> an info career entry keeps it', () => {
  it('same title, new address + new surname -> one { kind: "info" } entry with the old values', async () => {
    const s = setup()
    const o = base({ id: 'o', name: '山田花子', nameKana: 'ヤマダ ハナコ', title: '課長', deptPath: ['営業部'], address: '東京都千代田区1-1' })
    const nw = base({ id: 'nw', name: '佐藤花子', nameKana: 'サトウ ハナコ', title: '課長', deptPath: ['営業部'], address: '東京都港区2-2', metAt: '2026-11-01' })
    await seed(s.db, o, { front: 'O-F' }); await seed(s.db, nw, { front: 'N-F' })
    await s.repo.overwriteCard('o', 'nw')
    const c = await s.db.cards.get('o')
    expect(c.career).toEqual([{ kind: 'info', until: '2026-11-01', image: 'images/o-prev-1.jpg',
      replaced: { name: '山田花子', nameKana: 'ヤマダ ハナコ', address: '東京都千代田区1-1' } }])
  })
  it('info entries union by info|until|replaced', async () => {
    const { unionCareer } = await import('../../src/lib/merge.js')
    const i1 = { kind: 'info', until: '2026-11-01', image: 'a', replaced: { address: 'X' } }
    const i2 = { kind: 'info', until: '2026-11-01', image: 'b', replaced: { address: 'Y' } }
    expect(unionCareer([i1], [{ ...i1, image: 'c' }, i2])).toEqual([i1, i2])
  })
})

describe('release prep: ocrLock and reportsTo in overwrite / merge', () => {
  const lock = { device: 'dev-x', at: '2026-11-28T08:59:00.000Z', kind: 'ocr' }
  it('overwrite keeps reportsTo when the position is unchanged, resets it when it changed; ocrLock never survives', async () => {
    const { overwriteRecord } = await import('../../src/services/repo.js')
    const o = base({ id: 'o', title: '課長', deptPath: ['営業部'], reportsTo: 'boss', ocrLock: lock })
    const same = overwriteRecord(o, base({ id: 'n', title: '課長', deptPath: ['営業部'], ocrLock: lock }), { t: 'T', until: 'U' })
    expect(same.reportsTo).toBe('boss')
    expect('ocrLock' in same).toBe(false)
    const moved = overwriteRecord(o, base({ id: 'n', title: '部長', deptPath: ['営業部'] }), { t: 'T', until: 'U' })
    expect(moved.reportsTo).toBeNull()
  })
  it('merge drops ocrLock', async () => {
    const { mergeRecord } = await import('../../src/services/repo.js')
    const r = mergeRecord(base({ id: 'k', ocrLock: lock }), base({ id: 'd', ocrLock: lock }), {}, { t: 'T' })
    expect('ocrLock' in r).toBe(false)
  })
})

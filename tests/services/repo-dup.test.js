// @vitest-environment node
// v1.1 duplicate actions: overwrite / merge / not duplicate / link — one transaction each, images never lost.
import { describe, it, expect, vi } from 'vitest'
import { openDb } from '../../src/services/db.js'
import { createRepo } from '../../src/services/repo.js'
import { createSync } from '../../src/services/sync.js'
import { GitHubError } from '../../src/services/github.js'
import { blobToB64 } from '../../src/lib/b64.js'

function fakeGh() {
  const files = new Map(); let n = 0
  return {
    files,
    async ping() {},
    async getTree() { return [...files].map(([path, f]) => ({ path, sha: f.sha })) },
    async getBlob(sha) { const f = [...files.values()].find(x => x.sha === sha); if (!f) throw new GitHubError('notfound', 404, ''); return f.content },
    async getFile(path) { const f = files.get(path); if (!f) throw new GitHubError('notfound', 404, ''); return f },
    async putFile(path, content, sha) {
      const cur = files.get(path)
      if (!cur && sha) throw new GitHubError('notfound', 404, '')
      if (cur && cur.sha !== sha) throw new GitHubError('conflict', 409, 'sha')
      const s = `s${++n}`; files.set(path, { sha: s, content }); return s
    },
    async deleteFile(path, sha) {
      const cur = files.get(path)
      if (!cur) throw new GitHubError('notfound', 404, '')
      if (cur.sha !== sha) throw new GitHubError('conflict', 409, '')
      files.delete(path)
    }
  }
}
const T = '2026-11-28T09:00:00.000Z'
const img = s => new Blob([new TextEncoder().encode(s)], { type: 'image/jpeg' })
const text = async b => new TextDecoder().decode(new Uint8Array(await b.arrayBuffer()))
const b64 = s => btoa(s)
let n = 0
function setup({ extract } = {}) {
  const db = openDb(`dup-${++n}-${Math.random()}`)
  const gh = fakeGh()
  const sync = createSync({ db, gh })
  const gemini = { extract: vi.fn(extract || (async () => ({}))) }
  const repo = createRepo({ db, sync, gemini, autoOcr: false, now: () => T })
  return { db, gh, sync, repo, gemini }
}
const base = (o = {}) => ({
  status: 'done', ocrBy: 'gemini', ocrError: null, name: '山田太郎', nameKana: '', nameLatin: '', companyId: 'co1', companyRaw: '株式会社ABC',
  deptPath: [], title: '', rank: null, reportsTo: null, phones: [], emails: [], address: '', website: '', memo: '', tags: [],
  metAt: '', metPlace: '', hasBack: false, thumb: '', createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z', ...o
})
async function seed(db, card, images = {}) {
  await db.cards.put(card)
  for (const [side, s] of Object.entries(images)) await db.images.put({ path: `images/${card.id}-${side}.jpg`, blob: img(s) })
}
const outbox = db => db.outbox.orderBy('seq').toArray()
const imgText = async (db, path) => { const r = await db.images.get(path); return r ? text(r.blob) : null }

const OLD = base({
  id: 'old', title: '課長', rank: 5, deptPath: ['営業本部', '第一営業部'], phones: [{ type: 'mobile', value: '090-1111-2222' }],
  emails: ['taro@abc.jp'], nameKana: 'ヤマダ タロウ', memo: 'golf', tags: ['a'], metAt: '2025-04-01', metPlace: 'Tokyo', reportsTo: 'boss',
  hasBack: true, address: '東京都千代田区1-1', ocrSnapshot: { title: '課長' }
})
const NEW = base({
  id: 'new', title: '部長', rank: 4, deptPath: ['営業本部'], phones: [], emails: ['taro@abc.jp'], memo: 'promoted', tags: ['b', 'a'],
  metAt: '2026-11-01', metPlace: 'Osaka', thumb: 'data:new', ocrSnapshot: { title: '部長' }, createdAt: '2026-11-01T00:00:00.000Z',
  reportsTo: 'x', notDuplicateOf: ['zzz'], career: [{ until: '2020-01-01', companyId: 'co0', deptPath: [], title: '主任', rank: 7, image: null }]
})

describe('overwriteCard', () => {
  it('keeps the old id; non-empty new fields win; tags union; memo joined; met* from new; career + previous images; new card removed', async () => {
    const { db, repo } = setup()
    await seed(db, OLD, { front: 'OLD-F', back: 'OLD-B' })
    await seed(db, NEW, { front: 'NEW-F' })
    const r = await repo.overwriteCard('old', 'new')
    const c = await db.cards.get('old')
    expect(r.id).toBe('old')
    expect(c).toMatchObject({
      id: 'old', title: '部長', rank: 4, deptPath: ['営業本部'], emails: ['taro@abc.jp'],
      phones: [{ type: 'mobile', value: '090-1111-2222' }],   // new empty -> old kept
      nameKana: 'ヤマダ タロウ', address: '東京都千代田区1-1', ocrSnapshot: { title: '部長' }, thumb: 'data:new',
      tags: ['a', 'b'], memo: 'golf\n—\npromoted', metAt: '2026-11-01', metPlace: 'Osaka', companyId: 'co1',
      reportsTo: null, hasBack: false, createdAt: OLD.createdAt, updatedAt: T,
      previousImages: ['images/old-prev-1.jpg', 'images/old-prev-2.jpg'], notDuplicateOf: ['zzz'], linkedCards: []
    })
    expect(c.career).toEqual([
      { until: '2020-01-01', companyId: 'co0', deptPath: [], title: '主任', rank: 7, image: null },
      { until: '2026-11-01', companyId: 'co1', deptPath: ['営業本部', '第一営業部'], title: '課長', rank: 5, image: 'images/old-prev-1.jpg' }
    ])
    expect(c.validation.local).toBeTruthy()
    expect(await imgText(db, 'images/old-front.jpg')).toBe('NEW-F')
    expect(await imgText(db, 'images/old-prev-1.jpg')).toBe('OLD-F')
    expect(await imgText(db, 'images/old-prev-2.jpg')).toBe('OLD-B')
    expect(await db.images.get('images/old-back.jpg')).toBeUndefined()
    expect(await db.cards.get('new')).toBeUndefined()
    expect(await db.images.get('images/new-front.jpg')).toBeUndefined()
  })
  it('new back replaces the old back; next prev number follows existing previousImages', async () => {
    const { db, repo } = setup()
    await seed(db, { ...OLD, hasBack: true, previousImages: ['images/old-prev-1.jpg'] }, { front: 'OLD-F', back: 'OLD-B', 'prev-1': 'P1' })
    await seed(db, { ...NEW, hasBack: true }, { front: 'NEW-F', back: 'NEW-B' })
    await repo.overwriteCard('old', 'new')
    const c = await db.cards.get('old')
    expect(c.previousImages).toEqual(['images/old-prev-1.jpg', 'images/old-prev-2.jpg', 'images/old-prev-3.jpg'])
    expect(c.hasBack).toBe(true)
    expect(await imgText(db, 'images/old-back.jpg')).toBe('NEW-B')
    expect(await imgText(db, 'images/old-prev-1.jpg')).toBe('P1')
    expect(await imgText(db, 'images/old-prev-2.jpg')).toBe('OLD-F')
    expect(await imgText(db, 'images/old-prev-3.jpg')).toBe('OLD-B')
  })
  it('re-points reportsTo / links of other cards and company placeholders from new -> old; companies enqueued', async () => {
    const { db, repo } = setup()
    await seed(db, OLD, { front: 'OLD-F', back: 'OLD-B' })
    await seed(db, NEW, { front: 'NEW-F' })
    await seed(db, base({ id: 'sub', reportsTo: 'new', linkedCards: ['new'], notDuplicateOf: ['new', 'old'] }))
    await db.companies.put({ id: 'co1', name: 'ABC', aliases: [], deptAliases: {}, placeholders: [{ id: 'p-1', reportsTo: 'new' }, { id: 'p-2', reportsTo: 'zz' }], updatedAt: '1' })
    await repo.overwriteCard('old', 'new')
    expect(await db.cards.get('sub')).toMatchObject({ reportsTo: 'old', linkedCards: ['old'], notDuplicateOf: ['old'] })
    expect((await db.companies.get('co1')).placeholders).toEqual([{ id: 'p-1', reportsTo: 'old' }, { id: 'p-2', reportsTo: 'zz' }])
    const paths = (await outbox(db)).map(i => i.path)
    expect(paths).toContain('cards/sub.json')
    expect(paths).toContain('companies/co1.json')
  })
  it('outbox: copies first, then the overwrite of front, then deletes — each waiting on the copies', async () => {
    const { db, repo } = setup()
    await seed(db, OLD, { front: 'OLD-F', back: 'OLD-B' })
    await seed(db, NEW, { front: 'NEW-F' })
    await repo.overwriteCard('old', 'new')
    const ob = await outbox(db)
    const at = p => ob.findIndex(i => i.path === p)
    const row = p => ob[at(p)]
    expect(at('images/old-prev-1.jpg')).toBeLessThan(at('images/old-front.jpg'))
    expect(row('images/old-front.jpg')).toMatchObject({ op: 'put', after: ['images/old-prev-1.jpg', 'images/old-prev-2.jpg'] })
    expect(row('images/old-back.jpg')).toMatchObject({ op: 'delete', after: ['images/old-prev-1.jpg', 'images/old-prev-2.jpg'] })
    expect(row('cards/new.json')).toMatchObject({ op: 'delete' })
    expect(row('cards/new.json').after).toContain('cards/old.json')
    expect(row('images/new-front.jpg')).toMatchObject({ op: 'delete' })
    expect(row('images/new-front.jpg').after).toEqual(expect.arrayContaining(['images/old-front.jpg', 'images/old-prev-1.jpg', 'cards/old.json']))
  })
  it('end to end with sync: remote ends with the old card at the new position, both old images as prev, no new card', async () => {
    const { db, gh, sync, repo } = setup()
    await seed(db, OLD, { front: 'OLD-F', back: 'OLD-B' })
    await seed(db, NEW, { front: 'NEW-F' })
    for (const p of ['cards/old.json', 'images/old-front.jpg', 'images/old-back.jpg', 'cards/new.json', 'images/new-front.jpg']) await sync.enqueue(p)
    await sync.push()
    await repo.overwriteCard('old', 'new')
    // first upload attempt of the copies fails: nothing old may be replaced or deleted remotely yet
    const put = gh.putFile
    gh.putFile = async (path, ...r) => { if (path.includes('-prev-')) throw new GitHubError('server5xx', 500, ''); return put(path, ...r) }
    await sync.push()
    expect(gh.files.get('images/old-front.jpg').content).toBe(b64('OLD-F'))
    expect(gh.files.has('images/old-back.jpg')).toBe(true)
    expect(gh.files.has('images/new-front.jpg')).toBe(true)
    gh.putFile = put
    await sync.push()
    expect(gh.files.get('images/old-front.jpg').content).toBe(b64('NEW-F'))
    expect(gh.files.get('images/old-prev-1.jpg').content).toBe(b64('OLD-F'))
    expect(gh.files.get('images/old-prev-2.jpg').content).toBe(b64('OLD-B'))
    expect(gh.files.has('images/old-back.jpg')).toBe(false)
    expect(gh.files.has('cards/new.json')).toBe(false)
    expect(gh.files.has('images/new-front.jpg')).toBe(false)
    expect(await db.outbox.count()).toBe(0)
  })
  it('downloads images that are only on GitHub; aborts with image_unavailable (nothing written) when one cannot be obtained', async () => {
    const { db, gh, sync, repo } = setup()
    await seed(db, OLD, { front: 'OLD-F', back: 'OLD-B' })
    await seed(db, NEW, { front: 'NEW-F' })
    for (const p of ['images/old-front.jpg', 'images/old-back.jpg']) await sync.enqueue(p)
    await sync.push()
    await db.images.delete('images/old-front.jpg')                // synced, not cached locally: downloaded
    await db.images.delete('images/new-front.jpg')                // never synced and gone locally: unavailable
    await db.outbox.clear()
    await expect(repo.overwriteCard('old', 'new')).rejects.toMatchObject({ kind: 'image_unavailable' })
    expect(await db.cards.get('new')).toBeTruthy()
    expect((await db.cards.get('old')).title).toBe('課長')
    expect(await db.outbox.count()).toBe(0)
    expect(gh.files.has('images/old-front.jpg')).toBe(true)
    await db.images.put({ path: 'images/new-front.jpg', blob: img('NEW-F') })
    await repo.overwriteCard('old', 'new')
    expect(await imgText(db, 'images/old-prev-1.jpg')).toBe('OLD-F')
  })
  it('a new card still waiting for OCR cannot overwrite (kind pending; see repo-dup-safety)', async () => {
    const { db, repo } = setup()
    await seed(db, OLD, { front: 'OLD-F', back: 'OLD-B' })
    await seed(db, { ...NEW, status: 'pending' }, { front: 'NEW-F' })
    await expect(repo.overwriteCard('old', 'new')).rejects.toMatchObject({ kind: 'pending' })
  })
  it('v1 cards (no v1.1 fields, no validation) can be overwritten', async () => {
    const { db, repo } = setup()
    const v1 = c => { const { notDuplicateOf, linkedCards, previousImages, career, ...rest } = c; return rest }
    await seed(db, v1({ ...OLD, hasBack: false }), { front: 'OLD-F' })
    await seed(db, v1({ ...NEW }), { front: 'NEW-F' })
    await repo.overwriteCard('old', 'new')
    const c = await db.cards.get('old')
    expect(c).toMatchObject({ previousImages: ['images/old-prev-1.jpg'], linkedCards: [], notDuplicateOf: [] })
    expect(c.career).toHaveLength(1)
  })
  it('until defaults to today when the new card has no metAt; rejects same / missing ids', async () => {
    const { db, repo } = setup()
    await seed(db, OLD, { front: 'OLD-F', back: 'OLD-B' })
    await seed(db, { ...NEW, metAt: '' }, { front: 'NEW-F' })
    await expect(repo.overwriteCard('old', 'old')).rejects.toThrow()
    await expect(repo.overwriteCard('old', 'nope')).rejects.toMatchObject({ kind: 'notfound' })
    await repo.overwriteCard('old', 'new')
    const c = await db.cards.get('old')
    expect(c.career.at(-1).until).toBe('2026-11-28')
    expect(c.metAt).toBe('2025-04-01')   // empty new metAt keeps the old one
  })
})

describe('expect stamps (what the user confirmed)', () => {
  it("overwriteCard / mergeCards: updatedAt differs from the confirmed one -> kind 'changed', nothing written", async () => {
    const { db, repo } = setup()
    await seed(db, OLD, { front: 'OLD-F', back: 'OLD-B' })
    await seed(db, NEW, { front: 'NEW-F' })
    const [o, n] = [await db.cards.get('old'), await db.cards.get('new')]
    await expect(repo.overwriteCard('old', 'new', { expect: [o.updatedAt, 'stale'] })).rejects.toMatchObject({ kind: 'changed' })
    await expect(repo.mergeCards('new', 'old', {}, { keepOldImage: false, expect: ['stale', o.updatedAt] })).rejects.toMatchObject({ kind: 'changed' })
    expect(await db.cards.get('new')).toBeTruthy()
    expect(await db.outbox.count()).toBe(0)
    await repo.overwriteCard('old', 'new', { expect: [o.updatedAt, n.updatedAt] })
    expect(await db.cards.get('new')).toBeUndefined()
  })
})

describe('mergeCards', () => {
  const KEEP = base({ id: 'k', title: '部長', rank: 4, deptPath: ['営業本部'], emails: ['taro@abc.jp'], phones: [], memo: 'new', tags: ['x'],
    address: '', website: 'https://abc.jp', metAt: '2026-11-01', linkedCards: ['l1'], previousImages: ['images/k-prev-1.jpg'], thumb: 'data:k' })
  const DROP = base({ id: 'd', title: '課長', rank: 5, deptPath: ['営業本部', '第一営業部'], emails: ['old@abc.jp'], phones: [{ type: 'mobile', value: '090-1' }],
    memo: 'old', tags: ['y'], address: '東京', website: 'https://old.abc.jp', metAt: '2025-01-01', notDuplicateOf: ['n1'], hasBack: true, thumb: 'data:d',
    career: [{ until: '2024-01-01', companyId: 'co1', deptPath: [], title: '係長', rank: 6, image: null }] })

  it('defaults: keep value, empty -> drop value; choices pick drop per field (rank follows title); unions; drop deleted', async () => {
    const { db, repo } = setup()
    await seed(db, KEEP, { front: 'K-F', 'prev-1': 'KP' })
    await seed(db, DROP, { front: 'D-F', back: 'D-B' })
    await seed(db, base({ id: 'sub', reportsTo: 'd' }))
    await repo.mergeCards('k', 'd', { title: 'drop', website: 'keep', emails: 'drop' }, { keepOldImage: false })
    const c = await db.cards.get('k')
    expect(c).toMatchObject({
      title: '課長', rank: 5, deptPath: ['営業本部'], emails: ['old@abc.jp'], phones: [{ type: 'mobile', value: '090-1' }], address: '東京',
      website: 'https://abc.jp', memo: 'new\n—\nold', tags: ['x', 'y'], metAt: '2026-11-01', thumb: 'data:k', hasBack: false,
      linkedCards: ['l1'], notDuplicateOf: ['n1'], previousImages: ['images/k-prev-1.jpg']
    })
    expect(c.career).toEqual(DROP.career)
    expect(c.validation.local).toBeTruthy()
    expect(await db.cards.get('d')).toBeUndefined()
    expect(await db.images.get('images/d-front.jpg')).toBeUndefined()
    expect(await db.images.get('images/d-back.jpg')).toBeUndefined()
    expect(await imgText(db, 'images/k-front.jpg')).toBe('K-F')
    expect((await db.cards.get('sub')).reportsTo).toBe('k')
    const ob = await outbox(db)
    expect(ob.find(i => i.path === 'cards/d.json')).toMatchObject({ op: 'delete', after: ['cards/k.json'] })
  })
  it('keepOldImage: drop front -> images/<keep>-prev-<n>.jpg (put before the delete); unavailable -> abort', async () => {
    const { db, repo } = setup()
    await seed(db, KEEP, { front: 'K-F', 'prev-1': 'KP' })
    await seed(db, { ...DROP, hasBack: false }, { back: 'D-B' })   // front missing locally and never synced
    await expect(repo.mergeCards('k', 'd', {}, { keepOldImage: true })).rejects.toMatchObject({ kind: 'image_unavailable' })
    expect(await db.cards.get('d')).toBeTruthy()
    expect(await db.outbox.count()).toBe(0)
    await db.images.put({ path: 'images/d-front.jpg', blob: img('D-F') })
    await repo.mergeCards('k', 'd', {}, { keepOldImage: true })
    const c = await db.cards.get('k')
    expect(c.previousImages).toEqual(['images/k-prev-1.jpg', 'images/k-prev-2.jpg'])
    expect(await imgText(db, 'images/k-prev-2.jpg')).toBe('D-F')
    const ob = await outbox(db)
    const del = ob.find(i => i.path === 'images/d-front.jpg')
    expect(del.op).toBe('delete')
    expect(del.after).toContain('images/k-prev-2.jpg')
    expect(ob.findIndex(i => i.path === 'images/k-prev-2.jpg')).toBeLessThan(ob.indexOf(del))
  })
  it('without keepOldImage no image is needed; drop previousImages stay (listed on keep)', async () => {
    const { db, repo } = setup()
    await seed(db, KEEP, { front: 'K-F' })
    await seed(db, { ...DROP, previousImages: ['images/d-prev-1.jpg'] }, { 'prev-1': 'DP' })
    await repo.mergeCards('k', 'd', {}, { keepOldImage: false })
    const c = await db.cards.get('k')
    expect(c.previousImages).toEqual(['images/k-prev-1.jpg', 'images/d-prev-1.jpg'])
    expect(await imgText(db, 'images/d-prev-1.jpg')).toBe('DP')
    expect((await outbox(db)).some(i => i.path === 'images/d-prev-1.jpg')).toBe(false)
  })
  it("choices 'both' for phones / emails: combined (keep first, deduplicated)", async () => {
    const { db, repo } = setup()
    await seed(db, { ...KEEP, phones: [{ type: 'office', value: '03-1111-2222' }, { type: 'mobile', value: '090-1' }], emails: ['taro@abc.jp'] }, { front: 'K-F' })
    await seed(db, { ...DROP, emails: ['TARO@abc.jp', 'old@abc.jp'] }, { front: 'D-F', back: 'D-B' })
    await repo.mergeCards('k', 'd', { phones: 'both', emails: 'both' }, { keepOldImage: false })
    const c = await db.cards.get('k')
    expect(c.phones).toEqual([{ type: 'office', value: '03-1111-2222' }, { type: 'mobile', value: '090-1' }])
    expect(c.emails).toEqual(['taro@abc.jp', 'old@abc.jp'])
  })
  it('keep reporting to drop (or drop to keep) -> null; v1 cards work', async () => {
    const { db, repo } = setup()
    const strip = c => { const { linkedCards, previousImages, notDuplicateOf, career, ...r } = c; return r }
    await seed(db, strip({ ...KEEP, reportsTo: 'd' }), { front: 'K-F' })
    await seed(db, strip(DROP), { front: 'D-F' })
    await repo.mergeCards('k', 'd', { reportsTo: 'keep' }, { keepOldImage: false })
    const c = await db.cards.get('k')
    expect(c.reportsTo).toBe(null)
    expect(c).toMatchObject({ linkedCards: [], notDuplicateOf: [], previousImages: [], career: [] })
  })
})

describe('markNotDuplicate / linkCards', () => {
  it('symmetric, idempotent, enqueued, validation kept up to date', async () => {
    const { db, repo } = setup()
    await seed(db, base({ id: 'a' }))
    await seed(db, base({ id: 'b', notDuplicateOf: ['z'] }))
    await repo.markNotDuplicate('a', 'b')
    await repo.markNotDuplicate('b', 'a')
    expect((await db.cards.get('a')).notDuplicateOf).toEqual(['b'])
    expect((await db.cards.get('b')).notDuplicateOf).toEqual(['z', 'a'])
    await repo.linkCards('a', 'b'); await repo.linkCards('a', 'b')
    expect((await db.cards.get('a')).linkedCards).toEqual(['b'])
    expect((await db.cards.get('b')).linkedCards).toEqual(['a'])
    expect((await db.cards.get('a')).validation.local).toBeTruthy()
    expect((await outbox(db)).map(i => i.path).sort()).toEqual(['cards/a.json', 'cards/b.json'])
    await expect(repo.linkCards('a', 'a')).rejects.toThrow()
    await expect(repo.linkCards('a', 'nope')).rejects.toMatchObject({ kind: 'notfound' })
  })
})

describe('deleteCard removes previous images too', () => {
  it('previousImages are deleted with the card', async () => {
    const { db, repo } = setup()
    await seed(db, base({ id: 'a', previousImages: ['images/a-prev-1.jpg'] }), { front: 'F', 'prev-1': 'P' })
    await repo.deleteCard('a')
    expect(await db.images.count()).toBe(0)
    const ob = await outbox(db)
    expect(ob.find(i => i.path === 'images/a-prev-1.jpg')).toMatchObject({ op: 'delete' })
  })
})

it('blob helper sanity', async () => { expect(await blobToB64(img('A'))).toBe(b64('A')) })

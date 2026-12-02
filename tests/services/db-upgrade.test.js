// @vitest-environment node
// Spec base §10.3: opening an IndexedDB created by v1 with the current code keeps every row (cards, images, synced
// state, outbox incl. pending puts / deletes / conflicts) and a push still works afterwards.
// The v1.1 Dexie schema is unchanged (version 1). If it ever changes, add db.version(n+1).stores(...).upgrade(...)
// in src/services/db.js — this test then proves the v1 data survives the upgrade.
import { describe, it, expect } from 'vitest'
import Dexie from 'dexie'
import { openDb } from '../../src/services/db.js'
import { createSync } from '../../src/services/sync.js'
import { fakeGh, img, text, json64 } from './dupHarness.js'

// exact v1 schema (git show main:src/services/db.js, commit 627ff45)
const V1_STORES = {
  cards: 'id, companyId, status, updatedAt',
  companies: 'id',
  images: 'path',
  files: 'path',
  outbox: '++seq, &path',
  conflicts: 'path',
  meta: 'key'
}
function openV1(name) {
  const db = new Dexie(name)
  db.version(1).stores(V1_STORES)
  return db
}
const card = (id, o = {}) => ({ id, status: 'done', ocrBy: 'gemini', ocrError: null, name: `N ${id}`, companyId: 'c-1', companyRaw: 'ACME', deptPath: [],
  title: '', rank: 7, reportsTo: null, phones: [], emails: [], address: '', website: '', memo: '', tags: [], metAt: '', metPlace: '',
  hasBack: false, thumb: '', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-01T00:00:00.000Z', ...o })

async function seedV1(name, gh) {
  const v1 = openV1(name)
  await v1.open()
  // synced: card a (+ image) and company c-1; local edits not yet pushed: card a (memo), new card b (+ image); card d deleted
  const a = card('a'), aEdited = card('a', { memo: 'edited offline', updatedAt: '2026-11-02T00:00:00.000Z' })
  gh.files.set('cards/a.json', { sha: 'sa', content: json64(a) })
  gh.files.set('images/a-front.jpg', { sha: 'sai', content: btoa('A-front') })
  gh.files.set('companies/c-1.json', { sha: 'sc', content: json64({ id: 'c-1', name: 'ACME', aliases: [], deptAliases: {}, placeholders: [], updatedAt: '1' }) })
  gh.files.set('cards/d.json', { sha: 'sd', content: json64(card('d')) })
  gh.files.set('images/d-front.jpg', { sha: 'sdi', content: btoa('D-front') })
  await v1.cards.bulkPut([aEdited, card('b', { status: 'pending', ocrBy: null, ocrError: 'quota', rank: null, hasBack: true })])
  await v1.companies.put({ id: 'c-1', name: 'ACME', aliases: [], deptAliases: {}, placeholders: [], updatedAt: '1' })
  await v1.images.bulkPut([{ path: 'images/a-front.jpg', blob: img('A-front') }, { path: 'images/b-front.jpg', blob: img('B-front') }, { path: 'images/b-back.jpg', blob: img('B-back') }])
  await v1.files.bulkPut([
    { path: 'cards/a.json', sha: 'sa', base: a }, { path: 'images/a-front.jpg', sha: 'sai', base: null },
    { path: 'companies/c-1.json', sha: 'sc', base: { id: 'c-1', name: 'ACME', aliases: [], deptAliases: {}, placeholders: [], updatedAt: '1' } },
    { path: 'cards/d.json', sha: 'sd', base: card('d') }, { path: 'images/d-front.jpg', sha: 'sdi', base: null }
  ])
  // v1 outbox rows: { seq, path, op, state }
  await v1.outbox.bulkAdd([
    { path: 'cards/a.json', op: 'put', state: 'ready' },
    { path: 'cards/b.json', op: 'put', state: 'ready' },
    { path: 'images/b-front.jpg', op: 'put', state: 'ready' },
    { path: 'images/b-back.jpg', op: 'put', state: 'ready' },
    { path: 'cards/d.json', op: 'delete', state: 'ready' },
    { path: 'images/d-front.jpg', op: 'delete', state: 'ready' }
  ])
  await v1.meta.put({ key: 'lastSyncAt', value: '2026-11-01T00:00:00.000Z' })
  const dump = {}
  for (const t of v1.tables) dump[t.name] = await t.toArray()
  v1.close()
  return dump
}

describe('IndexedDB created by v1', () => {
  it('current schema keeps every v1 table, primary key and index (no dropped stores)', () => {
    const db = openDb(`schema-${Math.random()}`)
    expect(db.verno).toBeGreaterThanOrEqual(1)
    const cur = Object.fromEntries(db.tables.map(t => [t.name, t.schema]))
    const v1 = openV1(`schema-v1-${Math.random()}`)
    for (const t of v1.tables) {
      expect(cur[t.name], t.name).toBeDefined()
      expect(cur[t.name].primKey.src, t.name).toBe(t.schema.primKey.src)
      for (const ix of t.schema.indexes) expect(cur[t.name].indexes.map(i => i.src), `${t.name}.${ix.src}`).toContain(ix.src)
    }
  })

  it('opens with the current code: all rows present, outbox intact, then a push works', async () => {
    const name = `v1-upgrade-${Math.random()}`
    const gh = fakeGh()
    const before = await seedV1(name, gh)
    const db = openDb(name)
    await db.open()
    for (const t of Object.keys(V1_STORES)) {
      const rows = await db[t].toArray()
      if (t === 'images') {
        expect(rows.map(r => r.path)).toEqual(before.images.map(r => r.path))
        for (const r of rows) expect(await text(r.blob)).toBe(await text(before.images.find(x => x.path === r.path).blob))
      } else expect(rows, t).toEqual(before[t])
    }
    expect((await db.outbox.orderBy('seq').toArray()).map(r => [r.path, r.op])).toEqual(before.outbox.map(r => [r.path, r.op]))

    const sync = createSync({ db, gh })
    await sync.push()
    expect(await db.outbox.count()).toBe(0)
    expect(await db.conflicts.count()).toBe(0)
    const remote = p => JSON.parse(decodeURIComponent(escape(atob(gh.files.get(p).content))))
    expect(remote('cards/a.json').memo).toBe('edited offline')
    expect(remote('cards/b.json')).toMatchObject({ status: 'pending', ocrError: 'quota', hasBack: true })
    expect(atob(gh.files.get('images/b-back.jpg').content)).toBe('B-back')
    expect(gh.files.has('cards/d.json')).toBe(false)
    expect(gh.files.has('images/d-front.jpg')).toBe(false)
    expect(gh.files.has('images/a-front.jpg')).toBe(true)
    expect(await sync.pull()).toEqual({ updated: 0, deleted: 0 })
    expect(await db.cards.count()).toBe(2)
    expect(await db.images.count()).toBe(3)
    expect(await db.meta.get('lastSyncAt')).toEqual({ key: 'lastSyncAt', value: '2026-11-01T00:00:00.000Z' })
    db.close()
  })

  it('a v1 outbox row left in conflict stays in conflict (not dropped, not pushed)', async () => {
    const name = `v1-conflict-${Math.random()}`
    const v1 = openV1(name)
    await v1.open()
    const local = card('x', { memo: 'L' }), rem = card('x', { memo: 'R' })
    await v1.cards.put(local)
    await v1.outbox.add({ path: 'cards/x.json', op: 'put', state: 'conflict' })
    await v1.conflicts.put({ path: 'cards/x.json', local, remote: rem, remoteSha: 'r1', fields: ['memo'] })
    v1.close()
    const db = openDb(name)
    const gh = fakeGh()
    gh.files.set('cards/x.json', { sha: 'r1', content: json64(rem) })
    await createSync({ db, gh }).push()
    expect(await db.outbox.toArray()).toEqual([{ seq: 1, path: 'cards/x.json', op: 'put', state: 'conflict' }])
    expect((await db.conflicts.get('cards/x.json')).fields).toEqual(['memo'])
    expect(gh.files.get('cards/x.json').sha).toBe('r1')
    db.close()
  })
})

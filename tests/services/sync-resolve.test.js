// @vitest-environment node
// Conflict resolution keeps both sides' non-conflicting edits; image deletes wait for their card.
import { describe, it, expect, beforeEach } from 'vitest'
import { openDb } from '../../src/services/db.js'
import { createSync } from '../../src/services/sync.js'
import { GitHubError } from '../../src/services/github.js'
import { utf8ToB64, b64ToUtf8 } from '../../src/lib/b64.js'

function fakeGh() {
  const files = new Map(); let n = 0
  return {
    files,
    async ping() {},
    async getTree() { return [...files].map(([path, f]) => ({ path, sha: f.sha })) },
    async getBlob(sha) { return [...files.values()].find(f => f.sha === sha).content },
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
const remoteJson = (gh, path) => JSON.parse(b64ToUtf8(gh.files.get(path).content))
const seed = (gh, path, rec, sha) => gh.files.set(path, { sha, content: utf8ToB64(JSON.stringify(rec)) })
const blob = () => new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' })
let db, gh, sync, i = 0
beforeEach(() => { db = openDb(`sr${++i}-${Math.random()}`); gh = fakeGh(); sync = createSync({ db, gh }) })

const BASE = { id: 'a', name: 'A', memo: '', title: 'T', updatedAt: '1' }
// remote changes name + title, local changes name + memo -> conflict on name only
async function nameConflict() {
  seed(gh, 'cards/a.json', BASE, 'x1'); await sync.pull()
  seed(gh, 'cards/a.json', { ...BASE, name: 'R', title: 'T2', updatedAt: '2' }, 'x2')
  await db.cards.put({ ...BASE, name: 'L', memo: 'mine', updatedAt: '3' }); await sync.enqueue('cards/a.json')
  await sync.push()
  expect((await db.conflicts.get('cards/a.json')).fields).toEqual(['name'])
}

describe('resolve keeps non-conflicting edits of the other side', () => {
  it('keep local: remote title survives, local name + memo pushed', async () => {
    await nameConflict()
    await sync.resolve('cards/a.json', 'local')
    expect(await db.cards.get('a')).toMatchObject({ name: 'L', memo: 'mine', title: 'T2' })
    expect(remoteJson(gh, 'cards/a.json')).toMatchObject({ name: 'L', memo: 'mine', title: 'T2' })
    expect(await db.outbox.count()).toBe(0)
    expect(await db.conflicts.count()).toBe(0)
  })
  it('keep remote: remote name, local memo kept and pushed', async () => {
    await nameConflict()
    await sync.resolve('cards/a.json', 'remote')
    expect(await db.cards.get('a')).toMatchObject({ name: 'R', memo: 'mine', title: 'T2' })
    await sync.push()
    expect(remoteJson(gh, 'cards/a.json')).toMatchObject({ name: 'R', memo: 'mine', title: 'T2' })
    expect(await db.outbox.count()).toBe(0)
  })
  it('keep remote with nothing else changed locally: nothing to push', async () => {
    seed(gh, 'cards/a.json', BASE, 'x1'); await sync.pull()
    seed(gh, 'cards/a.json', { ...BASE, name: 'R', updatedAt: '2' }, 'x2')
    await db.cards.put({ ...BASE, name: 'L', updatedAt: '3' }); await sync.enqueue('cards/a.json')
    await sync.push()
    await sync.resolve('cards/a.json', 'remote')
    expect(await db.cards.get('a')).toMatchObject({ name: 'R' })
    expect(await db.outbox.count()).toBe(0)
    expect(gh.files.get('cards/a.json').sha).toBe('x2')
    expect(await sync.pull()).toEqual({ updated: 0, deleted: 0 })
  })
})

describe('internal fields never need the user', () => {
  it('OCR state from a done remote wins, thumb prefers non-empty, no conflict row', async () => {
    const base = { ...BASE, status: 'pending', ocrBy: null, ocrSnapshot: null, thumb: '' }
    seed(gh, 'cards/a.json', base, 'x1'); await sync.pull()
    seed(gh, 'cards/a.json', { ...base, status: 'done', ocrBy: 'gemini', ocrSnapshot: { name: 'R' }, thumb: '' }, 'x2')
    await db.cards.put({ ...base, status: 'done', ocrBy: 'manual', ocrSnapshot: { name: 'L' }, thumb: 'data:image/jpeg;base64,AA', memo: 'm' })
    await sync.enqueue('cards/a.json'); await sync.push()
    expect(await db.conflicts.count()).toBe(0)
    expect(remoteJson(gh, 'cards/a.json')).toMatchObject({ status: 'done', ocrBy: 'gemini', ocrSnapshot: { name: 'R' }, thumb: 'data:image/jpeg;base64,AA', memo: 'm' })
  })
  it('a real conflict row lists only user fields', async () => {
    const base = { ...BASE, status: 'pending', ocrSnapshot: null }
    seed(gh, 'cards/a.json', base, 'x1'); await sync.pull()
    seed(gh, 'cards/a.json', { ...base, name: 'R', status: 'done', ocrSnapshot: { n: 1 } }, 'x2')
    await db.cards.put({ ...base, name: 'L', status: 'done', ocrSnapshot: { n: 2 } }); await sync.enqueue('cards/a.json'); await sync.push()
    expect((await db.conflicts.get('cards/a.json')).fields).toEqual(['name'])
  })
})

// card + front image synced, then the card is deleted here while another device edited it
async function deleteVsRemoteEdit() {
  seed(gh, 'cards/a.json', { ...BASE, hasBack: false }, 'x1')
  gh.files.set('images/a-front.jpg', { sha: 'i1', content: 'AQID' })
  await sync.pull()
  seed(gh, 'cards/a.json', { ...BASE, memo: 'remote edit' }, 'x2')
  await db.cards.delete('a'); await db.images.delete('images/a-front.jpg')
  await sync.enqueue('cards/a.json', 'delete'); await sync.enqueue('images/a-front.jpg', 'delete')
  await sync.push()
}

describe('image deletes wait for their card', () => {
  it('held while the card delete is in conflict', async () => {
    await deleteVsRemoteEdit()
    expect((await db.conflicts.get('cards/a.json')).fields).toEqual(['*deleted-local'])
    expect(gh.files.has('images/a-front.jpg')).toBe(true)
    expect((await db.outbox.where('path').equals('images/a-front.jpg').first())?.op).toBe('delete')
    await sync.push()   // still held
    expect(gh.files.has('images/a-front.jpg')).toBe(true)
  })
  it('keep cloud restores the card and drops the held image delete', async () => {
    await deleteVsRemoteEdit()
    await sync.resolve('cards/a.json', 'remote')
    expect((await db.cards.get('a')).memo).toBe('remote edit')
    expect(await db.outbox.count()).toBe(0)
    await sync.push()
    expect(gh.files.has('images/a-front.jpg')).toBe(true)
    const img = await sync.getImage('images/a-front.jpg')
    expect(img).toBeTruthy()
  })
  it('keep mine deletes the card, then the image', async () => {
    await deleteVsRemoteEdit()
    await sync.resolve('cards/a.json', 'local')
    expect(gh.files.has('cards/a.json')).toBe(false)
    expect(gh.files.has('images/a-front.jpg')).toBe(false)
    expect(await db.outbox.count()).toBe(0)
  })
  it('a normal delete still removes card and images in one run', async () => {
    seed(gh, 'cards/a.json', BASE, 'x1'); gh.files.set('images/a-front.jpg', { sha: 'i1', content: 'AQID' })
    await sync.pull()
    await db.cards.delete('a')
    await sync.enqueue('cards/a.json', 'delete'); await sync.enqueue('images/a-front.jpg', 'delete')
    await sync.push()
    expect(gh.files.size).toBe(0)
    expect(await db.outbox.count()).toBe(0)
  })
})

describe('keep mine on a remotely deleted card re-uploads its images', () => {
  it('re-enqueues images still on this device; hasBack follows the blobs present', async () => {
    seed(gh, 'cards/a.json', { ...BASE, hasBack: true }, 'x1')
    await sync.pull()
    await db.images.put({ path: 'images/a-front.jpg', blob: blob() })
    // the other device deleted the card and its images
    gh.files.delete('cards/a.json')
    await db.cards.update('a', { memo: 'mine' }); await sync.enqueue('cards/a.json'); await sync.push()
    expect((await db.conflicts.get('cards/a.json')).fields).toEqual(['*deleted'])
    await sync.resolve('cards/a.json', 'local')
    expect(remoteJson(gh, 'cards/a.json')).toMatchObject({ memo: 'mine', hasBack: false })
    expect(gh.files.has('images/a-front.jpg')).toBe(true)
    expect(await db.outbox.count()).toBe(0)
  })
  it('a pull after the *deleted conflict keeps the images; keep mine re-uploads both, hasBack kept', async () => {
    // card + both images created here and synced (files rows exist); another card keeps the remote tree non-empty
    seed(gh, 'cards/z.json', { id: 'z', name: 'Z' }, 'xz')
    await db.cards.put({ ...BASE, hasBack: true })
    await db.images.bulkPut([{ path: 'images/a-front.jpg', blob: blob() }, { path: 'images/a-back.jpg', blob: blob() }])
    for (const p of ['cards/a.json', 'images/a-front.jpg', 'images/a-back.jpg']) await sync.enqueue(p)
    await sync.push()
    expect(await db.files.count()).toBe(3)
    // the other device deletes the card and its images
    for (const p of ['cards/a.json', 'images/a-front.jpg', 'images/a-back.jpg']) gh.files.delete(p)
    await db.cards.update('a', { memo: 'mine' }); await sync.enqueue('cards/a.json')
    await sync.syncAll()   // push -> *deleted conflict, then pull
    expect((await db.conflicts.get('cards/a.json')).fields).toEqual(['*deleted'])
    expect(await db.images.count()).toBe(2)
    expect(await db.files.get('images/a-front.jpg')).toBeTruthy()
    await sync.resolve('cards/a.json', 'local')
    expect(remoteJson(gh, 'cards/a.json')).toMatchObject({ memo: 'mine', hasBack: true })
    expect(gh.files.has('images/a-front.jpg')).toBe(true)
    expect(gh.files.has('images/a-back.jpg')).toBe(true)
    expect(await db.outbox.count()).toBe(0)
  })
})

describe('resolve robustness', () => {
  it('a non-fatal push failure after resolving keeps the resolution and does not reject', async () => {
    await nameConflict()
    const put = gh.putFile
    gh.putFile = async () => { throw new GitHubError('other', 413, 'too big') }
    await expect(sync.resolve('cards/a.json', 'local')).resolves.toBeUndefined()
    expect(await db.conflicts.count()).toBe(0)
    expect((await db.outbox.toArray())[0]).toMatchObject({ path: 'cards/a.json', state: 'error' })
    gh.putFile = put
    await sync.push()
    expect(remoteJson(gh, 'cards/a.json')).toMatchObject({ name: 'L', title: 'T2' })
  })
  it('a fatal push failure propagates with saved: true; the resolution is kept', async () => {
    await nameConflict()
    gh.putFile = async () => { throw new GitHubError('network', 0, 'offline') }
    await expect(sync.resolve('cards/a.json', 'local')).rejects.toMatchObject({ kind: 'network', saved: true })
    expect(await db.conflicts.count()).toBe(0)
    expect(await db.cards.get('a')).toMatchObject({ name: 'L', title: 'T2' })
  })
})

describe('keep remote with validation (app-managed)', () => {
  it('only a name conflict + newer local validation: keep cloud pushes nothing and stores the cloud record', async () => {
    const { withValidation } = await import('../../src/lib/validationState.js')
    const ai = { at: 'T1', status: 'done', stale: false, results: [] }
    const B0 = withValidation(null, { ...BASE, address: '東京都港区', phones: [{ type: 'office', value: '03-1234-5678' }], validation: { ai } }, 'T1')
    seed(gh, 'cards/a.json', B0, 'x1'); await sync.pull()
    const remote = withValidation(B0, { ...B0, name: 'B remote', updatedAt: '2' }, 'T3')
    seed(gh, 'cards/a.json', remote, 'x2')
    await db.cards.put(withValidation(B0, { ...B0, name: 'A local', updatedAt: '3' }, 'T5')); await sync.enqueue('cards/a.json')
    await sync.push()
    expect((await db.conflicts.get('cards/a.json')).fields).toEqual(['name'])
    await sync.resolve('cards/a.json', 'remote')
    expect(await db.cards.get('a')).toEqual(remote)
    expect(await db.outbox.count()).toBe(0)
    expect(gh.files.get('cards/a.json').sha).toBe('x2')
  })
  it('keep remote with other local edits recomputes validation for the result', async () => {
    const { withValidation } = await import('../../src/lib/validationState.js')
    const { validateLocal } = await import('../../src/lib/validate.js')
    const B0 = withValidation(null, { ...BASE, validation: {} }, 'T1')
    seed(gh, 'cards/a.json', B0, 'x1'); await sync.pull()
    seed(gh, 'cards/a.json', withValidation(B0, { ...B0, name: 'R', updatedAt: '2' }, 'T3'), 'x2')
    await db.cards.put(withValidation(B0, { ...B0, name: 'L', emails: ['a@b,jp'], updatedAt: '3' }, 'T5')); await sync.enqueue('cards/a.json')
    await sync.push()
    await sync.resolve('cards/a.json', 'remote')
    const c = await db.cards.get('a')
    expect(c).toMatchObject({ name: 'R', emails: ['a@b,jp'] })
    expect(c.validation.local.results).toEqual(validateLocal(c))
  })
})

describe('ordered moves: a delete queued with `after` waits for those puts (v1.1 overwrite / merge)', () => {
  it('held while a listed put is unprocessed or failed; runs in the same push once the put succeeded', async () => {
    gh.files.set('images/b-front.jpg', { sha: 'i1', content: 'AQID' })
    await db.files.put({ path: 'images/b-front.jpg', sha: 'i1', base: null })
    await db.images.put({ path: 'images/a-prev-1.jpg', blob: blob() })
    await sync.enqueue('images/a-prev-1.jpg')
    await sync.enqueue('images/b-front.jpg', 'delete', { after: ['images/a-prev-1.jpg'] })
    const put = gh.putFile
    gh.putFile = async () => { throw new GitHubError('toolarge', 422, '') }
    await sync.push()
    expect(gh.files.has('images/b-front.jpg')).toBe(true)        // the copy is not uploaded yet -> old file kept
    expect((await db.outbox.where('path').equals('images/b-front.jpg').first())?.op).toBe('delete')
    gh.putFile = put
    await sync.push()
    expect(gh.files.has('images/a-prev-1.jpg')).toBe(true)
    expect(gh.files.has('images/b-front.jpg')).toBe(false)
    expect(await db.outbox.count()).toBe(0)
  })
  it('a later re-enqueue keeps the dependencies of the replaced row (merged)', async () => {
    await db.images.put({ path: 'images/a-prev-1.jpg', blob: blob() })
    await sync.enqueue('images/a-prev-1.jpg')
    await sync.enqueue('images/x.jpg', 'delete', { after: ['images/a-prev-1.jpg'] })
    expect((await db.outbox.where('path').equals('images/x.jpg').first()).after).toEqual(['images/a-prev-1.jpg'])
    await sync.enqueue('images/x.jpg', 'delete')
    expect((await db.outbox.where('path').equals('images/x.jpg').first()).after).toEqual(['images/a-prev-1.jpg'])   // review I1: kept (merged)
  })
})

describe('previous images (images/<id>-prev-<n>.jpg) belong to their card', () => {
  it('their delete waits for the card in conflict; keep cloud drops it', async () => {
    seed(gh, 'cards/a.json', { ...BASE, previousImages: ['images/a-prev-1.jpg'] }, 'x1')
    gh.files.set('images/a-prev-1.jpg', { sha: 'p1', content: 'AQID' })
    await sync.pull()
    seed(gh, 'cards/a.json', { ...BASE, previousImages: ['images/a-prev-1.jpg'], memo: 'remote edit' }, 'x2')
    await db.cards.delete('a')
    await sync.enqueue('cards/a.json', 'delete'); await sync.enqueue('images/a-prev-1.jpg', 'delete')
    await sync.push()
    expect(gh.files.has('images/a-prev-1.jpg')).toBe(true)
    await sync.resolve('cards/a.json', 'remote')
    expect(await db.outbox.count()).toBe(0)
    expect(gh.files.has('images/a-prev-1.jpg')).toBe(true)
  })
  it('keep mine on a remotely deleted card re-uploads its previous images too', async () => {
    seed(gh, 'cards/other.json', { id: 'other' }, 'o1')
    await db.cards.put({ ...BASE, previousImages: ['images/a-prev-1.jpg'] })
    await db.images.bulkPut([{ path: 'images/a-front.jpg', blob: blob() }, { path: 'images/a-prev-1.jpg', blob: blob() }])
    for (const p of ['cards/a.json', 'images/a-front.jpg', 'images/a-prev-1.jpg']) await sync.enqueue(p)
    await sync.push()
    for (const p of ['cards/a.json', 'images/a-front.jpg', 'images/a-prev-1.jpg']) gh.files.delete(p)
    await db.cards.put({ ...BASE, previousImages: ['images/a-prev-1.jpg'], memo: 'edit', updatedAt: '2' }); await sync.enqueue('cards/a.json')
    await sync.push()
    expect((await db.conflicts.get('cards/a.json')).fields).toEqual(['*deleted'])
    await sync.resolve('cards/a.json', 'local')
    expect(gh.files.has('images/a-prev-1.jpg')).toBe(true)
    expect(gh.files.has('images/a-front.jpg')).toBe(true)
  })
})

describe('ordered overwrite: a put queued with `after` waits too', () => {
  it('images/<id>-front.jpg is not replaced remotely before the old content is uploaded as prev', async () => {
    gh.files.set('images/a-front.jpg', { sha: 'i1', content: 'T0xE' })   // "OLD"
    await sync.pull()
    await db.images.bulkPut([{ path: 'images/a-prev-1.jpg', blob: blob() }, { path: 'images/a-front.jpg', blob: blob() }])
    await sync.enqueue('images/a-prev-1.jpg')
    await sync.enqueue('images/a-front.jpg', 'put', { after: ['images/a-prev-1.jpg'] })
    const put = gh.putFile
    gh.putFile = async (path, ...r) => { if (path.includes('prev')) throw new GitHubError('toolarge', 422, ''); return put(path, ...r) }
    await sync.push()
    expect(gh.files.get('images/a-front.jpg').content).toBe('T0xE')
    gh.putFile = put
    await sync.push()
    expect(gh.files.get('images/a-front.jpg').content).not.toBe('T0xE')
    expect(await db.outbox.count()).toBe(0)
  })
})

describe('decision (b): stuck uploads are reported', () => {
  it('outboxProblems lists errored items (path + kind) and held items; retryErrored re-readies them', async () => {
    const { outboxProblems } = await import('../../src/services/sync.js')
    await db.images.put({ path: 'images/a-prev-1.jpg', blob: blob() })
    await sync.enqueue('images/a-prev-1.jpg')
    await sync.enqueue('images/a-front.jpg', 'delete', { after: ['images/a-prev-1.jpg'] })
    const put = gh.putFile
    gh.putFile = async () => { throw new GitHubError('toolarge', 422, '') }
    await sync.push()
    const p = await outboxProblems(db)
    expect(p.errored).toEqual([{ path: 'images/a-prev-1.jpg', error: 'toolarge' }])
    expect(p.held.map(h => h.path)).toEqual(['images/a-front.jpg'])
    await sync.retryErrored()
    expect((await db.outbox.where('path').equals('images/a-prev-1.jpg').first()).state).toBe('ready')
    gh.putFile = put
  })
})

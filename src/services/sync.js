// src/services/sync.js
// Conflict policy: JSON records (cards/companies) use a 3-way merge against the last synced base;
// images are last-writer-wins (a local image overwrites the remote one).
import { utf8ToB64, b64ToUtf8, blobToB64, b64ToBlob } from '../lib/b64.js'
import { mergeRecords } from '../lib/merge.js'
import { reconcileValidation } from '../lib/validationState.js'

const tableOf = path => path.startsWith('cards/') ? 'cards' : path.startsWith('companies/') ? 'companies' : null
const idOf = path => path.split('/').pop().replace(/\.json$/, '')
const APP_PATH = /^(?:(?:cards|companies)\/[^/]+\.json|images\/[^/]+)$/
// abort the whole run (items stay as they are); everything else is per-item
const FATAL = new Set(['network', 'auth', 'ratelimit', 'server', 'repomissing'])
// images/<cardId>-front.jpg | -back.jpg | -prev-<n>.jpg (v1.1 previous images) -> cards/<cardId>.json
const IMG = /^images\/(.+)-(?:front|back|prev-\d+)\.jpg$/
const cardIdOfImage = path => IMG.exec(path)?.[1] ?? null
// a card's image files: front / back + its previousImages (which may also hold another card's old paths after an overwrite)
const imagePaths = (id, rec = null) => [`images/${id}-front.jpg`, `images/${id}-back.jpg`,
  ...(Array.isArray(rec?.previousImages) ? rec.previousImages.filter(p => typeof p === 'string' && p.startsWith('images/')) : [])]
// order-independent JSON (for "is this the same record" checks)
const stable = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x))
// validation.local is derived from the other fields (and its `at` is per device): not a real difference
const sameRecord = (a, b) => {
  const strip = r => ({ ...r, updatedAt: undefined, validation: r?.validation && typeof r.validation === 'object' ? { ...r.validation, local: undefined } : r?.validation })
  return stable(strip(a)) === stable(strip(b))
}
const repoMissing = e => e?.kind === 'notfound' ? Object.assign(new Error('repository not found'), { kind: 'repomissing', status: 404 }) : e

export function createSync({ db, gh }) {
  // single-flight: push / pull / resolve / syncAll never overlap
  let chain = Promise.resolve()
  const exclusive = fn => { const p = chain.then(fn); chain = p.catch(() => {}); return p }

  async function localContent(path) {
    const t = tableOf(path)
    if (t) { const rec = await db[t].get(idOf(path)); return rec ? { b64: utf8ToB64(JSON.stringify(rec, null, 2)), rec } : null }
    const img = await db.images.get(path)
    return img ? { b64: await blobToB64(img.blob) } : null
  }
  // opts.after: paths whose queued puts must reach GitHub before this item (a moved image's old path is deleted
  // only after its copy was uploaded — v1.1 overwrite / merge). Stored on the outbox row (not indexed: no schema change).
  async function enqueue(path, op = 'put', { after } = {}) {
    await db.transaction('rw', db.outbox, db.conflicts, async () => {
      await db.outbox.where('path').equals(path).delete()
      await db.conflicts.delete(path)
      const row = { path, op, state: 'ready' }
      if (Array.isArray(after) && after.length) row.after = [...after]
      await db.outbox.add(row)
    })
  }
  async function pushOne(item) {
    const known = await db.files.get(item.path)
    if (item.op === 'delete') {
      if (known?.sha) {
        try { await gh.deleteFile(item.path, known.sha) }
        catch (e) { if (e.kind !== 'notfound') throw e }   // already gone = success
      }
      await db.files.delete(item.path); await db.conflicts.delete(item.path)
      return
    }
    const c = await localContent(item.path)
    if (!c) return
    const sha = await gh.putFile(item.path, c.b64, known?.sha)
    await db.files.put({ path: item.path, sha, base: c.rec ?? null })
    await db.conflicts.delete(item.path)
  }
  async function markConflict(item, row) {
    await db.conflicts.put({ path: item.path, ...row })
    await db.outbox.update(item.seq, { state: 'conflict' })
    return 'conflict'
  }
  async function handleConflict(item) {
    const path = item.path, t = tableOf(path)
    let remote = null
    try { remote = await gh.getFile(path) } catch (e) { if (e.kind !== 'notfound') throw e }
    if (!t) {   // images: last writer wins
      if (remote) await db.files.put({ path, sha: remote.sha, base: null }); else await db.files.delete(path)
      await pushOne(item); return 'done'
    }
    const localRec = item.op === 'delete' ? null : (await db[t].get(idOf(path))) ?? null
    if (!remote) {   // remote deleted
      if (!localRec) { await db.files.delete(path); return 'done' }   // both sides deleted
      return markConflict(item, { local: localRec, remote: null, remoteSha: null, fields: ['*deleted'] })
    }
    const remoteRec = JSON.parse(b64ToUtf8(remote.content))
    if (!localRec) return markConflict(item, { local: null, remote: remoteRec, remoteSha: remote.sha, fields: ['*deleted-local'] })
    const { merged, conflicts } = mergeRecords((await db.files.get(path))?.base ?? null, localRec, remoteRec)
    // `merged` = both sides' non-conflicting edits (conflicting fields hold the local value)
    if (conflicts.length) return markConflict(item, { local: localRec, remote: remoteRec, remoteSha: remote.sha, fields: conflicts, merged })
    await db[t].put(merged)
    await db.files.put({ path, sha: remote.sha, base: remoteRec })
    await pushOne(item); return 'done'
  }
  async function attempt(item) {
    try { await pushOne(item) }
    catch (e) {
      // 404 on a PUT that carried a sha means the file vanished remotely: same path as a sha mismatch
      const vanished = e.kind === 'notfound' && !!(await db.files.get(item.path))?.sha
      if (e.kind !== 'conflict' && !vanished) throw e
      if ((await handleConflict(item)) === 'conflict') return
    }
    await db.outbox.delete(item.seq)
  }
  // An image delete waits while its card's own outbox item (queued before it) is unprocessed or in conflict:
  // if the user restores the card ("keep cloud"), its images must still be there.
  // Any item (put or delete) queued with `after` also waits while one of those paths is still in the outbox
  // (unprocessed, failed or in conflict): overwriting images/<id>-front.jpg must not replace the remote file before
  // its old content was uploaded under images/<id>-prev-<n>.jpg.
  async function held(item) {
    for (const p of Array.isArray(item.after) ? item.after : []) if (await db.outbox.where('path').equals(p).count()) return true
    if (item.op !== 'delete') return false
    const id = cardIdOfImage(item.path)
    if (!id) return false
    const cp = `cards/${id}.json`
    if (await db.conflicts.get(cp)) return true
    const card = await db.outbox.where('path').equals(cp).first()
    return !!card && card.seq < item.seq
  }
  async function _push() {
    const items = await db.outbox.orderBy('seq').filter(i => i.state !== 'conflict').toArray()   // 'error' items are retried every run
    if (items.length) { try { await gh.ping() } catch (e) { throw repoMissing(e) } }   // repo-wide 404 must not be read per-file
    for (const item of items) {
      if (await held(item)) continue
      try { await attempt(item) }
      catch (e) {
        if (FATAL.has(e?.kind)) throw e
        await db.outbox.update(item.seq, { state: 'error', error: e?.kind || 'other' })   // retried on the next run
      }
    }
  }
  const tables = () => [db.cards, db.companies, db.images, db.files, db.outbox, db.conflicts]
  async function _pull() {
    let tree
    try { tree = await gh.getTree() } catch (e) { throw repoMissing(e) }
    const remote = new Map(tree.filter(e => APP_PATH.test(e.path)).map(e => [e.path, e.sha]))
    const known = await db.files.toArray()
    // an empty remote while we know of >= 3 synced files looks like a wiped/misread repo, not a mass deletion
    if (remote.size === 0 && known.length >= 3) return { updated: 0, deleted: 0, suspicious: true }
    const pendingNow = path => db.outbox.where('path').equals(path).count()
    let updated = 0, deleted = 0
    for (const [path, sha] of remote) {
      try {
        if ((await db.files.get(path))?.sha === sha) continue
        if (await pendingNow(path)) continue
        const t = tableOf(path)
        let rec = null
        if (t) {
          rec = JSON.parse(b64ToUtf8(await gh.getBlob(sha)))
          if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new Error('not a record')
        }
        const applied = await db.transaction('rw', tables(), async () => {
          if (await pendingNow(path)) return false   // edited locally while we were fetching
          if (t) await db[t].put(rec); else await db.images.delete(path)
          await db.files.put({ path, sha, base: rec })
          return true
        })
        if (applied && t) updated++
      } catch (e) {
        if (FATAL.has(e?.kind)) throw e
        console.warn('pull: skipped', path, e?.message)
      }
    }
    for (const f of known) {
      if (remote.has(f.path) || !APP_PATH.test(f.path)) continue
      const t = tableOf(f.path)
      const done = await db.transaction('rw', tables(), async () => {
        if (await pendingNow(f.path)) return false
        // images of a card in conflict stay (local blob + files row): "keep mine" may re-upload them
        const cid = cardIdOfImage(f.path)
        if (cid && await db.conflicts.get(`cards/${cid}.json`)) return false
        if (t) await db[t].delete(idOf(f.path)); else await db.images.delete(f.path)
        await db.files.delete(f.path)
        return true
      })
      if (done && t) deleted++
    }
    return { updated, deleted }
  }
  // keep 'local' : the merged record (conflicting fields = this device) is pushed over the cloud version;
  //                a remotely deleted card is recreated together with the images still on this device;
  //                a locally deleted record is deleted remotely (its images follow).
  // keep 'remote': the merged record with the cloud's values for the conflicting fields (pushed only when
  //                this device's other edits make it differ from the cloud); a remote deletion deletes here too;
  //                a locally deleted record is restored and its held image deletes are dropped.
  async function _resolve(path, keep) {
    const push = await db.transaction('rw', tables(), () => resolveLocally(path, keep))
    if (!push) return
    // the resolution is saved; a failed upload stays queued (status banner reports sync errors)
    try { await _push() }
    catch (e) {
      if (FATAL.has(e?.kind)) throw Object.assign(e, { saved: true })
      console.warn('resolve: push failed', e?.kind || e)
    }
  }
  // all Dexie writes of a resolution, in one transaction; returns whether a push should follow
  async function resolveLocally(path, keep) {
    const c = await db.conflicts.get(path); if (!c) return false
    const t = tableOf(path), id = idOf(path)
    const both = !!(c.local && c.remote)
    let push = true
    if (keep === 'remote') {
      if (!c.remote) {
        const rec = t === 'cards' ? await db.cards.get(id) : null
        await db[t].delete(id); await db.files.delete(path)
        await db.outbox.where('path').equals(path).delete()
        if (t === 'cards') {
          await db.images.bulkDelete(imagePaths(id, rec))
          await db.outbox.where('path').anyOf(imagePaths(id, rec)).delete()
        }
        push = false
      } else if (both) {
        const result = { ...(c.merged || c.local) }
        for (const f of c.fields || []) { if (f in c.remote) result[f] = c.remote[f]; else delete result[f] }
        if (t === 'cards') { const v = reconcileValidation(c.local, c.remote, result); if (v !== undefined) result.validation = v }
        const same = sameRecord(result, c.remote)
        await db[t].put(same ? c.remote : result)
        await db.files.put({ path, sha: c.remoteSha, base: c.remote })
        if (same) { await db.outbox.where('path').equals(path).delete(); push = false }
        else await db.outbox.where('path').equals(path).modify({ state: 'ready', op: 'put' })
      } else {
        await db[t].put(c.remote)
        await db.files.put({ path, sha: c.remoteSha, base: c.remote })
        await db.outbox.where('path').equals(path).delete()
        if (t === 'cards') await db.outbox.where('path').anyOf(imagePaths(id, c.remote)).filter(i => i.op === 'delete').delete()
        push = false
      }
    } else {
      if (both) {
        await db[t].put(c.merged || c.local)
        await db.files.put({ path, sha: c.remoteSha, base: c.remote })
      } else if (c.local) {
        await db.files.delete(path)
        if (t === 'cards') await reuploadImages(id)
      } else {
        await db.files.put({ path, sha: c.remoteSha, base: c.remote })
      }
      await db.outbox.where('path').equals(path).modify({ state: 'ready' })
    }
    await db.conflicts.delete(path)
    return push
  }
  // the card was deleted remotely (with its images): queue the images this device still has; fix hasBack
  async function reuploadImages(id) {
    const all = imagePaths(id, await db.cards.get(id))
    const [, back] = all
    for (const p of all) {
      if (!(await db.images.get(p))) continue
      await db.files.delete(p)
      await enqueue(p)
    }
    const card = await db.cards.get(id)
    if (card?.hasBack && !(await db.images.get(back))) await db.cards.put({ ...card, hasBack: false })
  }
  async function getImage(path) {
    const hit = await db.images.get(path); if (hit) return hit.blob
    const f = await db.files.get(path); if (!f) return null
    const blob = b64ToBlob(await gh.getBlob(f.sha))
    await db.images.put({ path, blob })
    return blob
  }
  return {
    enqueue, getImage,
    push: () => exclusive(_push),
    pull: () => exclusive(_pull),
    resolve: (path, keep) => exclusive(() => _resolve(path, keep)),
    syncAll: () => exclusive(async () => { await _push(); return _pull() })
  }
}

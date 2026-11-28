// shared harness for the duplicate-action tests (fake GitHub + real Dexie / sync / repo)
import { vi } from 'vitest'
import { openDb } from '../../src/services/db.js'
import { createRepo } from '../../src/services/repo.js'
import { createSync } from '../../src/services/sync.js'
import { GitHubError } from '../../src/services/github.js'
export { GitHubError }

export function fakeGh() {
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
export const img = s => new Blob([new TextEncoder().encode(s)], { type: 'image/jpeg' })
export const text = async b => new TextDecoder().decode(new Uint8Array(await b.arrayBuffer()))
export const b64 = s => btoa(unescape(encodeURIComponent(s)))
export const json64 = o => b64(JSON.stringify(o))
export const unjson64 = s => JSON.parse(decodeURIComponent(escape(atob(s))))
export const remoteText = (gh, p) => (gh.files.has(p) ? decodeURIComponent(escape(atob(gh.files.get(p).content))) : null)
let n = 0
export function setup({ extract, validateAi = null } = {}) {
  const db = openDb(`dupx-${++n}-${Math.random()}`)
  const gh = fakeGh()
  const sync = createSync({ db, gh })
  const gemini = { extract: vi.fn(extract || (async () => ({}))) }
  let t = 0
  const repo = createRepo({ db, sync, gemini, validateAi, autoOcr: false, now: () => `2026-11-28T09:00:${String(++t).padStart(2, '0')}.000Z` })
  return { db, gh, sync, repo, gemini }
}
export const base = (o = {}) => ({
  status: 'done', ocrBy: 'gemini', ocrError: null, name: '山田太郎', nameKana: '', nameLatin: '', companyId: 'co1', companyRaw: '株式会社ABC',
  deptPath: [], title: '', rank: null, reportsTo: null, phones: [], emails: [], address: '', website: '', memo: '', tags: [],
  metAt: '', metPlace: '', hasBack: false, thumb: '', createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z', ...o
})
export async function seed(db, card, images = {}) {
  await db.cards.put(card)
  for (const [side, s] of Object.entries(images)) await db.images.put({ path: `images/${card.id}-${side}.jpg`, blob: img(s) })
}
export async function seedSynced({ db, sync }, cards) {
  for (const [c, imgs] of cards) {
    await seed(db, c, imgs)
    await sync.enqueue(`cards/${c.id}.json`)
    for (const side of Object.keys(imgs)) await sync.enqueue(`images/${c.id}-${side}.jpg`)
  }
  await sync.push()
}
// repo actions push in the background: run them "offline" so the test controls every push
export const offline = gh => { const p = gh.ping; gh.ping = async () => { throw new GitHubError('network', 0, '') }; return () => { gh.ping = p } }
export const settle = () => new Promise(r => setTimeout(r, 30))
export const remoteHas = (gh, content) => [...gh.files.entries()].filter(([, f]) => f.content === b64(content)).map(([p]) => p)

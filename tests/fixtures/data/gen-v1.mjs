// Reproduce tests/fixtures/data/v1 with the REAL v1 code (fixture ids are random, so re-generating changes them):
//   mkdir -p node_modules/.v1src && git archive 627ff45 src | tar -x -C node_modules/.v1src
//   cp tests/fixtures/data/gen-v1.mjs node_modules/.v1src/ && node node_modules/.v1src/gen-v1.mjs <dir with a,b,c,d(.jpg|-thumb.jpg)> tests/fixtures/data/v1
import 'fake-indexeddb/auto'
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from './src/services/db.js'
import { createSync } from './src/services/sync.js'
import { createRepo } from './src/services/repo.js'
import { sanitizeOcr } from './src/services/gemini.js'
import { buildOrg } from './src/lib/orgChart.js'
import { companyPeople } from './src/lib/orgView.js'
import { filterCards, sortCards } from './src/lib/listing.js'
import { toCsv } from './src/lib/csv.js'
import { toVCards } from './src/lib/vcard.js'

const [imgDir, outDir] = process.argv.slice(2)
const jpg = n => readFileSync(join(imgDir, `${n}.jpg`))
const blob = n => new Blob([jpg(n)], { type: 'image/jpeg' })
const thumb = n => `data:image/jpeg;base64,${jpg(`${n}-thumb`).toString('base64')}`

const files = new Map(); let shaN = 0
const gh = {
  async ping() {},
  async getTree() { return [...files].map(([path, f]) => ({ path, sha: f.sha })) },
  async getBlob(sha) { return [...files.values()].find(f => f.sha === sha).content },
  async getFile(path) { const f = files.get(path); if (!f) throw Object.assign(new Error('nf'), { kind: 'notfound' }); return f },
  async putFile(path, content) { const s = `g${++shaN}`; files.set(path, { sha: s, content }); return s },
  async deleteFile(path) { files.delete(path) }
}
const quota = () => { throw Object.assign(new Error('quota'), { kind: 'quota' }) }
const ocrQueue = [
  // 1 done JA
  () => ({ name: '佐藤 健一', nameKana: 'さとう けんいち', nameLatin: 'Kenichi Sato', companyRaw: '株式会社サンプル物産', deptPath: ['営業本部', '第二営業部'], title: '部長', rank: 4,
    phones: [{ type: 'office', value: '03-5555-0101' }, { type: 'fax', value: '03-5555-0102' }, { type: 'mobile', value: '090-0000-1111' }],
    emails: ['k.sato@sample-bussan.example.jp'], address: '〒100-0001 東京都千代田区千代田9-9-9 サンプルビル5F', website: 'https://www.sample-bussan.example.jp' }),
  // 2 done VN (front + back)
  () => ({ name: 'Nguyễn Thị Lan', nameKana: '', nameLatin: 'Nguyen Thi Lan', companyRaw: 'Công ty TNHH Mẫu Việt', deptPath: ['Phòng Kinh doanh'], title: 'Trưởng phòng', rank: 4,
    phones: [{ type: 'mobile', value: '+84 90 000 1234' }, { type: 'office', value: '028 3999 0000' }],
    emails: ['lan.nguyen@mauviet.example.vn'], address: 'Tầng 3, 99 Đường Mẫu, Phường Bến Nghé, Quận 1, TP. Hồ Chí Minh', website: 'mauviet.example.vn' }),
  // 3 done JA, reports to card 1 (set later), company alias
  () => ({ name: '鈴木 一郎', nameKana: 'すずき いちろう', nameLatin: '', companyRaw: 'サンプル物産(株)', deptPath: ['営業本部', '第二営業部', '第一課'], title: '課長', rank: 5,
    phones: [{ type: 'office', value: '03-5555-0103' }], emails: ['i.suzuki@sample-bussan.example.jp'], address: '', website: '' }),
  // 4 done EN with tags / memo
  () => ({ name: 'John Smith', nameKana: '', nameLatin: 'John Smith', companyRaw: 'Example Trading Ltd.', deptPath: ['Sales'], title: 'Sales Manager', rank: 5,
    phones: [{ type: 'mobile', value: '+44 7700 900123' }], emails: ['john.smith@example-trading.example.com', 'info@example-trading.example.com'],
    address: '1 Sample Street, London', website: 'https://example-trading.example.com' }),
  // 5 done, empty optional fields (name only)
  () => ({ name: '田中', companyRaw: '', deptPath: [], title: '', rank: null, phones: [], emails: [] }),
  // 6 pending (quota)
  quota
]
const gemini = { extract: async () => sanitizeOcr(ocrQueue.shift()()) }
let tick = 0
const now = () => new Date(Date.UTC(2026, 10, 10, 1, 0, 0) + (tick++) * 61000).toISOString()

const db = openDb('gen-v1')
const sync = createSync({ db, gh })
const repo = createRepo({ db, sync, gemini, now })
const settle = async () => { await repo.idle(); await sync.push(); await repo.idle(); await sync.push() }

const c1 = await repo.createCard({ front: blob('a'), thumb: thumb('a'), metAt: '2026-11-05', metPlace: '東京ビッグサイト' }); await settle()
const c2 = await repo.createCard({ front: blob('b'), back: blob('c'), thumb: thumb('b'), metAt: '2026-11-06', metPlace: 'TP.HCM' }); await settle()
const c3 = await repo.createCard({ front: blob('c'), thumb: thumb('c') }); await settle()
const c4 = await repo.createCard({ front: blob('a'), thumb: thumb('a'), tags: ['展示会', 'UK'], memo: 'Met at the booth.\nFollow up in December — 見積依頼あり', metAt: '2026-11-07', metPlace: 'London' }); await settle()
const c5 = await repo.createCard({ front: blob('d'), thumb: thumb('d') }); await settle()
const c6 = await repo.createCard({ front: blob('b'), thumb: thumb('b'), metAt: '2026-11-08', tags: ['未読'] }); await settle()

await repo.updateCard(c3, { reportsTo: c1 })
await repo.updateCard(c1, { memo: 'Key contact' })          // manual edit after OCR
const co1 = (await db.cards.get(c1)).companyId
const coVN = (await db.cards.get(c2)).companyId
const ph1 = await repo.addPlaceholder(co1, { name: '高橋 社長', title: '代表取締役社長', deptPath: [] })
await repo.addPlaceholder(co1, { name: '', title: '営業本部長', deptPath: ['営業本部'], reportsTo: ph1, memo: 'not met yet' })
await repo.setDeptAlias(co1, '第二営業部', '営業第二部')        // legacy bare (path-less) key
await repo.setDeptAlias(coVN, ['/Phòng Kinh doanh'], 'Phòng Kinh doanh Quốc tế')   // path key
await settle()

// ---- write the repo files exactly as pushed ----
rmSync(outDir, { recursive: true, force: true })
for (const d of ['cards', 'companies', 'images']) mkdirSync(join(outDir, d), { recursive: true })
for (const [p, f] of files) writeFileSync(join(outDir, p), Buffer.from(f.content, 'base64'))

// ---- golden outputs of v1 code on that data ----
const cards = await db.cards.toArray(), companies = await db.companies.toArray()
const names = new Map(companies.map(c => [c.id, c.name]))
const nameOf = c => names.get(c.companyId) || c.companyRaw || ''
const ser = n => ({ name: n.name, key: n.key, unknown: n.unknown, sources: n.sources, people: n.people.map(p => p.id), head: n.head?.id ?? null, total: n.total, children: n.children.map(ser) })
const org = Object.fromEntries(companies.map(co => {
  const people = companyPeople(co, cards)
  const o = buildOrg(people, co.deptAliases)
  return [co.id, { tree: ser(o.root), chains: Object.fromEntries(people.map(p => [p.id, o.chain(p.id).map(x => x.id)])) }]
}))
const byCreated = [...cards].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
const queries = { all: {}, pending: { chip: 'pending' }, tagUK: { chip: 'tag:UK' }, qSample: { q: 'サンプル' }, qLan: { q: 'lan' } }
const filters = Object.fromEntries(Object.entries(queries).map(([k, o]) => [k, sortCards(filterCards(cards, { ...o, companyName: nameOf }), 'newest', nameOf).map(c => c.id)]))
const expected = {
  generatedBy: 'v1 code (main 627ff45) via a one-off generator; values are fictional',
  ids: { c1, c2, c3, c4, c5, c6, co1, coVN },
  org, filters,
  csv: toCsv(byCreated, nameOf),
  vcard: toVCards(byCreated, nameOf),
  dexie: { cards: cards.length, companies: companies.length, images: await db.images.count(), files: await db.files.count(), outbox: await db.outbox.count() }
}
writeFileSync(join(outDir, 'expected.json'), JSON.stringify(expected, null, 2) + '\n')
console.log(JSON.stringify({ ids: expected.ids, dexie: expected.dexie, files: [...files.keys()] }, null, 1))

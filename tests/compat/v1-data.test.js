// @vitest-environment node
// Spec base §10.2: v1.1 must read every JSON written by v1 and never drop / rename / change a v1 field.
// Fixtures tests/fixtures/data/v1/ were WRITTEN BY THE v1 CODE (main @ 627ff45: createCard → OCR mergeOcr → updateCard /
// addPlaceholder / setDeptAlias → sync push) with fictional values; expected.json holds v1's own outputs on that data
// (org trees, list filters, CSV, vCard). This test feeds them to the CURRENT code paths.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { openDb } from '../../src/services/db.js'
import { createSync } from '../../src/services/sync.js'
import { createRepo } from '../../src/services/repo.js'
import { fakeGh } from '../services/dupHarness.js'
import { b64ToUtf8, utf8ToB64, blobToB64 } from '../../src/lib/b64.js'
import { filterCards, sortCards, cardTags, groupByMonth } from '../../src/lib/listing.js'
import { buildOrg } from '../../src/lib/orgChart.js'
import { companyPeople, companyStats, chartLevels, deptNodes, filterCompanies } from '../../src/lib/orgView.js'
import { validateLocal } from '../../src/lib/validate.js'
import { withValidation, aiProjection, reconcileValidation } from '../../src/lib/validationState.js'
import { collectEntries, summarize, cardLevel, problemGroups, aiResultsOf, buildApply, hintsByField } from '../../src/lib/validationView.js'
import { findDuplicates, duplicateIndex, hasStrongDuplicate } from '../../src/lib/duplicates.js'
import { mergeRows, defaultSelection, buildChoices, combinedPreview, overwritePreview, overwriteSummary, olderNewer, notReady, sameCompany } from '../../src/lib/mergeView.js'
import { mergeRecords } from '../../src/lib/merge.js'
import { toCsv } from '../../src/lib/csv.js'
import { toVCards } from '../../src/lib/vcard.js'

const DIR = join(import.meta.dirname, '../fixtures/data/v1')
const FIX = new Map()
for (const d of ['cards', 'companies', 'images']) for (const f of readdirSync(join(DIR, d))) FIX.set(`${d}/${f}`, readFileSync(join(DIR, d, f)))
const EXP = JSON.parse(readFileSync(join(DIR, 'expected.json'), 'utf8'))
const json = p => JSON.parse(FIX.get(p).toString('utf8'))
const V1_CARDS = [...FIX.keys()].filter(p => p.startsWith('cards/')).map(json)
const V1_COMPANIES = [...FIX.keys()].filter(p => p.startsWith('companies/')).map(json)
const { c1, c2, c3, c4, c5, c6, co1, coVN } = EXP.ids
const NEW_FIELDS = ['validation', 'notDuplicateOf', 'linkedCards', 'previousImages', 'career']

let n = 0
async function setup({ extract, validateAi = null } = {}) {
  const db = openDb(`compat-v1-${++n}-${Math.random()}`)
  const gh = fakeGh()
  let k = 0
  for (const [p, buf] of FIX) gh.files.set(p, { sha: `v1sha${++k}`, content: buf.toString('base64') })
  const sync = createSync({ db, gh })
  const gemini = { extract: vi.fn(extract || (async () => { throw Object.assign(new Error('x'), { kind: 'quota' }) })) }
  let t = 0
  const repo = createRepo({ db, sync, gemini, validateAi, autoOcr: false, now: () => `2026-12-01T00:00:${String(++t).padStart(2, '0')}.000Z` })
  const shas = new Map([...gh.files].map(([p, f]) => [p, f.sha]))
  return { db, gh, sync, repo, gemini, shas }
}
const remote = (gh, p) => JSON.parse(b64ToUtf8(gh.files.get(p).content))
const byId = list => new Map(list.map(x => [x.id, x]))
// every v1 key still there with the same value, except `changed`; extra keys only from `added`
function expectPreserved(orig, now, { changed = [], added = [] } = {}) {
  for (const [k, v] of Object.entries(orig)) if (!changed.includes(k)) expect(now[k], `${orig.id}.${k}`).toEqual(v)
  for (const k of Object.keys(now)) if (!(k in orig)) expect(added, `${orig.id}: unexpected key ${k}`).toContain(k)
}
const ser = node => ({ name: node.name, key: node.key, unknown: node.unknown, sources: node.sources, people: node.people.map(p => p.id),
  head: node.head?.id ?? null, total: node.total, children: node.children.map(ser) })

describe('v1 data fixtures', () => {
  it('cover the required v1 shapes', () => {
    const c = byId(V1_CARDS)
    expect(V1_CARDS.length).toBeGreaterThanOrEqual(6)
    expect(c.get(c6)).toMatchObject({ status: 'pending', ocrBy: null, ocrError: 'quota' })
    expect(c.get(c1)).toMatchObject({ status: 'done', ocrBy: 'gemini', ocrSnapshot: expect.any(Object) })
    expect(c.get(c2)).toMatchObject({ hasBack: true })
    expect(FIX.has(`images/${c2}-back.jpg`)).toBe(true)
    expect(c.get(c3).reportsTo).toBe(c1)
    expect(c.get(c4)).toMatchObject({ tags: ['展示会', 'UK'], memo: expect.stringContaining('\n') })
    expect(c.get(c5)).toMatchObject({ companyId: null, deptPath: [], phones: [], emails: [], address: '' })
    for (const card of V1_CARDS) for (const f of NEW_FIELDS) expect(card).not.toHaveProperty(f)
    const co = byId(V1_COMPANIES)
    expect(co.get(co1).aliases.length).toBeGreaterThan(0)
    expect(Object.keys(co.get(co1).deptAliases).every(k => !k.includes('/'))).toBe(true)   // legacy bare keys
    expect(co.get(co1).placeholders.length).toBe(2)
    expect(Object.keys(co.get(coVN).deptAliases).every(k => k.startsWith('/'))).toBe(true)
    for (const p of FIX.keys()) if (p.startsWith('images/')) expect([...FIX.get(p).subarray(0, 2)]).toEqual([0xff, 0xd8])   // real JPEGs
  })
})

describe('v1 data through the current code', () => {
  let env
  beforeEach(async () => { env = await setup() })

  it('pull stores every v1 record unchanged; images download byte-identical', async () => {
    const { db, sync } = env
    expect(await sync.pull()).toEqual({ updated: V1_CARDS.length + V1_COMPANIES.length, deleted: 0 })
    const cards = byId(await db.cards.toArray()), companies = byId(await db.companies.toArray())
    for (const c of V1_CARDS) expect(cards.get(c.id)).toEqual(c)
    for (const c of V1_COMPANIES) expect(companies.get(c.id)).toEqual(c)
    for (const [p, buf] of FIX) if (p.startsWith('images/')) expect(await blobToB64(await sync.getImage(p))).toBe(buf.toString('base64'))
    expect(await db.outbox.count()).toBe(0)
    // a second pull changes nothing (no rewrite of v1 records)
    expect(await sync.pull()).toEqual({ updated: 0, deleted: 0 })
    await sync.push()
    for (const [p, sha] of env.shas) expect(env.gh.files.get(p).sha, p).toBe(sha)
  })

  it('listing / org chart / CSV / vCard give the same results as v1', async () => {
    const { db, sync } = env
    await sync.pull()
    const cards = await db.cards.toArray(), companies = await db.companies.toArray()
    const names = new Map(companies.map(c => [c.id, c.name]))
    const nameOf = c => names.get(c.companyId) || c.companyRaw || ''
    const queries = { all: {}, pending: { chip: 'pending' }, tagUK: { chip: 'tag:UK' }, qSample: { q: 'サンプル' }, qLan: { q: 'lan' } }
    for (const [k, o] of Object.entries(queries)) expect(sortCards(filterCards(cards, { ...o, companyName: nameOf }), 'newest', nameOf).map(c => c.id), k).toEqual(EXP.filters[k])
    for (const chip of ['check', 'dup']) expect(() => filterCards(cards, { chip, needsCheck: c => cardLevel(c) === 'error', isDuplicate: () => false })).not.toThrow()
    expect(cardTags(cards)).toEqual(expect.arrayContaining(['展示会', 'UK', '未読']))
    expect(() => groupByMonth(cards)).not.toThrow()
    for (const co of companies) {
      const people = companyPeople(co, cards)
      const org = buildOrg(people, co.deptAliases)
      expect(ser(org.root), co.id).toEqual(EXP.org[co.id].tree)
      for (const p of people) expect(org.chain(p.id).map(x => x.id)).toEqual(EXP.org[co.id].chains[p.id])
      expect(() => { chartLevels(org); deptNodes(org); companyStats(co, cards) }).not.toThrow()
    }
    expect(filterCompanies(companies, 'サンプル').map(c => c.id)).toEqual([co1])
    const byCreated = [...cards].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    expect(toCsv(byCreated, nameOf)).toBe(EXP.csv)
    expect(toVCards(byCreated, nameOf)).toBe(EXP.vcard)
  })

  it('a v1 company with bare (path-less) deptAliases still renders the v1 tree (alias applied at every level)', async () => {
    await env.sync.pull()
    const co = await env.db.companies.get(co1)
    const org = buildOrg(companyPeople(co, await env.db.cards.toArray()), co.deptAliases)
    const names = []
    ;(function walk(nd) { if (nd.name) names.push(nd.name); nd.children.forEach(walk) })(org.root)
    expect(names).toContain('営業第二部')
    expect(names).not.toContain('第二営業部')
    expect(ser(org.root)).toEqual(EXP.org[co1].tree)
  })

  it('validation / duplicates / detail & merge helpers accept v1 cards (new fields absent = defaults)', async () => {
    await env.sync.pull()
    const cards = await env.db.cards.toArray()
    const card = byId(cards)
    for (const c of cards) {
      const local = validateLocal(c)
      expect(Array.isArray(local)).toBe(true)
      const entries = collectEntries(c, local)
      expect(() => { summarize(entries); problemGroups(entries); hintsByField(local) }).not.toThrow()
      expect(aiResultsOf(c)).toEqual([])            // no validation.ai on v1 cards
      expect(cardLevel(c)).toBe(null)                // no stored validation -> no list badge
      for (const e of entries) expect(() => buildApply(c, e)).not.toThrow()
      expect(() => aiProjection(c)).not.toThrow()
      const v = withValidation(c, c, '2026-12-01T00:00:00.000Z')
      expectPreserved(c, v, { added: ['validation'] })
      expect(v.validation.local.results).toEqual(local)
      expect(findDuplicates(c, cards).every(m => m.level !== 'certain')).toBe(true)
    }
    expect(duplicateIndex(cards, { levels: ['certain', 'likely'] }).size).toBe(0)
    expect(hasStrongDuplicate(findDuplicates(card.get(c1), cards))).toBe(false)
    // merge / overwrite screens on two v1 cards (no career / previousImages / linkedCards yet)
    const a = card.get(c1), b = card.get(c3)
    expect(notReady(a)).toBe(false); expect(notReady(card.get(c6))).toBe(true)
    expect(sameCompany(a, b)).toBe(true)
    const { older, newer } = olderNewer(a, b)
    const prev = overwritePreview(older, newer, '2026-12-01')
    expect(prev.career.length).toBe(1)
    expect(prev.previousImages.length).toBeGreaterThan(0)
    expect(() => overwriteSummary(older, newer, { today: '2026-12-01' })).not.toThrow()
    const rows = mergeRows(a, b)
    expect(() => buildChoices(rows, defaultSelection(rows))).not.toThrow()
    expect(combinedPreview(a, b)).toMatchObject({ tags: expect.any(Array) })
    // sync merge of two v1 versions adds nothing new
    const { merged, conflicts } = mergeRecords(a, { ...a, memo: 'x' }, { ...a, title: '次長' })
    expect(conflicts).toEqual([])
    expectPreserved(a, merged, { changed: ['memo', 'title'] })
    expect(reconcileValidation(a, a, a)).toBeUndefined()
  })

  it('updateCard(memo) on every v1 card pushes JSON with every v1 key/value preserved', async () => {
    const { db, gh, sync, repo, shas } = env
    await sync.pull()
    for (const c of V1_CARDS) await repo.updateCard(c.id, { memo: `${c.memo}+v11` })
    await repo.idle(); await sync.push()
    expect(await db.outbox.count()).toBe(0)
    for (const c of V1_CARDS) {
      const pushed = remote(gh, `cards/${c.id}.json`)
      expectPreserved(c, pushed, { changed: ['updatedAt', 'memo'], added: ['validation'] })
      expect(pushed.memo).toBe(`${c.memo}+v11`)
      expect(pushed.validation.local).toMatchObject({ at: expect.any(String), results: expect.any(Array) })
      expect(pushed.validation).not.toHaveProperty('ai')     // no AI validator wired: nothing invented
    }
    // companies and images untouched
    for (const [p, sha] of shas) if (!p.startsWith('cards/')) expect(gh.files.get(p).sha, p).toBe(sha)
    expect([...gh.files.keys()].sort()).toEqual([...FIX.keys()].sort())
  })

  it('company edits keep every v1 company key (aliases, deptAliases, placeholders)', async () => {
    const { gh, sync, repo } = env
    await sync.pull()
    const co = V1_COMPANIES.find(x => x.id === co1)
    await repo.updatePlaceholder(co1, co.placeholders[1].id, { memo: 'met 12/01' })
    await repo.idle(); await sync.push()
    const pushed = remote(gh, `companies/${co1}.json`)
    expectPreserved(co, pushed, { changed: ['updatedAt', 'placeholders'] })
    expect(pushed.placeholders[0]).toEqual(co.placeholders[0])
    expectPreserved(co.placeholders[1], pushed.placeholders[1], { changed: ['memo'] })
  })

  it('v1.1 duplicate actions on v1 cards only add their own fields', async () => {
    const { gh, sync, repo } = env
    await sync.pull()
    await repo.markNotDuplicate(c1, c3)
    await repo.linkCards(c2, c4)
    await repo.idle(); await sync.push()
    const orig = byId(V1_CARDS)
    for (const [id, key, other] of [[c1, 'notDuplicateOf', c3], [c3, 'notDuplicateOf', c1], [c2, 'linkedCards', c4], [c4, 'linkedCards', c2]]) {
      const pushed = remote(gh, `cards/${id}.json`)
      expectPreserved(orig.get(id), pushed, { changed: ['updatedAt'], added: ['validation', key] })
      expect(pushed[key]).toEqual([other])
    }
  })

  it('the v1 pending card is read by the current OCR and keeps its v1 metadata', async () => {
    const ocr = { name: '山本 花子', companyRaw: 'Example Trading Ltd.', deptPath: [], title: '', rank: 7, phones: [], emails: [] }
    env = await setup({ extract: async () => ocr })
    const { gh, sync, repo } = env
    await sync.pull()
    await repo.processPending(); await repo.idle(); await sync.push()
    const orig = byId(V1_CARDS).get(c6)
    const pushed = remote(gh, `cards/${c6}.json`)
    // the OCR'd company is the existing v1 company of the EN card (matched by name)
    const exampleTrading = V1_COMPANIES.find(co => co.name === 'Example Trading Ltd.').id
    expect(pushed.status).toBe('done')
    expect(pushed.ocrBy).toBe('gemini')
    expect(pushed.ocrError).toBe(null)
    expect(pushed.name).toBe('山本 花子')
    expect(pushed.companyRaw).toBe('Example Trading Ltd.')
    expect(pushed.companyId).toBe(exampleTrading)
    expect(pushed.rank).toBe(7)
    expect(pushed.ocrSnapshot).toMatchObject({ name: '山本 花子', companyRaw: 'Example Trading Ltd.' })
    expect(pushed.updatedAt > orig.updatedAt).toBe(true)
    expectPreserved(orig, pushed, { changed: ['updatedAt', 'status', 'ocrBy', 'ocrError', 'name', 'companyRaw', 'companyId', 'rank'], added: ['validation', 'ocrSnapshot'] })
    // still exactly the v1 company set: no duplicate company created
    expect([...gh.files.keys()].filter(p => p.startsWith('companies/')).sort()).toEqual(V1_COMPANIES.map(c => `companies/${c.id}.json`).sort())
  })

  it('a v1 device editing the same card concurrently: both edits kept, no v1 key lost', async () => {
    const { db, gh, sync, repo } = env
    await sync.pull()
    const orig = byId(V1_CARDS).get(c1)
    // v1 device writes the card (its JSON shape: no validation)
    gh.files.set(`cards/${c1}.json`, { sha: 'v1edit', content: utf8ToB64(JSON.stringify({ ...orig, title: '本部長', rank: 3, updatedAt: '2026-12-01T05:00:00.000Z' }, null, 2)) })
    await repo.updateCard(c1, { memo: 'from v1.1' })
    await repo.idle(); await sync.push()
    expect(await db.conflicts.count()).toBe(0)
    const pushed = remote(gh, `cards/${c1}.json`)
    expect(pushed).toMatchObject({ title: '本部長', rank: 3, memo: 'from v1.1' })
    expectPreserved(orig, pushed, { changed: ['updatedAt', 'memo', 'title', 'rank'], added: ['validation'] })
  })
  // ---- regressions: v1.1 actions on v1 records never lose a v1 key or image ----
  const b64Of = p => FIX.get(p).toString('base64')
  const remoteWithContent = (gh, p) => [...gh.files].filter(([, f]) => f.content === b64Of(p)).map(([k]) => k)

  it('overwriteCard on two v1 cards: old card keeps every v1 key, old position + images kept, new card removed', async () => {
    const { gh, sync, repo } = env
    await sync.pull()
    const o = byId(V1_CARDS).get(c1), nw = byId(V1_CARDS).get(c3)
    await repo.overwriteCard(c1, c3)
    await repo.idle(); await sync.push(); await sync.push()
    const pushed = remote(gh, `cards/${c1}.json`)
    for (const k of Object.keys(o)) expect(pushed, k).toHaveProperty(k)
    expect(pushed).toMatchObject({ id: c1, createdAt: o.createdAt, companyId: o.companyId, metAt: o.metAt, metPlace: o.metPlace, title: nw.title, deptPath: nw.deptPath })
    expect(pushed.memo).toContain(o.memo)
    expect(pushed.career).toEqual([expect.objectContaining({ title: o.title, deptPath: o.deptPath, companyId: o.companyId })])
    // replaced printed values kept in the career entry
    expect(pushed.career[0].replaced).toMatchObject({ name: o.name, companyRaw: o.companyRaw })
    // phones / emails united: nothing of the old card dropped
    for (const ph of o.phones) expect(pushed.phones).toContainEqual(ph)
    for (const e of o.emails) expect(pushed.emails).toContain(e)
    // address / website: the new card printed none -> the old values stay
    expect(pushed.address).toBe(o.address)
    expect(pushed.website).toBe(o.website)
    // images: the old front survives as a previous image, the new front is now the card's front
    expect(pushed.previousImages.length).toBe(1)
    expect(remoteWithContent(gh, `images/${c1}-front.jpg`)).toEqual(expect.arrayContaining(pushed.previousImages))
    expect(gh.files.get(`images/${c1}-front.jpg`).content).toBe(b64Of(`images/${c3}-front.jpg`))
    expect(gh.files.has(`cards/${c3}.json`)).toBe(false)
    expect(gh.files.has(`images/${c3}-front.jpg`)).toBe(false)
    // every other v1 card / company / image untouched
    const touched = [`cards/${c1}.json`, `cards/${c3}.json`, `images/${c1}-front.jpg`, `images/${c3}-front.jpg`]
    for (const [p, sha] of env.shas) if (!touched.includes(p)) expect(gh.files.get(p)?.sha, p).toBe(sha)
  })

  it('mergeCards on two v1 cards: kept card keeps every v1 key/value, dropped images kept as previous images', async () => {
    const { gh, sync, repo } = env
    await sync.pull()
    const k = byId(V1_CARDS).get(c2), d = byId(V1_CARDS).get(c4)
    await repo.mergeCards(c2, c4, {})
    await repo.idle(); await sync.push(); await sync.push()
    const pushed = remote(gh, `cards/${c2}.json`)
    // keep's non-empty values win by default; memo / tags are combined
    expectPreserved(k, pushed, { changed: ['updatedAt', 'memo', 'tags'], added: ['validation', 'previousImages', 'career', 'notDuplicateOf', 'linkedCards'] })
    expect(pushed.memo).toBe(d.memo)                 // keep's memo was empty
    expect(pushed.tags).toEqual(d.tags)
    expect(pushed.previousImages).toEqual([`images/${c2}-prev-1.jpg`])
    expect(gh.files.get(`images/${c2}-prev-1.jpg`).content).toBe(b64Of(`images/${c4}-front.jpg`))
    expect(gh.files.get(`images/${c2}-back.jpg`).sha).toBe(env.shas.get(`images/${c2}-back.jpg`))
    expect(gh.files.get(`images/${c2}-front.jpg`).sha).toBe(env.shas.get(`images/${c2}-front.jpg`))
    expect(gh.files.has(`cards/${c4}.json`)).toBe(false)
  })

  it('re-reading a v1 done card keeps manual edits and every v1 key', async () => {
    const ocr = { name: '佐藤 健一', nameKana: 'さとう けんいち', nameLatin: 'Kenichi Sato', companyRaw: '株式会社サンプル物産', deptPath: ['営業本部', '第二営業部'],
      title: '本部長', rank: 3, phones: [{ type: 'office', value: '03-5555-0101' }], emails: ['k.sato@sample-bussan.example.jp'], address: '', website: '' }
    env = await setup({ extract: async () => ocr })
    const { gh, sync, repo } = env
    await sync.pull()
    const o = byId(V1_CARDS).get(c1)
    await repo.reread(c1)
    await repo.idle(); await sync.push()
    const pushed = remote(gh, `cards/${c1}.json`)
    expect(pushed).toMatchObject({ status: 'done', title: '本部長', rank: 3, memo: 'Key contact', metAt: o.metAt, metPlace: o.metPlace, thumb: o.thumb })
    expect(pushed).not.toHaveProperty('rereadFrom')
    // values the new read did not print stay as they were; OCR values never edited by hand follow the new read (v1 rule)
    expect(pushed.address).toBe(o.address)
    expect(pushed.website).toBe(o.website)
    expect(pushed.phones).toEqual(ocr.phones)
    expectPreserved(o, pushed, { changed: ['updatedAt', 'title', 'rank', 'phones', 'ocrSnapshot'], added: ['validation'] })
  })

  it('AI validation of a v1 card only adds validation.ai', async () => {
    const validateAi = vi.fn(async () => ({ model: 'm', results: [{ code: 'A1', field: 'company', level: 'ok', message: 'ok', suggestion: null, sources: [], value: null }], sources: [] }))
    env = await setup({ validateAi })
    const { gh, sync, repo } = env
    await sync.pull()
    await repo.validateAi(c1)
    await repo.idle(); await sync.push()
    expect(validateAi).toHaveBeenCalledTimes(1)
    const pushed = remote(gh, `cards/${c1}.json`)
    expectPreserved(byId(V1_CARDS).get(c1), pushed, { changed: ['updatedAt'], added: ['validation'] })
    expect(pushed.validation.ai).toMatchObject({ status: 'done', model: 'm', stale: false, results: [expect.objectContaining({ code: 'A1' })] })
  })

  for (const keep of ['local', 'remote']) {
    it(`conflict with a v1 device, keep ${keep}: no v1 key lost`, async () => {
      const { db, gh, sync, repo } = env
      await sync.pull()
      const orig = byId(V1_CARDS).get(c1)
      const v1Remote = { ...orig, title: '本部長', rank: 3, memo: 'v1 memo', updatedAt: '2026-12-01T05:00:00.000Z' }
      gh.files.set(`cards/${c1}.json`, { sha: 'v1edit', content: utf8ToB64(JSON.stringify(v1Remote, null, 2)) })
      await repo.updateCard(c1, { title: '課長', memo: 'v1.1 memo' })
      await repo.idle(); await sync.push()
      expect((await db.conflicts.get(`cards/${c1}.json`)).fields.sort()).toEqual(['memo', 'rank', 'title'])
      await sync.resolve(`cards/${c1}.json`, keep)
      await sync.push()
      expect(await db.conflicts.count()).toBe(0)
      expect(await db.outbox.count()).toBe(0)
      const pushed = remote(gh, `cards/${c1}.json`)
      const want = keep === 'local' ? { title: '課長', memo: 'v1.1 memo' } : { title: '本部長', memo: 'v1 memo' }
      expect(pushed).toMatchObject(want)
      expectPreserved(orig, pushed, { changed: ['updatedAt', 'title', 'rank', 'memo'], added: ['validation'] })
      expect(await db.cards.get(c1)).toMatchObject(want)
    })
  }
})

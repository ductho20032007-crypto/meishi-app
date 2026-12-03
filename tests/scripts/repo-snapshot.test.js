// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { parseArgs, makeSnapshot, countByFolder, compareSnapshots, formatCompare, assertOutsideRepo, parseSnapshot, assertSameRepo } from '../../scripts/repo-snapshot.mjs'

const ROOT = join(import.meta.dirname, '../..')
const before = makeSnapshot('o/meishi-data', [
  { path: 'cards/a.json', sha: 'aaa1' }, { path: 'images/a-front.jpg', sha: 'bbb1' },
  { path: 'companies/c-1.json', sha: 'ccc1' }, { path: 'cards/b.json', sha: 'ddd1' }, { path: 'README.md', sha: 'eee1' }
], '2026-12-01T00:00:00.000Z')

describe('repo-snapshot', () => {
  it('snapshot = sorted path -> sha, counts per top-level folder', () => {
    expect(Object.keys(before.paths)).toEqual(['README.md', 'cards/a.json', 'cards/b.json', 'companies/c-1.json', 'images/a-front.jpg'])
    expect(before).toMatchObject({ repo: 'o/meishi-data', count: 5, takenAt: '2026-12-01T00:00:00.000Z' })
    expect(countByFolder(before)).toEqual({ '.': 1, cards: 2, companies: 1, images: 1 })
  })
  it('identical trees, or only added files -> ok', () => {
    expect(compareSnapshots(before, before)).toEqual({ missing: [], changed: [], added: [], ok: true })
    const after = makeSnapshot('o/meishi-data', [...Object.entries(before.paths).map(([path, sha]) => ({ path, sha })), { path: 'cards/new.json', sha: 'fff1' }])
    expect(compareSnapshots(before, after)).toEqual({ missing: [], changed: [], added: ['cards/new.json'], ok: true })
  })
  it('a missing or changed pre-existing file fails', () => {
    const after = makeSnapshot('o/meishi-data', [
      { path: 'cards/a.json', sha: 'aaa2' }, { path: 'companies/c-1.json', sha: 'ccc1' }, { path: 'cards/b.json', sha: 'ddd1' },
      { path: 'README.md', sha: 'eee1' }, { path: 'images/x-front.jpg', sha: 'ggg1' }
    ])
    const r = compareSnapshots(before, after)
    expect(r).toEqual({ missing: ['images/a-front.jpg'], changed: [{ path: 'cards/a.json', before: 'aaa1', after: 'aaa2' }], added: ['images/x-front.jpg'], ok: false })
    const txt = formatCompare(r)
    expect(txt).toMatch(/MISSING {2}images\/a-front\.jpg/)
    expect(txt).toMatch(/CHANGED {2}cards\/a\.json/)
    expect(txt).toMatch(/^FAIL/m)
  })
  it('empty live repo = everything missing', () => {
    const r = compareSnapshots(before, makeSnapshot('o/meishi-data', []))
    expect(r.missing.length).toBe(5)
    expect(r.ok).toBe(false)
  })
  it('arguments', () => {
    expect(parseArgs([])).toEqual({ out: null, compare: null })
    expect(parseArgs(['--out', 'a.json', '--compare', 'b.json'])).toEqual({ out: 'a.json', compare: 'b.json' })
    expect(() => parseArgs(['--out'])).toThrow(/needs a file/)
    expect(() => parseArgs(['--compare', '--out', 'x'])).toThrow(/needs a file/)
    expect(() => parseArgs(['--token', 'x'])).toThrow(/unknown argument/)
  })
  it('never writes a snapshot inside the app repo', () => {
    expect(() => assertOutsideRepo(join(ROOT, 'snap.json'), ROOT)).toThrow(/inside the app repo/)
    expect(() => assertOutsideRepo(join(ROOT, 'tests', 'x.json'), ROOT)).toThrow()
    expect(() => assertOutsideRepo(join(tmpdir(), 'snap.json'), ROOT)).not.toThrow()
  })
  it('a malformed snapshot file is rejected', () => {
    const ok = JSON.stringify(before)
    expect(parseSnapshot(ok)).toEqual(before)
    expect(() => parseSnapshot('{')).toThrow(/not JSON/)
    expect(() => parseSnapshot('[]')).toThrow(/not a snapshot/)
    expect(() => parseSnapshot(JSON.stringify({ repo: 'o/r', count: 0 }))).toThrow(/paths/)
    expect(() => parseSnapshot(JSON.stringify({ repo: 'o/r', count: 0, paths: [] }))).toThrow(/paths/)
    expect(() => parseSnapshot(JSON.stringify({ ...before, count: 4 }))).toThrow(/count 4 does not match 5/)
    expect(() => parseSnapshot(JSON.stringify({ ...before, paths: { ...before.paths, 'cards/a.json': 1 } }))).toThrow(/bad sha/)
    expect(() => parseSnapshot(JSON.stringify({ ...before, repo: '' }))).toThrow(/repo/)
  })
  it('snapshot of another repo is an error (case / URL form ignored)', () => {
    expect(() => assertSameRepo('Owner/Meishi-Data', 'owner/meishi-data')).not.toThrow()
    expect(() => assertSameRepo('owner/meishi-data', 'owner/other')).toThrow(/live repo is owner\/other/)
  })
  it('CLI: --compare with a malformed file exits 2 before any network / env access', () => {
    const dir = mkdtempSync(join(tmpdir(), 'meishi-snap-'))
    try {
      const f = join(dir, 'bad.json')
      writeFileSync(f, JSON.stringify({ repo: 'o/r', count: 3, paths: {} }))
      const r = spawnSync(process.execPath, [join(ROOT, 'scripts/repo-snapshot.mjs'), '--compare', f], { encoding: 'utf8' })
      expect(r.status).toBe(2)
      expect(r.stderr).toMatch(/count 3 does not match 0/)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

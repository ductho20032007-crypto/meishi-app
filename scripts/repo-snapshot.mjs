// Snapshot of the data repo (paths + blob SHAs only, never file contents) — spec base §10.6.
// Take one before and after every E2E run / deploy and compare: every file that existed before must still be there
// with the same SHA.
//
//   npm run repo-snapshot -- --out <file>                    write a snapshot (outside this repo, e.g. a temp dir)
//   npm run repo-snapshot -- --compare <file> [--out <file>] compare the live repo with an earlier snapshot;
//                                                            exit 1 when a previously existing path is missing or changed,
//                                                            exit 2 on errors (malformed snapshot file, other repo, API)
//
// Reads MEISHI_GITHUB_TOKEN / MEISHI_GITHUB_REPO from .env.local (scripts/env.mjs). The token is never printed.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { resolve, dirname, relative, isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sameRepo } from '../src/lib/repoName.js'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function parseArgs(argv) {
  const out = { out: null, compare: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--out' || a === '--compare') {
      const v = argv[++i]
      if (!v || v.startsWith('--')) throw new Error(`${a} needs a file path`)
      out[a.slice(2)] = v
    } else throw new Error(`unknown argument: ${a}`)
  }
  return out
}

// tree entries [{ path, sha }] -> snapshot object (paths sorted)
export function makeSnapshot(repo, tree, takenAt = new Date().toISOString()) {
  const paths = Object.fromEntries([...tree].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map(e => [e.path, e.sha]))
  return { repo, takenAt, count: tree.length, paths }
}

// { folder: count } by top-level folder ('.' = files at the root)
export function countByFolder(snapshot) {
  const out = {}
  for (const p of Object.keys(snapshot?.paths || {})) { const k = p.includes('/') ? p.split('/')[0] : '.'; out[k] = (out[k] || 0) + 1 }
  return out
}

// a snapshot read from disk: { repo, paths: { path: sha }, count === number of paths } — else throws
export function parseSnapshot(text, file = 'snapshot') {
  let o
  try { o = JSON.parse(text) } catch { throw new Error(`${file}: not JSON`) }
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(`${file}: not a snapshot object`)
  const p = o.paths
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error(`${file}: missing "paths" object`)
  for (const [k, v] of Object.entries(p)) if (typeof v !== 'string' || !v) throw new Error(`${file}: bad sha for ${k}`)
  if (o.count !== Object.keys(p).length) throw new Error(`${file}: count ${o.count} does not match ${Object.keys(p).length} paths`)
  if (typeof o.repo !== 'string' || !o.repo) throw new Error(`${file}: missing "repo"`)
  return o
}
// the snapshot must be of the same data repo (case / URL form ignored)
export function assertSameRepo(snapshotRepo, liveRepo) {
  if (!sameRepo(snapshotRepo, liveRepo)) throw Object.assign(new Error(`snapshot is of ${snapshotRepo}, live repo is ${liveRepo}`), { kind: 'repo_mismatch' })
}

// before/after -> { missing: [path], changed: [{ path, before, after }], added: [path], ok }
// ok = nothing that existed before is missing or changed (added files are only reported)
export function compareSnapshots(before, after) {
  const b = before?.paths || {}, a = after?.paths || {}
  const missing = Object.keys(b).filter(p => !(p in a)).sort()
  const changed = Object.keys(b).filter(p => p in a && a[p] !== b[p]).sort().map(p => ({ path: p, before: b[p], after: a[p] }))
  const added = Object.keys(a).filter(p => !(p in b)).sort()
  return { missing, changed, added, ok: !missing.length && !changed.length }
}

export function formatCompare(r) {
  const lines = [`missing: ${r.missing.length} · changed: ${r.changed.length} · added: ${r.added.length}`]
  for (const p of r.missing) lines.push(`  MISSING  ${p}`)
  for (const c of r.changed) lines.push(`  CHANGED  ${c.path}  ${c.before.slice(0, 10)} -> ${c.after.slice(0, 10)}`)
  for (const p of r.added) lines.push(`  added    ${p}`)
  lines.push(r.ok ? 'OK: every previously existing file is unchanged.' : 'FAIL: previously existing files are missing or changed.')
  return lines.join('\n')
}

// snapshots hold the data repo's file list: never inside this (public) app repo
export function assertOutsideRepo(file, root = ROOT) {
  const rel = relative(root, resolve(file))
  if (!rel.startsWith('..') && !isAbsolute(rel)) throw new Error(`refusing to write a snapshot inside the app repo: ${file}`)
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  // validate the earlier snapshot before any network call
  const before = args.compare ? parseSnapshot(readFileSync(args.compare, 'utf8'), args.compare) : null
  const { loadEnv } = await import('./env.mjs')
  const { createGitHub } = await import('../src/services/github.js')
  const env = loadEnv(undefined, ['MEISHI_GITHUB_TOKEN', 'MEISHI_GITHUB_REPO'])
  const repo = env.MEISHI_GITHUB_REPO
  if (before) assertSameRepo(before.repo, repo)
  const gh = createGitHub({ token: env.MEISHI_GITHUB_TOKEN, repo })
  const snap = makeSnapshot(repo, await gh.getTree())
  console.log(`${repo}: ${snap.count} files`, JSON.stringify(countByFolder(snap)))
  const out = args.out || (!args.compare ? join(tmpdir(), `meishi-snapshot-${snap.takenAt.replace(/[:.]/g, '-')}.json`) : null)
  if (out) {
    assertOutsideRepo(out)
    mkdirSync(dirname(resolve(out)), { recursive: true })
    writeFileSync(out, JSON.stringify(snap, null, 2) + '\n')
    console.log(`snapshot written: ${resolve(out)}`)
  }
  if (args.compare) {
    const r = compareSnapshots(before, snap)
    console.log(formatCompare(r))
    if (!r.ok) process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(e => {
    // GitHubError carries kind / status / API message only (no token); never print the env
    console.error(`repo-snapshot failed: ${e?.kind ? `${e.kind} (${e.status}) ` : ''}${String(e?.message || e).slice(0, 300)}`)
    process.exitCode = 2
  })
}

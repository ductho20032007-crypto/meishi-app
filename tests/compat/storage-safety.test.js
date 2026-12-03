// @vitest-environment node
// Spec base §10.3: app start-up / a service-worker update must never clear IndexedDB or localStorage, and every
// destructive storage call is a reviewed one. The per-file counts below are LOCKED: adding, removing or moving a
// delete / clear call fails this test until the change was reviewed for data preservation and the count updated.
// Limits: this is a text scan (patterns in ./storagePatterns.js). Aliasing — e.g. `const f = 'clear'; t[f]()`,
// a wrapper in another module, or code in node_modules — cannot be caught by a regex; reviews must still check it.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { PATTERNS } from './storagePatterns.js'

const ROOT = join(import.meta.dirname, '../..')
const walk = d => readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p] })
const scan = () => walk(join(ROOT, 'src')).filter(p => /\.(js|vue|mjs|ts)$/.test(p))
  .map(p => ({ file: relative(ROOT, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }))
const FILES = scan()
function countPatterns(text) {
  const o = {}
  for (const [k, re] of Object.entries(PATTERNS)) { const n = (text.match(re) || []).length; if (n) o[k] = n }
  return o
}

// file -> pattern -> count (everything else must be 0). `delete` / `clear` also match Map/Set methods.
const ALLOWED = {
  'src/composables/useImageUrls.js': { delete: 1 },              // Map of object URLs (memory only)
  'src/lib/detectCard.js': { delete: 1 },                        // OpenCV Mat.delete() (memory only)
  // card / company deletes and duplicate actions (user actions, one transaction with their outbox rows),
  // outbox row removal after upload, Map deletes of running jobs, subs.clear() of listeners, and (Task 11) releaseLock:
  // the outbox row of a card whose lock-only change never reached GitHub (record == synced base, plain ready put row)
  'src/services/repo.js': { delete: 11, bulkDelete: 2, clear: 1 },
  'src/services/settings.js': { storageRemove: 1, clearKeys: 1 }, // set(k, null) helper; clearKeys = the 3 key entries only
  // pushed outbox rows, remote deletions on pull (never when the remote tree is empty), conflict resolution
  'src/services/sync.js': { delete: 25, bulkDelete: 1 },
  'src/views/SettingsView.vue': { delete: 1, clearKeys: 1 },     // "Remove keys from this device": db.delete() after confirm()
  'src/views/SetupView.vue': { clear: 1 }                        // other data repo, outbox + conflicts empty, after confirm()
}
const STARTUP = ['src/main.js', 'src/App.vue', 'src/router.js', 'src/stores/status.js', 'src/services/app.js', 'src/services/db.js', 'src/services/storage.js']

describe('storage safety (no silent wipe of local data)', () => {
  it('destructive storage calls only at the reviewed call sites (locked counts)', () => {
    const found = {}
    for (const { file, text } of FILES) { const c = countPatterns(text); if (Object.keys(c).length) found[file] = c }
    expect(found).toEqual(ALLOWED)
  })

  it('app start-up code has none of them', () => {
    for (const f of STARTUP) {
      const hit = FILES.find(x => x.file === f)
      expect(hit, f).toBeDefined()
      expect(countPatterns(hit.text), f).toEqual({})
    }
  })

  it('the scan catches a mass delete appended to start-up code (mutation check)', () => {
    const app = FILES.find(x => x.file === 'src/services/app.js').text
    for (const bad of ['\ndb.cards.clear()\n', '\nawait db.outbox.toCollection().delete()\n', '\ndb.images.bulkDelete(keys)\n',
      "\ndb.cards['clear']()\n", '\ndb.delete()\n', '\nlocalStorage.clear()\n', '\nindexedDB.deleteDatabase("meishi")\n',
      '\nawait db.cards.where("status").equals("done").delete()\n']) {
      expect(Object.keys(countPatterns(app + bad)).length, bad).toBeGreaterThan(0)
    }
  })

  it('db.delete() in Settings happens only inside removeKeys after a confirm()', () => {
    const { text } = FILES.find(x => x.file === 'src/views/SettingsView.vue')
    const fn = text.slice(text.indexOf('async function removeKeys'), text.indexOf('onMounted('))
    expect(fn.indexOf('window.confirm(')).toBeGreaterThan(-1)
    expect(fn.indexOf('window.confirm(')).toBeLessThan(fn.indexOf('db.delete()'))
  })

  it('SetupView clears tables only inside clearLocal (outbox + conflicts re-checked in the same transaction)', () => {
    const { text } = FILES.find(x => x.file === 'src/views/SetupView.vue')
    const fn = text.slice(text.indexOf('function clearLocal'), text.indexOf('async function syncOld'))
    expect(fn).toMatch(/db\.outbox\.count\(\)/)
    expect(fn).toMatch(/db\.conflicts\.count\(\)/)
    expect(fn.indexOf('count()')).toBeLessThan(fn.indexOf('tb.clear()'))
    expect(text.indexOf('tb.clear()')).toBeGreaterThan(text.indexOf('function clearLocal'))
  })

  it('service worker: auto-update with precache only (no custom code touching IndexedDB)', () => {
    const cfg = readFileSync(join(ROOT, 'vite.config.js'), 'utf8')
    expect(cfg).toMatch(/registerType:\s*'autoUpdate'/)
    expect(cfg).not.toMatch(/injectManifest|srcDir|swSrc/)
  })
})

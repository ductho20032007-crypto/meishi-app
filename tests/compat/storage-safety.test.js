// @vitest-environment node
// Spec base §10.3: app start-up / a service-worker update must never clear IndexedDB or localStorage.
// The only destructive call sites allowed are listed below; any new one fails this test and must be reviewed
// (data preservation) before it is added here.
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const ROOT = join(import.meta.dirname, '../..')
const SRC = join(ROOT, 'src')
const walk = d => readdirSync(d).flatMap(f => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p] })
const FILES = walk(SRC).filter(p => /\.(js|vue|mjs|ts)$/.test(p)).map(p => ({ file: relative(ROOT, p).replace(/\\/g, '/'), text: readFileSync(p, 'utf8') }))

const PATTERNS = {
  dbDelete: /\bdb\.delete\s*\(/g,                         // Dexie: drops the whole database
  deleteDatabase: /\bindexedDB\.deleteDatabase\b/g,
  dexieDelete: /\bDexie\.delete\s*\(/g,
  tableClear: /\.clear\s*\(\s*\)/g,                        // Dexie table.clear() (also Map/Set.clear: listed explicitly)
  lsClear: /\b(?:localStorage|sessionStorage)\.clear\b/g,
  lsRemove: /\blocalStorage\.removeItem\b/g,
  clearKeys: /\bclearKeys\s*\(/g,
  cachesDelete: /\bcaches\.delete\b/g,
  swUnregister: /\.unregister\s*\(/g,
  deleteStore: /\.deleteObjectStore\b|stores\(\s*\{[^}]*:\s*null/g   // dropping a Dexie table in a version upgrade
}
// file -> pattern -> count; anything not listed must be 0
const ALLOWED = {
  'src/views/SettingsView.vue': { dbDelete: 1, clearKeys: 1 },         // "Remove keys from this device" (confirmed by the user)
  'src/services/settings.js': { lsRemove: 1, clearKeys: 1 },          // set(k, null) helper; clearKeys definition (keys only)
  'src/views/SetupView.vue': { tableClear: 1 },                       // setup link for a DIFFERENT data repo: local data belongs to the old repo
  'src/services/repo.js': { tableClear: 1 }                           // subs.clear(): in-memory Set of listeners
}

describe('storage safety (no silent wipe of local data)', () => {
  it('destructive storage calls only at the reviewed call sites', () => {
    const found = {}
    for (const { file, text } of FILES) {
      for (const [name, re] of Object.entries(PATTERNS)) {
        const n = (text.match(re) || []).length
        if (n) (found[file] ||= {})[name] = n
      }
    }
    expect(found).toEqual(ALLOWED)
  })

  it('app start-up code (main, App, router, status store, app wiring, db) has none of them', () => {
    const startup = ['src/main.js', 'src/App.vue', 'src/router.js', 'src/stores/status.js', 'src/services/app.js', 'src/services/db.js']
    for (const f of startup) {
      const { text } = FILES.find(x => x.file === f)
      for (const [name, re] of Object.entries(PATTERNS)) expect(text.match(re), `${f}: ${name}`).toBeNull()
    }
  })

  it('db.delete() in Settings happens only inside removeKeys after a confirm()', () => {
    const { text } = FILES.find(x => x.file === 'src/views/SettingsView.vue')
    const fn = text.slice(text.indexOf('async function removeKeys'), text.indexOf('onMounted('))
    expect(fn).toMatch(/window\.confirm\(/)
    expect(fn.indexOf('window.confirm(')).toBeLessThan(fn.indexOf('db.delete()'))
    expect(text.indexOf('db.delete()')).toBeGreaterThan(text.indexOf('async function removeKeys'))
  })

  it('SetupView clears tables only when the data repo changes', () => {
    const { text } = FILES.find(x => x.file === 'src/views/SetupView.vue')
    const i = text.indexOf('tb.clear()')
    expect(text.slice(Math.max(0, i - 400), i)).toMatch(/if \(prev && prev !== next\.repo\)/)
  })

  it('service worker: auto-update with precache only (no custom code touching IndexedDB)', () => {
    const cfg = readFileSync(join(ROOT, 'vite.config.js'), 'utf8')
    expect(cfg).toMatch(/registerType:\s*'autoUpdate'/)
    expect(cfg).not.toMatch(/injectManifest|srcDir|swSrc/)
  })
})

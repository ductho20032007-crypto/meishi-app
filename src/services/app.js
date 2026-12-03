// Wires real instances from the stored config, lazily. Call resetApp() after setup / clearing keys.
import { db } from './db.js'
import { getConfig, hasKeys } from './settings.js'
import { createGitHub } from './github.js'
import { createGemini } from './gemini.js'
import { createSync } from './sync.js'
import { createRepo } from './repo.js'
import { validateCardAi } from './validateAi.js'
import { deviceId } from './device.js'
import { i18n } from '../i18n/index.js'

let app = null
export function getApp() {
  if (!app) {
    if (!hasKeys()) throw Object.assign(new Error('no_keys'), { kind: 'no_keys' })
    const cfg = getConfig()
    const gh = createGitHub({ token: cfg.gh, repo: cfg.repo })
    const gemini = createGemini({ key: cfg.gk, model: cfg.model })
    const sync = createSync({ db, gh })
    // AI validation messages are written in the UI language current when the check runs
    const validateAi = (card, { signal } = {}) => validateCardAi(gemini, card, { locale: i18n.global.locale.value, signal })
    app = { db, gh, gemini, sync, repo: createRepo({ db, sync, gemini, validateAi, device: deviceId() }) }
  }
  return app
}
export function resetApp() {
  try { app?.repo.dispose() } catch { /* ignore */ }
  app = null
}

// Every message must compile with vue-i18n's message compiler (an unescaped "@" or "{" breaks rendering at runtime:
// the Settings screen crashed on settings.aiPrivacy). Literal characters are written as {'@'}.
import { it, expect } from 'vitest'
import { baseCompile } from '@intlify/message-compiler'
import ja from '../src/i18n/ja.json'
import vi from '../src/i18n/vi.json'
import en from '../src/i18n/en.json'

const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? flat(v, `${p}${k}.`) : [[`${p}${k}`, v]]))

it('all messages compile without errors', () => {
  const bad = []
  for (const [loc, m] of Object.entries({ ja, vi, en })) {
    for (const [k, v] of flat(m)) {
      baseCompile(v, { onError: e => bad.push(`${loc}:${k}: ${e.message}`), location: false })
    }
  }
  expect(bad).toEqual([])
})

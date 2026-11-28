// One real AI validation (A1-A7, Gemini + Google Search) of the JA fixture card's OCR values (fictional company).
// Usage: node scripts/validate-smoke.mjs [model] [locale]   — prints the company data sent and the sanitized result.
import { loadEnv } from './env.mjs'
import { createGemini } from '../src/services/gemini.js'
import { validateCardAi, buildAiRequest } from '../src/services/validateAi.js'

const env = loadEnv(undefined, ['MEISHI_GEMINI_KEY'])
const g = createGemini({ key: env.MEISHI_GEMINI_KEY, model: process.argv[2] || undefined })
const locale = process.argv[3] || 'ja'
// tests/fixtures/cards/ja-yamada.png as read by OCR (person fields included on purpose: they must NOT be sent)
const card = {
  id: 'smoke', status: 'done', name: '山田 太郎', nameKana: 'やまだ たろう', nameLatin: 'Taro Yamada',
  companyRaw: 'ABC商事株式会社', deptPath: ['営業本部', '第一営業部'], title: '課長', rank: 5,
  phones: [{ type: 'office', value: '03-1234-5678' }, { type: 'mobile', value: '090-1234-5678' }],
  emails: ['t.yamada@abc-shoji.example.jp'], address: '〒100-0005 東京都千代田区丸の内1-1-1', website: ''
}
const sent = buildAiRequest(card, { locale }).contents[0].parts[0].text.split('Company data (JSON):')[1]
console.log(`models: ${g.models.join(', ')} · locale ${locale}\ncompany data sent:${sent}`)
const t0 = Date.now()
try {
  const r = await validateCardAi(g, card, { locale })
  console.log(`\n== OK (${Date.now() - t0} ms)\n` + JSON.stringify(r, null, 2))
} catch (e) {
  console.log(`\n== FAILED (${Date.now() - t0} ms) kind=${e.kind} status=${e.status} ${String(e.message).slice(0, 300)}`)
  process.exitCode = 1
}

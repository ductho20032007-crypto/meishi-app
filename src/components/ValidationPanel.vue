<script setup>
// ③ "Checks" block: live counts (local + non-stale AI), AI status line, Check again, rows of fields with problems
// (tap -> sheet), Google Search Suggestions of the last AI check.
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from './Icon.vue'
import LevelIcon from './LevelIcon.vue'
import SearchSuggestions from './SearchSuggestions.vue'
import { status } from '../stores/status.js'
import { getApp } from '../services/app.js'
import { hasAiData } from '../services/validateAi.js'
import { summarize, problemGroups } from '../lib/validationView.js'
import { useQuota } from '../composables/useQuota.js'

const props = defineProps({
  card: { type: Object, required: true },
  entries: { type: Array, required: true }      // local (live) + non-stale AI
})
const emit = defineEmits(['open', 'toast'])
const { t, locale } = useI18n()

const counts = computed(() => summarize(props.entries))
const groups = computed(() => problemGroups(props.entries))
const ai = computed(() => props.card.validation?.ai || null)
const running = computed(() => status.ocr?.aiRunningId === props.card.id)
const queued = computed(() => (status.ocr?.aiQueued || []).includes(props.card.id))
const hasData = computed(() => hasAiData(props.card))
const KNOWN = ['busy', 'quota', 'network', 'timeout', 'auth', 'region', 'bad_request', 'bad_response', 'model', 'other']
const RETRY = new Set(['busy', 'quota', 'network', 'timeout'])
const reason = k => t(`validate.ai.error.${KNOWN.includes(k) ? k : 'other'}`)
const quota = useQuota()
const fmt = computed(() => new Intl.DateTimeFormat(locale.value, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }))

// { tone: busy|ok|warn|bad|muted, text }
const aiLine = computed(() => {
  const a = ai.value
  if (running.value) return { tone: 'busy', text: t('validate.ai.pending') }
  if (a?.status === 'pending') {
    if (quota.until.value) return { tone: 'warn', text: quota.text.value }
    if (a.error) return RETRY.has(a.error) ? { tone: 'warn', text: t('validate.ai.retry', { reason: reason(a.error) }) } : { tone: 'bad', text: t('validate.ai.failed', { reason: reason(a.error) }) }
    return { tone: 'busy', text: t('validate.ai.queued') }
  }
  if (queued.value) return { tone: 'busy', text: t('validate.ai.queued') }
  if (a?.status === 'error') return { tone: 'bad', text: t('validate.ai.failed', { reason: reason(a.error) }) }
  if (a?.status === 'done') {
    if (!hasData.value && !(a.results || []).length) return { tone: 'muted', text: t('validate.ai.noData') }
    if (a.stale) return { tone: 'warn', text: t('validate.ai.staleShort') }
    const d = new Date(a.at || '')
    return { tone: 'ok', text: t('validate.ai.done', { at: Number.isNaN(d.getTime()) ? '' : fmt.value.format(d) }) }
  }
  return { tone: 'muted', text: hasData.value ? t('validate.ai.never') : t('validate.ai.noData') }
})
const busy = computed(() => running.value || queued.value || (ai.value?.status === 'pending' && !ai.value?.error))
const canCheck = computed(() => hasData.value && props.card.status === 'done' && !busy.value)

// daily quota used up: explain when the check will run instead of calling Gemini
const why = e => (e?.kind === 'daily_quota' ? quota.errorText(e) : reason(e?.kind))
function checkAgain() {
  if (quota.until.value) { emit('toast', quota.text.value); return }
  let p
  try { p = getApp().repo.validateAi(props.card.id) } catch (e) { emit('toast', why(e)); return }
  Promise.resolve(p).catch(e => { console.warn('validateAi', e?.kind || e); emit('toast', why(e)) })
}
const searchHtml = computed(() => (ai.value && !ai.value.stale && typeof ai.value.searchEntryPoint === 'string' ? ai.value.searchEntryPoint : ''))
</script>

<template>
  <section class="vp" :aria-label="t('validate.panel.title')">
    <div class="head">
      <h2 class="ttl">{{ t('validate.panel.title') }}</h2>
      <span class="sum">
        <template v-if="counts.errors || counts.warnings">
          <span v-if="counts.errors" class="n err"><LevelIcon level="error" :size="16" />{{ t('validate.summary.errors', counts.errors) }}</span>
          <span v-if="counts.warnings" class="n warn"><LevelIcon level="warn" :size="16" />{{ t('validate.summary.warnings', counts.warnings) }}</span>
        </template>
        <span v-else-if="entries.length" class="n ok"><LevelIcon level="ok" :size="16" />{{ t('validate.panel.allOk') }}</span>
        <span v-else class="n">{{ t('validate.panel.notChecked') }}</span>
      </span>
    </div>

    <ul v-if="groups.length" class="rows">
      <li v-for="g in groups" :key="g.group">
        <button type="button" class="row" :aria-label="t('validate.panel.open', { field: t(`field.${g.group}`) })" @click="emit('open', g.group)">
          <LevelIcon :level="g.level" :size="18" />
          <span class="rl">{{ t(`field.${g.group}`) }}</span>
          <span class="rc">{{ [g.errors ? t('validate.summary.errors', g.errors) : '', g.warnings ? t('validate.summary.warnings', g.warnings) : ''].filter(Boolean).join(' · ') }}</span>
          <Icon name="chevron" :size="16" class="chev" />
        </button>
      </li>
    </ul>

    <div class="ai">
      <span class="ai-line" :class="aiLine.tone" role="status" aria-live="polite">
        <Icon v-if="aiLine.tone === 'busy'" name="sync" :size="16" :class="{ spinning: running }" />
        <span>{{ aiLine.text }}</span>
      </span>
      <button v-if="hasData && card.status === 'done'" type="button" class="btn again" :disabled="!canCheck" @click="checkAgain">
        <Icon name="sync" :size="16" />{{ t('validate.ai.checkAgain') }}
      </button>
    </div>
    <SearchSuggestions v-if="searchHtml" :html="searchHtml" />
  </section>
</template>

<style scoped>
.vp { margin: 18px 16px 0; padding: 12px; border-radius: 14px; border: 1px solid var(--line); background: var(--surface); display: flex; flex-direction: column; gap: 10px; }
.head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.ttl { font-size: 15px; font-weight: 700; }
.sum { display: flex; gap: 10px; flex-wrap: wrap; font-size: 13px; color: var(--muted); }
.n { display: inline-flex; align-items: center; gap: 4px; font-weight: 600; }
.n.err { color: var(--danger); }
.n.warn { color: var(--warn-ink); }
.n.ok { color: var(--ok-ink); font-weight: 500; }
.rows { list-style: none; margin: 0; padding: 0; border-top: 1px solid #ECEEF2; }
.row {
  width: 100%; min-height: 44px; padding: 6px 2px; border: 0; border-bottom: 1px solid #ECEEF2; background: none;
  display: flex; align-items: center; gap: 10px; text-align: left; color: var(--ink); font-size: 14px;
}
.rl { flex: 1; min-width: 0; font-weight: 600; }
.rc { font-size: 12px; color: var(--muted); }
.chev { color: var(--faint); }
.ai { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.ai-line { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; font-size: 13px; line-height: 1.4; color: var(--muted); }
.ai-line.ok { color: var(--ok-ink); }
.ai-line.warn { color: var(--warn-ink); }
.ai-line.bad { color: var(--danger); }
.ai-line.busy { color: var(--accent-ink); }
.again { flex: none; min-height: 44px; padding: 0 14px; font-size: 13px; display: inline-flex; align-items: center; gap: 6px; }
.spinning { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spinning { animation: none; } }
</style>

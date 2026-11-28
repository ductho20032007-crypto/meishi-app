<script setup>
// Sheet with the checks of one field group (optionally one item): local results (live) and AI results (also stale
// ones, with a note). AI text is untrusted: rendered as text only; links are https only, new tab, noopener.
// "Apply" builds a patch (lib/validationView buildApply), asks for confirmation (old -> new) and saves via updateCard.
import { ref, shallowRef, computed, nextTick, onBeforeUnmount } from 'vue'
import { useI18n } from 'vue-i18n'
import Sheet from './Sheet.vue'
import Icon from './Icon.vue'
import LevelIcon from './LevelIcon.vue'
import SearchSuggestions from './SearchSuggestions.vue'
import { getApp } from '../services/app.js'
import { RANK_LABELS } from '../data/titles.js'
import { groupEntries, aiShown, buildApply, entryText, safeHref, sourceLabel, sameChanges, widthOnly, isArrayApply } from '../lib/validationView.js'

const props = defineProps({
  card: { type: Object, required: true },
  entries: { type: Array, required: true },    // local (live) + AI incl. stale
  group: { type: String, required: true },
  index: { type: Number, default: null },
  itemLabel: { type: String, default: '' }
})
const emit = defineEmits(['close', 'toast'])
const { t, locale } = useI18n()

const title = computed(() => [t(`field.${props.group}`), props.itemLabel].filter(Boolean).join(' · '))
const list = computed(() => groupEntries(props.entries, props.group, props.index ?? undefined))
const local = computed(() => aiShown(list.value.filter(e => e.src === 'local')))
const ai = computed(() => aiShown(list.value.filter(e => e.src === 'ai')))
const aiBlock = computed(() => props.card.validation?.ai || null)
const stale = computed(() => !!aiBlock.value?.stale && ai.value.length > 0)
const searchHtml = computed(() => (ai.value.length && typeof aiBlock.value?.searchEntryPoint === 'string' ? aiBlock.value.searchEntryPoint : ''))

const text = e => entryText(e, t, locale.value)
// Apply result of every shown entry, computed once per card change
const applies = computed(() => new Map(list.value.map(e => [e, buildApply(props.card, e)])))
const apply = e => applies.value.get(e) ?? null
const fieldLabel = f => t(`field.${f === 'companyRaw' ? 'companyRaw' : f}`)
const rankText = n => (RANK_LABELS[n] ? `${n} · ${RANK_LABELS[n][locale.value] || RANK_LABELS[n].en}` : String(n ?? ''))
const showVal = (field, v) => (field === 'rank' ? rankText(v) : (v === '' || v == null ? t('common.empty') : String(v)))
const typeText = ty => t(`field.phoneType.${['mobile', 'office', 'fax'].includes(ty) ? ty : 'office'}`)
// suggestion line: what Apply would write, else the raw suggestion text
function suggestionText(e) {
  const a = apply(e)
  if (a) return a.changes.map(c => showVal(c.field, c.to) + (c.toType ? ` (${typeText(c.toType)})` : '')).join(' / ')
  const s = e.suggestion
  if (s == null || s === '') return ''
  if (Array.isArray(s)) return s.map(x => x?.value ?? '').join(' / ')
  if (typeof s === 'object') return String(s.value ?? '')
  return e.field === 'rank' ? rankText(s) : String(s)
}
const sources = e => (Array.isArray(e.sources) ? e.sources : []).map(s => ({ href: safeHref(s?.url), label: sourceLabel(s) })).filter(s => s.href)

// ---- apply with confirmation ----
// { entry, result: { patch, changes }, updatedAt } (shallow: the patch goes to IndexedDB as a plain object)
const confirming = shallowRef(null)
const confirmBtn = ref(null)
const sheetRef = ref(null)
const saving = ref(false)
const companyNote = computed(() => !!props.card.companyId && !!confirming.value?.result.changes.some(c => c.field === 'companyRaw'))
const toast = ref('')
let timer = null
const say = m => { toast.value = m; clearTimeout(timer); timer = setTimeout(() => { toast.value = '' }, 1800) }
onBeforeUnmount(() => clearTimeout(timer))
async function ask(e) {
  const a = apply(e)
  if (!a) return
  confirming.value = { entry: e, result: a, updatedAt: props.card.updatedAt }
  await nextTick()
  confirmBtn.value?.focus()
}
const changedMsg = () => { confirming.value = null; say(t('validate.changed')) }
async function confirmApply() {
  const c = confirming.value
  if (!c || saving.value) return
  // re-validate against the card as it is now: abort when the change would differ from what was confirmed
  const now = buildApply(props.card, c.entry)
  if (props.card.updatedAt !== c.updatedAt || !sameChanges(c.result, now)) { changedMsg(); return }
  saving.value = true
  try {
    await getApp().repo.updateCard(props.card.id, c.result.patch, { expectUpdatedAt: c.updatedAt })
    confirming.value = null
    if (isArrayApply(c.result)) {   // item positions may have moved: close, toast on the page
      emit('toast', t('validate.applied'))
      sheetRef.value?.close()
    } else say(t('validate.applied'))
  } catch (err) {
    if (err?.kind === 'changed') changedMsg()
    else { console.warn('apply', err); say(t('validate.applyFailed')) }
  } finally { saving.value = false }
}
</script>

<template>
  <Sheet ref="sheetRef" :title="title" @close="emit('close')">
    <p v-if="!list.length" class="hint">{{ t('validate.none') }}</p>

    <section v-if="local.length" class="grp">
      <h3 class="gh">{{ t('validate.local') }}</h3>
      <ul class="items">
        <li v-for="(e, i) in local" :key="'l' + i" class="it" :class="e.level">
          <div class="top">
            <LevelIcon :level="e.level" :size="18" />
            <strong class="chk">{{ t(`validate.check.${e.code}`) }}</strong>
          </div>
          <p class="msg">{{ text(e) }}</p>
          <div v-if="suggestionText(e)" class="sug">
            <span class="sl">{{ t('validate.suggestion') }}</span>
            <span class="sv">{{ suggestionText(e) }}</span>
            <button v-if="apply(e)" type="button" class="btn apply" @click="ask(e)">{{ t('validate.apply') }}</button>
          </div>
        </li>
      </ul>
    </section>

    <section v-if="ai.length" class="grp">
      <h3 class="gh">{{ t('validate.ai.title') }}</h3>
      <p v-if="stale" class="stale"><Icon name="alert" :size="16" />{{ t('validate.ai.stale') }}</p>
      <ul class="items">
        <li v-for="(e, i) in ai" :key="'a' + i" class="it" :class="e.level">
          <div class="top">
            <LevelIcon v-if="e.level !== 'unknown'" :level="e.level" :size="18" />
            <span v-else class="unk">{{ t('validate.level.unknown') }}</span>
            <strong class="chk">{{ t(`validate.check.${e.code}`) }}</strong>
            <span v-if="e.value" class="val">{{ e.value }}</span>
          </div>
          <p class="msg">{{ text(e) }}</p>
          <div v-if="suggestionText(e)" class="sug">
            <span class="sl">{{ t('validate.suggestion') }}</span>
            <span class="sv">{{ suggestionText(e) }}</span>
            <button v-if="apply(e)" type="button" class="btn apply" @click="ask(e)">{{ t('validate.apply') }}</button>
            <span v-else class="hint">{{ aiBlock?.stale ? t('validate.textOnlyStale') : t('validate.textOnly') }}</span>
          </div>
          <div v-if="sources(e).length" class="srcs">
            <span class="sl">{{ t('validate.ai.sources') }}</span>
            <a v-for="(s, k) in sources(e)" :key="k" class="src" :href="s.href" target="_blank" rel="noopener noreferrer">
              <span class="st">{{ s.label }}</span><Icon name="external" :size="14" /><span class="visually-hidden">{{ t('validate.newTab') }}</span>
            </a>
          </div>
        </li>
      </ul>
      <SearchSuggestions v-if="searchHtml" :html="searchHtml" />
    </section>

    <div v-if="toast" class="toast" role="status">{{ toast }}</div>

    <template v-if="confirming" #foot>
      <div class="confirm" role="alertdialog" aria-labelledby="vs-confirm-title" aria-describedby="vs-confirm-chg">
        <strong id="vs-confirm-title" class="ct">{{ t('validate.applyTitle') }}</strong>
        <ul id="vs-confirm-chg" class="chg">
          <li v-for="(c, k) in confirming.result.changes" :key="k">
            <span class="cf">{{ fieldLabel(c.field) }}</span>
            <span class="old">{{ showVal(c.field, c.from) }}</span>
            <span aria-hidden="true">→</span>
            <span class="new">{{ showVal(c.field, c.to) }}</span>
            <span v-if="c.toType" class="ty">{{ t('validate.typeChange', { from: typeText(c.fromType), to: typeText(c.toType) }) }}</span>
            <span v-if="widthOnly(c)" class="ty">{{ t('validate.widthOnly') }}</span>
          </li>
        </ul>
        <p v-if="companyNote" class="hint">{{ t('validate.companyRecordNote') }}</p>
        <div class="cb">
          <button type="button" class="btn" :disabled="saving" @click="confirming = null">{{ t('common.cancel') }}</button>
          <button ref="confirmBtn" type="button" class="btn primary" :disabled="saving" @click="confirmApply">{{ t('validate.applyConfirm') }}</button>
        </div>
      </div>
    </template>
  </Sheet>
</template>

<style scoped>
.grp { display: flex; flex-direction: column; gap: 8px; }
.gh { font-size: 12px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); }
.items { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
.it { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; padding: 10px 12px; display: flex; flex-direction: column; gap: 6px; }
.it.error { border-color: var(--danger-line); }
.it.warn { border-color: var(--warn-line); }
.top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.chk { font-size: 14px; }
.val { font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
.unk { font-size: 11px; font-weight: 600; color: var(--muted); background: var(--seg-bg); border-radius: 8px; padding: 2px 6px; }
.msg { font-size: 14px; line-height: 1.5; overflow-wrap: anywhere; white-space: pre-wrap; }
.sug { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; padding: 8px 10px; border-radius: 10px; background: var(--accent-soft); }
.sl { font-size: 11px; font-weight: 700; color: var(--accent-ink); text-transform: uppercase; letter-spacing: 0.04em; }
.sv { flex: 1; min-width: 0; font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
.apply { min-height: 44px; padding: 0 16px; font-size: 14px; }
.srcs { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.srcs .sl { color: var(--muted); }
.src { min-height: 44px; display: inline-flex; align-items: center; gap: 4px; font-size: 13px; max-width: 100%; }
.st { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px; }
.stale { display: flex; gap: 6px; align-items: flex-start; font-size: 13px; color: var(--warn-ink); background: var(--warn-bg); border: 1px solid var(--warn-line); border-radius: 10px; padding: 8px 10px; }
.confirm { flex: 1; display: flex; flex-direction: column; gap: 8px; }
.ct { font-size: 15px; }
.chg { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; font-size: 14px; }
.chg li { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; overflow-wrap: anywhere; }
.cf { font-size: 12px; color: var(--muted); width: 100%; }
.old { color: var(--danger); text-decoration: line-through; }
.new { color: var(--ok-ink); font-weight: 600; }
.ty { font-size: 12px; color: var(--muted); }
.cb { display: flex; gap: 8px; }
.cb .btn { flex: 1; min-height: 44px; }
.toast {
  position: sticky; bottom: 0; align-self: center; padding: 10px 16px; border-radius: 20px; background: var(--ink); color: #FFFFFF;
  font-size: 13px; font-weight: 600; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.2);
}
</style>

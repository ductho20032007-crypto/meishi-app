<script setup>
// ③ "May be the same person": candidates of findDuplicates(card, all cards) with level, reasons and four actions:
// Overwrite (older card keeps its identity, newer card's info wins — confirm sheet with a summary), Merge… (merge
// screen, newer card preselected as main), Not a duplicate, Same person — keep both.
import { ref, shallowRef, computed, nextTick, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import Sheet from './Sheet.vue'
import Icon from './Icon.vue'
import CardThumb from './CardThumb.vue'
import { getApp } from '../services/app.js'
import { findDuplicates } from '../lib/duplicates.js'
import { olderNewer, notReady, sameCompany, overwriteSummary, dupErrorKey, displayValue } from '../lib/mergeView.js'
import { RANK_LABELS } from '../data/titles.js'
import { setFlash, markRemoved } from '../stores/flash.js'

const props = defineProps({
  card: { type: Object, required: true },
  cards: { type: Array, required: true },          // all cards
  companyName: { type: Function, required: true }  // companyId -> name
})
const emit = defineEmits(['toast', 'resolved'])
const { t, locale } = useI18n()
const router = useRouter()

const byId = computed(() => new Map(props.cards.map(c => [c.id, c])))
const candidates = computed(() => findDuplicates(props.card, props.cards)
  .map(m => ({ ...m, other: byId.value.get(m.id) }))
  .filter(m => m.other)
  .map(m => ({ ...m, suggest: sameCompany(props.card, m.other), blocked: notReady(props.card) || notReady(m.other) })))

const dateFmt = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium' }))
function fmtDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(v || '')
  if (!m) return v || ''
  return dateFmt.value.format(new Date(+m[1], +m[2] - 1, +m[3]))
}
// date line: met on, else added on (local date of createdAt)
function whenLine(c) {
  if (c.metAt) return t('dup.met', { date: fmtDate(c.metAt) })
  const d = new Date(c.createdAt || '')
  return Number.isNaN(d.getTime()) ? '' : t('dup.added', { date: dateFmt.value.format(d) })
}
const coName = c => props.companyName(c.companyId) || c.companyRaw || ''
const posLine = c => [(c.deptPath || []).join(' '), c.title].filter(Boolean).join(' · ')

const busy = ref(false)
// an action still running when the user leaves the page must not navigate / toast afterwards
let alive = true
onBeforeUnmount(() => { alive = false })
const here = () => router.currentRoute.value.fullPath
const fail = e => { console.warn('duplicate action', e?.kind || e); if (alive) emit('toast', t(dupErrorKey(e?.kind))) }
// after an action that removed a candidate: focus the next candidate's link, else the panel heading, else the page
const headRef = ref(null)
const rootRef = ref(null)
const frame = () => new Promise(r => requestAnimationFrame(() => r()))
async function refocus(index, goneId) {
  // wait (≤ ~1 s) until the live query removed the handled candidate
  for (let i = 0; i < 60 && alive && rootRef.value?.querySelector(`[data-id="${CSS.escape(goneId)}"]`); i++) await frame()
  await nextTick()
  if (!alive) return
  const links = rootRef.value ? rootRef.value.querySelectorAll('.cand .who') : []
  const next = links[Math.min(index, links.length - 1)]
  if (next) next.focus()
  else if (headRef.value) headRef.value.focus()
  else emit('resolved')
}

// ---- overwrite (confirm sheet) ----
// { older, newer, summary, stamps } (shallow: plain card objects)
const confirm = shallowRef(null)
const confirmBtn = ref(null)
const sheetRef = ref(null)
const rankText = n => (RANK_LABELS[n] ? `${n} · ${RANK_LABELS[n][locale.value] || RANK_LABELS[n].en}` : String(n ?? ''))
const showVal = (field, v) => (field === 'company'
  ? (v || t('common.empty'))
  : displayValue(field, v, { empty: t('common.empty'), rankLabel: rankText }))
const rowLabel = f => t(`field.${f}`)
async function askOverwrite(m) {
  if (m.blocked || busy.value) return
  const { older, newer } = olderNewer(props.card, m.other)
  confirm.value = {
    older, newer,
    summary: overwriteSummary(older, newer, { companyName: props.companyName }),
    stamps: [older.updatedAt, newer.updatedAt]
  }
  await nextTick()
  confirmBtn.value?.focus()
}
async function doOverwrite() {
  const c = confirm.value
  if (!c || busy.value) return
  // the summary must still describe the cards as they are now
  const [o, n] = [byId.value.get(c.older.id), byId.value.get(c.newer.id)]
  if (!o || !n) { confirm.value = null; emit('toast', t('dup.error.notfound')); return }
  if (o.updatedAt !== c.stamps[0] || n.updatedAt !== c.stamps[1]) { confirm.value = null; emit('toast', t('dup.error.changed')); return }
  busy.value = true
  const from = here()
  const index = candidates.value.findIndex(m => m.id === (c.older.id === props.card.id ? c.newer.id : c.older.id))
  try {
    await getApp().repo.overwriteCard(c.older.id, c.newer.id, { expect: c.stamps })
    markRemoved(c.newer.id)
    if (!alive || here() !== from) return   // the user left meanwhile: finish quietly
    sheetRef.value?.close()
    confirm.value = null
    // this page shows the kept card: stay; else go to it (replace: the removed card's page must not be in history)
    if (c.older.id === props.card.id) { emit('toast', t('dup.action.overwriteDone')); refocus(Math.max(index, 0), c.newer.id) }
    else { setFlash(t('dup.action.overwriteDone')); router.replace(`/card/${c.older.id}`) }
  } catch (e) { fail(e) } finally { busy.value = false }
}

// ---- merge: newer card preselected as main ----
function merge(m) {
  const { older, newer } = olderNewer(props.card, m.other)
  router.push(`/merge/${newer.id}/${older.id}`)
}

// ---- not a duplicate / same person ----
async function pair(m, kind) {
  if (busy.value) return
  busy.value = true
  const index = candidates.value.findIndex(x => x.id === m.id)
  try {
    if (kind === 'not') await getApp().repo.markNotDuplicate(props.card.id, m.id)
    else await getApp().repo.linkCards(props.card.id, m.id)
    if (!alive) return
    emit('toast', t(kind === 'not' ? 'dup.action.notDuplicateDone' : 'dup.action.linkDone'))
    refocus(Math.max(index, 0), m.id)
  } catch (e) { fail(e) } finally { busy.value = false }
}
</script>

<template>
  <section v-if="candidates.length" ref="rootRef" class="dp" aria-labelledby="dp-title">
    <h2 id="dp-title" ref="headRef" class="ttl" tabindex="-1"><Icon name="contact" :size="18" />{{ t('dup.title') }}</h2>
    <ul class="cands">
      <li v-for="m in candidates" :key="m.id" class="cand" :data-id="m.id">
        <RouterLink :to="`/card/${m.id}`" class="who" :aria-label="t('dup.open', { name: m.other.name || t('detail.noName') })">
          <CardThumb :src="m.other.thumb" :pending="m.other.status === 'pending'" />
          <span class="txt">
            <span class="nm">{{ m.other.name || t('detail.noName') }}</span>
            <span v-if="coName(m.other)" class="sub">{{ coName(m.other) }}</span>
            <span v-if="posLine(m.other)" class="sub">{{ posLine(m.other) }}</span>
            <span v-if="whenLine(m.other)" class="sub faint">{{ whenLine(m.other) }}</span>
          </span>
          <Icon name="chevron" :size="16" class="chev" />
        </RouterLink>
        <div class="why">
          <span class="lvl" :class="m.level">{{ t(`dup.level.${m.level}`) }}</span>
          <span class="rs">{{ m.reasons.map(r => t(`dup.reason.${r}`)).join(' · ') }}</span>
        </div>
        <div class="acts">
          <button type="button" class="btn" :class="{ primary: m.suggest }" :disabled="m.blocked || busy" :aria-describedby="m.blocked ? `dp-wait-${m.id}` : undefined" @click="askOverwrite(m)">
            {{ t('dup.action.overwrite') }}<span v-if="m.suggest" class="sg">{{ t('dup.suggested') }}</span>
          </button>
          <button type="button" class="btn" :disabled="busy" @click="merge(m)">{{ t('dup.action.merge') }}…</button>
          <button type="button" class="btn" :disabled="busy" @click="pair(m, 'not')">{{ t('dup.action.notDuplicate') }}</button>
          <button type="button" class="btn" :disabled="busy" @click="pair(m, 'link')">{{ t('dup.action.link') }}</button>
        </div>
        <p v-if="m.blocked" :id="`dp-wait-${m.id}`" class="hint wait"><Icon name="clock" :size="14" />{{ t('dup.action.pendingHint') }}</p>
        <p v-else-if="m.suggest" class="hint">{{ t('dup.action.overwriteHint') }}</p>
      </li>
    </ul>

    <Sheet v-if="confirm" ref="sheetRef" :title="t('dup.action.overwrite')" :locked="busy" @close="confirm = null">
      <p class="hint">{{ t('dup.action.overwriteHint') }}</p>
      <ul v-if="confirm.summary.rows.length" class="chg">
        <li v-for="r in confirm.summary.rows" :key="r.field">
          <span class="cf">{{ rowLabel(r.field) }}</span>
          <span class="old">{{ showVal(r.field, r.from) }}</span>
          <span aria-hidden="true">→</span>
          <span class="new">{{ showVal(r.field, r.to) }}</span>
        </li>
      </ul>
      <p v-else class="hint">{{ t('dup.action.noChange') }}</p>
      <ul class="notes">
        <li v-if="confirm.summary.career"><Icon name="check" :size="16" />{{ confirm.summary.career === 'info' ? t('dup.action.infoSaved') : t('dup.action.careerSaved') }}</li>
        <li><Icon name="check" :size="16" />{{ t('dup.action.prevSaved', confirm.summary.prevImages) }}</li>
        <li v-if="confirm.summary.combined"><Icon name="check" :size="16" />{{ t('dup.action.combined') }}</li>
        <li><Icon name="check" :size="16" />{{ t('dup.action.keepCard', { date: fmtDate(confirm.older.metAt) || '—' }) }}</li>
        <li><Icon name="trash" :size="16" />{{ t('dup.action.removeCard', { date: fmtDate(confirm.newer.metAt) || '—' }) }}</li>
      </ul>
      <template #foot>
        <div class="confirm" role="alertdialog" aria-labelledby="dp-confirm-title">
          <strong id="dp-confirm-title" class="ct">{{ t('dup.action.confirmOverwrite') }}</strong>
          <div class="cb">
            <button type="button" class="btn" :disabled="busy" @click="sheetRef?.close()">{{ t('common.cancel') }}</button>
            <button ref="confirmBtn" type="button" class="btn primary" :disabled="busy" @click="doOverwrite">{{ t('dup.action.overwrite') }}</button>
          </div>
        </div>
      </template>
    </Sheet>
  </section>
</template>

<style scoped>
.dp { margin: 12px 16px 0; padding: 12px; border-radius: 14px; border: 1px solid var(--warn-line); background: var(--surface); display: flex; flex-direction: column; gap: 10px; }
.ttl:focus { outline: none; }
.ttl:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.ttl { display: flex; align-items: center; gap: 6px; font-size: 15px; font-weight: 700; color: var(--warn-ink); }
.cands { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 12px; }
.cand { display: flex; flex-direction: column; gap: 8px; }
.cand + .cand { border-top: 1px solid #ECEEF2; padding-top: 12px; }
.who { display: flex; align-items: center; gap: 12px; min-height: 56px; text-decoration: none; color: var(--ink); }
.who:hover { color: var(--ink); }
.txt { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.nm { font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.sub { font-size: 12px; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sub.faint { color: var(--muted); }
.chev { color: var(--faint); flex: none; }
.why { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; font-size: 12px; }
.lvl { font-weight: 700; border-radius: 10px; padding: 2px 8px; background: var(--seg-bg); color: var(--ink-2); }
.lvl.certain { background: var(--danger-bg); color: var(--danger); }
.lvl.likely { background: var(--warn-bg); color: var(--warn-ink); }
.rs { color: var(--muted); }
.acts { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.acts .btn { min-height: 44px; padding: 4px 10px; font-size: 13px; line-height: 1.25; text-align: center; }
.acts .btn { flex-direction: column; gap: 0; }
.sg { font-size: 11px; font-weight: 500; opacity: 0.85; }
.wait { display: flex; align-items: center; gap: 4px; color: var(--warn-ink); }
.chg { list-style: none; margin: 0; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; font-size: 14px; background: var(--surface); border: 1px solid var(--line); border-radius: 12px; }
.chg li { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: baseline; overflow-wrap: anywhere; }
.cf { font-size: 12px; color: var(--muted); width: 100%; }
.old { color: var(--danger); text-decoration: line-through; white-space: pre-line; }
.new { color: var(--ok-ink); font-weight: 600; white-space: pre-line; }
.notes { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--ink-2); }
.notes li { display: flex; gap: 6px; align-items: flex-start; line-height: 1.4; }
.notes :deep(svg) { flex: none; margin-top: 1px; color: var(--ok); }
.confirm { flex: 1; display: flex; flex-direction: column; gap: 8px; }
.ct { font-size: 15px; }
.cb { display: flex; gap: 8px; }
.cb .btn { flex: 1; min-height: 44px; }
</style>

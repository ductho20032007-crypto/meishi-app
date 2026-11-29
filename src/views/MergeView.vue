<script setup>
// Merge two cards (/merge/:keepId/:dropId): per differing field pick the main card's or the other card's value
// (identical values shown once), phones / emails can be combined, tags / memo always combined; option to keep the
// other card's images as previous images. Confirm -> repo.mergeCards -> the main card's detail (replace).
import { ref, computed, watch, nextTick, onBeforeUnmount } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import Icon from '../components/Icon.vue'
import CardThumb from '../components/CardThumb.vue'
import { db } from '../services/db.js'
import { getApp } from '../services/app.js'
import { useLive } from '../composables/useLive.js'
import { RANK_LABELS } from '../data/titles.js'
import { mergeRows, defaultSelection, choose, buildChoices, combinedPreview, displayValue, notReady, dupErrorKey } from '../lib/mergeView.js'
import { setFlash, markRemoved } from '../stores/flash.js'

const props = defineProps({ keepId: { type: String, required: true }, dropId: { type: String, required: true } })
const { t, locale } = useI18n()
const router = useRouter()

// undefined while loading
const data = useLive(async () => {
  const [keep, drop, companies] = await Promise.all([db.cards.get(props.keepId), db.cards.get(props.dropId), db.companies.toArray()])
  return { keep: keep || null, drop: drop || null, companies }
}, undefined)
const keep = computed(() => data.value?.keep || null)
const drop = computed(() => data.value?.drop || null)
const companyMap = computed(() => new Map((data.value?.companies || []).map(c => [c.id, c.name])))
const companyName = id => companyMap.value.get(id) || ''
// the same id twice is not a pair: shown like a missing card
const ready = computed(() => !!(keep.value && drop.value) && props.keepId !== props.dropId)
const blocked = computed(() => ready.value && (notReady(keep.value) || notReady(drop.value)))

const rows = computed(() => (ready.value ? mergeRows(keep.value, drop.value) : []))
const sel = ref({})
// defaults when the pair (or the set of rows) changes; choices of rows that still exist are kept
watch(() => [props.keepId, props.dropId, rows.value.map(r => `${r.field}:${r.same}:${r.canBoth}`).join()], ([k, d], old) => {
  const def = defaultSelection(rows.value)
  if (old && old[0] === k && old[1] === d) for (const f of Object.keys(def)) if (sel.value[f] && (sel.value[f] !== 'both' || rows.value.find(r => r.field === f)?.canBoth)) def[f] = sel.value[f]
  sel.value = def
}, { immediate: true })
const pick = (field, v) => { sel.value = choose(sel.value, field, v) }
const combined = computed(() => (ready.value ? combinedPreview(keep.value, drop.value) : { tags: [], memo: '' }))
const keepOldImage = ref(true)

const rankText = n => (RANK_LABELS[n] ? `${n} · ${RANK_LABELS[n][locale.value] || RANK_LABELS[n].en}` : String(n ?? ''))
const phoneType = ty => t(`field.phoneType.${['mobile', 'office', 'fax'].includes(ty) ? ty : 'office'}`)
const dateFmt = computed(() => new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium' }))
const fmtDay = v => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || ''); return m ? dateFmt.value.format(new Date(+m[1], +m[2] - 1, +m[3])) : v }
const show = (field, v) => displayValue(field, v, { empty: t('common.empty'), phoneType, rankLabel: rankText, companyName, date: fmtDay })
const label = f => t(`field.${f}`)
function when(c) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(c?.metAt || '')
  if (m) return t('dup.met', { date: dateFmt.value.format(new Date(+m[1], +m[2] - 1, +m[3])) })
  const d = new Date(c?.createdAt || '')
  return Number.isNaN(d.getTime()) ? '' : t('dup.added', { date: dateFmt.value.format(d) })
}

function swap() { router.replace(`/merge/${props.dropId}/${props.keepId}`) }

// ---- confirm + merge ----
const confirming = ref(false)
const confirmBtn = ref(null)
const busy = ref(false)
const toast = ref('')
let timer = null
const say = m => { toast.value = m; clearTimeout(timer); timer = setTimeout(() => { toast.value = '' }, 2200) }
// a merge still running when the user leaves this screen must not navigate / toast afterwards
let alive = true
onBeforeUnmount(() => { alive = false; clearTimeout(timer) })
const here = () => router.currentRoute.value.fullPath
async function ask() {
  if (!ready.value || blocked.value || busy.value) return
  confirming.value = { stamps: [keep.value.updatedAt, drop.value.updatedAt] }
  await nextTick()
  confirmBtn.value?.focus()
}
async function doMerge() {
  const c = confirming.value
  if (!c || busy.value) return
  if (!ready.value) { confirming.value = false; say(t('dup.error.notfound')); return }
  if (keep.value.updatedAt !== c.stamps[0] || drop.value.updatedAt !== c.stamps[1]) { confirming.value = false; say(t('dup.error.changed')); return }
  busy.value = true
  const from = here()
  const dropId = props.dropId
  try {
    await getApp().repo.mergeCards(props.keepId, dropId, buildChoices(rows.value, sel.value), { keepOldImage: keepOldImage.value, expect: c.stamps })
    markRemoved(dropId)   // its detail page may be the history entry before this one: it then goes to the list
    if (!alive || here() !== from) return   // the user left meanwhile: finish quietly
    setFlash(t('dup.action.mergeDone'))
    router.replace(`/card/${props.keepId}`)
  } catch (e) {
    console.warn('mergeCards', e?.kind || e)
    if (!alive) return
    confirming.value = false
    say(t(dupErrorKey(e?.kind)))
  } finally { busy.value = false }
}
function back() {
  if (router.options.history.state?.back) router.back(); else router.replace(`/card/${props.keepId}`)
}
</script>

<template>
  <div class="merge">
    <header class="bar">
      <button type="button" class="icon-btn" :aria-label="t('common.back')" @click="back"><Icon name="back" /></button>
      <h1 class="h">{{ t('dup.merge.title') }}</h1>
      <span class="sp" />
    </header>

    <div v-if="data && !ready" class="missing">
      <p class="hint">{{ t('dup.merge.notFound') }}</p>
      <RouterLink to="/" class="btn">{{ t('detail.toList') }}</RouterLink>
    </div>

    <template v-else-if="ready">
      <p class="intro hint">{{ t('dup.merge.intro') }}</p>

      <div class="heads">
        <RouterLink :to="`/card/${keep.id}`" class="hc main">
          <span class="tag">{{ t('dup.merge.mainCard') }}</span>
          <CardThumb :src="keep.thumb" :pending="keep.status === 'pending'" />
          <span class="hn">{{ keep.name || t('detail.noName') }}</span>
          <span class="hd">{{ when(keep) }}</span>
        </RouterLink>
        <RouterLink :to="`/card/${drop.id}`" class="hc">
          <span class="tag">{{ t('dup.merge.otherCard') }}</span>
          <CardThumb :src="drop.thumb" :pending="drop.status === 'pending'" />
          <span class="hn">{{ drop.name || t('detail.noName') }}</span>
          <span class="hd">{{ when(drop) }}</span>
        </RouterLink>
      </div>
      <div class="swap-wrap">
        <button type="button" class="btn swap" :disabled="busy" @click="swap"><Icon name="sync" :size="16" />{{ t('dup.merge.swap') }}</button>
      </div>

      <p v-if="blocked" class="warn" role="status"><Icon name="clock" :size="16" />{{ t('dup.merge.pending') }}</p>

      <ul class="rows">
        <li v-for="r in rows" :key="r.field" class="row">
          <template v-if="r.same">
            <span class="fl" :id="`mf-${r.field}`">{{ label(r.field) }}</span>
            <div class="same">
              <span class="v">{{ show(r.field, r.keep) }}</span>
              <span class="note">{{ t('dup.merge.same') }}</span>
            </div>
          </template>
          <fieldset v-else class="fs">
            <legend class="fl">{{ label(r.field) }}</legend>
            <div class="opts">
              <label class="opt" :class="{ on: sel[r.field] === 'keep' }">
                <input type="radio" :name="`m-${r.field}`" value="keep" :checked="sel[r.field] === 'keep'" @change="pick(r.field, 'keep')">
                <span class="ob"><span class="os">{{ t('dup.merge.main') }}</span><span class="v">{{ show(r.field, r.keep) }}</span></span>
              </label>
              <label class="opt" :class="{ on: sel[r.field] === 'drop' }">
                <input type="radio" :name="`m-${r.field}`" value="drop" :checked="sel[r.field] === 'drop'" @change="pick(r.field, 'drop')">
                <span class="ob"><span class="os">{{ t('dup.merge.drop') }}</span><span class="v">{{ show(r.field, r.drop) }}</span></span>
              </label>
              <label v-if="r.canBoth" class="opt wide" :class="{ on: sel[r.field] === 'both' }">
                <input type="radio" :name="`m-${r.field}`" value="both" :checked="sel[r.field] === 'both'" @change="pick(r.field, 'both')">
                <span class="ob"><span class="os">{{ t('dup.merge.both') }}</span></span>
              </label>
            </div>
          </fieldset>
        </li>
        <li v-if="combined.tags.length" class="row">
          <span class="fl">{{ label('tags') }}</span>
          <div class="same"><span class="v">{{ combined.tags.map(x => `#${x}`).join(' ') }}</span><span class="note">{{ t('dup.merge.combined') }}</span></div>
        </li>
        <li v-if="combined.memo" class="row">
          <span class="fl">{{ label('memo') }}</span>
          <div class="same"><span class="v memo">{{ combined.memo }}</span><span class="note">{{ t('dup.merge.combined') }}</span></div>
        </li>
      </ul>

      <div class="img-opt">
        <label class="chk">
          <input v-model="keepOldImage" type="checkbox" aria-describedby="m-img-note">
          <span>{{ t('dup.merge.keepImages') }}</span>
        </label>
        <p v-if="keepOldImage" id="m-img-note" class="hint">{{ t('dup.merge.keepImagesHint') }}</p>
        <p v-else id="m-img-note" class="hint danger" role="alert"><Icon name="alert" :size="14" />{{ t('dup.merge.deleteWarn') }}</p>
      </div>

      <footer class="foot">
        <div v-if="confirming" class="confirm" role="alertdialog" aria-labelledby="m-confirm-title" aria-describedby="m-confirm-body">
          <strong id="m-confirm-title">{{ t('dup.merge.confirmTitle') }}</strong>
          <p id="m-confirm-body" class="hint">{{ t('dup.merge.confirmBody') }}<template v-if="!keepOldImage"> {{ t('dup.merge.deleteWarn') }}</template></p>
          <div class="cb">
            <button type="button" class="btn" :disabled="busy" @click="confirming = false">{{ t('common.cancel') }}</button>
            <button ref="confirmBtn" type="button" class="btn primary" :disabled="busy" @click="doMerge">{{ t('dup.merge.apply') }}</button>
          </div>
        </div>
        <button v-else type="button" class="btn primary go" :disabled="blocked || busy" @click="ask">{{ t('dup.merge.apply') }}</button>
      </footer>
    </template>

    <div v-if="toast" class="toast" role="status">{{ toast }}</div>
  </div>
</template>

<style scoped>
.merge { min-height: 100vh; min-height: 100dvh; padding: var(--safe-top) var(--safe-right) calc(16px + var(--safe-bottom)) var(--safe-left); }
:global(.banner-on) .merge { padding-top: 0; }
.bar { height: 56px; padding: 0 8px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.h { font-size: 17px; font-weight: 600; }
.sp { width: 44px; }
.icon-btn { width: 44px; height: 44px; border: 0; background: none; display: grid; place-items: center; color: var(--ink); border-radius: 10px; }
.missing { padding: 40px 24px; display: flex; flex-direction: column; align-items: center; gap: 16px; text-align: center; }
.intro { padding: 0 16px 12px; font-size: 13px; }
.heads { padding: 0 16px; display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.hc {
  min-width: 0; padding: 10px; border-radius: 12px; border: 1px solid var(--line); background: var(--surface); color: var(--ink); text-decoration: none;
  display: flex; flex-direction: column; align-items: flex-start; gap: 6px;
}
.hc:hover { color: var(--ink); }
.hc.main { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
.tag { font-size: 11px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.hc.main .tag { color: var(--accent-ink); }
.hn { font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
.hd { font-size: 12px; color: var(--muted); }
.swap-wrap { padding: 8px 16px 0; display: flex; justify-content: center; }
.swap { min-height: 44px; font-size: 13px; }
.warn { margin: 12px 16px 0; padding: 10px 12px; border-radius: 10px; background: var(--warn-bg); border: 1px solid var(--warn-line); color: var(--warn-ink); font-size: 13px; display: flex; gap: 6px; align-items: center; }
.rows { list-style: none; margin: 14px 0 0; padding: 0; background: var(--surface); border-top: 1px solid #ECEEF2; }
.row { padding: 10px 16px; border-bottom: 1px solid #ECEEF2; }
.fs { margin: 0; padding: 0; border: 0; min-width: 0; }
.fl { display: block; padding: 0; margin-bottom: 6px; font-size: 12px; font-weight: 600; color: var(--muted); }
.same { display: flex; flex-direction: column; gap: 2px; }
.v { font-size: 14px; color: var(--ink); white-space: pre-line; overflow-wrap: anywhere; }
.v.memo { white-space: pre-wrap; }
.note { font-size: 11px; color: var(--faint); }
.opts { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.opt {
  position: relative; min-width: 0; min-height: 44px; padding: 8px 10px 8px 34px; border-radius: 10px; border: 1px solid var(--line-2);
  background: var(--surface); display: flex; cursor: pointer;
}
.opt.wide { grid-column: 1 / -1; }
.opt.on { border-color: var(--accent); background: var(--accent-soft); }
.opt input { position: absolute; left: 10px; top: 12px; width: 18px; height: 18px; margin: 0; accent-color: var(--accent); }
.opt:focus-within { outline: 2px solid var(--accent); outline-offset: 2px; }
.ob { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.os { font-size: 11px; font-weight: 600; color: var(--muted); }
.img-opt { margin: 16px 16px 0; padding: 12px; border-radius: 12px; background: var(--surface); border: 1px solid var(--line); display: flex; flex-direction: column; gap: 6px; }
.chk { display: flex; align-items: center; gap: 10px; min-height: 44px; font-size: 14px; font-weight: 600; cursor: pointer; }
.chk input { width: 20px; height: 20px; margin: 0; flex: none; accent-color: var(--accent); }
.hint.danger { color: var(--danger); font-weight: 600; display: flex; align-items: center; gap: 4px; }
.foot { margin: 16px 16px 0; }
.go { width: 100%; min-height: 48px; }
.confirm { padding: 12px; border-radius: 12px; border: 1px solid var(--line-2); background: var(--surface); display: flex; flex-direction: column; gap: 8px; }
.cb { display: flex; gap: 8px; }
.cb .btn { flex: 1; min-height: 44px; }
.toast {
  position: fixed; left: 50%; bottom: calc(24px + var(--safe-bottom)); transform: translateX(-50%); z-index: 60;
  padding: 10px 16px; border-radius: 20px; background: var(--ink); color: #FFFFFF; font-size: 13px; font-weight: 600; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.2);
}
</style>

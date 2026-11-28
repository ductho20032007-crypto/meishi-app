<script setup>
// Full-screen crop editor: the photo fitted to the screen, a 4-corner quad with draggable handles
// (pointer + keyboard), a loupe while dragging, Auto / Full image / Cancel / Done.
// Done perspective-warps the quad (pure JS, works without OpenCV) and emits done({ blob, width, height }).
import { ref, reactive, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { useI18n } from 'vue-i18n'
import { orderCorners, isValidQuad, targetSize, warpCard, defaultCorners } from '../lib/crop.js'
import { LOW_CONFIDENCE } from '../lib/detectCard.js'
import { fitRect, toScreen, toImage, moveCorner, nudgeCorner, fullCorners, loupeSource, loupePosition, isClockwiseQuad } from '../lib/cropEditor.js'
import { canvasToImageData, imageDataToJpeg } from '../lib/image.js'

const props = defineProps({
  /** HTMLCanvasElement with the (orientation-corrected, ≤ ~2400 px) photo */
  source: { type: Object, required: true },
  /** async () => { corners: [[x,y]x4] | null, confidence } | { unavailable: true } — corners in source pixels */
  detect: { type: Function, default: null }
})
const emit = defineEmits(['done', 'cancel'])
const { t } = useI18n()

const W = props.source.width, H = props.source.height
const bounds = { width: W, height: H }
const PAD = 22            // keeps handles at the image edge fully touchable
const LOUPE = 112         // loupe diameter (CSS px)
const ZOOM = 3            // loupe magnification relative to the fitted image
const KEYS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }
const NAMES = ['tl', 'tr', 'br', 'bl']

const dlg = ref(null)
const stage = ref(null)
const view = ref(null)
const loupe = ref(null)
const doneBtn = ref(null)
const box = reactive({ w: 0, h: 0 })
const corners = ref(defaultCorners(W, H))
const detecting = ref(false)
const status = ref('')      // i18n key of the hint line
const busy = ref(false)
const error = ref('')
const dragIndex = ref(-1)
let touched = false        // the user moved / replaced the quad: a detection result must not overwrite it
let interacted = false     // any pointer / key input: initial focus is no longer ours to move
let alive = true
let closedEmitted = false
let drag = null
let runId = 0

const fit = computed(() => fitRect(W, H, box.w, box.h, PAD))
const screen = computed(() => corners.value.map(p => toScreen(fit.value, p)))
const ordered = computed(() => orderCorners(corners.value))
const valid = computed(() => isValidQuad(ordered.value, bounds))
// aria-labels follow the visual position (the quad may be tilted so handle 0 is no longer top-left)
const labels = computed(() => corners.value.map(p => 'crop.corner.' + NAMES[Math.max(0, ordered.value.indexOf(p))]))
const shade = computed(() => {
  const f = fit.value
  const img = `M${f.offsetX} ${f.offsetY}h${f.width}v${f.height}h${-f.width}Z`
  return img + 'M' + screen.value.map(([x, y]) => `${x} ${y}`).join('L') + 'Z'
})
const poly = computed(() => screen.value.map(([x, y]) => `${x},${y}`).join(' '))
const loupePos = computed(() => {
  if (dragIndex.value < 0) return null
  return loupePosition(screen.value[dragIndex.value], box.w, box.h, LOUPE, 44)
})

const frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)))
const dpr = () => Math.min(3, window.devicePixelRatio || 1)

// ---- drawing ----
function drawView() {
  const c = view.value
  if (!c || !box.w) return
  const f = fit.value, k = dpr()
  // never bigger than the source itself (no upscaled backing store)
  c.width = Math.max(1, Math.min(W, Math.round(f.width * k))); c.height = Math.max(1, Math.min(H, Math.round(f.height * k)))
  const ctx = c.getContext('2d')
  if (!ctx) return
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(props.source, 0, 0, c.width, c.height)
}
function drawLoupe() {
  const c = loupe.value
  if (!c || dragIndex.value < 0) return
  const k = dpr(), size = Math.round(LOUPE * k)
  if (c.width !== size) { c.width = size; c.height = size }
  const ctx = c.getContext('2d')
  if (!ctx) return
  const p = corners.value[dragIndex.value]
  const half = LOUPE / 2 / (fit.value.scale * ZOOM)
  ctx.fillStyle = '#0E1014'
  ctx.fillRect(0, 0, size, size)
  const r = loupeSource(p, W, H, half, size)
  if (r) ctx.drawImage(props.source, r.sx, r.sy, r.sw, r.sh, r.dx, r.dy, r.dw, r.dh)
  // quad edges + crosshair, in loupe pixels
  const s = size / (2 * half), map = ([x, y]) => [(x - p[0] + half) * s, (y - p[1] + half) * s]
  ctx.lineWidth = 2 * k
  ctx.strokeStyle = '#5B8CFF'
  ctx.beginPath()
  corners.value.forEach((q, i) => { const [x, y] = map(q); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y) })
  ctx.closePath(); ctx.stroke()
  ctx.strokeStyle = '#FFFFFF'; ctx.lineWidth = 1.5 * k
  ctx.beginPath()
  ctx.moveTo(size / 2 - 10 * k, size / 2); ctx.lineTo(size / 2 + 10 * k, size / 2)
  ctx.moveTo(size / 2, size / 2 - 10 * k); ctx.lineTo(size / 2, size / 2 + 10 * k)
  ctx.stroke()
}
watch(fit, () => nextTick(drawView))
watch([corners, dragIndex], () => nextTick(drawLoupe))

// ---- detection ----
function setCorners(c) { corners.value = c.map(p => [p[0], p[1]]) }
function apply(r) {
  // never overwrite the quad while the user drags it, while Done is warping, or after the user changed it
  if (drag || busy.value || touched) { if (!r || r.unavailable) status.value = 'crop.manual'; return }
  if (!r || r.unavailable) {
    if (!touched) setCorners(defaultCorners(W, H))
    status.value = 'crop.manual'
    return
  }
  const c = r.corners && orderCorners(r.corners).map(([x, y]) => [Math.min(W, Math.max(0, x)), Math.min(H, Math.max(0, y))])
  if (c && isValidQuad(c, bounds) && isClockwiseQuad(c)) {
    setCorners(c)
    status.value = r.confidence < LOW_CONFIDENCE ? 'crop.hintCheck' : ''
  } else {
    setCorners(defaultCorners(W, H))
    status.value = 'crop.hintDrag'
  }
}
async function runAuto(userAsked) {
  if (!props.detect) { status.value = 'crop.manual'; return }
  const id = ++runId
  detecting.value = true; error.value = ''
  try {
    await frame()
    let r
    try { r = await props.detect() } catch (e) { console.warn('detectCard', e); r = { unavailable: true } }
    if (!alive || id !== runId) return
    apply(r)
  } finally {
    if (id === runId) {
      detecting.value = false
      if (!userAsked && !interacted && alive) nextTick(() => { if (!interacted) doneBtn.value?.focus({ preventScroll: true }) })
    }
  }
}
function auto() { touched = false; runAuto(true) }   // explicit Auto: the result may replace the user's quad
function full() { runId++; detecting.value = false; touched = true; setCorners(fullCorners(W, H)); status.value = '' }

// ---- handles ----
function onDown(i, e) {
  if (busy.value || (e.pointerType === 'mouse' && e.button !== 0)) return
  e.preventDefault()
  touched = true
  try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* synthetic events */ }
  e.currentTarget.focus({ preventScroll: true })
  drag = { i, id: e.pointerId, x: e.clientX, y: e.clientY, start: screen.value[i] }
  dragIndex.value = i
}
function onMove(i, e) {
  if (!drag || drag.id !== e.pointerId || drag.i !== i) return
  e.preventDefault()
  const target = [drag.start[0] + e.clientX - drag.x, drag.start[1] + e.clientY - drag.y]
  const next = moveCorner(corners.value, i, toImage(fit.value, target), bounds)
  if (next) { corners.value = next; touched = true }   // invalid → keep the last valid position
}
function onUp(e) {
  if (!drag || drag.id !== e.pointerId) return
  drag = null; dragIndex.value = -1
}
function onKey(i, e) {
  const d = KEYS[e.key]
  if (!d || busy.value) return
  e.preventDefault()
  const step = e.shiftKey ? 10 : 1
  const next = nudgeCorner(corners.value, i, [d[0] * step, d[1] * step], fit.value.scale, bounds)
  if (next) { corners.value = next; touched = true }
}

// ---- finish ----
async function done() {
  if (busy.value || !valid.value) return
  // freeze the quad now: a detection finishing during the frame below must not change what is warped
  runId++; detecting.value = false
  const quad = ordered.value.map(p => [p[0], p[1]])
  busy.value = true; error.value = ''
  try {
    await frame()   // let the busy overlay paint before the (synchronous) warp
    const size = targetSize(quad)
    const out = warpCard(canvasToImageData(props.source), quad, size)
    const blob = await imageDataToJpeg(out, 0.85)
    if (alive) emit('done', { blob, width: size.w, height: size.h })
  } catch (e) {
    console.warn('crop', e)
    if (alive) error.value = t('crop.failed')
  } finally { busy.value = false }
}
function cancel() { if (!busy.value && !closedEmitted) { closedEmitted = true; emit('cancel') } }
// the dialog was closed by the platform (e.g. a close request we could not prevent): reopen while warping, else cancel
function onClose() {
  if (!alive) return
  if (busy.value) { try { dlg.value?.showModal() } catch { dlg.value?.setAttribute('open', '') } }
  else cancel()
}

// ---- lifecycle ----
let ro = null
let prevOverflow = ''
function measure() {
  const el = stage.value
  if (!el) return
  box.w = el.clientWidth; box.h = el.clientHeight
}
onMounted(() => {
  prevOverflow = document.documentElement.style.overflow
  document.documentElement.style.overflow = 'hidden'   // no page scrollbar / scrolling behind the overlay
  try { dlg.value?.showModal() } catch { dlg.value?.setAttribute('open', '') }
  measure()
  if (typeof ResizeObserver === 'function') { ro = new ResizeObserver(measure); ro.observe(stage.value) }
  else window.addEventListener('resize', measure)
  nextTick(() => {
    drawView()
    // start on the first corner handle (keyboard users can adjust right away); Done gets focus once detection settles
    if (!interacted) stage.value?.querySelector('.handle')?.focus({ preventScroll: true })
  })
  runAuto(false)
})
onBeforeUnmount(() => {
  alive = false; runId++
  document.documentElement.style.overflow = prevOverflow
  ro?.disconnect(); window.removeEventListener('resize', measure)
})
</script>

<template>
  <dialog ref="dlg" class="crop" :aria-label="t('crop.title')" @cancel.prevent="cancel" @close="onClose"
    @pointerdown.capture="interacted = true" @keydown.capture="interacted = true">
    <header class="top">
      <h2 class="ttl">{{ t('crop.title') }}</h2>
      <p class="status" role="status" aria-live="polite">
        <span v-if="detecting" class="spin" aria-hidden="true" />
        <span v-if="detecting">{{ t('crop.detecting') }}</span>
        <span v-else-if="status" :class="{ note: status === 'crop.manual', warn: status !== 'crop.manual' }">{{ t(status) }}</span>
      </p>
    </header>

    <div ref="stage" class="stage">
      <canvas ref="view" class="view" aria-hidden="true"
        :style="{ left: fit.offsetX + 'px', top: fit.offsetY + 'px', width: fit.width + 'px', height: fit.height + 'px' }" />
      <svg class="quad" :width="box.w" :height="box.h" :viewBox="`0 0 ${box.w || 1} ${box.h || 1}`" aria-hidden="true">
        <path :d="shade" fill="rgba(0,0,0,0.55)" fill-rule="evenodd" />
        <polygon :points="poly" fill="none" :stroke="valid ? 'var(--accent-on-dark)' : 'var(--danger-on-dark)'" stroke-width="2" stroke-linejoin="round" />
      </svg>
      <button v-for="(p, i) in screen" :key="NAMES[i]" type="button" class="handle" :class="{ on: dragIndex === i }"
        :data-corner="NAMES[i]" :aria-label="t(labels[i])" aria-describedby="crop-keys"
        :style="{ left: p[0] + 'px', top: p[1] + 'px' }"
        @pointerdown="onDown(i, $event)" @pointermove="onMove(i, $event)" @pointerup="onUp" @pointercancel="onUp"
        @lostpointercapture="onUp" @keydown="onKey(i, $event)"><span class="dot" /></button>
      <canvas v-show="loupePos" ref="loupe" class="loupe" aria-hidden="true"
        :style="loupePos ? { left: loupePos.left + 'px', top: loupePos.top + 'px' } : null" />
      <div v-if="busy" class="busy" role="status"><span class="spin" aria-hidden="true" />{{ t('crop.working') }}</div>
    </div>
    <p id="crop-keys" class="visually-hidden">{{ t('crop.keys') }}</p>

    <p v-if="error" class="err" role="alert">{{ error }}</p>
    <footer class="bar">
      <div class="row">
        <button type="button" class="pill" :disabled="busy || detecting" data-act="auto" @click="auto">{{ t('crop.auto') }}</button>
        <button type="button" class="pill" :disabled="busy" data-act="full" @click="full">{{ t('crop.full') }}</button>
      </div>
      <div class="row">
        <button type="button" class="act ghost" :disabled="busy" data-act="cancel" @click="cancel">{{ t('crop.cancel') }}</button>
        <button ref="doneBtn" type="button" class="act primary" :disabled="busy || !valid" data-act="done" @click="done">{{ t('crop.done') }}</button>
      </div>
    </footer>
  </dialog>
</template>

<style scoped>
.crop {
  --accent-on-dark: #5B8CFF; --danger-on-dark: #FF6B60;
  position: fixed; inset: 0; z-index: 100; width: 100%; height: 100%; max-width: none; max-height: none; margin: 0; border: 0;
  padding: var(--safe-top) var(--safe-right) var(--safe-bottom) var(--safe-left);
  background: #0E1014; color: #FFFFFF; display: flex; flex-direction: column; overflow: hidden;
}
.crop:not([open]) { display: none; }
.crop::backdrop { background: #0E1014; }
.top { padding: 10px 16px 6px; display: flex; flex-direction: column; gap: 4px; min-height: 58px; }
.ttl { font-size: 17px; font-weight: 600; }
.status { min-height: 20px; font-size: 13px; line-height: 1.4; display: flex; align-items: center; gap: 8px; color: rgba(255, 255, 255, 0.8); }
.status .warn { color: #FFD479; font-weight: 600; }
.status .note { color: rgba(255, 255, 255, 0.65); }
.stage { position: relative; flex: 1; min-height: 0; touch-action: none; user-select: none; -webkit-user-select: none; overflow: hidden; }
.view { position: absolute; display: block; }
.quad { position: absolute; left: 0; top: 0; pointer-events: none; overflow: visible; }
.handle {
  position: absolute; width: 44px; height: 44px; margin: -22px 0 0 -22px; padding: 0; border: 0; background: transparent;
  border-radius: 50%; display: grid; place-items: center; touch-action: none; cursor: grab;
}
.handle.on { cursor: grabbing; }
.dot {
  width: 20px; height: 20px; border-radius: 50%; border: 2.5px solid #FFFFFF; background: var(--accent-on-dark);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.6); transition: transform 0.12s;
}
.handle.on .dot { transform: scale(1.25); }
.handle:focus-visible { outline: 2px solid #FFFFFF; outline-offset: 0; }
.loupe {
  position: absolute; width: 112px; height: 112px; border-radius: 50%; border: 3px solid #FFFFFF; pointer-events: none;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.6); background: #0E1014;
}
.busy {
  position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; gap: 10px;
  background: rgba(14, 16, 20, 0.6); font-size: 15px; font-weight: 600;
}
.spin {
  width: 16px; height: 16px; flex: none; border-radius: 50%; border: 2px solid rgba(255, 255, 255, 0.3); border-top-color: #FFFFFF;
  animation: spin 0.8s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin { animation-duration: 2.4s; } .dot { transition: none; } }
.err { margin: 0 16px; font-size: 13px; font-weight: 600; color: #FF8A80; }
.bar { padding: 8px 16px 12px; display: flex; flex-direction: column; gap: 10px; }
.row { display: flex; gap: 10px; }
.pill {
  flex: 1; min-height: 44px; border-radius: 22px; border: 1px solid rgba(255, 255, 255, 0.35); background: rgba(255, 255, 255, 0.12);
  color: #FFFFFF; font-size: 14px; font-weight: 500;
}
.act { flex: 1; min-height: 50px; border-radius: 14px; font-size: 16px; font-weight: 600; }
.act.ghost { border: 1px solid rgba(255, 255, 255, 0.35); background: transparent; color: #FFFFFF; }
.act.primary { border: 0; background: var(--accent); color: #FFFFFF; }
</style>

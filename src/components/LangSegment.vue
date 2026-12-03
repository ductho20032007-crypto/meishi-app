<script setup>
// Language segmented control: real radio inputs, labels styled as segments. The (transparent) radio covers its whole
// segment and the text span ignores pointer events, so a tap anywhere on the segment hits the radio itself.
import { useI18n } from 'vue-i18n'
import { LOCALES, setLocale } from '../i18n/index.js'

defineProps({ compact: { type: Boolean, default: false } })
const { t, locale } = useI18n()
const LABELS = { ja: '日本語', vi: 'Tiếng Việt', en: 'English' }
const name = `lang-${Math.random().toString(36).slice(2, 8)}`
</script>

<template>
  <fieldset class="seg" :class="{ compact }">
    <legend class="visually-hidden">{{ t('settings.lang') }}</legend>
    <label v-for="l in LOCALES" :key="l" class="seg-opt" :class="{ on: locale === l }" :lang="l">
      <input class="seg-input" type="radio" :name="name" :value="l" :checked="locale === l" @change="setLocale(l)" />
      <span class="seg-txt">{{ LABELS[l] }}</span>
    </label>
  </fieldset>
</template>

<style scoped>
.seg { margin: 0; border: 0; min-width: 0; display: flex; gap: 4px; padding: 4px; border-radius: 12px; background: var(--seg-bg); }
.seg.compact { gap: 2px; padding: 3px; }
.seg-opt {
  position: relative;
  flex: 1; min-width: 0; min-height: 44px; display: flex; align-items: center; justify-content: center;
  border-radius: 9px; color: var(--ink-2); font-size: 14px; font-weight: 500; cursor: pointer; white-space: nowrap;
}
.compact .seg-opt { flex: none; padding: 0 10px; font-size: 13px; }
.seg-opt.on { background: var(--surface); color: var(--ink); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1); }
.seg-input {
  position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; padding: 0;
  opacity: 0; cursor: pointer; appearance: none; -webkit-appearance: none; border: 0; border-radius: inherit;
}
.seg-txt { pointer-events: none; }
.seg-opt:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: 1px; }
</style>

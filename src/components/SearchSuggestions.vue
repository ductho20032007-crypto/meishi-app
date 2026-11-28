<script setup>
// Google Search Suggestions returned with grounded AI results (required by the grounding terms).
// The HTML comes from the API: shown only in an iframe sandboxed WITHOUT allow-scripts / allow-same-origin
// (links open in a new tab via allow-popups), never inserted into the page.
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { searchSuggestionsDoc } from '../lib/validationView.js'

const props = defineProps({ html: { type: String, default: '' } })
const { t } = useI18n()
const doc = computed(() => searchSuggestionsDoc(props.html))
</script>

<template>
  <figure v-if="doc" class="gss">
    <figcaption class="cap">{{ t('validate.ai.searchSuggestions') }}</figcaption>
    <iframe class="frame" :srcdoc="doc" sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer"
      :title="t('validate.ai.searchSuggestions')" loading="lazy" />
  </figure>
</template>

<style scoped>
.gss { margin: 0; display: flex; flex-direction: column; gap: 4px; }
.cap { font-size: 12px; color: var(--muted); }
.frame { width: 100%; height: 120px; border: 1px solid var(--line); border-radius: 10px; background: #FFFFFF; display: block; }
</style>

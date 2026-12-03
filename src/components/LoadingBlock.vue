<script setup>
// Placeholder shown until a screen's first local (Dexie) read resolved: grey blocks instead of "(no name)" /
// "not found" flashes. `photo` adds the card-image block (detail screen).
import { useI18n } from 'vue-i18n'
defineProps({ photo: { type: Boolean, default: false }, lines: { type: Number, default: 3 } })
const { t } = useI18n()
</script>

<template>
  <div class="loading" role="status" aria-busy="true" data-testid="loading">
    <span class="visually-hidden">{{ t('common.loading') }}</span>
    <div v-if="photo" class="sk photo" aria-hidden="true" />
    <div class="sk title" aria-hidden="true" />
    <div v-for="i in lines" :key="i" class="sk line" :style="{ width: `${88 - i * 14}%` }" aria-hidden="true" />
  </div>
</template>

<style scoped>
.loading { padding: 8px 16px 24px; display: flex; flex-direction: column; gap: 12px; }
.sk { border-radius: 10px; background: var(--seg-bg); animation: sk 1.2s ease-in-out infinite alternate; }
.photo { width: 100%; aspect-ratio: 91 / 55; border-radius: var(--radius-card); margin-bottom: 8px; }
.title { width: 55%; height: 26px; }
.line { height: 14px; }
@keyframes sk { from { opacity: 1; } to { opacity: 0.45; } }
@media (prefers-reduced-motion: reduce) { .sk { animation: none; } }
</style>

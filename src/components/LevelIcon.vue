<script setup>
// Validation level icon (ok / warn / error). With `field` it is a 44px button that opens the field's checks;
// without, a decorative/labelled image. 'unknown' and null render nothing.
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import Icon from './Icon.vue'

const props = defineProps({
  level: { type: String, default: null },
  field: { type: String, default: '' },     // label of the field (button mode)
  size: { type: Number, default: 18 }
})
defineEmits(['open'])
const { t } = useI18n()
const ICON = { ok: 'lvOk', warn: 'lvWarn', error: 'lvError' }
const shown = computed(() => !!ICON[props.level])
const label = computed(() => (props.field
  ? t('validate.iconLabel', { level: t(`validate.level.${props.level}`), field: props.field })
  : t(`validate.level.${props.level}`)))
</script>

<template>
  <button v-if="shown && field" type="button" class="lv-btn" :class="level" :aria-label="label" @click.stop.prevent="$emit('open')">
    <Icon :name="ICON[level]" :size="size" />
  </button>
  <span v-else-if="shown" class="lv" :class="level" role="img" :aria-label="label"><Icon :name="ICON[level]" :size="size" /></span>
</template>

<style scoped>
.lv-btn { width: 44px; height: 44px; flex: none; border: 0; background: none; border-radius: 10px; display: grid; place-items: center; padding: 0; }
.lv { display: inline-grid; place-items: center; flex: none; }
.ok { color: var(--ok); opacity: 0.55; }
.warn { color: #B26B00; }
.error { color: var(--danger); }
</style>

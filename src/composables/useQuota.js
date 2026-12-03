// Gemini daily-quota gate as shown in the UI: until (ISO) / text "… after HH:MM" (local time), null when open.
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { status } from '../stores/status.js'
import { localTime } from '../lib/quota.js'

export function useQuota() {
  const { t, locale } = useI18n()
  const until = computed(() => status.ocr?.quotaUntil || null)
  const time = computed(() => (until.value ? localTime(until.value, locale.value) : ''))
  const text = computed(() => (until.value ? t('banner.dailyQuota', { time: time.value }) : ''))
  // message for an error thrown by repo.reread / validateAi (kind 'daily_quota' carries `until`)
  const errorText = e => t('banner.dailyQuota', { time: localTime(e?.until || until.value, locale.value) })
  return { until, time, text, errorText }
}

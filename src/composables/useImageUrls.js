import { shallowRef, watch, onBeforeUnmount } from 'vue'
import { getApp } from '../services/app.js'

// useImageUrls(() => paths) -> shallowRef Map path -> object URL | null (null = could not be loaded).
// Images come from the local cache / GitHub (sync.getImage); URLs of paths no longer listed and all URLs on unmount
// are revoked.
export function useImageUrls(pathsFn) {
  const urls = shallowRef(new Map())
  let alive = true
  const loading = new Set()
  async function load(path) {
    loading.add(path)
    let blob = null
    try { blob = await getApp().sync.getImage(path) } catch (e) { console.warn('getImage', e?.kind || e) }
    loading.delete(path)
    const wanted = new Set(pathsFn() || [])
    if (!alive || !wanted.has(path)) return
    const next = new Map(urls.value)
    const old = next.get(path)
    if (old) URL.revokeObjectURL(old)
    next.set(path, blob ? URL.createObjectURL(blob) : null)
    urls.value = next
  }
  watch(() => (pathsFn() || []).join('\n'), () => {
    const wanted = new Set(pathsFn() || [])
    const next = new Map()
    for (const [p, u] of urls.value) {
      if (wanted.has(p)) next.set(p, u)
      else if (u) URL.revokeObjectURL(u)
    }
    urls.value = next
    for (const p of wanted) if (!next.has(p) && !loading.has(p)) load(p)
  }, { immediate: true })
  onBeforeUnmount(() => {
    alive = false
    for (const u of urls.value.values()) if (u) URL.revokeObjectURL(u)
    urls.value = new Map()
  })
  return urls
}

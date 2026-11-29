// One-shot message carried across a navigation (e.g. "Cards merged" shown on the kept card's detail page).
let msg = ''
export const setFlash = m => { msg = String(m || '') }
export const takeFlash = () => { const m = msg; msg = ''; return m }
// cards removed by an overwrite / merge in this session: their detail page (still in the history) goes to the list
const removed = new Set()
export const markRemoved = id => { if (id) removed.add(String(id)) }
export const wasRemoved = id => removed.has(String(id))

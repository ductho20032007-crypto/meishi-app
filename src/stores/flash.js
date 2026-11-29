// One-shot message carried across a navigation (e.g. "Cards merged" shown on the kept card's detail page).
let msg = ''
export const setFlash = m => { msg = String(m || '') }
export const takeFlash = () => { const m = msg; msg = ''; return m }

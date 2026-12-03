// Destructive storage call patterns scanned by storage-safety.test.js (shared so the counts can be regenerated).
// Regexes see text only: an aliased call (`const d = db.cards; d.clear()` is caught, but `const f = 'clear'; t[f]()`
// or a helper in node_modules is not) cannot be detected — reviews must still look for it.
export const PATTERNS = {
  delete: /\.delete\s*\(/g,                                    // Dexie table/collection/db delete, also Map/Set.delete
  bulkDelete: /\bbulkDelete\s*\(/g,
  bracketDelete: /\[\s*['"`](?:delete|clear|bulkDelete)['"`]\s*\]/g,
  collectionDelete: /toCollection\s*\(\s*\)\s*\.delete/g,
  clear: /\.clear\s*\(/g,                                      // Dexie table.clear(), also Map/Set.clear
  deleteDatabase: /\bdeleteDatabase\b/g,
  dexieDelete: /\bDexie\s*\.\s*delete\b/g,
  storageClear: /\b(?:localStorage|sessionStorage)\s*\.\s*clear\b/g,
  storageRemove: /\b(?:localStorage|sessionStorage)\s*\.\s*removeItem\b/g,
  clearKeys: /\bclearKeys\s*\(/g,
  cachesDelete: /\bcaches\s*\.\s*delete\b/g,
  swUnregister: /\.unregister\s*\(/g,
  dropStore: /\.deleteObjectStore\b|\bstores\s*\(\s*\{[^}]*:\s*null/g   // dropping a Dexie table in a version upgrade
}

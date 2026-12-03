# Meishi

A personal business-card (名刺 / danh thiếp) app: take a photo of a card, Gemini reads it, and the cards are browsed,
searched, checked and organised into company org charts. It is a Vue 3 PWA hosted on GitHub Pages. There is no backend:
data lives in IndexedDB on each device and syncs to a **private** GitHub repository (`meishi-data`: `cards/`, `companies/`,
`images/`).

Specs and plans: `docs/superpowers/specs/`, `docs/superpowers/plans/`.

## Development

```sh
npm ci
npm run dev            # Vite dev server
npm test               # Vitest (unit, component and v1-data compatibility tests)
npm run build          # production build into dist/
npm run preview        # serve dist/
```

Scripts that call real services read `.env.local` (see below):

```sh
npm run setup-link       # writes setup-qr.png (setup link for a phone; contains secrets)
npm run ocr-smoke        # one real Gemini OCR call on a fixture card
npm run validate-smoke   # one real AI-validation call (fictional company)
npm run repo-snapshot -- --out <file>                  # list meishi-data paths + SHAs (no contents)
npm run repo-snapshot -- --compare <file> [--out <file>]  # exit 1 if a previously existing file is missing/changed
```

Snapshots must be written **outside** this repository (the script refuses paths inside it); the default is the OS temp dir.

## Secrets

- Keys (GitHub fine-grained token for `meishi-data` only, Gemini API key) live in `.env.local`
  (`MEISHI_GITHUB_TOKEN`, `MEISHI_GITHUB_REPO`, `MEISHI_GEMINI_KEY`). It is git-ignored; never commit, print or paste it.
- Phones get the keys only through the setup link / QR (`npm run setup-link`); the app has no key input fields and keeps
  them in `localStorage` of that device. `setup-qr.png` is git-ignored: delete it after scanning.
- The build must not contain secrets: `dist/` must have 0 matches for `github_pat_`, `AQ.`, `AIza` and `MEISHI_`.
- The deploy workflow has no token and never reads or writes `meishi-data`.

## Data preservation (spec base §10)

No deploy, update or test may lose a saved card image or card data — neither in `meishi-data` nor unsynced on a device.

- Card / company JSON may only **gain** fields (with defaults when absent); never rename, remove or change the meaning
  of a field, never change the `cards/` `companies/` `images/` paths. `tests/compat/v1-data.test.js` runs JSON written
  by the v1 code (`tests/fixtures/data/v1/`) through the current code.
- IndexedDB: a schema change = `db.version(n+1).stores(...).upgrade(...)`; never drop a table.
  `tests/services/db-upgrade.test.js` opens a v1-created database (cards, images, outbox) with the current code.
- Nothing at start-up clears IndexedDB / localStorage: the only wipe is Settings → "Remove keys from this device"
  (confirmed, warns about unsynced changes). Guarded by `tests/compat/storage-safety.test.js`.
- The app requests `navigator.storage.persist()`; on iPhone/iPad add it to the Home Screen (Safari may otherwise delete
  site data after 7 days without a visit).
- A setup link for a different data repo never wipes unsynced data: it is blocked while the outbox or conflicts are
  non-empty ("Sync with the current keys first" / export), and clears the device only after a confirmation.
- E2E on the real repo only creates cards tagged `#e2e-test` and deletes only what that run created.

### Deploy checklist (every release)

1. `npm test` passes — including the old-data fixture tests (`tests/compat/`, `tests/services/db-upgrade.test.js`).
2. No migration removes a field or a table (review `src/services/db.js` and record shapes in the diff).
3. `npm run build`, then `dist/` contains 0 matches for `github_pat_`, `AQ.`, `AIza`, `MEISHI_`.
4. On every device: Sync now until Pending uploads = 0 and there are no conflicts.
5. Before deploying: `npm run repo-snapshot -- --out <temp>/before.json`.
6. Deploy (push to `main`; the workflow runs the tests again before publishing).
7. After deploying, open the app on a device that already has data, let the update apply and reload:
   compare "0 pending / no conflicts before and after; card count and images unchanged" (v1.1 counts pending uploads
   per card / company, v1 counted rows, so raw numbers differ), Settings shows "Persistent storage: Yes".
8. After deploying, open the app on EVERY device until it has reloaded to the new version (v1.1) before using
   overwrite / merge: a device still on v1 shows the new fields as conflicts and leaves previous images orphaned when it
   deletes a card.
9. After using it: `npm run repo-snapshot -- --compare <temp>/before.json` → every previously existing file is unchanged
   (only intended edits may differ — check each reported path).

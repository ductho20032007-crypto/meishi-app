# Meishi App v1.1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Auto-crop (perspective-corrected) card photos, local + Gemini/Google-Search validation of card fields, and duplicate-card detection with overwrite / merge / not-duplicate / link actions.

**Spec:** `docs/superpowers/specs/2026-11-27-crop-and-validate-design.md` (source of truth for behaviour, data shapes and check lists). Base spec: `2026-11-20-meishi-app-design.md`.

**Architecture:** Pure logic in `src/lib/*` (TDD, Vitest), side effects in `src/services/*` (repo/sync/gemini patterns already established), views in `src/views/*` + `src/components/*` following existing view patterns, tokens and i18n (3 locales, parity test). Branch `feat/v1.1`.

**Environment rules (all tasks):** run Vitest ONLY via PowerShell (`Set-Location C:\Users\LuatTV\Desktop\Work\meishi-app; npx vitest run`); `npm run build`; grep `dist/` for `github_pat_`, `AQ.`, `MEISHI_` → 0; never read `.env.local`; Playwright with stubbed GitHub/Gemini + FAKE keys unless the task says otherwise; commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

---

### Task 1: Crop geometry (pure)
**Files:** `src/lib/crop.js`, `tests/lib/crop.test.js`
- `orderCorners(points[4]) → [TL, TR, BR, BL]` (robust to any input order, rotated quads).
- `homography(src[4], dst[4]) → 3×3` (solve 8×8 linear system), `applyH(H, x, y)`.
- `targetSize(corners, { longSide = 1600, snap = 91/55, tolerance = 0.08 }) → { w, h }` — average opposite edge lengths, keep portrait if taller, snap ratio within tolerance.
- `warpCard({ data, width, height }, corners, { w, h }) → { data, width, height }` — inverse mapping with bilinear sampling on RGBA `Uint8ClampedArray` (pure, no DOM), white for out-of-bounds.
- `defaultCorners(width, height, inset = 0.06)`.
- Tests: ordering permutations; homography maps the 4 points exactly; warp of a synthetic image (coloured quad on grey) → output corners/centre pixel colours; snapping/portrait.

### Task 2: Card detection (OpenCV, lazy)
**Files:** `src/lib/detectCard.js`, `tests/lib/detectCard.test.js` (node env), `package.json` (`@techstark/opencv-js` pinned exact)
- `loadCv()` — dynamic `import('@techstark/opencv-js')`, resolves when runtime ready; memoised; rejects with `kind:'cv_unavailable'` on failure.
- `detectCard(imageData, cv) → { corners: [TL,TR,BR,BL] | null, confidence }` per spec (downscale ≤1000px, gray, blur, Canny, dilate, contours, approxPolyDP, largest convex quad ≥20% area; fallback minAreaRect; scale back). Free all Mats.
- Test with the 3 fixtures (decode PNG in Node via a small dev dependency such as `pngjs`, pinned): detected corners within 3% (of image diagonal) of the true card corners — derive true corners once by inspecting fixtures and hard-code them in the test with a comment.
- vite config: OpenCV in its own chunk (only imported by CaptureView path); raise workbox `maximumFileSizeToCacheInBytes` to cover it; ensure main bundle size unchanged (report sizes).
- **Done — deviations:** (1) `loadCv` imports `src/lib/opencvEntry.js` (ESM shim re-exporting only `default`), because opencv-js's `module.exports` is a Promise and its interop namespace is thenable, which breaks `await import()`; verified in Chromium from the prod build. `createCvLoader(importer)` exported for tests. (2) Under Vitest even a static import of opencv-js throws (runner awaits the thenable namespace), so the test loads it via Node `require` through `createCvLoader`. (3) OpenCV chunk is 15.6 MB (3.95 MB gzip) → **not precached** (`globIgnores`), runtime `CacheFirst` (cache `opencv`, maxEntries 2) instead, to avoid a forced ~16 MB download on install; offline after first Capture use. Cold init ≈5 s on desktop preview — Task 3 may want to warm `loadCv()` when Capture mounts. `LOW_CONFIDENCE = 0.5` (quad: 0.6–1.0, minAreaRect fallback ≤ 0.45).

### Task 3: CropEditor + Capture integration
**Files:** `src/components/CropEditor.vue`, `src/views/CaptureView.vue`, `src/lib/image.js` (add `fileToImageData`, `imageDataToJpeg`), i18n.
- Flow per spec §1: after picking a photo (front or back) → decode → detect (if cv loads within ~8 s, else skip) → CropEditor (image fit to screen, SVG quad, 4 draggable handles ≥44px with pointer events + keyboard nudge, loupe while dragging, buttons Auto / Full image / Done / Cancel) → warp → JPEG → existing preview (rotate still works on the cropped image) → thumbnail from cropped.
- Low confidence → default inset corners + hint "adjust the corners".
- Playwright: fixture → editor shows detected quad near the card → drag one corner → Done → saved front image has the card aspect (~1.65) and no desk border (sample corner pixels are near-white/card colour).

### Task 4: Local validation L1–L8
**Files:** `src/lib/validate.js`, `tests/lib/validate.test.js`, `src/services/repo.js` (+tests)
- `validateLocal(card, { locale }) → results[]` with codes L1–L8 exactly as spec table (messages as i18n keys + params, not literal text: `{ code, field, level, key, params, suggestion }`).
- Area-code table JP/VN per spec (small, in `src/data/areaCodes.js`).
- repo: compute `validation.local` in the OCR finalisation tx and in `updateCard`/`createCard`; mark `validation.ai.stale = true` when company-level fields change.
- merge policy: `validation` auto-resolved by newer `at` (add to `mergeRecords` internal fields) + test.
- **Done — notes/deviations:** (1) `validateLocal(card, _opts?)` — no locale needed (messages are `validate.*` i18n keys; L5 city names are params in the city's own language). Result `{ code, field, index?, level, key, params, suggestion }`; `index` is set for `emails` / `phones` entries (not L3). **Apply contract for Task 6:** `card[field] = suggestion`, or `card[field][index] = suggestion` when `index` is present (phone suggestions are whole `{ type, value }` objects; L7 rank suggestion is a number). Keys `validate.check.L1..L8` = short check names. (2) L1 OCR heuristics judge the domain only (local parts like `taro1985` are normal); `rn/m` is only flagged via the TLD (`.corn`) or when one swap makes the domain match the website (too common in real words otherwise). (3) L4: country = own `+81/+84` > other phones' prefix > address / company / name script > website/email TLD > number shape; when still ambiguous (e.g. `03…` 10 digits = Tokyo or VN 03x mobile) the phone is skipped. One L4 entry per phone (chars > prefix > digits > type > ok). (4) L5 VN table lists the codes of provinces merged into big cities in 07/2025 (e.g. TP.HCM = 028/0274/0254) to avoid false warnings. (5) L6 VN accepts 5 or 6 digits (5-digit codes since 2018; old 6-digit still printed); detected only after a keyword (Mã bưu chính / Postal code / ZIP) or as a trailing number in a VN address. JP bare `NNN-NNNN` only at the start of a JP-script address. (6) repo exports `withValidation(prev, next, t)` and `AI_FIELDS` (reuse in Task 5/7: overwrite/merge must call it). `updateCard` always recomputes `local` (new `at` each save). (7) After a field-level sync merge `validation.local` comes from the side with the newer `at`, so it may not reflect the merged fields until the next save — Task 6 should display results from `validateLocal(card)` computed live (cheap) and use the stored copy only for list badges, or recompute on pull.
- **Review fixes (fix commit):** `withValidation`, `AI_FIELDS`, `aiProjection(card)` (= exactly what an AI request may contain: companyRaw, website, email DOMAINS, address, office/fax values, deptPath — **Task 5 builds its request from it**) and `reconcileValidation(local, remote, merged)` now live in `src/lib/validationState.js` (repo, merge and sync import it). `ai.stale` = projection changed. `validation.local` is kept (with its `at`) when results are unchanged. `mergeRecords` recomputes `local` from the merged record (`at` = newest side, deterministic on both devices) and marks the winning `ai` stale when its side's projection differs from the merged record; sync "keep cloud" recomputes the same way and `sameRecord` ignores `validation.local` (no needless push). So note (7) above is resolved at the data level (UI may still compute live). Phones: labels (TEL/FAX/電話/携帯/ĐT/DĐ/Hotline…) and (代)/(直通)/(内線…)/(ext…) stripped; "TEL … / FAX …" in one value → `validate.L4.combined` warn whose **suggestion is an ARRAY of phones** (Apply = replace `phones[index]` by those items); 0800 not mobile; VN 1800/1900 service numbers valid; country = own prefix > address > other phones > company > TLD > shape, and a number invalid there but valid in its shape country is judged as that country; old VN 04/08 (08 only for HCMC office/fax) → `validate.L4.oldArea` warn with 024/028. L5: VN address city = last match, JP = first; JP number written with separators → first group is the exact code, unseparated numbers with nested prefixes (022/043/048/082/092) skipped. L8: ・ ･ ＝ = allowed in kana; katakana reading OK for a katakana/Latin name; ',' allowed in Latin names. L7: one-word dept inside a Latin title is not a repeat. L6 VN: trailing number not after số/No./ngõ… L1: Unicode (IDN) domain → `validate.L1.idn` warn.
- **Re-review fixes:** VN `oldArea` for 08 only when `08` is written as its own group (`(08) …`, `+84 8 …`) — `0838…`/`083 8…` follow the mobile rule; combined labels `TEL/FAX`, `電話・FAX`, `Tel & Fax`, `ĐT/Fax` = one office line; `03-1234-5678 / 5679` → `combined` warn with the tail expanded (`03-1234-5679`, same type); Latin title with nothing after the dept → deptInTitle suggestion null; IDN email with full-width dot → `idn` warn with the NFKC address as suggestion.

### Task 5: AI validation A1–A7
**Files:** `src/services/validateAi.js`, `tests/services/validateAi.test.js`, `src/services/repo.js` (+tests), `scripts/validate-smoke.mjs`
- Build request from company-level fields only (spec §2: companyRaw, website, email domains, address, office/fax phones, deptPath) — test that name/mobile/email local parts are never in the request body.
- Gemini `generateContent` with `tools: [{ googleSearch: {} }]`, JSON in text (fenced or bare) parsed + sanitised (levels ok|warn|error|unknown, codes A1–A7, sources from `groundingMetadata.groundingChunks[].web` merged with model URLs, https only), messages in UI locale; reuse `gemini.js` classifyError, fallback models, timeout.
- Queue: after successful OCR, enqueue an AI-validation job on the same serial queue (after pending OCR jobs); `repo.validateAi(id)` for the "Check again" button; busy/quota → `ai.status='pending'` retried by processPending; fatal → pause like OCR.
- `scripts/validate-smoke.mjs`: one real call with the JA fixture's OCR JSON (fictional company) → prints sanitized result (no secrets).

### Task 6: Validation UI
**Files:** `src/components/ValidationPanel.vue`, `src/components/ValidationSheet.vue`, DetailView, ListView, EditView, SettingsView, i18n.
- Detail: summary block + per-field level icons; tap → sheet with message, suggestion + Apply (`updateCard`), sources links (open in new tab, `rel="noopener"`), Check again, stale/pending states.
- List: small ❌/⚠️ badge. Edit: inline hint under fields with warn/error. Settings privacy note updated.

### Task 7: Duplicate detection + actions (logic)
**Files:** `src/lib/duplicates.js`, `tests/lib/duplicates.test.js`, `src/services/repo.js` (+tests), `src/lib/merge.js` (+tests)
- `findDuplicates(card, allCards)` per spec §3 (levels certain/likely/possible, reasons, exclusions).
- repo actions: `overwriteCard(oldId, newId)` (spec §3 option 0: keep old id, non-empty new fields win, tags union, memo join, met* from new, images replaced + old to `previousImages` as `images/<oldId>-prev-<n>.jpg`, `career` entry, reportsTo reset, new card deleted; all in one tx + outbox), `mergeCards(keepId, dropId, choices, { keepOldImage })`, `markNotDuplicate(a, b)`, `linkCards(a, b)` (symmetric), re-point other cards' `reportsTo` from dropped id.
- merge policy: union for `notDuplicateOf`, `linkedCards`, `previousImages`, `career` (key until+title+deptPath).

### Task 8: Duplicate UI
**Files:** `src/components/DuplicatePanel.vue`, `src/views/MergeView.vue` (route `/merge/:a/:b`), DetailView (duplicates block, "Career" + "Linked cards" sections, previous images), ListView (chip "Possible duplicates (n)" + badge), router, i18n.
- Overwrite is the suggested default when same company; confirm sheet summarises what changes (old → new title/dept).
- Playwright: two cards same email, second promoted (課長→部長, dept changed) → Overwrite → one card remains with new title, career shows old position, org chart shows new position; Merge flow; Not duplicate hides prompt; Link shows history.

### Task 9: Release
- Merge `feat/v1.1` → `main` (fast-forward), push, watch Deploy, smoke the deployed site (no keys → Welcome; with stubs not possible on prod → check assets/SW/opencv chunk 200), bump actions to versions without the Node-20 deprecation warning if available.
- Run `scripts/validate-smoke.mjs` once (real Gemini).

### Task 10: Data-preservation guards (spec base §10) — run BEFORE Task 9 release
**Files:** `tests/fixtures/data/v1/{cards,companies}/*.json` (+ images), `tests/compat/v1-data.test.js`, `src/services/settings.js` or `App.vue` (persist), `tests/services/db-upgrade.test.js`, `scripts/repo-snapshot.mjs`
- Fixture snapshot of v1-format data (copy shapes of real v1 cards: pending/done, with/without back image, companies with aliases/deptAliases/placeholders — fictional values). Test: current code (sync pull → repo → listing/orgChart/validate/duplicates) reads them without errors and without dropping fields; writing them back preserves every original key.
- New card fields in v1.1 (`validation`, `notDuplicateOf`, `linkedCards`, `previousImages`, `career`) have defaults when absent; test.
- If Dexie schema changes: `version(2)` + `upgrade()`; test that a v1 DB (cards + outbox items) upgraded keeps all rows and outbox.
- `navigator.storage.persist()` requested once after setup (ignore failures); Settings shows "Bộ nhớ bền vững: có/không" and the add-to-home-screen hint.
- `scripts/repo-snapshot.mjs [--compare file]`: lists `meishi-data` paths + SHAs via the GitHub API (token from .env.local, never printed) to a JSON file in the scratchpad; `--compare` reports missing/changed non-test files. Used before/after every E2E and deploy.
- Deploy checklist (spec §10) added to `README.md`.

### Task 11: Polish from v1 E2E (2026-11-27)
- Daily quota: when Gemini 429 body says per-day limit exceeded (RESOURCE_EXHAUSTED + "per day"/`PerDay` quota id) for all models → set `meta.geminiQuotaUntil` (next 00:00 America/Los_Angeles, i.e. Pacific midnight) and skip OCR/AI-validate jobs until then; Banner shows "Gemini daily quota used up — cards will be read after HH:MM". Tests.
- Cross-device OCR lock: before OCR, write `ocrLock: { device, at }` on the card (synced); other devices skip a card locked < 10 min ago by another device; lock cleared on finish/fail. `device` = random id in localStorage. Merge policy: newer `at` wins. Tests.
- DetailView/EditView: loading state until the first Dexie read resolves (no "(no name)/waiting" flash).
- Outbox count in Settings/Banner/List = number of distinct cards/companies pending (images grouped with their card).
- Offline Japanese font: rely on system JP fonts first in the font stack (`'Hiragino Sans','Yu Gothic UI','Noto Sans JP',…`) so missing subsets don't change layout; keep Google Fonts as enhancement.
- Language segment: visible span must not intercept pointer events (`pointer-events: none` on decorative span, label handles the tap).
- Re-run OCR smoke for VI/EN fixtures after quota reset.

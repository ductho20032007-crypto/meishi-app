# Meishi App v1.1 — Auto-crop, AI validation & duplicate detection (design)

Ngày: 2026-11-27 · Trạng thái: chờ duyệt · Bổ sung cho `2026-11-20-meishi-app-design.md`

## 1. Tự crop danh thiếp (nắn phối cảnh)

### Quyết định
- Tự tìm 4 góc **trên máy** bằng OpenCV.js + **khung 4 góc kéo chỉnh tay** ngay ở màn ② Chụp.
- **Chỉ lưu ảnh đã crop** (không lưu ảnh gốc lên repo).

### Luồng
1. Người dùng chụp/chọn ảnh → app downscale (cạnh dài 1000px) → `detectCard()` tìm tứ giác **có điểm cao nhất theo diện tích × độ gần tỉ lệ thẻ 91:55**.
2. Hiện `CropEditor`: ảnh + tứ giác 4 điểm kéo được (điểm chạm ≥ 44px, kính lúp nhỏ khi kéo).
   Nút: **Tự động** (chạy lại detect) · **Toàn ảnh** (4 góc = 4 góc ảnh) · **Xong**.
3. **Xong** → `warpCard()` nắn phối cảnh về hình chữ nhật → ảnh JPEG (cạnh dài 1600px, q 0.85) → preview như hiện tại
   (vẫn có Xoay 90°, Chụp lại, Mặt sau — mặt sau cũng qua CropEditor).
4. Có tứ giác → **luôn hiện tứ giác đó** (kể cả tin cậy < 0,5); tin cậy < 0,5 → kèm gợi ý "Kiểm tra lại 4 góc".
   Không tìm được tứ giác → khung mặc định lùi vào 6% mỗi cạnh + gợi ý "Kéo 4 góc tới mép danh thiếp".
   OpenCV được tải nền ngay khi mở màn Chụp; khi chọn ảnh chờ tối đa ~8 s — chưa sẵn sàng/lỗi → bỏ qua tự động,
   chỉ hiện ghi chú nhỏ (không báo lỗi), người dùng chỉnh tay. Kéo góc làm tứ giác không hợp lệ bị chặn (giữ vị trí hợp lệ cuối),
   góc luôn nằm trong ảnh; nút **Xong** khoá khi tứ giác không hợp lệ. Ảnh nguồn để nắn ≤ 2400px cạnh dài.

### Chi tiết kỹ thuật
- OpenCV.js: gói `@techstark/opencv-js` (pin version), **chỉ import động ở màn Chụp** (chunk riêng, không vào bundle chính);
  chunk OpenCV (~15.6 MB, ~4 MB gzip) **không precache** (tránh bắt mọi lần cài đặt tải ~16 MB);
  service worker cache lúc chạy (`CacheFirst`, cache `opencv`) khi mở màn Chụp lần đầu có mạng →
  **tự động nhận diện chỉ dùng offline được sau ít nhất một lần mở màn Chụp khi online**.
  Nếu OpenCV tải lỗi/quá thời gian (offline lần đầu) → bỏ qua tự động; **chỉnh tay luôn dùng được** (warp thuần JS).
- `detectCard(imageData)`: gray → GaussianBlur → Canny (ngưỡng theo median độ xám) → dilate → findContours → approxPolyDP
  (hoặc approx của bao lồi); chọn tứ giác lồi ≥ 20% ảnh **có điểm cao nhất theo diện tích × ratioScore** (độ gần 91:55,
  về 0 khi lệch ±30%); nếu bên trong có tứ giác nhỏ hơn (≥ 5%) rõ ràng giống thẻ hơn (thẻ đặt trên tờ giấy) → chọn tứ giác đó;
  nếu không có tứ giác, dùng `minAreaRect` của contour lớn nhất (nếu ≥ 20%, tin cậy ≤ 0,45).
  Tin cậy = ratioScore × độ khớp diện tích, ×0,5 nếu phủ > 95% ảnh / chạm mép ảnh / còn chứa tứ giác giống thẻ khác; < 0,5 = thấp.
- `orderCorners(pts)` → [TL, TR, BR, BL] (thuần, có test).
- `isValidQuad(corners, { width, height })`: lồi thật sự, không trùng/thẳng hàng góc, diện tích ≥ 1% ảnh;
  `warpCard` ném lỗi `kind: 'invalid_quad'` nếu không hợp lệ (CropEditor nên khóa nút **Xong** khi tứ giác không hợp lệ).
  Xoay > 45°: thẻ ngang được hiểu là thẻ dọc → người dùng bấm Xoay 90° sau khi crop.
- `warpCard(source, corners)`: **thuần JS** (homography 3×3 giải từ 4 cặp điểm + lấy mẫu bilinear) — không phụ thuộc OpenCV,
  nên chỉnh tay vẫn chạy khi OpenCV không tải được. Kích thước đích: trung bình độ dài 2 cặp cạnh đối; nếu tỉ lệ cách
  91:55 (≈1.655) trong ±8% thì snap về 91:55; giữ hướng dọc nếu tứ giác cao hơn rộng (名刺 dọc).
- Thumbnail tạo từ ảnh đã crop.

## 2. Kiểm tra tính đúng đắn (Validate)

### Quyết định
- **Nhóm L (trên máy)**: luôn tự chạy sau OCR và mỗi lần lưu thẻ.
- **Nhóm A (Gemini + Google Search)**: tự chạy sau OCR (xếp hàng sau OCR, cùng hàng đợi tuần tự) + nút **Kiểm tra lại**.
- **Không tra cứu thông tin cá nhân**: chỉ gửi trường cấp công ty cho AI.
- Kết quả chỉ là **gợi ý** — không bao giờ tự sửa; người dùng bấm "Áp dụng".

### Điểm kiểm tra nhóm L (thuần, `src/lib/validate.js`)
| Mã | Trường | Kiểm tra |
|---|---|---|
| L1 | emails | Định dạng hợp lệ; nghi lỗi OCR: `rn`/`m`, `0`/`o`, `1`/`l`, `,` thay `.`, khoảng trắng, ký tự toàn khổ |
| L2 | emails ↔ website | Domain email trùng (hoặc là subdomain/parent) domain website trên thẻ |
| L3 | emails | Các email trên cùng thẻ cùng domain |
| L4 | phones | Số chữ số đúng theo quốc gia (JP 10–11, VN 10; +81/+84 được chuẩn hoá); loại số khớp đầu số (JP 070/080/090, VN 03/05/07/08/09 = mobile) |
| L5 | phones ↔ address | Mã vùng khớp thành phố (bảng nhỏ: JP 03 Tokyo, 06 Osaka, 052 Nagoya, 011 Sapporo, 092 Fukuoka, 045 Yokohama, 075 Kyoto, 078 Kobe…; VN 024 Hà Nội, 028 TP.HCM, 0236 Đà Nẵng, 0225 Hải Phòng, 0292 Cần Thơ…) — chỉ cảnh báo khi cả hai đều nhận diện được |
| L6 | address | Mã bưu điện đúng định dạng (JP `〒?\d{3}-?\d{4}`, VN 6 số nếu có) |
| L7 | title ↔ rank / deptPath | rank khớp từ điển (nếu chức danh có trong từ điển); chức danh không lặp phần phòng ban |
| L8 | name / nameKana / nameLatin | kana chỉ gồm hiragana/khoảng trắng; Latin chỉ chữ cái Latin + dấu; tên không chứa số/ký hiệu |

### Điểm kiểm tra nhóm A (`src/services/validateAi.js`)
Dữ liệu gửi đi: `companyRaw`, `website`, **domain** của các email (không gửi phần trước @), `address`,
số **office/fax** (không gửi số mobile), `deptPath`. Không gửi tên người, mobile, ảnh.

| Mã | Trường | Kiểm tra |
|---|---|---|
| A1 | company | Công ty có tồn tại; tên chính thức (pháp nhân, cách viết chuẩn) |
| A2 | website | Có phải website chính thức của công ty |
| A3 | emails (domain) | Domain email có phải domain công ty đang dùng |
| A4 | address | Địa chỉ tồn tại; khớp trụ sở/chi nhánh công bố; mã bưu điện khớp địa chỉ |
| A5 | phones (office/fax) | Khớp số đại diện/chi nhánh công bố |
| A6 | deptPath | Phòng ban có trong cơ cấu công khai (không tìm thấy = `unknown`, không phải lỗi) |
| A7 | các trường trên | Nghi đọc nhầm OCR + gợi ý sửa |

Gemini: `tools: [{ googleSearch: {} }]`, yêu cầu trả JSON (parse từ text nếu model không cho dùng `responseSchema` kèm tool);
nguồn lấy từ `groundingMetadata.groundingChunks` (+ URL model trích). Thông điệp viết theo ngôn ngữ giao diện hiện tại.
Lỗi dùng chung phân loại của `gemini.js` (busy/quota → để lại chạy sau; auth/region/bad_request → tạm dừng hàng đợi như OCR).

### Mô hình dữ liệu (card)
```json
"validation": {
  "local": { "at": "ISO", "results": [ { "code": "L2", "field": "emails", "level": "warn", "message": "...", "suggestion": null } ] },
  "ai": { "at": "ISO", "model": "gemini-…", "status": "done|pending|error", "error": null, "stale": false,
          "results": [ { "code": "A4", "field": "address", "level": "ok|warn|error|unknown", "message": "...",
                          "suggestion": "...|null", "value": "...|null", "sources": [ { "title": "...", "url": "https://..." } ] } ],
          "sources": [ ... ], "hasSearchEntryPoint": true, "searchEntryPoint": "<HTML Google Search Suggestions>|null" }
}
```
- `level`: `ok` ✅ · `warn` ⚠️ · `error` ❌ · `unknown` (không đủ thông tin, không hiển thị như lỗi).
- `validation` là trường do app quản lý: khi xung đột đồng bộ → tự chọn bản có `at` mới hơn (không hiện trong hộp thoại xung đột).
- Sửa các trường liên quan (company/website/emails/address/phones/deptPath) → `ai.stale = true` (không tự chạy lại để tiết kiệm quota); `local` tính lại ngay.

### Giao diện
- ③ Chi tiết: khối **"Kiểm tra"** dưới tên: tóm tắt (vd "1 lỗi · 2 cảnh báo · kiểm tra AI 27/11 22:10"), trạng thái đang kiểm tra / cũ (stale), nút **Kiểm tra lại**.
  Mỗi dòng trường có biểu tượng mức; chạm → sheet: thông điệp, gợi ý + nút **Áp dụng** (→ `updateCard`), link nguồn.
  - Kết quả L luôn tính **trực tiếp** `validateLocal(card)` khi hiển thị (bản lưu có thể chậm sau đồng bộ). Đếm/biểu tượng: L + A **không stale**
    (`unknown` không tính là vấn đề); sheet hiện cả A stale kèm ghi chú.
  - Áp dụng (có xác nhận cũ → mới, rồi toast): L — trường đơn `card[field] = suggestion`, mảng có `index` → thay phần tử (số điện thoại = object,
    gợi ý là MẢNG → thay phần tử đó bằng các phần tử của mảng), L7 → `rank`. A — company → `companyRaw`, website, address: thay trực tiếp;
    emails/phones/deptPath chỉ khi `value` khớp một phần tử: emails → đổi **domain** của mọi email có domain = `value` (giữ phần trước @),
    phones → phần tử có số đã làm sạch = `value`, deptPath → cấp bằng `value`; còn lại chỉ hiện gợi ý dạng chữ.
  - Văn bản AI (message/suggestion/title) là dữ liệu không tin cậy: chỉ hiển thị dạng text; link chỉ https, `target="_blank" rel="noopener noreferrer"`.
  - **Google Search Suggestions** (điều khoản grounding của Google bắt buộc hiển thị): `validation.ai.searchEntryPoint` = `renderedContent`
    (tối đa 32 KB UTF-8, lớn hơn → bỏ, `hasSearchEntryPoint` vẫn true), hiển thị trong khối Kiểm tra và trong sheet có kết quả AI, bên trong
    `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" srcdoc>` (KHÔNG allow-scripts / allow-same-origin; thêm `<base target="_blank">`
    và CSP `script-src 'none'`), cao cố định 120px, nhãn "Google Search suggestions".
- ① Danh sách: huy hiệu ❌/⚠️ nhỏ trên dòng thẻ có lỗi/cảnh báo (L trực tiếp + A không stale, nhớ theo `updatedAt`); chip lọc **"Cần kiểm tra (n)"**.
- ④ Sửa: dòng cảnh báo ngắn dưới trường có `warn`/`error` (L tính trực tiếp trên form; chỉ chữ, không có nút Áp dụng).
- ⑦ Cài đặt: cập nhật ghi chú quyền riêng tư (thông tin công ty — tên, website, domain email, địa chỉ, số văn phòng/fax, phòng ban — được kiểm tra bằng Gemini qua Google Search; dữ liệu cá nhân không gửi).

## 3. Phát hiện danh thiếp trùng

### Căn cứ (thuần, `src/lib/duplicates.js`, chạy trên máy, không tốn quota)
| Mức | Dấu hiệu | Ý nghĩa |
|---|---|---|
| `certain` | Trùng **email** (lowercase, trim) | Cùng người |
| `certain` | Trùng **số di động** chuẩn hoá (bỏ `-`/khoảng trắng/ngoặc; `+81 90…`→`090…`, `+84 9…`→`09…`) | Cùng người |
| `likely` | Trùng **họ tên** chuẩn hoá (bỏ khoảng trắng, NFKC, bỏ dấu tiếng Việt, lowercase) **và** cùng `companyId` | Cùng người (có thể đổi chức danh) |
| `likely` | Trùng **nameKana** hoặc **nameLatin** chuẩn hoá **và** cùng `companyId` | Cùng người (kanji có thể bị OCR sai) |
| `possible` | Trùng họ tên chuẩn hoá nhưng **khác công ty** | Có thể chuyển việc hoặc trùng tên |

Không dùng số office/fax (dùng chung cả công ty). Bỏ qua cặp đã đánh dấu "không phải trùng" hoặc đã liên kết.
`findDuplicates(card, allCards)` → `[{ id, level, reasons: ['email'|'mobile'|'name+company'|'kana+company'|'latin+company'|'name'] }]`, sắp theo mức.

### Xử lý
- Tính lại khi OCR xong, khi sửa thẻ, khi pull dữ liệu mới (tính động từ danh sách thẻ, không lưu kết quả).
- ③ Chi tiết: khối **"Có thể trùng với"**: thẻ kia (thumbnail, tên, công ty, ngày chụp, lý do), 4 lựa chọn:
  0. **Ghi đè** (gợi ý mặc định khi cùng công ty — người đó chuyển bộ phận / thăng chức) → một chạm, không cần chọn từng trường:
     - Giữ **thẻ cũ** (cùng `id`, nên `reportsTo` của người khác, liên kết, lịch sử vẫn đúng); thông tin của **thẻ mới hơn**
       (theo ngày gặp `metAt`, rồi `createdAt`) ghi đè lên: mọi trường thông tin trên danh thiếp có giá trị ở thẻ mới
       (deptPath, title, rank, phones, emails, address, website, nameKana, nameLatin, companyRaw, ocrSnapshot…) thay giá trị cũ;
       trường thẻ mới để trống thì giữ giá trị cũ. `tags` hợp nhất, `memo` nối, `metAt`/`metPlace` lấy của thẻ mới.
     - Ảnh mặt trước/sau của thẻ mới thay ảnh của thẻ cũ (cùng đường dẫn `images/<oldId>-front.jpg`); ảnh cũ chuyển thành
       `images/<oldId>-prev-<n>.jpg` và ghi vào `previousImages`.
     - Chức vụ cũ được lưu vào **`career`** của thẻ: `{ until: <metAt thẻ mới>, companyId, deptPath, title, rank, image }`
       → ③ hiện mục **"Quá trình công tác"** (vd: 2025-04 営業本部 第一営業部 課長 → 2026-11 営業本部 部長).
     - `reportsTo` của thẻ cũ được đặt lại về tự suy ra (vị trí mới); thẻ mới bị xoá (transaction + outbox).
     - Sơ đồ tổ chức tự cập nhật theo vị trí mới.
  1. **Gộp** → màn so sánh 2 cột: mặc định giữ **thẻ mới hơn** làm chính; với mỗi trường khác nhau chọn giá trị (mặc định: giá trị của thẻ chính, trường trống lấy từ thẻ kia); `tags` hợp nhất, `memo` nối hai đoạn; tuỳ chọn **giữ ảnh cũ** → ảnh mặt trước thẻ bị gộp chuyển thành `images/<keepId>-prev-<dropId>.jpg` và ghi vào `card.previousImages`. Thẻ còn lại bị xoá (qua `deleteCard`, cùng transaction + outbox). `reportsTo` của người khác trỏ tới thẻ bị xoá được trỏ sang thẻ chính.
  2. **Không phải trùng** → thêm id vào `notDuplicateOf` của **cả hai** thẻ.
  3. **Cùng người, giữ cả hai** (đổi chức danh / chuyển công ty) → thêm id vào `linkedCards` của cả hai; ③ hiện mục **"Lịch sử danh thiếp"** liệt kê các thẻ liên kết theo ngày chụp.
- ① Danh sách: chip lọc **"Nghi trùng (n)"** (thẻ có ít nhất một ứng viên `certain`/`likely`) + huy hiệu nhỏ trên dòng.
- ⑥ Sơ đồ tổ chức: không đổi (thẻ liên kết ở công ty cũ vẫn hiện ở công ty cũ).

### Dữ liệu (card)
`notDuplicateOf: string[]`, `linkedCards: string[]`, `previousImages: string[]`,
`career: [{ until, companyId, deptPath, title, rank, image }]` (mặc định `[]`).
Khi xung đột đồng bộ: các mảng này hợp nhất (union; `career` theo khoá `until+companyId+title+deptPath`) như `tags`.
**Lưu ý:** union không có xoá — nếu sau này thêm "bỏ liên kết" / "bỏ đánh dấu không trùng" thì cần tombstone (vd `unlinked: [{ id, at }]`), nếu không thiết bị khác sẽ hợp nhất lại mục đã xoá.
**Lưu ý (merge):** các trường union có thể giữ lại id của thẻ đã bị xoá, hoặc mất một liên kết được thêm đồng thời trên thiết bị khác trong lúc merge; UI lọc bỏ các id không còn tồn tại (không hiển thị thẻ thiếu).
Bổ sung sau review Task 7: chỉ thẻ đã đọc xong (`status: 'done'`, không `rereadFrom`) mới được ghi đè vào / gộp đi (`kind: 'pending'`);
Ghi đè **hợp nhất** phones/emails (thẻ mới trước, bỏ trùng theo giá trị chuẩn hoá) và lấy deptPath + title cùng nhau từ thẻ mới;
entry `career` có thêm `replaced: { name?, nameKana?, nameLatin?, companyRaw?, address?, website? }` (giá trị cũ bị thay); khi công ty/bộ phận/chức danh không đổi mà vẫn có giá trị bị thay → entry `{ kind: 'info', until, image, replaced }` (entry không có `kind` = đổi vị trí);
Gộp mặc định giữ ảnh cũ (mặt trước **và** sau của thẻ bị gộp → `images/<keepId>-prev-<n>.jpg`).
Trùng email: không tính địa chỉ chung (info@, sales@ …) và email/di động dùng chung bởi > 5 thẻ; trùng email mà hai họ tên khác nhau → `likely`.

## 4. Ngoài phạm vi
Tra cứu thông tin cá nhân; tự sửa dữ liệu; lưu ảnh gốc; crop bằng Gemini; tự gộp trùng không hỏi.

## 5. Kiểm thử
- Trùng: bảng ví dụ cho từng căn cứ (email khác hoa/thường, `+81 90-1234-5678` vs `09012345678`, tên có/không khoảng trắng,
  tên tiếng Việt có/không dấu, kana, cùng tên khác công ty), loại trừ `notDuplicateOf`/`linkedCards`; `overwriteCard` (giữ id cũ, trường trống không xoá giá trị cũ, ảnh mới thay +
  ảnh cũ vào previousImages, career ghi chức vụ cũ, reportsTo reset, thẻ mới bị xoá + outbox, sơ đồ tổ chức đổi vị trí); `mergeCards` (chọn trường,
  tags/memo, ảnh cũ, xoá thẻ phụ + outbox, trỏ lại `reportsTo`), link/not-duplicate ghi đối xứng; merge đồng bộ union 3 mảng.
- Unit: `orderCorners`, homography + `warpCard` (ảnh tổng hợp: tứ giác biết trước → kiểm tra điểm ảnh góc/tâm), snap tỉ lệ,
  từng check L1–L8 (bảng ví dụ đúng/sai), parse/sanitize kết quả AI (JSON trong text, mức không hợp lệ, nguồn), luồng repo
  (validate sau OCR, stale khi sửa, lỗi quota giữ pending, chính sách merge `validation`).
- `detectCard` chạy với 3 ảnh fixture trong Node (OpenCV.js chạy được trong Node) → góc nằm trong sai số 3% so với góc thật.
- Playwright (stub GitHub/Gemini): chụp → CropEditor → kéo góc → Xong → ảnh crop; chi tiết hiển thị kết quả kiểm tra, Áp dụng gợi ý.
- Gọi Gemini thật 1 lần cho validate với fixture JA (thông tin hư cấu → kỳ vọng A1 `unknown`/`warn`, không crash).

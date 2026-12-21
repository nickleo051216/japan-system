# 買家 API 合約（Buyer API Contract）v1.8（變更紀錄到 v2.6）

LIFF 買家前台（獨立 repo `japan-front-end-system`）與 japan-system 後端之間的**唯一邊界**。
前台照這份呼叫，後端照這份實作。兩邊任何一邊要改，先改這份文件。

- 參考實作：`scripts/buyer-contract-server.js`（記憶體版，供前台開發）
- 合約測試：`scripts/buyer-contract.test.js`（47 項，換網址即可驗證真後端）

---

## 1. 共通規則（沿用 japan-system I-02）

| 項目 | 規則 |
|---|---|
| 路徑 | `/api/v1/{resource}/{action}`，只用 GET（讀）與 POST（寫） |
| 網域 | 前台部署在 `japan-front-end-system.vercel.app`，以相對路徑呼叫 `/api/v1`，由前台的 `vercel.json` rewrites **反向代理**到後端。瀏覽器視為同網域，**後端不需開 CORS** |
| 回應 | 一律 `{ "ok": bool, "data": any, "error": { "code", "message" } \| null }` |
| 身分 | `Authorization: Bearer <liff.getIDToken()>`（`/health` 除外，公開），後端向 LINE 驗證後取 `sub` 當 `line_user_id`。**前端不傳 userId** |
| 冪等 | 所有 POST 帶 `Idempotency-Key`；同一把 key 重送回傳第一次的結果，不重複執行 |
| 錯誤 | `message` 是可直接顯示給客人的繁中句子；5xx 一律「系統忙碌中，稍後再試」，不外露技術細節 |
| 時間 | ISO 8601 字串（UTC） |
| 金額 | 台幣整數；日幣稅込為數字，可為 `null`（待報價） |

### HTTP 狀態與錯誤碼

| 狀態 | 用途 | 錯誤碼 |
|---|---|---|
| 400 | 輸入格式錯 | `BAD_NAME` `BAD_QTY` `BAD_IMAGE` `BAD_FILE_NAME` `BAD_SRC` `BAD_URL` `BAD_INVOICE` `BAD_TAX_ID` `BAD_PICKUP` `PICKUP_INCOMPLETE` `INVOICE_INCOMPLETE` `BAD_LAST5` `BAD_PAYWAY` `BAD_PHONE` `BAD_CARRIER` `BAD_NICKNAME` `EMPTY_CART` `BAD_JSON` `BAD_PRICE` `TOO_LONG` |
| 401 | 未登入／token 失效 | `UNAUTHENTICATED`；LINE ID Token 過期是 `TOKEN_EXPIRED`（v2.4b：前台重新取 ID Token 再打一次，不用叫客人重開） |
| 403 | 無權限 | `SUSPENDED`（棄單達上限，預設 1 次）`FORBIDDEN` |
| 404 | 找不到 | `NOT_FOUND` `CART_NOT_FOUND` `ORDER_NOT_FOUND` `STATEMENT_NOT_FOUND` |
| 409 | 業務規則不允許 | `SOLD_OUT` `DEADLINE_PASSED` `NOT_EDITABLE` `NOT_CONFIRMED` `NOT_QUOTED` `NOT_SPLITTABLE` `ILLEGAL_TRANSITION` `ALREADY_PAID` `NICKNAME_TAKEN` `CART_LOCKED` `NOT_LOCKED` `CANCEL_REJECTED` `OCR_PENDING` `CANCEL_PENDING` `CART_ALREADY_ORDERED` |
| 5xx | 伺服器錯誤 | `INTERNAL`（前台只對 5xx 與網路錯誤自動重試） |

---

## 2. 端點一覽（47 個）

| # | 方法 | 路徑 | 用途 | 備註 |
|---|---|---|---|---|
| 0 | GET | `/health` | 後端健康狀態 | **公開、不需 token**。回 `{ status: "ok\|degraded\|down", db:{up,latency_ms}, detail }`；前台啟動時先打，`down` 顯示維護畫面不再打其他 API。`detail` 對外應為 `null` |


| # | 方法 | 路徑 | 用途 | 對應資料表 |
|---|---|---|---|---|
| 1 | GET | `/me/profile` | 會員資料 | members |
| 2 | POST | `/me/update` | 改暱稱、電話、取貨門市、地址、載具 | members |
| 3 | GET | `/home/summary` | 首頁一次取回：店家、團次、價目表、喊單、待辦 | settings, batches, price_table, broadcast |
| 4 | GET | `/cart/list` | 購物車（pending＋confirmed） | cart_items |
| 5 | POST | `/cart/add-text` | 文字下單 | cart_items |
| 6 | POST | `/cart/add-image` | 拍照下單（交給 n8n OCR） | cart_items |
| 7 | POST | `/cart/confirm` | 確認品項（可多筆） | cart_items |
| 8 | POST | `/cart/update` | 修改品項並確認 | cart_items |
| 9 | POST | `/cart/set-qty` | 改數量 | cart_items, broadcast |
| 10 | POST | `/cart/remove` | 移除（喊單品項記棄單） | cart_items, members, broadcast |
| 11 | POST | `/broadcast/shout` | 喊單（呼叫 DB 函式 `shout()`） | broadcast, cart_items |
| 12 | POST | `/broadcast/waitlist` | 排／取消候補 | restock_watch |
| 13 | GET | `/wishes/list` | 許願清單 | wishlist |
| 14 | POST | `/wishes/create` | 許願（照片／連結／文字） | wishlist |
| 15 | POST | `/wishes/to-cart` | 已報價許願加入購物車 | wishlist, cart_items |
| 16 | POST | `/wishes/keep` | 保留到下一團 | wishlist |
| 17 | POST | `/wishes/remove` | 刪除許願 | wishlist |
| 18 | POST | `/orders/checkout` | 結帳成立訂單 | orders, order_items, cart_items |
| 19 | GET | `/orders/list` | 我的訂單（**既有端點，買家只看自己的**） | orders, order_items |
| 20 | GET | `/orders/detail` | 訂單明細（既有端點） | orders… |
| 21 | POST | `/orders/split-request` | 申請／取消先出貨 | orders.split_shipped |
| 22 | POST | `/orders/received` | 我已收到（v2.5 起**前台已不使用**，端點保留相容） | orders（已出貨→已送達） |
| 23 | GET | `/shipments/track` | 物流貨態 | shipments |
| 24 | GET | `/statements/list` | 對帳單＋未結算彙總 | statements, orders |
| 25 | POST | `/statements/report-transfer` | 銀行轉帳回報末五碼 | statements |
| 26 | POST | `/statements/pay-init` | 信用卡／ATM／LINE Pay 付款初始化 | statements, payments |
| 27 | GET | `/wishes/board?sort=hot\|new` | 許願牆（店家審核過的公開許願，v1.5） | wishlist, wish_votes, broadcast |
| 28 | POST | `/wishes/plus` | 我也想要 +1／取消（v1.5） | wish_votes |
| 29 | POST | `/wishes/share` | 自己的許願改公開／不公開（v1.5） | wishlist |
| 30 | POST | `/ship-requests/create` | 申請併單／拆單（v1.6；v1.7 加寄送方式 `pickup`） | ship_requests |
| 31 | GET | `/ship-requests/list` | 我的出貨申請（v1.6） | ship_requests, ship_groups |
| 32 | POST | `/ship-requests/cancel` | 取消審核中的申請（v1.6） | ship_requests |
| 33 | POST | `/staff/join` | 輸入店主給的邀請碼成為員工（v1.6，選做） | staff_invites, members |
| 34 | GET | `/inbox/list` | 站內通知中心（v1.6，跟 LINE 通知同一份） | notification_outbox |
| 35 | GET | `/inbox/unread-count` | 未讀則數（v1.6） | notification_outbox |
| 36 | POST | `/inbox/read` | 標成看過（v1.6） | notification_outbox |
| 37 | POST | `/wishes/budget` | 設／改／清我的許願預算（v1.8） | wish_budgets |
| 38 | GET | `/wishes/decisions` | 我的預算自動處理紀錄（v1.8） | wish_decisions |
| 39 | POST | `/wishes/decide` | 報價在預算中間：要／不要（v1.8） | wish_decisions, cart_items |
| 40 | POST | `/wishes/auto-cancel` | 取消預算內自動保留（付款前）（v1.8） | wish_decisions, cart_items |
| 41 | POST | `/statements/early` | 提前結帳：現在就開一張對帳單（v1.8） | statements, orders |
| 42 | GET | `/me/checkout-prefs` | 我的結帳偏好（v1.8） | members.checkout_prefs |
| 43 | POST | `/me/checkout-prefs` | 改結帳偏好（v1.8） | members.checkout_prefs |
| 44 | POST | `/cart/cancel-request` | 已鎖定的品項申請取消（v2.3，027） | cart_items |
| 45 | GET | `/logistics/config` | 綠界物流有沒有開、可選哪些超商、收件人姓名規則（v2.6，029） | settings |
| 46 | POST | `/logistics/map-init`（同一支也叫 `/logistics/cvs-map`） | 開綠界電子地圖選門市（v2.6，029） | logistics_map_sessions |

所有端點**只回傳該 `line_user_id` 自己的資料**，不能透過參數查別人的。

---

## 3. 資料形狀

### CartItem
```json
{ "cart_id": "C-…", "source": "text|image|broadcast|wish|reorder", "ref": "BC-0913-002 | ocr_temp_… | W-104 | null",
  "name": "Pigeon 奶瓶", "name_ja": "", "jpy_taxed": 1000, "price_twd": 400, "qty": 2,
  "ai_confidence": "high|medium|low", "status": "pending|confirmed",
  "price_trusted": true, "price_edited_by_buyer": false,
  "note": "", "file_name": null, "image_url": null, "created_at": "…",
  "locked": false, "cancel_status": null, "cancel_note": null }
```
- v2.3（027）：`locked` = 已確認（已經送到小幫手的採買清單），客人不能自己移除或修改，要申請取消。`cancel_status`：`null`｜`requested`（等店主處理）｜`rejected`（店主拒絕，`cancel_note` 是店主寫的原因）。店主同意的品項直接從購物車消失（status 變 removed）。
- `price_twd` 由後端依 `price_table` 級距換算；`jpy_taxed` 為 `null` 或超出級距時為 `null`（待現場報價）
- `source=broadcast` 建立時即為 `confirmed`；其餘建立時為 `pending`

### Order
```json
{ "order_id": "ORD-…", "batch": "T-260913", "status": "待確認|已報價|已購買|已到貨|已出貨|已送達|缺貨|已取消",
  "payment_status": "待付款|待官方確認|已核對", "paid": false,
  "total_twd": 1940, "ship_fee_twd": 70, "split_shipped": false, "statement_id": null,
  "ship_group_id": null, "parent_order_id": null,
  "pickup": "7-11 板橋文化門市", "pickup_addr": "…", "invoice": "手機載具 /AB12+3C", "note": "", "created_at": "…",
  "items": [ { "item_id": "…", "name": "…", "qty": 1, "jpy_taxed": 2519, "unit_price_twd": 890,
               "item_status": "待採買|採買中|已到貨|缺貨", "source": "text", "image_url": "https://…（簽名網址）|null" } ],
  "status_log": [ { "to_status": "待確認", "ts": "…" } ],
  "shipments": [ { "shipment_id": "…", "carrier": "tcat|cvs711|cvsfami", "tracking_no": "…", "shipped_at": "…", "eta": "…",
                   "status": "shipped|arrived_store|picked_up|returned" } ],
  "logistics": null } // v2.6（029）：有綠界寄件單時是物件，見 §4.0 第 6 項
```

訂單進度（v2.5，028）：`待確認`（等店家報價）→ `已報價`（報好價、等採買）→ **`已購買`**（全部品項在日本買到了，還沒回台灣）→ `已到貨`（回到台灣，等出貨）→ `已出貨` → `已送達`。另有終點 `缺貨`、`已取消`。
- `已購買` 是自動的：整張單的品項都買到時由後端轉。`已到貨` 改成店家回台後手動標記（以前買齊就直接變已到貨）。
- 028 還沒在正式庫執行前，後端照舊直接轉 `已到貨`，所以前台兩種都要能顯示。
- 品項的 `item_status` 不變：買到了仍是 `已到貨`（指「這一項買到了」），看整張單在哪裡請看訂單的 `status`。

### Statement
```json
{ "statement_id": "STMT-…", "order_ids": ["ORD-…"], "total_amount": 1940,
  "payment_status": "待付款|待官方確認|已核對", "payway": "credit|atm|linepay|bank|null",
  "last_five_matched": null, "created_at": "…", "paid_at": null,
  "invoice_no": null, "invoice_at": null, "v_account": null }
```

---

## 4. 逐項規格

### 1. `GET /me/profile`
回 members 一列：`member_no line_user_id nickname display_name status role phone cvs_brand cvs_store_id cvs_store_name cvs_addr home_addr carrier shout_drops bound_at created_at`
- `member_no` = 會員編號，格式 `HB-` 加 5 位數字（例：`HB-00012`），照加入順序由資料庫自動配號，超過 99999 照樣往上長（`HB-100000`）。**畫面上顯示會員編號，不要顯示 `line_user_id`**（2026-09-24 新增）
- 另外回兩個喊單資格欄位（v1.3，2026-10-13 新增）：
  - `drops_limit` = 目前的棄單上限，店主在後台設定，預設 `1`。前台「喊單信用」頁照這個數字寫，**不要寫死次數**
  - `shout_suspended` = `shout_drops >= drops_limit`，`true` 時喊單會被 `403 SUSPENDED` 擋下
  - 恢復資格：客人的對帳單**全部付清**時，後端自動把 `shout_drops` 歸零；店主也可以在後台手動恢復。原本「連續兩團正常完成結帳，紀錄自動歸零」的規則**已不存在**
- `POST /me/update` 的回傳也帶這兩個欄位

### 2. `POST /me/update`
可更新欄位：`nickname phone cvs_brand cvs_store_id cvs_store_name cvs_addr home_addr carrier`（未帶的不動）
- `nickname` 空白 → `BAD_NICKNAME`；跟別人重複（不分大小寫）→ `409 NICKNAME_TAKEN`（2026-12-07）
- `phone` 去掉「-」和空白後不符 `^09\d{8}$` → `BAD_PHONE`；存純數字 10 碼（2026-12-07）
- `carrier` 手機條碼 `^/[0-9A-Z.+-]{7}$` 或自然人憑證 `^[A-Z]{2}\d{14}$`（2026-12-07），都不是 → `BAD_CARRIER`
- 回：更新後的會員資料

### 3. `GET /home/summary`
```json
{ "shop": { "name", "bank_name", "bank_code", "bank_account", "bank_holder", "bank_ready", "payment_deadline_days", "bulky_add_min", "bulky_add_max", "statement_days",
            "ship_fee": { "cvs": 70, "home": 120 }, "ship_free": { "cvs": 2500, "home": null }, "show_trip_card": null, "next_statement_date": "2026-11-30" },
  "batch": { "batch", "name", "region", "close_at", "buy_at", "back_at", "ship_at", "stage" },
  "price_table": [ { "jpy_taxed_max": 429, "twd": 180 } ],
  "broadcast": [ { "send_id", "name", "jpy_taxed", "price_twd", "quantity", "remaining", "deadline_at", "note", "image_url",
                   "listed_at": "2026-11-25T03:00:00.000Z", "images": ["https://…簽名網址"], "sizes": ["90","100"],
                   "open": true, "waitlisted": false } ],
  "todo": { "unpaid_statements": 1, "pending_cart": 0, "inbox_unread": 2 } }
```
- `open` = 尚有餘量 且 未過截止時間
- `waitlisted` = 此會員是否已排該項候補
- `image_url` = 喊單商品照片，**15 分鐘有效的簽名網址**（2026-11-09 起；沒有照片時是 `null`）。過期了重抓 `/home/summary` 就會拿到新的
- v1.6 每日連線＋1：
  - `listed_at` = 上架時間。前台依**台灣日期**分組。
  - `images` = 這件商品的照片，最多 4 張，每張都是 15 分鐘的簽名網址。第 1 張就是 `image_url`；沒有照片時是 `[]`。
  - `sizes` = 尺寸選項，例如 `["90","100","110"]`；`null` 表示這件不用選尺寸。各尺寸**共用**同一個 `remaining`。
  - 回傳範圍：開著的喊單全部回；截止或搶完的只回**上架 7 天內**的（前台顯示「已截止／可候補」）。最多 200 筆，新的在前。
- `bank_holder` = 收款戶名，店主在後台設定；空字串時前台不顯示戶名（新增欄位）
- `bank_ready` = 銀行名稱、代碼、帳號三者都有值才是 `true`；`false` 時前台引導改用信用卡／ATM（見 §8 #5）
- `ship_fee` = 台灣端運費（台幣），店主在後台設定；結帳實收用同一個來源。前台結帳頁請顯示這個值，不要寫死（新增欄位，舊前台忽略即可）
- `next_statement_date`（v1.6）= 下一次自動結算的台灣日期 `YYYY-MM-DD`（含今天）；店主關掉自動結算時是 `null`。`statement_days` 沒設定時回 `15,月底`
- `show_trip_card`（v1.5.2）= 首頁團卡要不要顯示，店主在後台「店家與收款設定」選：`true` 一律顯示、`false` 一律隱藏、`null` 自動（前台照有沒有開團自己決定，跟以前一樣）
- `ship_free` = 滿額免運門檻（台幣，v1.3 新增）。**看單張訂單的商品小計（不含運費）**，小計 ≥ 門檻就免運；`null` = 這種取貨方式沒有免運。前台可用 `門檻 − 小計` 顯示「再買 NT$xxx 免運」；實收運費以結帳回傳的 `ship_fee_twd` 為準

### 5. `POST /cart/add-text`
請求 `{ name, jpy_taxed?, qty, note?, source?: "reorder" }` → 回 CartItem（pending）

### 0. `GET /health`
公開端點。前台在 `boot()` 第一步呼叫；`status==="down"` 時顯示維護畫面並中止其餘請求。
**`detail` 對外必須為 `null`**——它會揭露「後台密碼未設定」「尚無成員」等內部狀態。

### 6. `POST /cart/add-image`
請求 `{ file_name, orig_name, mime, data }`（data 為 base64 data URL）
- `file_name` 必須符合 `^ocr_temp_[0-9a-z]{8}_\d{15}\.(jpg|png|webp|heic)$`（userId 末 8 碼＋15 碼時間戳），否則 `BAD_FILE_NAME`
- 圖片上限 3 MB（前台先壓縮；Vercel 單一請求 4.5 MB，base64 會膨脹約 1.33 倍）
- 後端存 Supabase Storage 的**私有** bucket（照片可能含個資），交給 n8n 辨識；**先回 pending、低信心、價格 null 的 CartItem**，辨識完成由 n8n 回寫。`image_url` 是 15 分鐘有效的簽名網址
- **辨識完成的通知方式：輪詢（已定案 2026-09-22，前端已實作）**
  - 前台在收到回應後，若 `ocr_done == false`，每 **4 秒**重打 `GET /cart/list`，最多 **40 次（約 2.5 分鐘）**（2026-09-24 由 15 次放寬：n8n 每分鐘領一次工作）
  - 判定完成：`ocr_done == true`（後端已提供）。`ocr_done == true` 但 `price_twd == null` 代表 AI 認不出來或重試用完，請客人自行填寫
  - 頁面切到背景時暫停輪詢；品項被移除或已下單則停止；超過上限提示客人自行填寫，不再輪詢
  - 後端不需要推播管線
- **2026-11-26（v1.8.1）辨識狀態：請改用 `ocr_status`＋`ocr_message`**（`ocr_done` 照舊保留）：

  | `ocr_status` | 意思 | `ocr_message`（直接顯示） |
  |---|---|---|
  | `none` | 不是拍照下單 | `null` |
  | `pending` | AI 辨識中 | 「AI 辨識中，通常 1～2 分鐘」 |
  | `done` | 辨識完了，品名／價格是 AI 自動填的 | 價格沒認出來：「價格沒認出來，請自己填，或等店家報價」；信心不高：「AI 自動填的，有錯請直接改」；很確定：`null` |
  | `failed` | 沒辨識出來（AI 失敗 5 次、照片沒存到、或上傳超過 15 分鐘還沒結果） | 「照片沒辨識出來，請自己填品名和價格，或等店家報價」 |

  - 上傳時 `note` 是「AI 辨識中，完成後自動更新」。不是辨識中了，後端回傳的 `note` 會換成上面那句，**前台不要自己寫死「辨識中」**。
  - AI 信心低也會先把猜到的品名填進 `name`（例如「嬰兒奶瓶（品牌看不清楚）」），客人要改再改。
  - 辨識完成前 `name` 一律是「拍照下單」（不再存相機檔名 `orig_name`；舊資料顯示時也會換掉）。
  - 輪詢照舊：`ocr_done == true`（＝`ocr_status` 不是 `pending`）就停。

### 7. `POST /cart/confirm`
請求 `{ cart_ids: [] }` → 回 `{ confirmed: [], skipped: [] }`（只有 pending 的會被改）
- **v2.4（2026-12-21）**：拍照下單 AI 還在辨識（`ocr_status: "pending"`）的不能確認。只送這一件 → `409 OCR_PENDING`「AI 還在辨識這張照片，好了再確認」；一次送好幾件 → 這幾件跳過，其他照常確認，`skipped: [{ cart_id, code: "OCR_PENDING", reason }]`。辨識失敗（`ocr_status: "failed"`）的照舊可以確認（待現場報價）。

### 8. `POST /cart/update`
請求 `{ cart_id, name?, jpy_taxed?, price_twd?, qty?, note? }`
- **v2.4c（2026-12-21）**：價格只在客人真的改價時才動 —— 帶 `jpy_taxed` → 照價目表重算 `price_twd`；帶 `price_twd`（台幣，正整數）→ 直接用、`jpy_taxed` 清空；兩個都沒帶 → 價格維持原樣（以前會用空的日幣重算，AI 讀到台幣價的照片一改數量就變 NT$0）。
- 狀態改 confirmed、信心改 high；**例外**：AI 還在辨識的拍照品項，只改數量／備註不會自動確認（等辨識完）。
- 金額不是 1～1,000,000 的整數 → `400 BAD_PRICE`；品名最多 120 字、備註 300 字（超過截掉）
- 喊單品項 → `409 NOT_EDITABLE`

### 9. `POST /cart/set-qty`
請求 `{ cart_id, qty }`；喊單品項增量需扣 `broadcast.remaining`（不足 → `409 SOLD_OUT`），減量回補

### 10. `POST /cart/remove`
請求 `{ cart_id }` → 回 `{ cart_id, shout_drops, drops_limit, shout_suspended }`
- **v2.3（027）**：`locked: true`（已確認）的品項 → `409 CART_LOCKED`「已送給小幫手採買，要取消請按『申請取消』」。`/cart/update`、`/cart/set-qty` 一樣擋（喊單改內容照舊先回 `NOT_EDITABLE`）。只有還沒確認的品項可以自己移除。
- 喊單一喊就是確認過，所以喊單也要申請取消；店主同意時餘量回補、照舊算一次棄單。

### 10b. `POST /cart/cancel-request`（v2.3，027）
請求 `{ cart_id, reason? }`（帶 Idempotency-Key；`reason` 最多 200 字）→ 回更新後的 CartItem（`cancel_status: "requested"`）
- 還沒確認的品項 → `409 NOT_LOCKED`（直接 `/cart/remove` 就好）；已經在等處理的再送一次 → 回目前的 CartItem；店主拒絕過的 → `409 CANCEL_REJECTED`「店家已決定不取消，有問題請私訊店家」（不能再申請）。前台的 Idempotency-Key 用 `cancel:<cart_id>`。
- 通知店主（後台站內通知＋LINE）。店主同意 → 品項移除、LINE 通知客人（`path=cart`）；拒絕 → `cancel_status: "rejected"`、`cancel_note`、LINE 通知客人。
- 027 還沒在正式庫跑時：`locked` 一律 `false`（照舊可以自己移除），這支回 `503 NOT_READY`。
- 喊單品項：餘量回補 ＋ `members.shout_drops + 1`（同一交易）
- 取消喊單前，前台可以提醒客人「取消後會暫停喊單資格」（`shout_drops + 1 >= drops_limit` 時）

### 11. `POST /broadcast/shout`
請求 `{ send_id, qty }` → 回 `{ granted, remaining, rank, cart_item }`（`rank`：這位客人是第幾位喊這一單，數字）
- **必須呼叫資料庫函式 `shout()`**（列鎖＋原子扣量），不得在程式端讀→算→寫
- 餘量 0 → `409 SOLD_OUT`；過截止 → `409 DEADLINE_PASSED`；棄單達上限（`drops_limit`，預設 1）→ `403 SUSPENDED`，訊息會寫實際次數與恢復方式
- 同一會員同一喊單已在購物車 → 數量累加到同一筆（v1.6：同一個尺寸才合併，不同尺寸各一筆）
- v1.6 尺寸：請求多收 `size`。
  - 喊單有 `sizes` 時一定要帶：沒帶 → `400 SIZE_REQUIRED`；不在選項裡 → `400 BAD_SIZE`。訊息都會列出可以選的尺寸。
  - 喊單沒有 `sizes` 時，帶了也會被忽略。
  - `cart_item.size`、訂單 `items[].size` 會記住客人選的尺寸，理貨照這個裝。

### 12. `POST /broadcast/waitlist`
請求 `{ send_id, on: bool }` → 回 `{ send_id, waitlisted }`

### 14. `POST /wishes/create`
請求 `{ src: "photo|link|text", item_name?, ref_url?, quantity, note?, file_name?, data? }`
- `link` 需 `http(s)://` 開頭 → 否則 `BAD_URL`；`text` 需 `item_name`；`photo` 需 `file_name`＋`data`
- 建立時 `wish_status = 待處理`
- v1.5：
  - 多收 `public: true`（預設 false）→ `wall_status = pending`，等店家審核才上許願牆。
  - v1.5.2：照片許願沒填品名時，品名先是「照片許願」，後端會送 AI 辨識（跟拍照下單同一條 n8n 流程），認出來就改成商品名（通常 1–2 分鐘）。前台不用改，下次讀 `/wishes/list` 就是新品名。客人或店家改過名的不會被 AI 蓋掉。
  - 照片許願的圖存進私有 Storage（`wish/<wish_id>.<副檔名>`，路徑不含 LINE user ID），`picture` 回 15 分鐘簽名網址。上限 3 MB，格式 JPG／PNG／WebP／HEIC，否則 `BAD_IMAGE`。
  - 許願的回傳（`/wishes/list`、`create`、`keep`、`to-cart`、`share`）多三個欄位：
    - `wall_status`：`private`（只有自己）／`pending`（等店家審核）／`public`（在牆上）／`hidden`（店家收下來了）
    - `votes`：別人按 +1 的人數
    - `broadcast_send_id`：店家把這則開成喊單時的喊單編號，沒有就 `null`

### 15. `POST /wishes/to-cart`
請求 `{ wish_id, qty? }` → 回 `{ wish, cart_item }`；非「已報價」→ `409 NOT_QUOTED`；許願改為「已下單」
- v2.3：`qty` 1～99（沒帶用許願時填的數量），不在範圍 → `400 BAD_QTY`。加進購物車的品項是已確認（`locked: true`）。
- v2.3：同一個許願已經有**還沒確認**的購物車品項 → 合併數量（上限 99），不新增，回應 `merged: true`；那筆已經鎖定 → 另外新增一筆（`merged: false`）。已下單的許願（有報價）也可以再加。

### 27. `GET /wishes/board?sort=hot|new`（v1.5 許願牆）
回店家審核通過（`public`）的許願，最多 100 則。`hot`（預設）依想要人數排，`new` 依上牆時間排。
```json
[{ "wish_id": "W_…", "item_name": "阿卡將 限定口水巾", "item_name_ja": null, "brand": null, "ref_url": null,
   "picture": "https://…簽名網址（15 分鐘）", "votes": 2, "wants": 3, "voted": true, "mine": false,
   "quote_twd": null,
   "broadcast": { "send_id": "BC-1110-001", "price_twd": 600, "remaining": 3, "deadline_at": "…" },
   "wall_at": "2026-11-10T02:36:00.000Z" }]
```
- `votes` 是按 +1 的人數，`wants` = `votes + 1`（加上許願的人），畫面顯示「N 人想要」用 `wants`。
- **不回任何身分資訊**：沒有 `line_user_id`、暱稱、會員編號、備註。客人之間看不到彼此。
- `mine`：這則是我許的（不能對自己 +1）。`quote_twd` 只在 `mine` 而且已報價時才有值。
- 品名是「照片許願」而且 `picture` 是 `null` 的許願不列（v1.5.1，後端排除，前台不用再自己過濾）。店家放上牆時可以補品名，所以牆上的 `item_name` 可能跟客人當初填的不同。
- `broadcast` 不是 `null` → 店家已經開成喊單，按鈕改成「去搶」，呼叫既有的 `/broadcast/shout`。喊單截止或搶完後，這則會自動從牆上消失。

### 28. `POST /wishes/plus`（v1.5）
請求 `{ wish_id, on?: bool }`（`on` 預設 true；false＝取消）→ 回 `{ wish_id, voted, votes, wants }`
- 一人一票，重按不會多算。
- 不在牆上（未審核、被收下來、已刪除）→ `404 NOT_FOUND`；自己的許願 → `409 OWN_WISH`。
- 看不懂的許願（品名是「照片許願」而且沒有照片）不會出現在 27，也不能 +1（`404`）。v1.5.1

### 29. `POST /wishes/share`（v1.5）
請求 `{ wish_id, public: bool }` → 回許願（同 14 的形狀）
- `true`：`private` → `pending`（要重新審核）。已是 `pending`／`public` 不變。
- `false`：立刻從牆上下來（`private`）。之前別人按的 +1 會保留，下次上牆還在。
- 店家收下來的（`hidden`）客人不能自己再放上去 → `409 HIDDEN_BY_SHOP`。
- 只能改自己的許願，別人的 → `404`。

### 18. `POST /orders/checkout`
- **v2.4（2026-12-21）**：帶到的品項裡有 `cancel_status: "requested"`（申請取消、店家還沒處理）→ `409 CANCEL_PENDING`「有品項正在申請取消，等店家處理後再結帳」，`error.details.cart_ids` 列出是哪幾件。不會自動排除，訂單不成立。

請求：
```json
{ "cart_ids": ["C-…"], "pickup": { "type": "cvs|home" },
  "invoice": { "type": "carrier|donate|tax", "carrier": "/AB12+3C", "tax_id": "12345678" }, "note": "" }
```
- 任一品項非 confirmed → `409 NOT_CONFIRMED`；統編非 8 碼 → `BAD_TAX_ID`
- 台灣端運費：由店主在後台「店家與收款設定」填（`settings.ship_fee_cvs` / `ship_fee_home`），未填時暫定超商 70、宅配 120（金額 `[待確認]`，業主決定）
- 滿額免運：商品小計（不含運費）≥ `settings.ship_free_cvs` / `ship_free_home` 時運費為 0（v1.3）。還沒定價的品項以 0 計；之後店家報價補上價錢，運費會照同一規則重算
- 取貨地址從會員資料帶入（前台不傳地址，避免竄改）
- v1.8：`pickup`、`invoice`、`note` 沒帶時，用客人的結帳偏好（第 42 項）補。`invoice` 多收 `donate_code`（捐贈碼）、`company`（統編的公司抬頭），訂單的 `invoice` 文字會寫成「捐贈發票 168001」「統編 12345678 好好股份有限公司」。
- 成立：`status=待確認`、`payment_status=待付款`、品項 `item_status=待採買`、購物車品項移出
- **v2.5（2026-12-21）自動報價**：每一項都 `price_trusted: true`、而且店家沒關 `shop.auto_quote` → 回應的 `status` 直接是 **`已報價`**（`status_log` 多一筆「待確認 → 已報價」，原因「價格已確認，自動報價」），運費照取貨方式和免運門檻算好，客人會收到一則報價 LINE（`quoted`）。前台看到 `已報價` 可以顯示「訂單成立，可以現在結帳」。任何一項不可信 → 照舊 `待確認`。
- **同一 Idempotency-Key 重送只成立一張**

### 21. `POST /orders/split-request`
請求 `{ order_id, on }`；僅「已報價／已到貨」且**部分品項已到貨**時可申請 → 否則 `409 NOT_SPLITTABLE`
（v1.6 起建議改用第 30 項拆單申請：店主核准後真的拆出子訂單、產生出貨單。這支保留相容。）

### 30. `POST /ship-requests/create`（v1.6 併單／拆單）
- 併單 `{ kind:"merge", order_ids:[…2～10 張], ship_to_order_id?, note? }`：都要是自己的、「已報價」、「已購買」（v2.5）或「已到貨」、還沒在出貨單裡。
  `ship_to_order_id` 是寄送地址用哪一張（預設第一張），回傳的 `order_ids` 會把它排第一。
- 拆單 `{ kind:"split", order_id, item_ids?, note? }`：訂單「已報價」、挑的品項都「已到貨」、至少留一項之後寄；不帶 `item_ids` = 已到貨的全部先寄。
- **寄送方式（v1.7，兩種申請都可以帶，選填）** `pickup`：
  ```json
  { "type": "cvs", "brand": "7-11", "store_id": "991182", "store_name": "板橋文化門市", "addr": "新北市板橋區…" }
  { "type": "home", "addr": "新北市板橋區文化路一段 100 號 5 樓" }
  { "type": "cvs" }   // 只帶 type → 用會員資料的預設門市／宅配地址（跟結帳同一套）
  ```
  - 超商：一定要有 `store_name`（2026-12-07 起只有 `store_id` 不算）；都沒帶 = 用會員預設門市（`brand`、`addr` 也一起用預設），會員預設也沒有門市名稱 → `PICKUP_INCOMPLETE`。
  - 宅配：`phone`（09 開頭 10 碼，`-` 和空白不算）、`addr` 必填。**v2.4c（2026-12-21）收件人不再必填**：沒帶就用會員的 `recipient_name` → LINE 顯示名稱 → 暱稱（結帳、出貨申請、結帳偏好一致）。
  - 不帶 `pickup` = 沿用訂單原本的寄送方式（跟 v1.6 一樣）。客人想順便改會員預設，請另外呼叫 `/me/update`。
  - 錯誤：`400 BAD_PICKUP`（不是物件或 type 不是 cvs／home）、`400 PICKUP_INCOMPLETE`（`error.details.missing` 列出缺的欄位：`store`（v2.4c 起，原本是 `store_name`）｜`phone`｜`addr`；`recipient` 已不會出現）。
  - 核准後：併單＝出貨單和底下每張單都改寄這裡；**超商↔宅配換了**，第一張單（這一箱）的運費照新方式重算（只有待付款、沒進對帳單才改）。
    拆單＝先寄的子訂單寄這裡，先寄運費照新方式算；母單剩下的品項照原地址。LINE 通知會寫「寄到：…」。
  - 前台不用再把「改宅配到府（地址…）」寫在 `note` 開頭；`note` 照存、照顯示。
- 回 ShipRequest：`{ request_id, kind, kind_zh, status, status_zh, order_ids, item_ids, pickup, pickup_text, note, decision_note, created_at, decided_at, ship_group }`
  - `pickup`（v1.7）：解析後的寄送資訊 `{ type, brand, store_id, store_name, addr, from_default }`（宅配只有 `type, addr, from_default`）；沒選是 `null`。
    `from_default:true` = 用的是會員預設。存的是申請當下的值，會員之後改預設也不會變。
  - `pickup_text`（v1.7）：一行字，例如「超商取貨 7-11 板橋文化門市」「宅配到府 新北市…」；沒選是 `null`。
  - `status`：`pending`（審核中）→ `approved`／`rejected`，或客人 `cancelled`
  - `ship_group`（核准後）：`{ ship_group_id, status:"待出貨|已出貨", order_ids, pickup_type, pickup, pickup_addr, created_at, orders:[{ order_id, status, total_twd, ship_fee_twd }] }`
    - `pickup_type`（v1.7）：`cvs`／`home`。`pickup` 是門市名稱（超商）或「宅配到府」，`pickup_addr` 是地址。
- 錯誤：`400 BAD_KIND／TOO_FEW_ORDERS／TOO_MANY_ORDERS／BAD_SHIP_TO／BAD_PICKUP／PICKUP_INCOMPLETE`、`404 ORDER_NOT_FOUND／ITEM_NOT_FOUND`、
  `409 NOT_QUOTED／NOT_MERGEABLE／ALREADY_GROUPED／NOT_SPLITTABLE／ITEM_NOT_ARRIVED／NOTHING_LEFT／ALREADY_REQUESTED`
- 核准後的金額變化：併單＝第一張保留運費，其他「待付款且沒出對帳單」的運費歸 0（總額跟著減）；拆單＝子訂單 `order_id` 加 `-A`，
  狀態「已到貨」，總額＝先寄品項＋先寄運費（母單已付款或已出對帳單則不收運費）。審核結果用 LINE 通知（`ship_request`）。

### 31. `GET /ship-requests/list`
回自己的 ShipRequest[]，新的在前，最多 50 筆。

### 32. `POST /ship-requests/cancel`
請求 `{ request_id }`；只有 `pending` 能取消，否則 `409 ALREADY_DECIDED`。

### 33. `POST /staff/join`（v1.6 邀請碼，選做）
請求 `{ code }`（8 碼英數，大小寫、空格、`-` 都接受）→ 回 `{ role:"helper|packer", role_zh, nickname, member_no, next }`。
錯誤：`400／404 INVITE_INVALID`、`409 INVITE_EXPIRED／INVITE_REVOKED／INVITE_USED_UP／ALREADY_STAFF`、`429 TOO_MANY_ATTEMPTS`（一小時輸錯 10 次）。
這支回應不進冪等快取。成功後請客人改用後台登入（同一個 LINE 帳號）。

### 34. `GET /inbox/list?limit=30&before=`（v1.6 站內通知中心）
回 `{ items:[InboxItem], unread, next_before }`，新的在前；`limit` 1～50；下一頁把 `next_before` 帶進 `before`（`null` = 沒有了）。
InboxItem：`{ notif_id, kind, title, text, body, path, order_id, statement_id, created_at, read, read_at }`
- `text` 與 LINE 推播相同；`body` 去掉網址與「👉」引導行，畫面用；`path` ∈ `orders|stmt|wish|live|cart`
- `path`（v1.7 全部種類對齊，LINE 文案的連結也是同一個）：

  | 種類 | path |
  |---|---|
  | `quoted` 訂單報價 | `orders` |
  | `quoted` 許願報價 | `wish` |
  | `out_of_stock` 訂單缺貨 | `orders` |
  | `out_of_stock` 許願現場缺貨 | `wish` |
  | `transfer_verified` 收到款項 | 對帳單 → `stmt`；單張訂單 → `orders` |
  | `payment_received` 刷卡成功、`statement` 對帳單 | `stmt` |
  | `shipped` 出貨、`ship_request` 出貨申請 | `orders` |
  | `wish_broadcast` 許願開喊單 | `live` |
  | `bought` 小幫手買到了 | 加進訂單 → `orders`；放進購物車 → `cart` |
  | `bought` 訂單在日本買齊了（v2.5，028）：「你訂的〇〇已經在日本買到囉，回台後會再通知你」 | `orders` |
  | `arrived` 訂單到台灣了（v2.5，028） | `orders` |
  | `wish_auto` 許願預算自動處理（v1.8） | 自動保留 → `cart`；略過／在中間 → `wish` |
  | `payment_reminder` 逾期付款提醒（v1.8） | `stmt` |
- 資料來源就是 LINE 通知佇列：LINE 沒送達也看得到

### 35. `GET /inbox/unread-count`
回 `{ unread }`。`/home/summary` 的 `todo.inbox_unread` 是同一個數字（016 還沒跑時為 `null`）。

### 36. `POST /inbox/read`
請求 `{ notif_ids:[…最多 200] }` 或 `{ all:true }` → 回 `{ marked, unread }`。只會改到自己的通知；都沒帶 → `400 BAD_REQUEST`。

### 37～40. 許願預算（v1.8，022）
客人許願或按 +1 時可以設兩個數字（都選填、至少一個；都要 > 0；`auto_buy_max` ≤ `reject_above`，否則 `400 BAD_BUDGET`）：

| 欄位 | 意思 |
|---|---|
| `auto_buy_max` | 報價 **≤** 這個數 → 自動幫我買（放進購物車、已確認、數量 1） |
| `reject_above` | 報價 **>** 這個數 → 自動略過（不買、不再問） |
| 中間的 | 照舊「待回覆」：許願的人收到一般的「報價好了」；按 +1 的人收到「你按 +1 的許願有報價了，這次在中間」 |

- **在哪裡帶**：`POST /wishes/create`、`POST /wishes/plus`（`on:true` 時）都多收這兩個欄位；之後改用 `POST /wishes/budget { wish_id, auto_buy_max, reject_above }`（兩個都送 `null` = 清掉；要先是許願的人或按過 +1，否則 `409 NOT_VOTED`）。取消 +1 會一起清掉預算。
- **回傳**：`/wishes/list`、`/wishes/board`（我許的或我按過 +1 的那幾則）、`/wishes/create`、`/wishes/budget` 多兩個欄位：
  - `my_budget`：`{ auto_buy_max, reject_above, rule_text, updated_at }` 或 `null`。**`rule_text` 請直接顯示**，例如「報價 ≤ NT$800 自動幫你買；超過 NT$1,000 自動略過；中間的會問你」。
  - `my_decision`：我最新一次的自動決定，`null` 或 `{ decision_id, decision:"auto_buy|auto_reject|pending", decision_zh, status:"open|accepted|declined|cancelled", status_zh, quote_twd, authorization_max, reject_above, cart_id, can_cancel, can_decide, created_at, decided_at }`
- **預算是私人的**：只有本人看得到。店家只看得到「幾個人設了、數字的分布」，看不到是誰。
- **店家報價時**：對許願的人和每位按 +1 的人各自判斷。報價當下的預算存成快照（`authorization_max`），之後改預算不影響這一次。同一個人對同一則許願只會**自動成立一次**，店家重新報價不會再成立第二筆。每一個自動決定都發 LINE＋站內通知（種類 `wish_auto`）。
- `GET /wishes/decisions`：我的自動處理紀錄（新的在前，最多 50 筆），每筆 `{ wish_id, item_name, picture, role:"owner|voter", ...my_decision 的欄位 }`。
- `POST /wishes/decide { wish_id, accept: true|false }`：`can_decide` 為 true 時才能按。`true` 放進購物車（數量 1、報價金額），回 `{ wish_id, my_decision, cart_item }`；沒有在等決定的 → `409 NOTHING_TO_DECIDE`。
- `POST /wishes/auto-cancel { wish_id }`：`can_cancel` 為 true 時才能按（付款前都可以取消）。購物車那一項拿掉；許願的人取消後，許願回到「已報價」。已經結帳 → `409 ALREADY_ORDERED`；沒有自動保留 → `409 NOTHING_TO_CANCEL`。客人直接從購物車移除也可以。

### 41. `POST /statements/early`（v1.8 提前結帳）
不用等月結：把自己「已報價以上、還沒進對帳單、還沒付」的訂單現在就開成一張對帳單，回 Statement（跟 `/statements/list` 同形狀）。沒有可以結的 → `409 NOTHING_TO_BILL`。開出來一樣會收到「對帳單通知」。超過付款期限（預設 2 天）還沒付，會自動提醒一次（`payment_reminder`）。

### 42～43. `GET`／`POST /me/checkout-prefs`（v1.8 結帳偏好）
```json
{ "payway": "bank|atm|credit", "payway_zh": "匯款",
  "pickup": { "type": "cvs", "brand": "7-11", "store_id": "…", "store_name": "…", "addr": "…", "from_default": true, "text": "超商取貨 7-11 …" },
  "invoice": { "type": "carrier", "carrier": "/ABC1234" },
  "note": "送禮請勿附價錢",
  "integration_status": "not_connected", "integration_note": "電子發票還沒有串接，店家會照你的設定另外開立", "updated_at": "…" }
```
- POST 只改有帶的欄位，帶 `null` 是清掉那一項。
- `invoice` 三種，切換類型時沒用到的欄位會清掉：
  - `{ type:"carrier", carrier }`：`/` 開頭加 7 碼，否則 `INVOICE_INCOMPLETE`（2026-12-07 前是 `BAD_CARRIER`）
  - `{ type:"citizen", citizen_id }`：自然人憑證，2 碼英文大寫＋14 碼數字，否則 `INVOICE_INCOMPLETE`（2026-12-07 新增）
  - `{ type:"donate", donate_code }`：3～7 位數字，否則 `BAD_DONATE_CODE`
  - `{ type:"tax", tax_id, company }`：8 位數字（`BAD_TAX_ID`），公司抬頭必填（`BAD_COMPANY`）
- `pickup` 跟出貨申請（第 30 項）**同一套格式**。門市和地址寫回會員資料（`cvs_*`／`home_addr`）。只帶 `{ type }` 就用會員現有的。錯誤碼同第 30 項（`BAD_PICKUP`、`PICKUP_INCOMPLETE`）。
- `payway` 不對 → `BAD_PAYWAY`。`integration_status` 目前固定是 `"not_connected"`，請照實顯示。
- 結帳（第 18 項）沒帶 `pickup`／`invoice`／`note` 時用這裡的預設。店家在訂單明細、出貨單上看得到這份偏好。

### 22. `POST /orders/received`
> **v2.5（2026-12-21）起前台已不使用**：物流送達就算結案，改成店家在後台「標記已送達」，或出貨滿 N 天（預設 7）自動變已送達。端點保留，舊版前台不會壞。

請求 `{ order_id }`；僅「已出貨」可改為「已送達」，否則 `409 ILLEGAL_TRANSITION`（由 DB trigger 擋）

### 23. `GET /shipments/track?order_id=`
回 shipments 陣列，每筆附 `events: [{ ts, status, place }]`
- **定案（v2.6，029）**：貨態來源是**綠界物流**的狀態回傳（加上每天的補查）。走綠界寄件的單，`events` 是綠界回傳的每一筆：
  `status` 是綠界的中文（例如「商品配達買家取貨門市」），`stage` 是 `shipped｜arrived｜picked_up｜returned｜info`，`code` 是綠界代碼，
  到門市／取件那幾筆的 `place` 是門市名稱。沒有走綠界的單（手動出貨）照舊：已出貨＋已送達兩筆。

### 24. `GET /statements/list`
回 `{ statements: [Statement], unbilled: { count, amount } }`
- `unbilled` = 已報價以上、尚未歸入對帳單的訂單

### 25. `POST /statements/report-transfer`
請求 `{ statement_id, last5, screenshot? }`；5 碼數字 → 否則 `BAD_LAST5`；已核對 → `409 ALREADY_PAID`
- 改為「待官方確認」，由後端排程比對入帳
- v1.8：`screenshot` 選填，匯款截圖 data URL（JPG／PNG／WebP，3 MB 內；格式不對 → `BAD_IMAGE`）。截圖只有店家看得到。
  Statement 多 `has_transfer_proof`（有沒有附截圖）、`transfer_reported_at`。
- v1.8：店家照網銀輸入入帳，系統用「末五碼＋金額」自動配對。配到就變「已核對」並通知客人「已確認收到您的付款」；配不到由店家確認。前台不用多做事，重新抓 `/statements/list` 就好。

### 26. `POST /statements/pay-init`
請求 `{ statement_id, payway: "credit|atm", invoice: { type, carrier, tax_id } }`（LINE Pay 不在綠界內，第二波另外串接，第一波不送）
- ATM：回 `{ flow: "vacc", v_account, v_bank, v_expire_at }`，**同一張對帳單重複取號回同一組**
- 信用卡：回 `{ flow: "redirect", action, fields, test_mode }`，前台以**表單 POST** 把 `fields` 原封不動送到 `action`（綠界付款頁）
  - `test_mode: true` = 綠界測試環境（不會真的扣款），前台可以顯示「測試中」
  - 每按一次都會開一筆新的交易編號（綠界的 `MerchantTradeNo` 永久唯一），前台不要快取上一次的 `fields`
- 已核對 → `409 ALREADY_PAID`
- 線上刷卡還沒開通 → `503 NOT_CONFIGURED`，前台引導改用銀行轉帳。以下情況都會回這個（v1.4）：
  - 店主還沒在後台「金流設定」填好並驗證綠界金鑰
  - 目前是**測試環境，而且付款的人是客人**：測試環境只開放店家自己的帳號，避免客人用公開的測試卡號付清對帳單
- 綠界 CheckMacValue 在後端產生，**HashKey／HashIV 不得出現在前端**（金鑰存 Supabase Vault，後端回應也只出末四碼）
- 付款結果：綠界 Server 直接通知後端 `POST /api/v1/ecpay/return`（不是買家 API，前台不用呼叫）。付款成功後對帳單自動變「已核對」、底下訂單變已付款，並推 LINE「付款成功」通知
- 前台回到對帳單頁時重新抓 `GET /statements/list` 即可看到最新狀態；通知可能比客人回到頁面晚幾秒

---

## 5. 驗證方式

```bash
# 對參考實作（前台開發用）
node scripts/buyer-contract-server.js 4011 &
node scripts/buyer-contract.test.js

# 對真後端（後端完成後驗收）
BASE=https://<部署網址>/api/v1 node scripts/buyer-contract.test.js
```
對真後端跑時，測試帳號需有與參考實作相同的種子資料（喊單 BC-0913-001～004、許願 W-104、訂單 ORD-20260901-014／ORD-20260828-007、對帳單 STMT-20260916-0032）。

**47/47 通過 = 前台可直接接上。**

---

## 4.0 v2.6 第 4 輪（2026-12-21，綠界物流 C2C 超商店到店；029）

店家在後台打開「綠界物流」之後才會生效；**沒打開時一切照舊**（手動輸入門市、`logistics` 是 `null`）。前台用 `GET /logistics/config` 的 `enabled` 判斷要不要顯示地圖。

| # | 變更 | 端點 |
|---|---|---|
| 1 | **新端點 `GET /logistics/config`**：`{ enabled, brands:[{ subtype, brand, label }], receiver_name_rule }`。`brands` 只列店家開放的超商（`subtype` 是 `UNIMARTC2C｜FAMIC2C｜HILIFEC2C`，`brand` 是 `7-11｜全家｜萊爾富`）。**OK 超商 C2C 已在 2026/7/1 停止服務，不再提供**。沒開：`enabled:false`、`brands:[]` | 45 |
| 2 | **新端點 `POST /logistics/map-init`**（`POST /logistics/cvs-map` 是同一支）：請求 `{ brand, return_url? , return_to?, device? }`。`brand` 送 `subtype` 或品牌名（`7-11｜全家｜萊爾富`）都可以；送 OK → `409 BRAND_ENDED`（訊息「OK 超商店到店已在 2026/7/1 停止服務，請改選 7-11、全家或萊爾富」，直接顯示）；回跳二選一：`return_url` 完整網址（只收買家 LIFF 網址 `https://liff.line.me/{liffId}…` 開頭，或後端環境變數 `BUYER_RETURN_ORIGINS` 列的網域，其他回 `400 BAD_RETURN_URL`），或 `return_to` 代號 `checkout｜ship｜profile｜cart｜orders`；`device` 送 `pc` 才是電腦版地圖，預設手機版。回 `{ action, method:"POST", fields, session_id, expires_at }` → 前台**整頁表單 POST**（把 `fields` 原封不動送到 `action`，跟刷卡一樣）。地圖有效 30 分鐘、只能用一次。錯誤：`409 LOGISTICS_OFF`、`400 BAD_BRAND`、`409 BRAND_ENDED`、`409 BRAND_OFF`、`400 BAD_RETURN_TO`、`409 NOT_CONFIGURED`、`503 REPLY_URL_NOT_SET` | 46 |
| 3 | **選完門市回到前台**：綠界把門市送回後端，後端寫進會員資料後 302 轉回 `return_url`（原本的參數保留）或 `{LIFF 網址}?path=<return_to>`，加上 `cvs=ok`；失敗是 `cvs=fail&reason=<原因>&cvs_msg=<給客人看的一句話>`（`expired` 過期、`already_used` 重複送出、`bad_signature`／`merchant_mismatch`／`subtype_mismatch`／`unknown_session` 資料不對、`no_store` 沒選門市、`error` 系統忙碌）。前台看到 `cvs=ok` 重新抓 `/me/profile` 就有新門市 | — |
| 3b | **`/home/summary` 的 `shop` 多 `logistics_enabled`（boolean）、`logistics_brands`（例如 `["7-11","全家"]`）** | 3 |
| 3c | **`/me/update` 的 `recipient_name`**：物流開著時要符合綠界規則（中文 2～5 個字，或英文 4～10 個字母），不符合 → `400 BAD_RECIPIENT_NAME`，`details.rule`。物流沒開照舊只限 30 字 | 2 |
| 4 | **Member 多兩個欄位**：`cvs_subtype`（地圖選的超商子類型）、`cvs_from_map`（預設門市是不是用地圖選的）。客人在 `/me/update` 手動改了 `cvs_brand` 或 `cvs_store_id` → 兩個欄位清掉（`cvs_from_map:false`），要重新用地圖選 | 1、2 |
| 5 | **結帳（物流開著、選超商時）多三個檢查**：門市不是地圖選的、或那家超商沒開放 → `400 PICKUP_INCOMPLETE`，`details: { missing:["store"], map_required:true }`；收件人姓名不符合綠界規則 → `400 BAD_RECIPIENT_NAME`，`details: { rule, value }`（規則：中文 2～5 個字，或英文 4～10 個字母，不能有數字、符號、空白）；手機不是 09 開頭 10 碼 → `400 PICKUP_INCOMPLETE`，`details.missing:["phone"]`。宅配不受影響 | 18 |
| 6 | **Order 多 `logistics`**（沒有綠界寄件單是 `null`）：`{ logistics_id, provider:"ecpay", brand, service, store_id, store_name, store_addr, status, status_text, carrier_msg, status_at, arrived_at, picked_up_at, tracking_no, allpay_logistics_id, pickup_deadline, track_url }`。`status`：`created`（寄件單建好，店家還沒拿去超商寄）→ `shipped`（運送中）→ `arrived_store`（到門市，可取貨）→ `picked_up`（已取貨）；`returned`（沒取、退回店家）。`pickup_deadline`：取貨期限照綠界（Nick 定案：不自己算天數），**綠界的狀態回傳目前沒有給 → 一律 `null`**，前台顯示「已到門市，請盡快取貨」；以後綠界有給才會是 `YYYY-MM-DD`。`tracking_no` 是客人在超商官網查件用的號碼，`track_url` 是那家超商的查件頁 | 19、20 |
| 7 | **`shipments[]` 跟著物流走**：`status` = `shipped｜arrived_store｜picked_up｜returned`（沒有走綠界的單一律 `shipped`，跟 v2.4c 一樣）；多 `store_name`、`pickup_deadline`、`arrived_at`、`picked_up_at`、`tracking_url`（沒走綠界的都是 `null`）。`carrier` 是物流名稱（例如「7-ELEVEN 交貨便」），`tracking_no` 是寄件代碼 | 19、20 |
| 8 | **新通知 `cvs_arrived`**（`path=orders`）：「🏪 包裹到門市了 … 請盡快取貨（取貨不用再付款）」。寄出時沿用原本的 `shipped` 通知；客人取件後訂單自動變「已送達」（不推通知） | 34 |
| 9 | 貨態（23）定案，見上面第 23 項 | 23 |

前台要做：見交接檔「給前端 2 的欄位與流程清單」。

## 4.1 v2.5 第 3 輪（2026-12-21，訂單「已購買」階段；028）

| # | 變更 | 端點 |
|---|---|---|
| 1 | **訂單 `status` 多一種 `已購買`**：全部品項在日本買到了、還沒回台灣。進度：待確認 → 已報價 → 已購買 → 已到貨 → 已出貨 → 已送達（見 §3 Order） | 19、20 |
| 2 | 轉「已購買」時 LINE 通知（`bought`，`path=orders`）；店家標記到台灣時 LINE 通知（`arrived`，`path=orders`） | 34 |
| 3 | `GET /statements/list` 的 `unbilled`、提前結帳（41）、自動結算都算進「已購買」的單 | 24、41 |
| 4 | 出貨申請併單（30）：「已購買」的單也可以併；拆單（30）：「已購買」回 `409 NOT_SPLITTABLE`「商品都買到了，回台後會一起寄，不用拆」 | 30 |

| 6 | **照片／喊單上有價格就自動報價**：CartItem 多 `price_trusted`（可不可以直接當報價）、`price_edited_by_buyer`（客人自己改過價格）；`/home/summary` 的 `shop.auto_quote`（店家開關，預設 `true`）；結帳回應的 `status` 可能直接是 `已報價`。可信：喊單、許願報價；拍照下單 AI 信心 high／medium，或客人改過價格。客人打字的文字單不算。客人改價格**不再**把 `ai_confidence` 改成 high | 3、4、8、18 |
| 5 | **拿掉「我已收到」按鈕**：已出貨 → 已送達改成店家標記，或出貨滿 N 天（預設 7）自動結案。`POST /orders/received` 保留但前台已不使用。已送達不推 LINE | 22 |

前台要做：訂單狀態標籤、篩選、進度條加上「已購買」（建議文案：「已在日本買到，等回台灣」）；拿掉「我已收到」按鈕（已出貨的單可以寫「物流送達後會自動完成」）。沒有新端點、沒有新欄位。

## 4.2 v2.4 正式環境實測修正（2026-12-21）

| # | 變更 | 端點 |
|---|---|---|
| 1 | AI 還在辨識的拍照品項不能確認：單件 → `409 OCR_PENDING`；多件 → 跳過，回應多 `skipped` | 7 |
| 2 | 已經確認、還沒有價錢的拍照品項也會送去 AI 辨識（救回卡在「辨識中」的），辨識結果只填空的欄位（品名還是「拍照下單」、價錢空著），狀態不動 | 4（`ocr_status` 會從 pending 變 done） |
| 3 | 申請取消中的品項不能結帳 → `409 CANCEL_PENDING`（`details.cart_ids`） | 18 |

## 4.2c v2.4c 全流程 QA 修正（2026-12-21）

| # | 變更 | 端點 |
|---|---|---|
| 1 | 同一批購物車品項同時結帳好幾次（兩個分頁、逾時重試換了 Idempotency-Key）→ 只成立一張，其他 `409 CART_ALREADY_ORDERED`。帶來的品項有任何一件已經結帳過也是這個錯 | 18 |
| 2 | 宅配收件人不再必填（用 LINE 名稱補）；`PICKUP_INCOMPLETE` 的 `details.missing` 統一成 `store`｜`phone`｜`addr` | 18、30、42～43 |
| 3 | `/cart/update` 收 `price_twd`；沒帶價格就不動價格；辨識中的照片改數量不會自動確認 | 8 |
| 4 | `/cart/update`、`/cart/set-qty`、`/cart/cancel-request`、`/wishes/to-cart`、`/wishes/decide` 回的 CartItem 照片也是簽名網址（以前是 `storage:`） | 8、9、10b、15、38 |
| 5 | `/wishes/to-cart`：同一個許願已經在購物車（不論確認了沒）→ 合併數量（上限 99），不再每按一次多一筆 | 15 |
| 6 | `/wishes/keep`：已下單的許願 → `409 NOT_EDITABLE` | 16 |
| 7 | `/statements/report-transfer` 重送只留一筆待核對；回應帶 `order_ids` | 25 |
| 8 | `/statements/list` 的 `unbilled` 不算店家已經單張收款的單 | 24 |
| 9 | `/broadcast/shout` 的 `rank` 是數字；`shipments[].status`（目前一律 `shipped`，串綠界物流後才有其他值） | 11、20 |
| 10 | 文字欄位有長度上限：`/me/update` 太長 → `400 TOO_LONG`；許願 `quantity` 1～99 | 2、14 |
| 11 | 網址有壞掉的 % 編碼 → `400 BAD_URL`；JSON body 是 `null`／陣列 → 當成空物件（各端點回自己的 400） | 全部 |

`order.invoice`：照現在的格式回文字（例：「手機載具 /AB12+3C」「捐贈發票 168001」「統編 12345678 好好股份有限公司」「自然人憑證 AB12345678901234」），不是物件。

## 4.2b v2.4b 急件（2026-12-21，圖片過期、我的訂單照片、LIFF 形狀）

| # | 變更 | 端點 |
|---|---|---|
| 1 | 所有照片的簽名網址效期從 15 分鐘改成 **12 小時**（購物車、喊單、許願、訂單）。過期還是會發生（頁面開超過 12 小時），前台載入失敗時重抓一次資料就會拿到新網址 | 3、4、13、19、20、27 |
| 2 | Order 的 `items[]` 多 `image_url`：型錄照片優先，沒有就用客人拍照下單的照片；簽名網址，沒有照片是 `null` | 19、20 |
| 3 | 用 LIFF（LINE ID Token）呼叫 `/orders/list`、`/orders/detail` 一律回買家形狀、只看得到自己的單，不看角色（店主用自己的 LINE 開「我的訂單」跟客人一樣） | 19、20 |
| 4 | LINE ID Token 過期 → `401 TOKEN_EXPIRED`（其他 token 問題還是 `UNAUTHENTICATED`） | 全部 |

## 4.3 v2.3 第 2 輪（2026-12-20，上傳鎖定＋許願池改版；027）

| # | 變更 | 端點 |
|---|---|---|
| 1 | **確認後鎖定**：CartItem 多 `locked`、`cancel_status`、`cancel_note`。已確認的品項（所有來源）移除／修改 → `409 CART_LOCKED` | 4、8、9、10 |
| 2 | **新端點 `POST /cart/cancel-request`**：申請取消，店主同意或拒絕後 LINE 通知 | 10b |
| 3 | **`GET /wishes/list` 三個分頁**：每一筆多 `tab`（`opened` 已開團｜`buying` 待採購｜`unavailable` 暫時找不到）、`tab_zh`、`name`、`image_url`、`want_count`（含自己）、`price_twd`（報價或喊單價，沒有是 null）、`can_order`。支援 `?q=`（品名、日文名、品牌、備註）、`?sort=want|new`（預設 new）。**已經下單但還沒買到的許願也會列出來**（`tab: buying`、`can_order: false`），以前已下單的一律不列 | 13 |
| 4 | `POST /wishes/to-cart` 可以帶 `qty`（1～99） | 15 |

分頁規則：`已報價` 或已開喊單 → `opened`；`待處理`（尋找中）或已下單還沒買到 → `buying`；`現場缺貨`、`保留下團` → `unavailable`。`can_order`：已報價，或喊單還開著（有剩、沒截止）。

## 4.4 v2.2 上線前必修（2026-12-07，三方盤點 B1～B4；026）

| # | 變更 | 端點 |
|---|---|---|
| 1 | **新錯誤碼 `400 INVOICE_INCOMPLETE`**：選手機條碼（`carrier`）但載具不符 `^/[0-9A-Z.+-]{7}$`；或選自然人憑證（新類型 `{ type:"citizen", citizen_id }`）但不符 `^[A-Z]{2}\d{14}$`（小寫會先轉大寫）。`error.details.missing` 是 `["carrier"]` 或 `["citizen_id"]`。結帳時 `invoice.carrier` 沒帶就用會員資料的 `carrier`，兩邊都沒有也是這個錯。發票文字：「手機載具 /AB12+3C」「自然人憑證 AB12345678901234」 | `POST /orders/checkout`、`POST /me/checkout-prefs` |
| 2 | **`PICKUP_INCOMPLETE` 變嚴格**，`error.details.missing` 列出缺的欄位：超商一定要有門市名稱（`store_name`），只有門市代號不算；宅配要收件人（`recipient`）、手機（`phone`，09 開頭 10 碼）、地址（`addr`）三個都有。結帳的門市／地址照舊一律讀會員資料（前台送的不採信），宅配收件人可以用 `recipient_name` 帶 | `POST /orders/checkout`、`POST /ship-requests/create`、`POST /me/checkout-prefs` |
| 3 | **新錯誤碼 `409 NICKNAME_TAKEN`**：改暱稱跟別人一樣（不分大小寫、前後空白）。新客人第一次登入時 LINE 名稱撞名不會再 500，而是自動加尾碼（例「小美#3f2a」，LINE userId 末 4 碼；再撞用末 8 碼、再撞加亂數） | `POST /me/update`、LIFF 第一次登入 |
| 4 | **Idempotency-Key 同時送兩次也只做一次**：以前要第一個做完、第二個才查得到快取；現在同一人同一把 key 的請求會排隊，第二個直接拿第一個的結果。所有買家 POST 都適用（`/wishes/plus`、`/ship-requests/create`、`/cart/add-image` 已用測試確認） | 所有 POST |
| 5 | `/me/checkout-prefs` 存宅配時帶了 `recipient`、`phone`，會一起寫回會員資料（跟地址同一份） | `POST /me/checkout-prefs` |
| 6 | Idempotency-Key 的快取鍵是「會員＋端點路徑＋key」，**24 小時後失效**。前台可以用固定前綴的 key（例 `"checkout"`），不會回放到別的客人或別的端點 | 所有 POST |
| 7 | `/me/update`：`phone` 去掉「-」和空白後要符合 `^09\d{8}$`，存純數字；`carrier` 收手機條碼或自然人憑證（格式錯仍是 `BAD_CARRIER`）；`cvs_store_id` 等欄位送 `""` 等於清空 | `POST /me/update` |

前台要配合：結帳／出貨申請／偏好設定在送出前就擋住缺的欄位；收到 `PICKUP_INCOMPLETE`／`INVOICE_INCOMPLETE` 時用 `details.missing` 標出要補的欄位。

## 4.5 v2.1 後台變更（2026-12-07，周小姐手機回饋；025）

**前台不用改**，買家端點和形狀都沒變。只動後台的小幫手請款：

| # | 變更 | 後台端點 |
|---|---|---|
| 1 | 每張收據可以選幣別：`receipts[].currency` = `JPY`（預設，沿用 `amount_jpy`）或 `TWD`（`amount_twd`）。請款單 `total_jpy` 只算日幣收據；多 `total_twd_cash`（台幣收據合計）；`total_twd` = 日幣×匯率＋台幣；`total_text` 例「¥7,500 + NT$350 ≈ NT$1,963」。收據多 `currency`、`amount_twd`。台幣收據的品項單價用 `unit_cost`（台幣），記成本時照當下匯率換成日幣，原本的台幣單價也留著 | `POST /helper/claims/create`、`GET /helper/claims`、`GET /helper-claims/admin-list` |
| 2 | 請款單多 `title`（「12/05 請款・3 張收據」）、`subtitle`（「12/05 晚上 08:33 送出」）、`short_id`（代號末 6 碼）。畫面不再顯示 `CLM_…` | 同上 |
| 3 | 營運成本表：請款單有台幣收據時，台幣另外一筆（`source_id` = 「請款單號#TWD」，`currency` = `TWD`），跟日幣那筆分開加總 | `GET /costs/list` |

## 4.6 v2.0 變更（2026-12-04，前後台資料同步全面檢查；024）

| # | 變更 | 端點 | 前台要做 |
|---|---|---|---|
| 1 | **結帳金額保護**：`/orders/checkout` 收選填 `expected_total`（確認視窗上給客人看的總額）。跟後端算的不一樣 → `409 PRICE_CHANGED`，**不建立訂單**，`error.details` = `{ expected_total, subtotal, ship_fee, total, items:[{ cart_id, name, qty, unit_price_twd }] }`，`error.message` 是一句可以直接顯示的話。沒帶 `expected_total` 照舊 | 18 | **要接**：結帳時帶 `expected_total`；收到 `PRICE_CHANGED` 用 `details` 更新確認視窗，請客人再按一次 |
| 2 | **收件人姓名**（024）：`/me/update` 收 `recipient_name`（最多 30 字，`""` 清掉）；`/me/profile` 回 `recipient_name`（沒填是 `null`）。`/orders/checkout` 收選填 `recipient_name`（這張單寄給別人時用），沒帶用會員的，再沒有用 `display_name`；Order 多 `recipient_name`。`/ship-requests/create` 的 `pickup` 可以帶 `recipient`，回傳的 `pickup.recipient` 一定有值 | 1、2、18、19、20、30 | **要接**：「收件地址」表單的收件人欄位存到 `recipient_name` |
| 3 | **團卡**：`home.batch` 多 `joined`（本團已下單、沒取消的不重複客人數）。`stage` 0～4 現在後台改得了（0 收單中、1 日本採買中、2 回台中、3 台灣出貨中、4 這團完成）；`region`、`buy_at`、`back_at`、`ship_at` 開團後也改得了 | 3 | **要接**：「N 人已下單」用 `joined`；進度條照 `stage` |
| 4 | **付款方式**：`home.shop.payways_enabled`，例如 `["bank"]`、`["bank","credit"]`。`bank` = 收款帳號填好；`credit` = 綠界開通（測試環境只給店家自己的帳號）。ATM 還沒開通，不會出現 | 3 | **要接**：只顯示這裡有的付款方式 |
| 5 | **付款期限**：`home.shop.payment_deadline_days` 沒設定時回預設 `2`，不會是 `null` | 3 | 可以拿掉 null 的判斷 |
| 6 | **結帳偏好備註**：`/me/checkout-prefs` 的 `note` 上限改成 200 字（跟前台輸入框一樣），超過回 `400 BAD_NOTE`，不再默默截到 100 字 | 42、43 | 不用改 |
| 7 | **對帳單**：Statement 多 `v_bank`、`v_expire_at`（ATM 開通前都是 `null`） | 24 | 不用改（`M.stmt` 本來就有讀） |
| 8 | 錯誤回應可以多一個 `error.details`（目前只有 `PRICE_CHANGED` 用） | 全部 | 不認得的欄位忽略即可 |

## 4.7 v1.9 後台變更（2026-12-04，周小姐手機實測；023）

**前台不用改**，買家端點和形狀都沒變。這次只動後台 API（記在這裡讓兩邊知道）：

| # | 變更 | 後台端點 |
|---|---|---|
| 1 | 掃標籤「📷 拍商品」：上傳商品或價格標籤照片，走既有 n8n 拍照辨識（`kind: listing`），自動填品名和台幣售價；登記時帶 `photo_id`，照片放進客人的購物車／訂單品項 | `POST /purchase/photo`、`GET /purchase/photo?photo_id=`、`POST /purchase/record`（+`photo_id`）、`GET /purchase/lookup`（+`best`） |
| 2 | 客人購物車併進連線採買清單：每件多 `stage`（`quote｜confirm｜checkout｜ordered`）、`stage_zh`、`buy_hint`、`can_buy`；整包多 `stages`、`can_quote`；`?include_ordered=1` 列出最近 14 天已結帳的 | `GET /carts/admin-list` |
| 3 | 報價只有店主能用（小幫手 `403 FORBIDDEN`） | `POST /carts/quote` |

唯一跟前台有關的副作用：小幫手用「📷 拍商品」登記到購物車的 CartItem，`image_url` 會有照片。

## 4.8 v1.8 變更（2026-11-26，周小姐示範站的 4 個功能；022）

| # | 變更 | 端點 |
|---|---|---|
| 1 | 許願預算：許願／+1 時可以設 `auto_buy_max`、`reject_above`；店家報價時各自自動保留／略過／問你；`my_budget`、`my_decision`；通知 `wish_auto` | 13、14、27、28、37～40 |
| 2 | 匯款自動對帳：提前結帳 `/statements/early`；回報匯款可附 `screenshot`；店家輸入銀行入帳自動配對；逾期提醒 `payment_reminder`（每張一次） | 24、25、41 |
| 3 | 營運成本表：只在後台（店主），前台不用改 | — |
| 4 | 結帳偏好：`/me/checkout-prefs`（付款方式、取貨、發票、特殊備註；`integration_status:"not_connected"`）；結帳沒帶的欄位用偏好補；發票多 `donate_code`、`company` | 18、42、43 |

## 4.9 v1.7 變更（2026-11-25，前端「需後端配合」2 項）

| # | 變更 | 端點 |
|---|---|---|
| 1 | 出貨申請的寄送方式：`/ship-requests/create` 收 `pickup:{type:"cvs"\|"home",…}`（沒帶門市／地址就用會員預設）；ShipRequest 多 `pickup`、`pickup_text`；`ship_group` 多 `pickup_type`；運費照寄送方式算（021） | 30、31 |
| 2 | 通知點了跳對頁：每一種通知的 LINE 連結和 `/inbox/list` 的 `path` 對齊（許願報價、許願缺貨 → `wish`；單張訂單收款 → `orders`；對帳單、刷卡成功 → `stmt`；出貨 → `orders`），對照表見 34 | 34 |

## 5.0 v1.6 變更（2026-11-25 起，Nick 排的 6 項）

| # | 變更 | 端點 |
|---|---|---|
| 1 | 對帳單每月自動結算（預設 15 日、月底）；`shop.next_statement_date` | 3 |
| 3 | 三種 LINE 通知：`quoted`（訂單／許願報價）、`transfer_verified`（手動核帳）、`out_of_stock`（訂單缺貨／許願現場缺貨）；連結 `?path=orders`、`?path=wish` | — |
| 2 | 每日連線＋1：`broadcast[].listed_at`、`images[]`、`sizes[]`；截止的回 7 天；`/broadcast/shout` 收 `size`；`cart_item.size`、訂單 `items[].size` | 3、4～11、19、20 |
| 8 | 小幫手現場補登：購物車可能出現 `note` 是「小幫手現場幫你買到了」的待確認品項；通知中心多一種 `bought`（`path` = `cart`／`orders`） | 4、34 |
| 7 | 許願的尋找進度：`/wishes/list`、`/wishes/board` 每則多 `progress_note`、`progress_at`（店家寫給客人看的一句話，沒有是 `null`） | 13、27 |
| 6 | 站內通知中心：`/inbox/list`、`/inbox/unread-count`、`/inbox/read`；`home.todo.inbox_unread` | 3、34～36 |
| 5 | 小幫手邀請碼：`/staff/join`（後台登入頁也能填）；小幫手工作台、請款審核都在後台 | 33 |
| 4 | 出貨申請（併單／拆單）：客人申請、店主審核、核准後產生出貨單；訂單多 `ship_group_id`、`parent_order_id`；LINE 通知 `ship_request` | 19、20、30～32 |

## 5.1 v1.5.2 變更（2026-11-19，後台改版配套）

| # | 變更 | 端點 |
|---|---|---|
| 1 | `shop.show_trip_card`：首頁團卡開關（`true`／`false`／`null`＝自動） | 3 |
| 2 | 照片許願沒填品名時由 AI 自動取名（只改還叫「照片許願」的） | 13、14 |

## 5.2 v1.5.1 變更（2026-11-11，許願牆修正）

| # | 變更 | 端點 |
|---|---|---|
| 1 | 許願牆不列、也不能 +1「品名是照片許願又沒有照片」的許願 | 27、28 |
| 2 | 店家放上牆時可以補品名，客人的許願清單會看到新品名 | 13、27 |
| 3 | `wish_broadcast` 通知文案附 `<買家 LIFF>?path=live` 連結 | — |

## 5.3 v1.5 變更（2026-11-10，許願牆）

| # | 變更 | 端點 |
|---|---|---|
| 1 | 許願可勾「公開到許願牆」（`public`），店家審核後才上牆 | 14、29 |
| 2 | 許願牆列表、我也想要 +1（匿名，只顯示人數） | 27、28 |
| 3 | 照片許願的圖會存下來，`picture` 回簽名網址（以前只存檔名） | 13、14 |
| 4 | 許願多回 `wall_status`、`votes`、`broadcast_send_id` | 13～17、29 |
| 5 | 店家把許願轉成喊單時，許願的人和按過 +1 的人都會收到 LINE 通知（`wish_broadcast`，後端排、n8n 發） | — |

## 5.4 v1.4 變更（2026-10-28，綠界線上刷卡）

| # | 變更 | 端點 |
|---|---|---|
| 1 | 信用卡導轉多回 `test_mode`；每次開新交易編號；`MerchantTradeDate` 改台灣時間 | 26 |
| 2 | 測試環境只有店家帳號能刷卡，客人回 `503 NOT_CONFIGURED` | 26 |
| 3 | 付款結果由綠界直接通知後端，對帳單自動「已核對」並推 LINE 通知 | 26 |

## 5.5 v1.3 變更（2026-10-13，業主確認單）

| # | 變更 | 端點 |
|---|---|---|
| 1 | 滿額免運：`/home/summary` 的 `shop.ship_free`；結帳照單張訂單的商品小計判斷 | 3、18 |
| 2 | 喊單棄單上限可設定（預設 1 次）；`/me/profile`、`/cart/remove` 多回 `drops_limit`、`shout_suspended` | 1、10、11 |
| 3 | 對帳單全部付清 → 棄單次數自動歸零 | 1 |

## 6. v1.2 變更（2026-09-22 晚）

| # | 變更 | 後端影響 |
|---|---|---|
| 1 | 新增 `GET /health`（公開） | 已上線。請確認 `detail` 對外收斂為 `null` |
| 2 | 拍照辨識採輪詢，規格見第 4 節第 6 項 | 不需推播管線；辨識完成時把 `price_twd`、`ai_confidence`、`name` 寫回該筆 cart_item 即可 |
| 3 | 參考實作新增 `/health` 與「延遲 5 秒完成辨識」模擬（可用 `OCR_DELAY_MS` 調整） | 便於雙方測輪詢 |
| 4 | 檔名規則放寬為 `ocr_temp_[0-9a-z]{8}_\d{15}.(jpg\|png\|webp\|heic)` | 原本只收十六進位，示範帳號會被擋 |

## 7. v1.1 變更（2026-09-22）

| # | 變更 | 後端影響 |
|---|---|---|
| 1 | 前台獨立部署，`/api/v1/*` 經 Vercel rewrites 代理 | 不需 CORS；請求來源 IP 會是 Vercel 代理，記錄客人 IP 請讀 `x-forwarded-for`。`Authorization`、`Idempotency-Key` 會原樣轉送 |
| 2 | `pay-init` 的 `payway` 第一波只有 `credit`、`atm` | 收到 `linepay` 回 `400 BAD_PAYWAY` |
| 3 | 訂單 `status` 為「缺貨」「已取消」時，前台歸入「已完成」並顯示對應說明 | `/orders/list` 請照常回傳這兩種狀態，不要過濾掉 |
| 4 | 訂單 `items` 可為空陣列 | 前台會顯示「品項整理中」，不會當機 |
| 5 | `home.shop.bank_account` 為空時，前台顯示「匯款帳號暫時無法顯示」並引導改用信用卡／ATM | 仍建議後端在缺值時於 `/home/summary` 回 `shop.bank_ready: false`，方便日後前台判斷 |

## 8. 待確認事項

| # | 事項 | 影響端點 |
|---|---|---|
| 1 | ~~拍照辨識完成通知方式~~ **已定案：輪詢**，前端已實作 | 6 |
| 2 | 台灣端運費改由 settings 讀取 | 18 |
| 3 | ~~物流貨態來源~~ **已定案：綠界物流狀態回傳＋每天補查**（v2.6，見 §4.0） | 19、20、23 |
| 4 | ~~綠界付款回調端點~~ 已完成：`POST /api/v1/ecpay/return`（v1.4）。付款後前台返回頁（`ClientBackURL`）仍待定 | 26 |
| 5 | ~~LINE Login channel ID~~ 已取得：`2011699944`（LIFF ID `2011699944-c5n725TF` 的前段） | 全部 |

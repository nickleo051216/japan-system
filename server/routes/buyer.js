'use strict';
/**
 * 買家 API —— BUYER_API_CONTRACT.md 的 26 個端點。
 *
 * 這是 LIFF 前台與後端之間的唯一邊界。形狀以合約為準，合約要改先改文件。
 *
 * 三條貫穿全檔的規則：
 *
 * 1. **身分一律從 token 解，前台傳來的 line_user_id 一律不採信。**
 *    每一次查詢都帶 `line_user_id = actor`，所以換個 id 也查不到別人的東西。
 *
 * 2. **售價由後端算。** 前台送日幣税込，後端查 price_table 級距換台幣。
 *    前台送來的 price_twd 一律忽略 —— 那是客人改得動的東西。
 *
 * 3. **數量的帳在資料庫裡算。** 喊單走 DB 的 shout()（列鎖＋原子扣量），
 *    程式端不做「讀→算→寫」，否則兩個人同時喊最後一個就會超賣。
 */
const db = require('../lib/db');
const logistics = require('../lib/logistics');
const statementDays = require('../lib/statement-days');
const price = require('../lib/price');
const shipfee = require('../lib/shipfee');
const storage = require('../lib/storage');
const drops = require('../lib/drops');
const { currentBatch } = require('../lib/batch');
const schema = require('../lib/schema');
const liff = require('../lib/liff');
const checkoutPrefs = require('../lib/checkout-prefs');
const { get, post, ok } = require('../lib/http');
const { now, uid } = require('../lib/ids');

const err = (code, message, status = 400) => Object.assign(new Error(message), { code, status });

// 身分已經在 app.js 的管線解好了（session token 或 LINE ID Token 都一樣）。
// 這層只是把它取個順手的名字，讓底下每支端點讀起來像在講「這位客人」。
const bget = (p, h) => get(p, (ctx) => h({ ...ctx, me: ctx.actor }));
const bpost = (p, h, opts) => post(p, (ctx) => h({ ...ctx, me: ctx.actor }), opts);

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const int = (v) => (v === null || v === undefined || v === '' ? null : parseInt(v, 10));

// ---- 形狀 -----------------------------------------------------------------

// 同一張圖最多辨識幾次。回寫過結果、或次數用完，都算「辨識結束」——
// 否則 AI 認不出來的圖會讓前台永遠停在「辨識中」。
const OCR_MAX_ATTEMPTS = 5;

// 拍照下單上傳超過這麼久還沒結果，就不再讓客人等（2026-11-26：周小姐實測卡了好幾小時）。
const OCR_TIMEOUT_MS = 15 * 60 * 1000;
const OCR_PENDING_NOTE = 'AI 辨識中，完成後自動更新';   // buyer-cart.js 上傳時寫的備註
const PHOTO_ORDER_NAME = '拍照下單';                      // 辨識完成前的品名
// 以前存的是相機檔名（IMG_6740.jpeg）或「辨識中的品項」：顯示時一律換成「拍照下單」。
const looksLikeFile = (name) => !name || name === '辨識中的品項' || /\.(jpe?g|png|webp|heic|heif)$/i.test(String(name));

/**
 * 拍照下單的辨識狀態，前台直接照這個顯示（2026-11-26 新增，不用自己拼判斷式）：
 *   none     不是拍照下單
 *   pending  AI 辨識中（通常 1～2 分鐘）
 *   done     辨識完了（品名／價格是 AI 自動填的，客人可以直接改）
 *   failed   沒辨識出來（AI 失敗、照片沒存到、或超過 15 分鐘）→ 請客人自己填，或等店家報價
 */
function ocrState(r) {
  if (r.source !== 'image') return 'none';
  if (r.price_twd !== null || r.ai_confidence !== 'low') return 'done';
  if (Number(r.ocr_attempts) >= OCR_MAX_ATTEMPTS) return 'failed';
  if (!r.image_url) return 'failed';
  if (Date.now() - new Date(r.created_at).getTime() > OCR_TIMEOUT_MS) return 'failed';
  return 'pending';
}
const OCR_MESSAGE = {
  pending: 'AI 辨識中，通常 1～2 分鐘',
  failed: '照片沒辨識出來，請自己填品名和價格，或等店家報價',
};
function ocrMessage(r, st) {
  if (st === 'pending' || st === 'failed') return OCR_MESSAGE[st];
  if (st === 'done' && r.price_twd === null) return '價格沒認出來，請自己填，或等店家報價';
  if (st === 'done' && r.ai_confidence !== 'high' && !r.price_edited_by_buyer) return 'AI 自動填的，有錯請直接改';
  return null;
}

/**
 * 這個價格可不可以直接當報價（2026-12-21 第 3 輪追加 C）。購物車的 price_trusted 和結帳的自動報價都用這一支，
 * 前後台講法才會一樣。
 *   - 一定要有台幣價格（price_twd > 0）
 *   - 喊單（店主上架的價）、許願（店主報的價）→ 可信
 *   - 拍照下單：AI 信心 high／medium，或客人自己改過價格（price_edited_by_buyer）→ 可信；AI 信心 low → 不可信
 *   - 其他（客人自己打字的文字單、小幫手補登）→ 不可信，等店主報價
 */
function priceTrusted(r) {
  if (!(num(r.price_twd) > 0)) return false;
  if (r.source === 'broadcast' || r.source === 'wish') return true;
  if (r.source === 'image') return ['high', 'medium'].includes(r.ai_confidence) || !!r.price_edited_by_buyer;
  return false;
}

const cartShape = (r) => ({
  cart_id: r.cart_id, source: r.source, ref: r.ref,
  name: r.source === 'image' && looksLikeFile(r.name) ? PHOTO_ORDER_NAME : r.name, name_ja: r.name_ja || '',
  jpy_taxed: num(r.jpy_taxed), price_twd: num(r.price_twd), qty: r.qty,
  ai_confidence: r.ai_confidence, status: r.status,
  // 2026-12-21（第 3 輪 C）：價格可信 → 結帳時（店主開著自動報價）直接成立「已報價」
  price_trusted: priceTrusted(r), price_edited_by_buyer: !!r.price_edited_by_buyer,
  note: r.note || '', file_name: r.file_name || null, image_url: r.image_url || null,
  size: r.size || null,   // v1.6：喊單選的尺寸
  created_at: r.created_at,
  // 2026-12-20（027）：確認過（已經送到小幫手的採買清單）就鎖定，客人不能自己移除或修改，要「申請取消」。
  // 027 還沒跑時沒有 cancel_status 欄 → 不鎖定（照舊可以移除）。
  locked: 'cancel_status' in r && r.status === 'confirmed',
  cancel_status: r.cancel_status === 'requested' || r.cancel_status === 'rejected' ? r.cancel_status : null,
  cancel_note: r.cancel_status === 'rejected' ? (r.cancel_note || null) : null,
  // 合約 v1.2 #2：前台每 4 秒輪詢等辨識結果，這個旗標讓它不必自己拼湊判斷式。
  // 非拍照來源一律 true —— 沒有什麼好等的。2026-11-26 起超過 15 分鐘也算結束（ocr_status = failed）。
  ocr_done: ocrState(r) !== 'pending',
  // 上傳時備註寫的是「AI 辨識中…」；辨識沒回來那段字會一直留著（周小姐 11/26 實測卡好幾小時的原因）。
  // 已經不是辨識中了，就把那段換成現在的狀態說明。
  ...(r.source === 'image' && r.note === OCR_PENDING_NOTE && ocrState(r) !== 'pending' ? { note: ocrMessage(r, ocrState(r)) || '' } : {}),
  ocr_status: ocrState(r),
  ocr_message: ocrMessage(r, ocrState(r)),
});

const memberShape = (m) => ({
  // 會員編號是客人看得到、可以報給店家的號碼；line_user_id 只在系統內部用。
  member_no: m.member_no || null,
  line_user_id: m.line_user_id, nickname: m.nickname, display_name: m.display_name,
  status: m.status, role: m.role, phone: m.phone,
  cvs_brand: m.cvs_brand, cvs_store_id: m.cvs_store_id, cvs_store_name: m.cvs_store_name,
  cvs_addr: m.cvs_addr, home_addr: m.home_addr, carrier: m.carrier,
  // 2026-12-04（024）：收件人姓名。沒填是 null，寄送時用 display_name。
  recipient_name: m.recipient_name || null,
  // 2026-12-21（第 4 輪物流，029）：預設門市是不是用綠界電子地圖選的（建寄件單只收地圖選的門市）
  cvs_subtype: m.cvs_subtype || null, cvs_from_map: !!m.cvs_map_at,
  shout_drops: m.shout_drops, bound_at: m.bound_at, created_at: m.created_at,
});

const statementShape = (s) => ({
  statement_id: s.statement_id, order_ids: s.order_ids || [],
  total_amount: num(s.total_amount), payment_status: s.payment_status, payway: s.payway || null,
  last_five_matched: s.last_five_matched || null, created_at: s.created_at, paid_at: s.paid_at || null,
  invoice_no: s.invoice_no || null, invoice_at: s.invoice_at || null, v_account: s.v_account || null,
  // 2026-12-04：ATM 虛擬帳號的銀行代碼和繳費期限（前台 M.stmt 有讀；ATM 開通前都是 null）
  v_bank: s.v_bank || null, v_expire_at: s.v_expire_at || null,
  // v1.8：回報匯款時有沒有附截圖（截圖本身只有店家看得到）、回報時間
  has_transfer_proof: !!s.transfer_proof, transfer_reported_at: s.transfer_reported_at || null,
});

/** 訂單附品項、狀態紀錄、出貨紀錄。只給這位客人自己的單。 */
async function orderShape(row) {
  const [items, log, shipments] = await Promise.all([
    // 2026-12-21：items 多 image_url（型錄照片優先，沒有就用客人拍照下單的照片），簽成 12 小時的網址。
    db.all(`SELECT oi.*, coalesce(p.image_url, oi.source_image_url) AS image_url
              FROM order_items oi LEFT JOIN products p ON p.sku = oi.sku
             WHERE oi.order_id = ? ORDER BY oi.item_id`, row.order_id).then((r) => storage.resolve(r, 'image_url')),
    db.all(`SELECT to_status, ts FROM order_status_log
              WHERE order_id = ? ORDER BY ts, log_id`, row.order_id),
    db.all(`SELECT shipment_id, carrier, tracking_no, shipped_at, eta
              FROM shipments WHERE order_id = ? ORDER BY shipped_at`, row.order_id),
  ]);
  // 2026-12-21（第 4 輪物流）：有綠界寄件單的話帶物流資訊；shipments[].status 跟著物流狀態走
  const lg = row.logistics_id ? await logisticsInfo(row.logistics_id) : null;
  return {
    order_id: row.order_id, batch: row.batch, status: row.status,
    payment_status: row.payment_status, paid: !!row.paid,
    total_twd: num(row.total_twd), ship_fee_twd: num(row.ship_fee_twd),
    split_shipped: !!row.split_shipped, statement_id: row.statement_id || null,
    ship_group_id: row.ship_group_id || null,   // v1.6：併單／拆單核准後的出貨單
    parent_order_id: row.parent_order_id || null,
    pickup: row.pickup || '', pickup_addr: row.pickup_addr || '', invoice: row.invoice || '',
    recipient_name: row.recipient_name || null,   // 2026-12-04（024）
    note: row.note || '', created_at: row.created_at,
    items: items.map((i) => ({
      item_id: i.item_id, name: i.name, qty: i.qty, jpy_taxed: num(i.jpy_taxed),
      unit_price_twd: num(i.unit_price_twd), item_status: i.item_status, source: i.source,
      size: i.size || null, image_url: i.image_url || null,
    })),
    status_log: log.map((l) => ({ to_status: l.to_status, ts: l.ts })),
    shipments: shipments.map((s) => ({
      shipment_id: s.shipment_id, carrier: s.carrier, tracking_no: s.tracking_no,
      shipped_at: s.shipped_at, eta: s.eta,
      // 2026-12-21（前台 #33）：物流狀態 shipped｜arrived_store｜picked_up｜returned。
      // 第 4 輪：有綠界寄件單就照物流狀態（還沒寄出的 created 不會有出貨紀錄，所以這裡最少是 shipped）；沒有就一律 shipped。
      status: lg && lg.status !== 'created' ? lg.status : 'shipped',
      // 第 4 輪（前台 #34）：走綠界的單多這幾欄（沒走綠界的都是 null）
      store_name: lg ? lg.store_name : null,
      pickup_deadline: lg ? lg.pickup_deadline : null,
      arrived_at: lg ? lg.arrived_at : null,
      picked_up_at: lg ? lg.picked_up_at : null,
      tracking_url: lg ? lg.track_url : null,
    })),
    logistics: lg,
  };
}

/**
 * 買家看得到的物流資訊（BUYER_API_CONTRACT §4.2d）。建立失敗、建立中的不給（店家會重建）。
 */
async function logisticsInfo(logisticsId) {
  const s = await db.one('SELECT * FROM logistics_shipments WHERE logistics_id = ?', logisticsId).catch(() => null);
  if (!s || !logistics.BUYER_STATUS[s.status]) return null;
  const b = logistics.BRANDS[s.subtype] || {};
  return {
    logistics_id: s.logistics_id,
    provider: 'ecpay',
    brand: b.brand || null,
    service: b.label || null,
    store_id: s.receiver_store_id || null,
    store_name: s.receiver_store_name || null,
    store_addr: s.receiver_addr || null,
    status: logistics.BUYER_STATUS[s.status],
    status_text: logistics.STATUS_ZH[s.status],
    carrier_msg: s.rtn_msg || null,
    status_at: s.status_at || s.created_at,
    tracking_no: [s.cvs_payment_no, b.needsValidation ? s.cvs_validation_no : null].filter(Boolean).join('') || null,
    allpay_logistics_id: s.allpay_logistics_id || null,
    arrived_at: s.arrived_at || null,
    picked_up_at: s.picked_up_at || null,
    // 取貨期限：綠界有給才有（Nick：不自己算天數）；null 時前台顯示「已到門市，請盡快取貨」
    pickup_deadline: s.pickup_deadline ? String(s.pickup_deadline instanceof Date ? s.pickup_deadline.toISOString().slice(0, 10) : s.pickup_deadline).slice(0, 10) : null,
    track_url: b.track || null,
  };
}

// ---- 1–2 會員 --------------------------------------------------------------

/**
 * 會員資料加上喊單資格：drops_limit 是目前的棄單上限（後台可改，預設 1），
 * shout_suspended 是現在是否被暫停。前台「喊單信用」頁照這兩個欄位顯示，不要寫死次數。
 */
async function profileShape(m) {
  const lim = await drops.limit();
  return { ...memberShape(m), drops_limit: lim, shout_suspended: Number(m.shout_drops) >= lim };
}

bget('/api/v1/me/profile', async ({ me }) => ok(await profileShape(me)));

const ME_FIELDS = ['nickname', 'phone', 'cvs_brand', 'cvs_store_id', 'cvs_store_name',
  'cvs_addr', 'home_addr', 'carrier', 'recipient_name'];

bpost('/api/v1/me/update', async ({ me, body }) => {
  if (body.nickname !== undefined && !String(body.nickname).trim()) {
    throw err('BAD_NICKNAME', '暱稱不能空白');
  }
  if (body.nickname !== undefined) {
    body.nickname = String(body.nickname).trim();
    if (body.nickname.length > 40) throw err('BAD_NICKNAME', '暱稱最多 40 個字');
    // 2026-12-07（B2）：撞名回 409，不要讓唯一索引丟 500
    if (await db.one('SELECT 1 AS x FROM members WHERE lower(trim(nickname)) = lower(?) AND line_user_id <> ?', body.nickname, me.line_user_id)) {
      throw err('NICKNAME_TAKEN', '這個暱稱已經有人用了，請換一個', 409);
    }
  }
  if (body.phone) {
    // 2026-12-07：09 開頭 10 碼；「-」和空白先拿掉，存純數字
    const digits = String(body.phone).replace(/[\s-]/g, '');
    if (!/^09\d{8}$/.test(digits)) throw err('BAD_PHONE', '手機格式不正確（09 開頭 10 碼）');
    body.phone = digits;
  }
  if (body.carrier) {
    // 2026-12-07：手機條碼（/ABC1234）或自然人憑證（AB12345678901234）都收。格式錯照舊回 BAD_CARRIER（見交接檔）
    const c = String(body.carrier).trim().toUpperCase();
    if (!checkoutPrefs.CARRIER_RE.test(c) && !checkoutPrefs.CITIZEN_RE.test(c)) {
      throw err('BAD_CARRIER', '載具格式不正確：手機條碼是「/」加 7 碼，自然人憑證是 2 碼英文加 14 碼數字');
    }
    body.carrier = c;
  }
  if (body.recipient_name !== undefined && body.recipient_name !== null && String(body.recipient_name).trim().length > 30) {
    throw err('BAD_RECIPIENT', '收件人姓名最多 30 個字');
  }
  if (typeof body.recipient_name === 'string') body.recipient_name = body.recipient_name.trim();
  // 2026-12-21（第 4 輪物流）：物流開著時，收件人姓名要符合綠界規則（超商取貨要對證件）。物流沒開照舊只限 30 字
  if (body.recipient_name && (await logistics.active()) && !logistics.nameOk(body.recipient_name)) {
    throw Object.assign(err('BAD_RECIPIENT_NAME', `收件人姓名要${logistics.NAME_RULE}`), { details: { rule: logistics.NAME_RULE } });
  }
  // 2026-12-21（QA Y5）：文字欄位長度上限（200KB 的地址會拖垮資料庫）
  const LIMITS = { nickname: 30, cvs_brand: 20, cvs_store_id: 30, cvs_store_name: 60, cvs_addr: 200, home_addr: 200, phone: 20 };
  for (const [k, max] of Object.entries(LIMITS)) {
    if (typeof body[k] === 'string' && body[k].trim().length > max) throw err('TOO_LONG', `${k} 最多 ${max} 個字`);
  }
  // 024 還沒跑：沒有 recipient_name 欄，先略過這一欄，其他照存（回應裡會是 null）。
  const has024 = await schema.hasColumn('members', 'recipient_name');
  const fields = ME_FIELDS.filter((f) => body[f] !== undefined && (f !== 'recipient_name' || has024));
  // 2026-12-21（第 4 輪物流）：手動改了超商品牌或店號 → 不再算「地圖選的門市」（手打的店號不拿去建寄件單）
  const same = (k) => String(body[k] ?? '').trim() === String(me[k] ?? '').trim();
  const mapCleared = fields.some((f) => ['cvs_brand', 'cvs_store_id'].includes(f) && !same(f))
    && me.cvs_map_at && (await schema.hasColumn('members', 'cvs_map_at'));
  if (fields.length) {
    const sets = fields.map((f) => `${f} = ?`).join(', ') + (mapCleared ? ', cvs_subtype = NULL, cvs_map_at = NULL' : '');   // 欄名來自上面的白名單，非使用者輸入
    try {
      await db.run(`UPDATE members SET ${sets} WHERE line_user_id = ?`,
        ...fields.map((f) => (body[f] === '' ? null : body[f])), me.line_user_id);
    } catch (e) {
      if (liff.isNicknameTaken(e)) throw err('NICKNAME_TAKEN', '這個暱稱已經有人用了，請換一個', 409);
      // 026 還沒跑：members.carrier 的 check 只收手機條碼
      if (e.code === '23514' && /carrier/.test(`${e.constraint || ''} ${e.message || ''}`)) {
        throw err('NOT_READY', '自然人憑證還沒開通（資料庫還沒更新），請先用手機條碼', 503);
      }
      throw e;
    }
  }
  return ok(await profileShape(await db.one('SELECT * FROM members WHERE line_user_id = ?', me.line_user_id)));
});

// ---- 3 首頁 ----------------------------------------------------------------

const BROADCAST_HISTORY_DAYS = 7;
const PAYMENT_DEADLINE_DEFAULT = 2;

/**
 * 這位客人現在按得下去的付款方式（2026-12-04）。規則跟 /statements/pay-init 一樣：
 *   bank   ：店家收款帳號（銀行、代碼、帳號）都填了
 *   credit ：綠界目前環境的金鑰驗證過、有回傳網址；測試環境只給店家自己的帳號
 */
async function paywaysEnabled(me) {
  const out = [];
  const s = Object.fromEntries((await db.all(
    "SELECT key, value FROM settings WHERE key IN ('bank_name','bank_code','bank_account')")).map((r) => [r.key, r.value]));
  if (s.bank_name && s.bank_code && s.bank_account) out.push('bank');
  try {
    const ecpay = require('../lib/ecpay');
    const config = require('../lib/config');
    const env = await ecpay.currentEnv();
    const creds = await ecpay.credentials(env);
    if (creds && creds.verified && config.ecpayReturnUrl && !(env === 'stage' && me.role === 'buyer')) out.push('credit');
  } catch (e) { console.warn('[home] 讀不到金流設定，先不顯示信用卡：', e.message); }
  return out;
}
const signBroadcasts = async (rows) => {
  await storage.resolve(rows, 'image_url');
  return storage.resolveList(rows, 'images');
};

bget('/api/v1/home/summary', async ({ me }) => {
  const [shopRows, batch, priceTable, broadcast, watch, todo, payways] = await Promise.all([
    db.all('SELECT key, value FROM settings'),
    currentBatch().then((b) => (b ? db.one('SELECT * FROM batches WHERE batch = ?', b) : null)),
    price.table(),
    // 開著的喊單全部回；截止或搶完的只回上架 7 天內的（「每日連線」看得到這週錯過的，可以排候補）。
    db.all(`SELECT * FROM broadcast
             WHERE (remaining > 0 AND (deadline_at IS NULL OR deadline_at > now()))
                OR created_at > now() - interval '${BROADCAST_HISTORY_DAYS} days'
             ORDER BY created_at DESC LIMIT 200`),
    db.all("SELECT item_ref FROM restock_watch WHERE line_user_id = ? AND kind = 'waitlist'", me.line_user_id),
    db.one(`SELECT
        (SELECT count(*) FROM statements WHERE line_user_id = ? AND payment_status <> '已核對') AS unpaid_statements,
        (SELECT count(*) FROM cart_items WHERE line_user_id = ? AND status = 'pending') AS pending_cart`,
      me.line_user_id, me.line_user_id),
    paywaysEnabled(me),
  ]);
  // 2026-12-04：團卡的「N 人已下單」—— 本團已下單（沒取消）的不重複客人數。
  const joined = batch ? Number((await db.one(
    "SELECT count(DISTINCT line_user_id) AS n FROM orders WHERE batch = ? AND status <> '已取消'", batch.batch)).n) : 0;
  const s = Object.fromEntries(shopRows.map((r) => [r.key, r.value]));
  const waitlisted = new Set(watch.map((w) => w.item_ref));
  const t = Date.now();
  // 站內通知中心的未讀數（v1.6，016）。正式庫還沒跑 016 時沒有 read_at，回 null，前台不顯示紅點。
  let inboxUnread = null;
  try {
    inboxUnread = Number((await db.one(
      'SELECT count(*) AS n FROM notification_outbox WHERE line_user_id = ? AND read_at IS NULL AND kind <> \'owner_alert\'', me.line_user_id)).n);
  } catch { /* 016 還沒跑 */ }
  const lgOn = await logistics.active().catch(() => null);
  return ok({
    shop: {
      name: s.shop_name || '', bank_name: s.bank_name || '', bank_code: s.bank_code || '',
      bank_account: s.bank_account || '',
      bank_holder: s.bank_holder || '',
      // 合約 v1.1 #5：缺值時前台改引導信用卡／ATM，所以直接給一個旗標，
      // 不要逼前台去判斷空字串。
      bank_ready: !!(s.bank_name && s.bank_code && s.bank_account),
      // 沒設定時用預設 2 天（跟後台「付款期限」、逾期提醒同一個預設值），不會是 null。
      payment_deadline_days: int(s.payment_deadline_days) || PAYMENT_DEADLINE_DEFAULT,
      // 2026-12-04：現在真的能用的付款方式。'bank' 匯款（收款帳號填好）、'credit' 線上刷卡（綠界開通）。
      // 前台只顯示這裡有的；ATM 虛擬帳號還沒開通，不會出現。
      payways_enabled: payways,
      bulky_add_min: int(s.bulky_add_min), bulky_add_max: int(s.bulky_add_max),
      statement_days: s.statement_days || statementDays.DEFAULT,
      // 下一個結算日（台灣日期 YYYY-MM-DD），前台顯示「下次結算」用。v1.6
      next_statement_date: s.statement_auto === 'off' ? null : statementDays.nextDue(s.statement_days),
      // 前台結帳頁顯示的運費；跟結帳實際收的同一個來源（lib/shipfee）。
      ship_fee: shipfee.fromSettings(s),
      // 滿額免運門檻（看單張訂單的商品小計）；null = 這種取貨方式沒有免運。
      // 前台用它顯示「再買 NT$xxx 免運」，實際收費一樣由後端照同一份設定算。
      ship_free: shipfee.freeFromSettings(s),
      // 首頁團卡：true＝一律顯示、false＝一律隱藏、null＝自動（有開團才顯示，前台自己判斷）。v1.5.2
      show_trip_card: s.show_trip_card === 'show' ? true : s.show_trip_card === 'hide' ? false : null,
      // 2026-12-21（第 3 輪 C）：照片／喊單上有價格就自動報價（店主可以在後台關掉）。預設開。
      auto_quote: s.auto_quote !== 'off',
      // 2026-12-21（第 4 輪物流）：綠界物流有沒有開（開了 → 超商用地圖選門市）。可選哪些超商看 GET /logistics/config
      logistics_enabled: !!lgOn,
      logistics_brands: lgOn ? lgOn.brands.map((x) => logistics.BRANDS[x].brand) : [],
    },
    batch: batch ? {
      batch: batch.batch, name: batch.name, region: batch.region, close_at: batch.close_at,
      buy_at: batch.buy_at, back_at: batch.back_at, ship_at: batch.ship_at, stage: batch.stage,
      joined,
    } : null,
    price_table: priceTable,
    // 喊單照片存的是 `storage:` 參照（私有 bucket），給前台前換成 15 分鐘的簽名網址。
    // 過期時前台會重抓 /home/summary 換新的（前台 imgExpired()）。
    broadcast: await signBroadcasts(broadcast.map((b) => ({
      send_id: b.send_id, name: b.name, jpy_taxed: num(b.jpy_taxed), price_twd: num(b.price_twd),
      quantity: b.quantity, remaining: b.remaining, deadline_at: b.deadline_at,
      note: b.note || '', image_url: b.image_url || null,
      // v1.6 每日連線＋1：上架時間（前台依台灣日期分組）、多張照片、尺寸選項
      listed_at: b.created_at,
      images: Array.isArray(b.images) && b.images.length ? [...b.images] : (b.image_url ? [b.image_url] : []),
      sizes: Array.isArray(b.sizes) && b.sizes.length ? b.sizes : null,
      open: b.remaining > 0 && (!b.deadline_at || new Date(b.deadline_at).getTime() > t),
      waitlisted: waitlisted.has(b.send_id),
    }))),
    todo: { unpaid_statements: todo.unpaid_statements, pending_cart: todo.pending_cart, inbox_unread: inboxUnread },
  });
});

module.exports = { OCR_MAX_ATTEMPTS, PHOTO_ORDER_NAME, priceTrusted, ocrState, looksLikeFile, cartShape, orderShape, memberShape, statementShape, bget, bpost, err, num, int };

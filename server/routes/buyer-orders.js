'use strict';
/**
 * 買家 API —— 結帳、訂單、物流、對帳單（合約端點 18～26）。
 *
 * 這裡有兩條線不能讓前台碰：
 *   金額  —— 售價、運費、總額全由後端算。前台送來的數字一律忽略。
 *   地址  —— 取貨地址從會員資料帶，不從請求讀，否則等於讓人改寄送目的地。
 */
const db = require('../lib/db');
const config = require('../lib/config');
const ecpay = require('../lib/ecpay');
const state = require('../lib/state');
const { currentBatch } = require('../lib/batch');
const { feeFor, HOME_PICKUP } = require('../lib/shipfee');
const { ok } = require('../lib/http');
const { now, uid, nextOrderId } = require('../lib/ids');
const storage = require('../lib/storage');
const checkoutPrefs = require('../lib/checkout-prefs');
const pk = require('../lib/pickup');
const logistics = require('../lib/logistics');
const schema = require('../lib/schema');
const ownerNotify = require('../lib/owner-notify');
const customerNotify = require('../lib/customer-notify');
const AUTO_QUOTE_REASON = '價格已確認，自動報價';
const { orderShape, statementShape, priceTrusted, bget, bpost, err, num, int } = require('./buyer');

async function myOrder(orderId, user) {
  const row = await db.one(
    'SELECT * FROM orders WHERE order_id = ? AND line_user_id = ?', orderId, user);
  if (!row) throw err('ORDER_NOT_FOUND', '找不到這張訂單', 404);
  return row;
}

// ---- 18 結帳 ---------------------------------------------------------------

function invoiceText(inv, me) {
  const type = String((inv && inv.type) || 'carrier');
  if (type === 'donate') {
    // v1.8：可以帶捐贈碼（3～7 位數字）
    const code = inv && inv.donate_code ? String(inv.donate_code) : '';
    if (code && !/^\d{3,7}$/.test(code)) throw err('BAD_DONATE_CODE', '捐贈碼是 3～7 位數字');
    return code ? `捐贈發票 ${code}` : '捐贈發票';
  }
  if (type === 'tax') {
    const id = String((inv && inv.tax_id) || '');
    if (!/^\d{8}$/.test(id)) throw err('BAD_TAX_ID', '統一編號必須是 8 碼數字');
    const company = inv && inv.company ? String(inv.company).trim().slice(0, 60) : '';
    return company ? `統編 ${id} ${company}` : `統編 ${id}`;
  }
  const incomplete = (message, field) => Object.assign(err('INVOICE_INCOMPLETE', message), { details: { missing: [field] } });
  // 2026-12-07（B3）：自然人憑證
  if (type === 'citizen') {
    const id = String((inv && inv.citizen_id) || '').trim().toUpperCase();
    if (!checkoutPrefs.CITIZEN_RE.test(id)) throw incomplete(checkoutPrefs.CITIZEN_MSG, 'citizen_id');
    return `自然人憑證 ${id}`;
  }
  if (type !== 'carrier') throw err('BAD_INVOICE', '發票類型不正確');
  // 2026-12-07（B3）：手機條碼一定要有、格式要對。沒帶就用會員資料存的載具；兩邊都沒有 → INVOICE_INCOMPLETE
  const carrier = String((inv && inv.carrier) || (me && me.carrier) || '').trim().toUpperCase();
  // 會員資料存的是自然人憑證（/me/update 兩種都收）→ 照自然人憑證開
  if (!(inv && inv.carrier) && checkoutPrefs.CITIZEN_RE.test(carrier)) return `自然人憑證 ${carrier}`;
  if (!checkoutPrefs.CARRIER_RE.test(carrier)) throw incomplete(checkoutPrefs.CARRIER_MSG, 'carrier');
  return `手機載具 ${carrier}`;
}

/**
 * 2026-12-21（第 4 輪物流）：物流開著才檢查（沒開維持原本手動輸入門市）。
 * 回這張單的門市快照（存進 orders.logistics_dest），物流沒開回 null。
 */
async function logisticsCheck(me, recipientIn) {
  const s = await logistics.active();
  if (!s) return null;
  if (!me.cvs_map_at || !me.cvs_subtype || !me.cvs_store_id || !s.brands.includes(me.cvs_subtype)) {
    // OK 超商 C2C 已停止服務（2026/7/1）：舊會員資料還是 OK 的，講清楚原因
    const msg = logistics.endedBrand(me.cvs_subtype) ? logistics.ENDED_MSG : '超商取貨請用地圖選門市';
    throw Object.assign(err('PICKUP_INCOMPLETE', msg), { details: { missing: ['store'], map_required: true } });
  }
  const name = String(recipientIn || me.recipient_name || me.display_name || '').trim();
  if (!logistics.nameOk(name)) {
    throw Object.assign(err('BAD_RECIPIENT_NAME', `收件人姓名要${logistics.NAME_RULE}（超商取貨時要對證件）`),
      { details: { rule: logistics.NAME_RULE, value: name || null } });
  }
  if (!logistics.cellOk(String(me.phone || '').replace(/[\s-]/g, ''))) {
    throw Object.assign(err('PICKUP_INCOMPLETE', '超商取貨要填手機（09 開頭 10 碼），包裹到店會傳簡訊'), { details: { missing: ['phone'] } });
  }
  return { subtype: me.cvs_subtype, store_id: me.cvs_store_id, store_name: me.cvs_store_name, addr: me.cvs_addr || null };
}

bpost('/api/v1/orders/checkout', async ({ me, body }) => {
  const ids = Array.isArray(body.cart_ids) ? body.cart_ids.map(String) : [];
  if (!ids.length) throw err('EMPTY_CART', '購物車是空的');

  // v1.8：沒帶取貨方式、發票、備註的，用客人存的結帳偏好補（/me/checkout-prefs）。
  const filled = checkoutPrefs.fill(me, body);
  const pickupType = String((filled.pickup && filled.pickup.type) || '');
  if (!['cvs', 'home'].includes(pickupType)) throw err('BAD_PICKUP', '請選擇取貨方式');
  // 2026-12-07（B3）：寄送資料要齊。門市／地址一律從會員資料帶（前台送的不採信）；
  // 超商要有門市名稱，宅配要有收件人、手機、地址 → 不齊回 PICKUP_INCOMPLETE（details.missing）
  const recipientIn = (body.recipient_name !== undefined && body.recipient_name !== null && String(body.recipient_name).trim())
    ? String(body.recipient_name).trim().slice(0, 30) : null;
  pk.resolve(me, { type: pickupType, recipient: recipientIn || undefined });
  // 2026-12-21（第 4 輪物流）：綠界物流開著、選超商 → 門市要用電子地圖選、收件人姓名和手機要符合綠界規則
  const logisticsDest = pickupType === 'cvs' ? await logisticsCheck(me, recipientIn) : null;
  const invoice = invoiceText(filled.invoice, me);

  const items = await db.all(
    `SELECT * FROM cart_items WHERE line_user_id = ? AND cart_id = ANY(?::text[])
       AND status IN ('pending','confirmed') ORDER BY created_at, cart_id`,
    me.line_user_id, ids);
  // 2026-12-21（QA R1）：帶來的品項有任何一件已經結帳過（另一個分頁、重送）→ 409，不會只拿剩下的幾件再開一張
  const done = await db.one(
    "SELECT count(*) AS n FROM cart_items WHERE line_user_id = ? AND cart_id = ANY(?::text[]) AND status = 'ordered'", me.line_user_id, ids);
  if (Number(done.n) > 0) throw err('CART_ALREADY_ORDERED', '這些品項已經結帳過了（或購物車有變動），請重新整理後再試', 409);
  if (!items.length) throw err('CART_NOT_FOUND', '購物車品項已不存在', 404);
  if (items.some((i) => i.status !== 'confirmed')) {
    throw err('NOT_CONFIRMED', '還有品項尚未確認，請先確認後再送出', 409);
  }
  // 2026-12-21（正式環境實測）：申請取消、店家還沒處理的品項不能帶進訂單
  const cancelling = items.filter((i) => i.cancel_status === 'requested');
  if (cancelling.length) {
    throw Object.assign(err('CANCEL_PENDING', '有品項正在申請取消，等店家處理後再結帳', 409),
      { details: { cart_ids: cancelling.map((i) => i.cart_id) } });
  }

  // 取貨地址一律從會員資料帶 —— 前台不傳、也不採信。
  const pickup = pickupType === 'cvs'
    ? [me.cvs_brand, me.cvs_store_name].filter(Boolean).join(' ') || '超商取貨'
    : HOME_PICKUP;
  const pickupAddr = pickupType === 'cvs' ? (me.cvs_addr || '') : (me.home_addr || '');
  const subtotal = items.reduce((a, i) => a + (num(i.price_twd) || 0) * i.qty, 0);
  const fee = await feeFor(pickupType, subtotal);

  // 2026-12-04 結帳金額保護：前台確認視窗給客人看的總額（expected_total）跟後端現在算的不一樣
  // （例如開著舊頁面的時候，店主改了運費或價目表），就不要成立訂單，回新的金額讓客人重新確認。
  // 沒帶 expected_total 的舊前台照舊。
  if (body.expected_total !== undefined && body.expected_total !== null && body.expected_total !== '') {
    const expected = Number(body.expected_total);
    if (!Number.isFinite(expected)) throw err('BAD_EXPECTED_TOTAL', 'expected_total 要是數字');
    if (Math.round(expected) !== Math.round(subtotal + fee)) {
      const fmt = (v) => 'NT$' + Math.round(v).toLocaleString('en-US');
      throw Object.assign(new Error(`金額有更新：現在是 ${fmt(subtotal + fee)}（原本畫面上是 ${fmt(expected)}），請確認後再送出`), {
        code: 'PRICE_CHANGED', status: 409,
        details: {
          expected_total: Math.round(expected), subtotal, ship_fee: fee, total: subtotal + fee,
          items: items.map((i) => ({ cart_id: i.cart_id, name: i.name, qty: i.qty, unit_price_twd: num(i.price_twd) || 0 })),
        },
      });
    }
  }
  // 2026-12-04（024）：收件人。前台可以帶 recipient_name，沒帶用會員資料的收件人，再沒有用 LINE 顯示名稱。
  const recipient = (body.recipient_name !== undefined && body.recipient_name !== null && String(body.recipient_name).trim())
    ? String(body.recipient_name).trim().slice(0, 30)
    : (me.recipient_name || me.display_name || me.nickname || null);
  const has024 = await schema.hasColumn('orders', 'recipient_name');

  const orderId = await db.tx(async () => {
    // 2026-12-21（QA R1）：先在交易裡「認領」這批購物車品項（條件式 UPDATE 就是鎖）。
    // 同一批品項同時結帳好幾次（兩個分頁、逾時重試換了 Idempotency-Key、不同的 Vercel 實例）：
    // 第一個改到全部、其他的改不到 → 409，整個交易作廢，不會多開訂單。
    const claimed = await db.run(
      `UPDATE cart_items SET status = 'ordered'
        WHERE line_user_id = ? AND cart_id = ANY(?::text[]) AND status = 'confirmed'`,
      me.line_user_id, items.map((i) => i.cart_id));
    if (Number(claimed.changes) !== items.length) {
      throw err('CART_ALREADY_ORDERED', '這些品項已經結帳過了（或購物車有變動），請重新整理後再試', 409);
    }
    const id = await nextOrderId(db);
    const batch = await currentBatch();
    await db.run(
      `INSERT INTO orders (order_id, line_user_id, batch, status, payment_status, total_twd,
                           ship_fee_twd, pickup, pickup_addr, invoice, note, created_at${has024 ? ', recipient_name' : ''})
       VALUES (?,?,?,'待確認','待付款',?,?,?,?,?,?,?${has024 ? ',?' : ''})`,
      id, me.line_user_id, batch, subtotal + fee, fee,
      pickup, pickupAddr, invoice, filled.note || null, now(), ...(has024 ? [recipient] : []));
    if (logisticsDest) await db.run('UPDATE orders SET logistics_dest = ? WHERE order_id = ?', JSON.stringify(logisticsDest), id);
    for (const i of items) {
      // 尺寸（012）有選才寫，正式庫還沒跑 012 時結帳照常。
      const sized = i.size !== undefined && i.size !== null;
      await db.run(
        `INSERT INTO order_items (item_id, order_id, name, qty, jpy_taxed, unit_price_twd,
                                  item_status, source, source_image_url${sized ? ', size' : ''})
         VALUES (?,?,?,?,?,?,'待採買',?,?${sized ? ',?' : ''})`,
        uid('IT'), id, i.name, i.qty, num(i.jpy_taxed), num(i.price_twd) || 0,
        i.source, i.image_url || null, ...(sized ? [i.size] : []));
    }
    return id;
  });
  // 2026-12-21（第 3 輪 C）：每一項的價格都可信（priceTrusted，跟購物車的 price_trusted 同一支）、店主沒關自動報價
  // → 直接成立「已報價」（運費上面已照取貨方式和免運門檻算好），推一則報價通知。任何一項不可信 → 照舊待確認。
  let autoQuoted = false;
  if ((await db.setting('auto_quote', '')) !== 'off' && items.every(priceTrusted)) {
    try {
      await state.transition(orderId, state.STATUS.QUOTED, { actor: 'system', reason: AUTO_QUOTE_REASON });
      autoQuoted = true;
    } catch (e) {
      // 例如有 0 元品項（不應該發生，priceTrusted 已經擋了）：留在待確認讓店主報價，結帳本身不失敗。
      console.warn('[checkout] 自動報價沒成功，留在待確認：', orderId, e.code || '', e.message);
    }
  }
  const orderRow = await db.one('SELECT * FROM orders WHERE order_id = ?', orderId);
  const created = await orderShape(orderRow);
  const pieces = created.items.reduce((a, i) => a + i.qty, 0);
  if (autoQuoted) {
    await customerNotify.orderQuoted(orderRow, { itemCount: pieces, statementDaysRaw: await db.setting('statement_days', '') });
  }
  // 2026-12-21（第 3 輪 A）：通知店主有新訂單（自動報價了就寫金額，沒有就寫待報價）
  const ntd = 'NT$' + Math.round(created.total_twd).toLocaleString('en-US');
  await ownerNotify.alert({ kind: 'new_order', target: orderId, ref: orderId,
    title: `${me.nickname || '客人'} 下了新訂單 ${orderId}，${pieces} 件，${autoQuoted ? `已自動報價 ${ntd}` : '待報價'}`,
    body: created.items.slice(0, 5).map((i) => `${i.name} ×${i.qty}`).join('\n') + (created.items.length > 5 ? `\n…等 ${created.items.length} 項` : '') });
  return ok(created);
});

// ---- 19–20 訂單 ------------------------------------------------------------
//
// /orders/list 與 /orders/detail 沒有買家專屬版本，刻意的：它們早就存在，
// 而且早就依角色只回自己的單。再開一支同路徑的只會被路由器忽略，開不同路徑
// 又違背合約。所以改成既有端點在 role='buyer' 時輸出合約形狀 ——
// 見 routes/orders.js。一條路徑、一份權限判斷。

// ---- 21 申請先出貨 ---------------------------------------------------------

bpost('/api/v1/orders/split-request', async ({ me, body }) => {
  const order = await myOrder(String(body.order_id ?? ''), me.line_user_id);
  const on = body.on !== false;
  if (on) {
    // 「部分到貨」在這個系統裡不是訂單狀態，而是品項狀態的組合 ——
    // 有東西到了、但還沒到齊，才談得上先出一部分。
    if (!['已報價', '已到貨'].includes(order.status)) {
      throw err('NOT_SPLITTABLE', '這張訂單目前不能申請先出貨', 409);
    }
    const c = await db.one(
      `SELECT count(*) FILTER (WHERE item_status = '已到貨') AS arrived,
              count(*) FILTER (WHERE item_status <> '已到貨') AS waiting
         FROM order_items WHERE order_id = ?`, order.order_id);
    if (!(c.arrived > 0 && c.waiting > 0)) {
      throw err('NOT_SPLITTABLE', '還沒有部分到貨，暫時不能申請先出貨', 409);
    }
  }
  await db.run('UPDATE orders SET split_shipped = ? WHERE order_id = ?', on, order.order_id);
  return ok(await orderShape(await db.one('SELECT * FROM orders WHERE order_id = ?', order.order_id)));
});

// ---- 22 我已收到 -----------------------------------------------------------

bpost('/api/v1/orders/received', async ({ me, body }) => {
  const order = await myOrder(String(body.order_id ?? ''), me.line_user_id);
  // 合法與否由資料庫的狀態規則判定，程式端不重複一份規則 —— 兩份就會各自漂移。
  await state.transition(order.order_id, state.STATUS.DELIVERED, { actor: me.line_user_id });
  return ok(await orderShape(await db.one('SELECT * FROM orders WHERE order_id = ?', order.order_id)));
});

// ---- 23 物流追蹤 -----------------------------------------------------------

/**
 * 合約 [待確認] #3：貨態來源尚未決定（物流商 API 或人工輸入）。
 * 在那之前，events 由我們確實知道的事實組成 —— 出貨時間與送達時間。
 * 寧可少幾筆，也不要生出一段沒有根據的運送歷程。
 */
bget('/api/v1/shipments/track', async ({ me, query }) => {
  const order = await myOrder(String(query.order_id || ''), me.line_user_id);
  const rows = await db.all(
    'SELECT * FROM shipments WHERE order_id = ? ORDER BY shipped_at', order.order_id);
  // 欄位名以 004_japan_compat 之後為準：ts，不是 001 原本的 at。
  const delivered = await db.one(
    "SELECT ts FROM order_status_log WHERE order_id = ? AND to_status = '已送達' ORDER BY ts DESC LIMIT 1",
    order.order_id);
  // 2026-12-21（第 4 輪物流）：走綠界物流的單，貨態用綠界回傳的每一筆（不算 info 以外的都列，文字照綠界）
  let lgEvents = null;
  if (order.logistics_id) {
    const evs = await db.all(
      `SELECT e.rtn_code, e.rtn_msg, e.category, e.created_at, s.receiver_store_name FROM logistics_events e
         JOIN logistics_shipments s ON s.logistics_id = e.logistics_id
        WHERE e.logistics_id = ? ORDER BY e.created_at`, order.logistics_id).catch(() => []);
    if (evs.length) {
      lgEvents = evs.map((e) => ({ ts: e.created_at, status: e.rtn_msg || logistics.STATUS_ZH[e.category] || e.rtn_code,
        place: ['arrived', 'picked_up'].includes(e.category) ? (e.receiver_store_name || order.pickup || '') : '', code: e.rtn_code, stage: e.category }));
    }
  }
  return ok(rows.map((s) => {
    const events = lgEvents || [{ ts: s.shipped_at, status: '已出貨', place: s.carrier || '' }];
    if (!lgEvents && delivered) events.push({ ts: delivered.ts, status: '已送達', place: order.pickup || '' });
    return {
      shipment_id: s.shipment_id, carrier: s.carrier, tracking_no: s.tracking_no,
      shipped_at: s.shipped_at, eta: s.eta, events,
    };
  }));
});

// ---- 24 對帳單 -------------------------------------------------------------

async function myStatement(id, user) {
  const s = await db.one(
    'SELECT * FROM statements WHERE statement_id = ? AND line_user_id = ?', id, user);
  if (!s) throw err('STATEMENT_NOT_FOUND', '找不到這張對帳單', 404);
  return s;
}

bget('/api/v1/statements/list', async ({ me }) => {
  const rows = await db.all(
    'SELECT * FROM statements WHERE line_user_id = ? ORDER BY created_at DESC', me.line_user_id);
  const withOrders = await Promise.all(rows.map(async (s) => {
    const ids = await db.all('SELECT order_id FROM orders WHERE statement_id = ? ORDER BY order_id', s.statement_id);
    return statementShape({ ...s, order_ids: ids.map((o) => o.order_id) });
  }));
  // 未結算 = 已報價以上、還沒被歸進任何對帳單的訂單。
  const unbilled = await db.one(
    `SELECT count(*) AS count, coalesce(sum(total_twd), 0) AS amount FROM orders
      WHERE line_user_id = ? AND statement_id IS NULL AND payment_status <> '已核對'
        AND status IN ('已報價','已購買','已到貨','已出貨','已送達')`, me.line_user_id);
  // 2026-12-21（QA A4）：後台單張收款的單（已核對）不算未結算，不然前台一直顯示「現在就結帳」，按下去 409。
  return ok({
    statements: withOrders,
    unbilled: { count: unbilled.count, amount: num(unbilled.amount) || 0 },
  });
});

// ---- v1.8 提前結帳 --------------------------------------------------------
//
// 客人不想等月結：把自己「已報價以上、還沒進對帳單、還沒付」的訂單，現在就開成一張對帳單。
// 跟店主按「結算」、每月自動結算走同一段（generateStatements）：同一把鎖、同一套挑單規則，
// 不會跟排程撞在一起結兩次。開出來一樣會收到「對帳單通知」。
bpost('/api/v1/statements/early', async ({ me }) => {
  const created = await require('./admin-shop').generateStatements(me.line_user_id, me.line_user_id);
  if (!created.length) throw err('NOTHING_TO_BILL', '目前沒有可以結帳的訂單（要店家報好價的訂單才能結帳）', 409);
  await require('../lib/audit').record({ actor: me.line_user_id, action: 'statements.early', target: created[0].statement_id,
    detail: { order_count: created[0].order_count, total_amount: created[0].total_amount }, result: 'ok' });
  const s = await db.one('SELECT * FROM statements WHERE statement_id = ?', created[0].statement_id);
  const ids = await db.all('SELECT order_id FROM orders WHERE statement_id = ? ORDER BY order_id', s.statement_id);
  return ok(statementShape({ ...s, order_ids: ids.map((o) => o.order_id) }));
});

// ---- 25 回報末五碼 ---------------------------------------------------------

const PROOF_EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const PROOF_MAX = 3 * 1024 * 1024;

bpost('/api/v1/statements/report-transfer', async ({ me, body }) => {
  const s = await myStatement(String(body.statement_id ?? ''), me.line_user_id);
  const last5 = String(body.last5 ?? '');
  if (!/^\d{5}$/.test(last5)) throw err('BAD_LAST5', '請填轉帳帳號末五碼（5 碼數字）');
  if (s.payment_status === '已核對') throw err('ALREADY_PAID', '這張對帳單已經付清了', 409);
  // v1.8 選填：匯款截圖（data URL）。存私有 Storage，只有店家看得到。
  let proof = null;
  if (body.screenshot) {
    const m = /^data:(image\/[a-z]+);base64,([A-Za-z0-9+/=]+)$/i.exec(String(body.screenshot));
    const ext = m && PROOF_EXT[m[1].toLowerCase()];
    if (!ext) throw err('BAD_IMAGE', '截圖格式不對，請選 JPG、PNG 或 WebP');
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length || buf.length > PROOF_MAX) throw err('BAD_IMAGE', '截圖太大（上限 3 MB）');
    try {
      proof = await storage.put(`transfer/${s.statement_id}-${Date.now()}.${ext}`, buf, m[1]);
    } catch (e) {
      console.error('[buyer] 匯款截圖上傳失敗：', e.message);
      throw Object.assign(new Error('截圖上傳失敗，請再試一次'), { code: 'UPLOAD_FAILED', status: 503 });
    }
  }
  await db.tx(async () => {
    await db.run(
      `UPDATE statements SET payment_status = '待官方確認', payway = 'bank', last_five_matched = ?
        WHERE statement_id = ?`, last5, s.statement_id);
    // 留一筆待核對紀錄，店主在後台對帳時看得到 —— 光改狀態沒有金流軌跡。
    // 2026-12-21（QA O9）：同一張對帳單重送（改末五碼、連按）只留一筆待核對，不會每送一次多一筆全額。
    const upd = await db.run(
      `UPDATE payments SET last5 = ?, received_at = ?
        WHERE statement_id = ? AND method = 'transfer' AND reconciled_by IS NULL`,
      last5, now(), s.statement_id);
    if (Number(upd.changes) === 0) {
      await db.run(
        `INSERT INTO payments (payment_id, statement_id, amount_twd, method, last5, received_at)
         VALUES (?,?,?,'transfer',?,?)`,
        uid('PAY'), s.statement_id, num(s.total_amount), last5, now());
    }
  });
  try {
    await db.run('UPDATE statements SET transfer_reported_at = ?, transfer_proof = coalesce(?, transfer_proof) WHERE statement_id = ?',
      now(), proof, s.statement_id);
  } catch (e) {
    if (e.code !== '42703') throw e;   // 022 還沒跑：截圖先不存，回報本身照常
    if (proof) console.warn('[buyer] 022 還沒跑，匯款截圖沒有記到對帳單上：', proof);
  }
  // 2026-12-21（第 3 輪 A）：通知店主去核對
  await ownerNotify.alert({ kind: 'transfer_reported', target: s.statement_id, ref: `${s.statement_id}:${last5}`,
    title: `${me.nickname || '客人'} 回報匯款 NT$${Math.round(num(s.total_amount)).toLocaleString('en-US')}，末五碼 ${last5}`,
    body: `對帳單 ${s.statement_id}，請到付款對帳核對${proof ? '（有附截圖）' : ''}` });
  // 2026-12-21（QA A5）：回應也要帶 order_ids（以前是 []，前台顯示「共 0 筆」）
  const ids = await db.all('SELECT order_id FROM orders WHERE statement_id = ? ORDER BY order_id', s.statement_id);
  return ok(statementShape({ ...(await db.one('SELECT * FROM statements WHERE statement_id = ?', s.statement_id)), order_ids: ids.map((o) => o.order_id) }));
});

// ---- 26 線上付款 -----------------------------------------------------------

bpost('/api/v1/statements/pay-init', async ({ me, body }) => {
  const s = await myStatement(String(body.statement_id ?? ''), me.line_user_id);
  const payway = String(body.payway ?? '');
  // 合約 v1.1 #2：第一波綠界只走信用卡與 ATM，LINE Pay 第二波另外串。
  if (!['credit', 'atm'].includes(payway)) throw err('BAD_PAYWAY', '暫時只支援信用卡與 ATM');
  if (s.payment_status === '已核對') throw err('ALREADY_PAID', '這張對帳單已經付清了', 409);

  if (payway === 'atm') {
    // 重複取號要回同一組，否則客人手上會有兩組帳號，入帳對不起來。
    if (s.v_account) {
      return ok({ flow: 'vacc', v_account: s.v_account, v_bank: s.v_bank, v_expire_at: s.v_expire_at });
    }
    // 虛擬帳號要由銀行或金流商配號，我們生不出來。合約 [待確認] #4 未決之前
    // 寧可明講「還沒開通」，也不要發一組不存在的帳號出去。
    throw Object.assign(new Error('ATM 轉帳尚未開通，請改用信用卡或銀行轉帳'),
      { code: 'NOT_CONFIGURED', status: 503 });
  }

  // 信用卡：綠界 AIO。金鑰在 Supabase Vault，店主在後台「金流設定」填（lib/ecpay.js）。
  const env = await ecpay.currentEnv();
  const creds = await ecpay.credentials(env);
  if (!creds || !creds.verified) {
    throw Object.assign(new Error('線上刷卡尚未開通，請改用銀行轉帳'), { code: 'NOT_CONFIGURED', status: 503 });
  }
  // 測試環境不會真的扣款，公開的測試卡號誰都能刷 —— 只讓店家自己的帳號測試，
  // 否則客人刷一張測試卡就把對帳單「付清」了。
  if (env === 'stage' && me.role === 'buyer') {
    throw Object.assign(new Error('線上刷卡測試中，暫時請改用銀行轉帳'), { code: 'NOT_CONFIGURED', status: 503 });
  }
  if (!config.ecpayReturnUrl) {
    throw Object.assign(new Error('線上刷卡尚未開通，請改用銀行轉帳'), { code: 'NOT_CONFIGURED', status: 503 });
  }
  const amount = Math.round(num(s.total_amount));
  if (!(amount > 0)) throw err('BAD_AMOUNT', '這張對帳單沒有需要付款的金額', 409);

  // MerchantTradeNo 永久唯一：每按一次付款就開一筆新的交易，舊的那筆如果之後
  // 還是付成功了，回調一樣找得回這張對帳單。
  const tradeNo = ecpay.newTradeNo();
  const fields = {
    MerchantID: creds.merchantId,
    MerchantTradeNo: tradeNo,
    MerchantTradeDate: ecpay.taipeiStamp(),
    PaymentType: 'aio',
    TotalAmount: String(amount),
    TradeDesc: 'HEEEHABABY',
    ItemName: `對帳單 ${s.statement_id}`,
    ReturnURL: config.ecpayReturnUrl,
    ChoosePayment: 'Credit',
    EncryptType: '1',
    CustomField1: s.statement_id,
  };
  fields.CheckMacValue = ecpay.checkMac(fields, creds.hashKey, creds.hashIv);
  await db.tx(async () => {
    await db.run(
      'INSERT INTO ecpay_trades (merchant_trade_no, statement_id, env, amount_twd, created_by) VALUES (?,?,?,?,?)',
      tradeNo, s.statement_id, env, amount, me.line_user_id);
    await db.run('UPDATE statements SET payway = ?, trade_no = ? WHERE statement_id = ?',
      payway, tradeNo, s.statement_id);
  });
  return ok({ flow: 'redirect', action: ecpay.BASE[env] + ecpay.CHECKOUT_PATH, fields, test_mode: env === 'stage' });
});

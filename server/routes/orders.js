'use strict';
const db = require('../lib/db');
const orderLock = require('../lib/order-lock');
const { get, post, ok } = require('../lib/http');
const auth = require('../lib/auth');
const audit = require('../lib/audit');
const { STATUS, transition } = require('../lib/state');
const customerNotify = require('../lib/customer-notify');
const checkoutPrefs = require('../lib/checkout-prefs');
const { uid, now } = require('../lib/ids');
const { round2 } = require('../lib/money');
const notify = require('../lib/notify');
const storage = require('../lib/storage');
const procKey = require('../lib/proc-key');
// 買家合約的資料形狀。共用同一份，後台改欄位時買家端不會悄悄跟著跑掉。
const buyerShape = require('./buyer');

const err = (code, message, status = 400) => Object.assign(new Error(message), { code, status });

/**
 * LEFT JOIN 是刻意的：買家從前台下的單（文字、拍照、許願）沒有 SKU。
 * 用 INNER JOIN 的話，這些品項會整個從後台消失 —— 店主打開訂單看到零個品項，
 * 連報價都無從報起。沒有型錄資料時，品名與圖片退回訂單當下的快照。
 */
async function itemsOf(orderId) {
  // 2026-12-21：source_image_url 存的是私有 bucket 的 `storage:` 參照（拍照下單），前台直接拿去當 src 會破圖。
  // image_url（型錄照片優先、沒有才用下單照片）和 source_image_url 都換成短效簽名網址，畫面一律用 image_url。
  const rows = await storage.resolve(await db.all(
    `SELECT oi.*, coalesce(p.name_zh, oi.name) AS name_zh, p.name_local, p.brand,
            coalesce(p.image_url, oi.source_image_url) AS image_url
       FROM order_items oi LEFT JOIN products p ON p.sku = oi.sku
      WHERE oi.order_id = ? ORDER BY oi.item_id`, orderId), 'image_url');
  return storage.resolve(rows, 'source_image_url');
}

/** Procurement state per order — drives the scan check 6. */
async function procurementCoverage(orderId) {
  // 2026-12-07（B1）：沒有 sku 的品項也比對得到採買列；「尚缺」列品名（以前是 sku，沒 sku 的變成空白）
  const match = await procKey.matchSql('pr', 'oi');
  const rows = await db.all(
    `SELECT oi.sku, oi.qty, oi.size, coalesce(p.name_zh, oi.name) AS name, pr.state, pr.got_qty, pr.need_qty
       FROM order_items oi
       JOIN orders o ON o.order_id = oi.order_id
       LEFT JOIN products p ON p.sku = oi.sku
       LEFT JOIN procurements pr ON ${match} AND pr.batch = o.batch
      WHERE oi.order_id = ? ORDER BY oi.item_id`, orderId);
  const missing = rows.filter((r) => r.state !== 'got');
  return {
    total: rows.length,
    missing: missing.map((r) => `${r.name || r.sku || '（未命名品項）'}${r.size ? `（${r.size}）` : ''} ×${r.qty}`),
    missing_skus: missing.map((r) => r.sku || null),
    complete: rows.length > 0 && missing.length === 0,
  };
}

/** 買家端的請求：buyer 角色，或任何人用 LIFF 的 LINE ID Token 進來（app.js 標 via = 'liff'）。 */
const asBuyer = (actor) => actor.role === 'buyer' || actor.via === 'liff';

// F-03 訂單查詢 — a buyer only ever sees their own orders.
get('/api/v1/orders/list', async ({ actor, query }) => {
  // 買家看到的是買家合約的形狀（BUYER_API_CONTRACT §3 Order），後台看到的是
  // 後台的形狀。同一條路徑兩種輸出是刻意的 —— 合約把它列為「既有端點」，
  // 而這裡本來就已經依角色過濾了，再開一支只會多一份權限判斷要維護。
  // 2026-12-21：從 LIFF（LINE ID Token）進來的一律是買家形狀、只看自己的單，不看 role ——
  // 周小姐是店主，用自己的 LINE 開「我的訂單」以前拿到後台形狀，畫面跟客人不一樣。
  if (asBuyer(actor)) {
    const rows = await db.all(
      'SELECT * FROM orders WHERE line_user_id = ? ORDER BY created_at DESC, order_id DESC',
      actor.line_user_id);
    return ok(await Promise.all(rows.map(buyerShape.orderShape)));
  }
  const where = [];
  const params = [];
  if (actor.role === 'buyer') { where.push('o.line_user_id = ?'); params.push(actor.line_user_id); }
  else auth.requireCap(actor, 'order.read');
  if (query.batch) { where.push('o.batch = ?'); params.push(query.batch); }
  // status 可以用逗號給好幾個（首頁的「待採購」「缺貨・取消」）；unpaid=1 是「待收款」。
  if (query.status) {
    const list = String(query.status).split(',').map((x) => x.trim()).filter(Boolean);
    // 2026-12-21（QA Y2）：status=,, 會組出 IN () → 500；全是空的就當沒篩
    if (list.length) { where.push(`o.status IN (${list.map(() => '?').join(',')})`); params.push(...list); }
  }
  if (query.unpaid === '1') where.push("NOT o.paid AND o.status NOT IN ('缺貨','已取消')");
  // 2026-12-21（QA O10）：首頁「即將到貨」點進來：N 天內寄出的
  const within = parseInt(query.shipped_within, 10);
  if (Number.isInteger(within) && within > 0 && within <= 365) {
    where.push(`EXISTS (SELECT 1 FROM shipments s WHERE s.order_id = o.order_id AND s.shipped_at > now() - make_interval(days => ${within}))`);
  }
  if (query.q) { where.push('(o.order_id LIKE ? OR m.nickname LIKE ?)'); params.push(`%${query.q}%`, `%${query.q}%`); }
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 500);   // QA Y2：limit=-1 → 500
  const rows = await db.all(
    `SELECT o.*, m.nickname FROM orders o JOIN members m ON m.line_user_id = o.line_user_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY o.created_at DESC LIMIT ?`, ...params, limit);
  const data = [];
  for (const o of rows) data.push({ ...o, paid: !!o.paid, items: await itemsOf(o.order_id) });
  return ok(auth.redact(actor, data));
});

get('/api/v1/orders/detail', async ({ actor, query }) => {
  const order = await db.one(
    `SELECT o.*, m.nickname, m.display_name FROM orders o JOIN members m ON m.line_user_id = o.line_user_id
      WHERE o.order_id = ?`, query.order_id);
  if (!order) throw err('ORDER_NOT_FOUND', '查無此訂單', 404);
  if (asBuyer(actor) && order.line_user_id !== actor.line_user_id) throw err('FORBIDDEN', '權限不足', 403);
  if (asBuyer(actor)) return ok(await buyerShape.orderShape(order));
  const memberRow = await db.one('SELECT * FROM members WHERE line_user_id = ?', order.line_user_id);
  const data = {
    ...order,
    paid: !!order.paid,
    items: await itemsOf(order.order_id),
    coverage: await procurementCoverage(order.order_id),
    payments: await db.all('SELECT * FROM payments WHERE order_id = ?', order.order_id),
    shipments: await db.all('SELECT * FROM shipments WHERE order_id = ?', order.order_id),
    children: await db.all('SELECT order_id, status, total_twd FROM orders WHERE parent_order_id = ?', order.order_id),
    status_log: await db.all('SELECT * FROM order_status_log WHERE order_id = ? ORDER BY ts', order.order_id),
    // v1.8：這位客人的結帳偏好（付款方式、取貨方式、發票、特殊備註）；沒設是 null。
    customer_prefs: checkoutPrefs.forOwner(memberRow),
    // 2026-12-21：已付款／已開對帳單 → 金額鎖定（後台不顯示「報價／修改報價」「拆單」，改成灰字說明）
    amount_lock: orderLock.lockOf(order),
  };
  return ok(auth.redact(actor, data));
});

// F-04 訂單拆分
post('/api/v1/orders/split', async ({ actor, body }) => {
  auth.requireCap(actor, 'order.write');
  if (actor.role !== 'owner') throw err('FORBIDDEN', '拆單需要店主權限', 403);
  const parent = await db.one('SELECT * FROM orders WHERE order_id = ?', body.order_id);
  if (!parent) throw err('ORDER_NOT_FOUND', '查無此訂單', 404);
  if (parent.status !== STATUS.QUOTED) {
    await audit.record({ actor: actor.line_user_id, action: 'order.split', target: parent.order_id, detail: { status: parent.status }, result: 'blocked' });
    throw err('ILLEGAL_STATE', `狀態為「${parent.status}」的訂單不可拆分`, 409);
  }
  // 2026-12-21：已付款／已開對帳單的訂單不能拆（拆出來的子單金額不在對帳單裡）
  orderLock.assertAmountEditable(parent);
  const picks = Array.isArray(body.items) ? body.items.filter((i) => Number(i.qty) > 0) : [];
  if (!picks.length) throw err('EMPTY_SPLIT', '請至少選擇一項要拆出的品項');

  return db.tx(async () => {
    await db.setLocal('app.actor', actor.line_user_id);
    await db.setLocal('app.reason', `由 ${parent.order_id} 拆出`);

    const originalTotal = round2((await itemsOf(parent.order_id)).reduce((s, i) => s + i.qty * i.unit_price_twd, 0));
    const suffix = String.fromCharCode(65 + (await db.all('SELECT order_id FROM orders WHERE parent_order_id = ?', parent.order_id)).length);
    const childId = `${parent.order_id}-${suffix}`;
    // paid is generated from payment_status, so the child copies that instead.
    await db.run(
      'INSERT INTO orders (order_id, line_user_id, batch, status, payment_status, total_twd, paid_at, parent_order_id, created_at, note) VALUES (?,?,?,?,?,?,?,?,?,?)',
      childId, parent.line_user_id, parent.batch, parent.status, parent.payment_status, 0, parent.paid_at, parent.order_id, now(),
      `由 ${parent.order_id} 拆出`);

    for (const pick of picks) {
      const item = await db.one('SELECT * FROM order_items WHERE item_id = ? AND order_id = ?', pick.item_id, parent.order_id);
      if (!item) throw err('ITEM_NOT_FOUND', `品項 ${pick.item_id} 不屬於此訂單`);
      const qty = Number(pick.qty);
      if (qty > item.qty) throw err('QTY_EXCEEDS', `${item.sku} 拆出數量超過原數量`);
      if (qty === item.qty) {
        await db.run('UPDATE order_items SET order_id = ? WHERE item_id = ?', childId, item.item_id);
      } else {
        await db.run('UPDATE order_items SET qty = ? WHERE item_id = ?', item.qty - qty, item.item_id);
        await db.run('INSERT INTO order_items (item_id, order_id, sku, name, qty, unit_price_twd, source_image_url) VALUES (?,?,?,?,?,?,?)',
          uid('itm'), childId, item.sku, item.name, qty, item.unit_price_twd, item.source_image_url);
      }
    }

    const parentTotal = round2((await itemsOf(parent.order_id)).reduce((s, i) => s + i.qty * i.unit_price_twd, 0));
    const childTotal = round2((await itemsOf(childId)).reduce((s, i) => s + i.qty * i.unit_price_twd, 0));
    // F-04 例外: totals must reconcile exactly, otherwise roll the whole thing back.
    if (Math.abs(parentTotal + childTotal - originalTotal) > 0.01) {
      throw err('SPLIT_TOTAL_MISMATCH', '拆分後金額與原訂單不符，已回滾', 409);
    }
    await db.run('UPDATE orders SET total_twd = ? WHERE order_id = ?', parentTotal, parent.order_id);
    await db.run('UPDATE orders SET total_twd = ? WHERE order_id = ?', childTotal, childId);
    if (parentTotal === 0) await db.run('UPDATE orders SET note = ? WHERE order_id = ?', '已拆分完畢', parent.order_id);

    await audit.record({ actor: actor.line_user_id, action: 'order.split', target: parent.order_id,
      detail: { child: childId, parentTotal, childTotal, originalTotal }, result: 'ok' });
    return ok({ parent_order_id: parent.order_id, child_order_id: childId, parent_total_twd: parentTotal, child_total_twd: childTotal });
  });
});

// F-10 確認出貨與通知 (manual path — not scan verified)
post('/api/v1/orders/ship', async ({ actor, body }) => {
  auth.requireCap(actor, 'shipment.write');
  const order = await db.one('SELECT * FROM orders WHERE order_id = ?', body.order_id);
  if (!order) throw err('ORDER_NOT_FOUND', '查無此訂單', 404);
  const r = await shipOrder(actor, order, {
    overrideReason: body.override_reason ? String(body.override_reason).trim() : null,
    verifiedByScan: !!body.verified_by_scan,
  });
  return ok(r);
});

/**
 * 出貨一張單：寫出貨紀錄、狀態改已出貨、排出貨通知，三件事同一個交易。
 * 單張出貨（/orders/ship）和整張出貨單一起寄（/ship-groups/ship）都走這裡，規則只有一份。
 */
async function shipOrder(actor, order, { overrideReason = null, verifiedByScan = false, carrier = null, trackingNo = null, viaGroup = false } = {}) {
  if (order.status === STATUS.SHIPPED) throw err('ALREADY_SHIPPED', '這張單已經出過貨了', 409);
  if (order.status !== STATUS.ARRIVED) throw err('ILLEGAL_STATE', `狀態為「${order.status}」的訂單不可出貨`, 409);
  // 2026-12-21（QA A6）：在出貨單（併單）裡、同一箱還有別張沒寄的 → 要整張出貨單一起寄。店主可以填原因覆寫。
  if (!viaGroup) {
    const g = await groupPending(order);
    if (g && (!overrideReason || !auth.can(actor, 'override.blocked'))) {
      throw Object.assign(err('IN_SHIP_GROUP', `${order.order_id} 跟 ${g.others.join('、')} 在同一張出貨單 ${g.ship_group_id}，請到「出貨申請・出貨單」整張一起寄`, 409),
        { details: { ship_group_id: g.ship_group_id, order_ids: g.others } });
    }
  }

  if (!order.paid) {
    if (!overrideReason || !auth.can(actor, 'override.blocked')) {
      await audit.record({ actor: actor.line_user_id, action: 'order.ship', target: order.order_id, detail: { reason: 'unpaid' }, result: 'blocked' });
      throw err('UNPAID', `${order.order_id} 這位客人還沒付款，需店主填寫原因後覆寫`, 409);
    }
  }

  const text = await notificationText(order);
  // Same atomicity as the scan path: shipment, status and queued notification
  // commit together, so 已出貨 can never exist with nothing scheduled to send.
  let moved;
  await db.tx(async () => {
    // 2026-12-21（QA O2）：在交易裡鎖住這張單再確認一次狀態。同時按好幾次出貨，
    // 第二個等第一個提交後看到「已出貨」→ 409，不會多寫出貨紀錄。
    const cur = await db.one('SELECT status FROM orders WHERE order_id = ? FOR UPDATE', order.order_id);
    if (!cur || cur.status !== STATUS.ARRIVED) throw err('ALREADY_SHIPPED', '這張單已經出過貨了', 409);
    await db.run('INSERT INTO shipments (shipment_id, order_id, shipped_at, verified_by_scan, operator, override_reason, carrier, tracking_no) VALUES (?,?,?,?,?,?,?,?)',
      uid('shp'), order.order_id, now(), verifiedByScan, actor.line_user_id, overrideReason, carrier, trackingNo);
    moved = await transition(order.order_id, STATUS.SHIPPED, { actor: actor.line_user_id, reason: overrideReason });
    if (moved._notified) {
      await notify.queue({ kind: 'shipped', lineUserId: order.line_user_id, orderId: order.order_id,
        payload: await shipmentPayload(order, text) });
    }
  });
  notify.poke();
  await closeGroupIfDone(order.ship_group_id);
  await audit.record({ actor: actor.line_user_id, action: 'order.ship', target: order.order_id,
    detail: { verified_by_scan: verifiedByScan, override_reason: overrideReason }, result: overrideReason ? 'warn' : 'ok' });

  return { order_id: order.order_id, status: STATUS.SHIPPED, verified_by_scan: verifiedByScan, notification: moved._notified ? text : null };
}

/** 這張單所在的出貨單還有別張沒寄嗎？沒有出貨單、或只剩自己 → null。 */
async function groupPending(order) {
  if (!order.ship_group_id) return null;
  const g = await db.one("SELECT ship_group_id, status FROM ship_groups WHERE ship_group_id = ?", order.ship_group_id).catch(() => null);
  if (!g || g.status !== '待出貨') return null;
  const others = (await db.all(
    "SELECT order_id FROM orders WHERE ship_group_id = ? AND order_id <> ? AND status NOT IN ('已出貨','已送達','已取消','缺貨') ORDER BY order_id",
    order.ship_group_id, order.order_id)).map((o) => o.order_id);
  return others.length ? { ship_group_id: g.ship_group_id, others } : null;
}

/** 出貨單底下的單都寄出了（或取消）→ 出貨單也變已出貨（以前單張寄出後出貨單一直停在待出貨，QA A6）。 */
async function closeGroupIfDone(groupId) {
  if (!groupId) return;
  try {
    await db.run(
      `UPDATE ship_groups SET status = '已出貨', shipped_at = ? WHERE ship_group_id = ? AND status = '待出貨'
         AND NOT EXISTS (SELECT 1 FROM orders WHERE ship_group_id = ? AND status NOT IN ('已出貨','已送達','已取消','缺貨'))`,
      now(), groupId, groupId);
  } catch (e) { if (e.code !== '42P01') throw e; }
}

/** F-10 通知範本. The prototype renders it instead of calling LINE push. */
async function notificationText(order) {
  const member = await db.one('SELECT nickname FROM members WHERE line_user_id = ?', order.line_user_id);
  const items = await itemsOf(order.order_id);
  const summary = items.map((i) => `${i.name_zh} ×${i.qty}`).join('、') || '（無品項）';
  return `📦 出貨通知\n\n${member ? member.nickname : ''} 您好，您的訂單 ${order.order_id} 已出貨囉！\n\n品項：${summary}\n預計 3 個工作天內送達\n\n有任何問題歡迎直接回覆這則訊息 🙌`
    + `\n\n查看訂單 👉\n${customerNotify.link('orders')}`;
}

/**
 * What n8n needs to render the LINE message. The ready-made text is included so
 * a plain push works with no extra lookups; the structured fields are there for
 * a Flex card without n8n having to call back for them.
 */
async function shipmentPayload(order, text) {
  const member = await db.one('SELECT nickname FROM members WHERE line_user_id = ?', order.line_user_id);
  const items = await itemsOf(order.order_id);
  const shipments = await db.all(
    'SELECT carrier, tracking_no, eta FROM shipments WHERE order_id = ? ORDER BY shipped_at DESC', order.order_id);
  return {
    text,
    path: 'orders',
    order_id: order.order_id,
    nickname: member ? member.nickname : null,
    pieces: items.reduce((s, i) => s + i.qty, 0),
    items: items.map((i) => ({ name: i.name_zh, qty: i.qty })),
    shipment: shipments[0] || null,
  };
}

// ---- 通知佇列：n8n 取件與回報 --------------------------------------------
// 這兩個端點不走會員 token（n8n 不是會員），改驗共用金鑰。

post('/api/v1/notify/pending', async ({ body, req }) => {
  notify.requireMachine(req);
  // POST, not GET: taking a batch mutates state — it marks the rows as claimed.
  const rows = await notify.claim(body && body.limit);
  return ok({ notifications: rows, count: rows.length });
}, { idempotent: false });

post('/api/v1/notify/result', async ({ body, req }) => {
  notify.requireMachine(req);
  if (!body || !body.notif_id) throw err('BAD_REQUEST', '缺少 notif_id');
  const r = await notify.report({
    notifId: body.notif_id,
    ok: body.ok === true,
    error: body.error || null,
    lineResponse: body.line_response || null,
  });
  if (!r) throw err('NOT_FOUND', '查無此通知', 404);
  return ok(r);
}, { idempotent: false });

// 店主倒退修正：需填原因，資料庫以 app.override 放行，全程稽核。
post('/api/v1/orders/transition', async ({ actor, body }) => {
  auth.requireCap(actor, 'order.write');
  const force = !!body.force;
  if (force) auth.requireCap(actor, 'override.blocked');
  // 2026-12-21（QA R5）：出貨要走出貨流程（掃碼或手動出貨：會檢查付款、寫出貨紀錄、通知客人），這裡不能直接改成已出貨。
  if (body.to === STATUS.SHIPPED) throw err('USE_SHIP', '出貨請用「掃碼出貨」或「手動出貨」，不能直接改狀態', 409);
  // 2026-12-21（QA R3）：已付款／已開對帳單的單不能改成已取消、缺貨 —— 對帳單金額不會跟著變，會照樣收錢。
  // 要取消請先處理對帳單（作廢重開，待辦）或退款。
  if ([STATUS.CANCELLED, STATUS.OUT_OF_STOCK].includes(body.to)) {
    const o = await db.one('SELECT * FROM orders WHERE order_id = ?', body.order_id);
    if (o) orderLock.assertAmountEditable(o);
  }
  const result = await transition(body.order_id, body.to, { actor: actor.line_user_id, reason: body.reason || null, force });
  // v1.6：訂單變成「缺貨」就通知客人（店家會再聯絡補買、換貨或退款）。
  if (body.to === STATUS.OUT_OF_STOCK && result.status === STATUS.OUT_OF_STOCK) await customerNotify.orderOutOfStock(result);
  return ok({ order_id: result.order_id, status: result.status });
});

/**
 * 2026-12-21（028）：已購買 → 已到貨。東西回到台灣時，店主或小幫手按「標記已到貨」（單張）
 * 或「這一團已到台灣」（整團 batch）。只動「已購買」的單；已經到貨以後的、還沒買齊的都跳過，
 * 回傳 skipped 說明原因。每一張都走 transition()（稽核、狀態紀錄），再發到貨通知。
 * dry_run: true 只回傳會被標記的單，不動資料（後台按之前確認件數用）。
 */
const AFTER_ARRIVED = [STATUS.ARRIVED, STATUS.SHIPPED, STATUS.DELIVERED];
post('/api/v1/orders/mark-arrived', async ({ actor, body }) => {
  auth.requireCap(actor, 'order.write');
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : null;
  const ids = Array.isArray(body.order_ids) ? [...new Set(body.order_ids.map(String).filter(Boolean))] : [];
  const batch = typeof body.batch === 'string' && body.batch.trim() ? body.batch.trim() : null;
  if (!ids.length && !batch) throw err('BAD_REQUEST', '請指定訂單（order_ids）或團別（batch）');
  if (ids.length > 200) throw err('TOO_MANY', '一次最多 200 張訂單');

  const skipped = [];
  let targets;
  if (ids.length) {
    const rows = await db.all(`SELECT * FROM orders WHERE order_id IN (${ids.map(() => '?').join(',')})`, ...ids);
    const byId = new Map(rows.map((o) => [o.order_id, o]));
    targets = [];
    for (const id of ids) {
      const o = byId.get(id);
      if (!o) skipped.push({ order_id: id, code: 'ORDER_NOT_FOUND', reason: '查無此訂單' });
      else if (batch && o.batch !== batch) skipped.push({ order_id: id, code: 'OTHER_BATCH', reason: `不是 ${batch} 這一團` });
      else if (AFTER_ARRIVED.includes(o.status)) skipped.push({ order_id: id, code: 'ALREADY_ARRIVED', reason: `已經是「${o.status}」` });
      else if (o.status !== STATUS.BOUGHT) skipped.push({ order_id: id, code: 'NOT_BOUGHT', reason: `狀態是「${o.status}」，還沒買齊` });
      else targets.push(o);
    }
  } else {
    targets = await db.all('SELECT * FROM orders WHERE batch = ? AND status = ? ORDER BY created_at, order_id', batch, STATUS.BOUGHT);
  }

  if (body.dry_run) {
    return ok({ dry_run: true, batch, order_ids: targets.map((o) => o.order_id), count: targets.length, skipped });
  }

  const arrived = [];
  for (const o of targets) {
    try {
      await transition(o.order_id, STATUS.ARRIVED, { actor: actor.line_user_id, reason: reason || (batch && !ids.length ? `整團到台灣（${batch}）` : '標記已到貨') });
      arrived.push(o.order_id);
      await customerNotify.orderArrived(o);
    } catch (e) {
      // 兩個人同時按：另一邊已經轉走了，這張就算跳過，不讓整批失敗。
      if (e.code !== 'ILLEGAL_TRANSITION') throw e;
      skipped.push({ order_id: o.order_id, code: 'ALREADY_ARRIVED', reason: '剛剛已經被標記過了' });
    }
  }
  await audit.record({ actor: actor.line_user_id, action: 'order.mark_arrived', target: batch || arrived.join(',') || null,
    detail: { batch, order_ids: ids.length ? ids : undefined, arrived, skipped, reason }, result: skipped.length ? 'warn' : 'ok' });
  return ok({ arrived, count: arrived.length, skipped });
});

/**
 * 2026-12-21（第 3 輪 B）：已出貨 → 已送達，店家標記（單張或多選）。客人不用再按「已收到」。
 * 已送達不推客人通知。出貨滿 N 天的由每天晚上的排程自動結案（server/lib/deliver.js）。
 */
post('/api/v1/orders/mark-delivered', async ({ actor, body }) => {
  auth.requireCap(actor, 'shipment.write');
  const ids = Array.isArray(body.order_ids) ? body.order_ids : [];
  if (!ids.length) throw err('BAD_REQUEST', '請指定訂單（order_ids）');
  if (ids.length > 200) throw err('TOO_MANY', '一次最多 200 張訂單');
  const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 200) : '店家標記已送達';
  const r = await require('../lib/deliver').markDelivered(ids, { actor: actor.line_user_id, reason });
  await audit.record({ actor: actor.line_user_id, action: 'order.mark_delivered', target: r.delivered.join(',') || null,
    detail: { order_ids: ids, delivered: r.delivered, skipped: r.skipped, reason }, result: r.skipped.length ? 'warn' : 'ok' });
  return ok(r);
});

// F-06 付款對帳
get('/api/v1/payments/candidates', async ({ actor, query }) => {
  auth.requireCap(actor, 'payment.reconcile');
  const amount = Number(query.amount);
  if (!amount) throw err('BAD_AMOUNT', '請輸入入帳金額');
  const rows = await db.all(
    `SELECT o.order_id, o.total_twd, o.status, m.nickname FROM orders o JOIN members m ON m.line_user_id = o.line_user_id
      WHERE o.paid = false AND o.statement_id IS NULL AND o.status NOT IN ('缺貨','已取消')
        AND ABS(o.total_twd - ?) < 0.01`, amount);
  // 2026-12-21（QA O8）：以前只找「待確認」，已報價、已到貨還沒付款的單找不到；已開對帳單的要走對帳單核帳（R2）。
  return ok({ amount, exact_matches: rows, unique: rows.length === 1 });
});

post('/api/v1/payments/reconcile', async ({ actor, body }) => {
  auth.requireCap(actor, 'payment.reconcile');
  const order = await db.one('SELECT * FROM orders WHERE order_id = ?', body.order_id);
  if (!order) throw err('ORDER_NOT_FOUND', '查無此訂單', 404);
  if (order.paid) throw err('ALREADY_PAID', '這張訂單已經認列過款項了', 409);
  // 2026-12-21（QA R2）：已經開進對帳單的訂單，錢要對整張對帳單收，不能單張收款（不然同一筆錢收兩次）。
  if (order.statement_id) throw err('ORDER_BILLED', `這張訂單已開在對帳單 ${order.statement_id}，請到「付款與發票」對整張對帳單核帳`, 409);
  if ([STATUS.CANCELLED, STATUS.OUT_OF_STOCK].includes(order.status)) throw err('ILLEGAL_STATE', `訂單是「${order.status}」，不能收款`, 409);
  const amount = Number(body.amount_twd);
  if (!(amount > 0)) throw err('BAD_AMOUNT', '金額必須大於 0');
  // F-06 例外: over/under payment is recorded but never auto-reconciled.
  const diff = round2(amount - order.total_twd);
  if (Math.abs(diff) > 0.01 && !body.accept_difference) {
    throw err('AMOUNT_MISMATCH', `金額與訂單相差 NT$${diff}，請確認後再認列`, 409);
  }
  // 2026-12-21（QA R4）：一筆交易做完，中間失敗全部作廢（以前先記了錢、改了已付款，再轉狀態失敗回 409）。
  // 條件式 UPDATE 擋並發：同時認列兩次只有一次改得到。只有「待確認」才順便轉成已報價。
  await db.tx(async () => {
    const res = await db.run(
      "UPDATE orders SET payment_status = '已核對', paid_at = ? WHERE order_id = ? AND payment_status <> '已核對' AND statement_id IS NULL",
      now(), order.order_id);
    if (Number(res.changes) !== 1) throw err('ALREADY_PAID', '這張訂單剛剛已經認列過款項了', 409);
    await db.run('INSERT INTO payments (payment_id, order_id, amount_twd, method, last5, received_at, reconciled_by) VALUES (?,?,?,?,?,?,?)',
      uid('pay'), order.order_id, amount, body.method || 'transfer', body.last5 || null, body.received_at || now(), actor.line_user_id);
    if (order.status === STATUS.PENDING) await transition(order.order_id, STATUS.QUOTED, { actor: actor.line_user_id, reason: '收款認列' });
  });
  await audit.record({ actor: actor.line_user_id, action: 'payment.reconcile', target: order.order_id, detail: { amount, diff }, result: diff ? 'warn' : 'ok' });
  await customerNotify.transferVerified({ lineUserId: order.line_user_id, orderId: order.order_id, amount });
  return ok({ order_id: order.order_id, status: order.status === STATUS.PENDING ? STATUS.QUOTED : order.status, difference_twd: diff });
});

// F-09 看圖理貨 — 已到貨 orders rendered with the customer's original photo.
get('/api/v1/packing/list', async ({ actor, query }) => {
  auth.requireCap(actor, 'order.read');
  const rows = await db.all(
    `SELECT o.*, m.nickname FROM orders o JOIN members m ON m.line_user_id = o.line_user_id
      WHERE o.status = ? ${query.batch ? 'AND o.batch = ?' : ''} ORDER BY o.created_at`,
    ...(query.batch ? [STATUS.ARRIVED, query.batch] : [STATUS.ARRIVED]));
  const data = [];
  for (const o of rows) data.push({ ...o, paid: !!o.paid, items: await itemsOf(o.order_id), coverage: await procurementCoverage(o.order_id) });
  return ok(auth.redact(actor, data));
});

// F-20 進貨物流綁定
post('/api/v1/logistics/bind', async ({ actor, body }) => {
  auth.requireCap(actor, 'shipment.write');
  const tracking = String(body.tracking_no || '').trim();
  if (!tracking) throw err('BAD_TRACKING', '請輸入物流單號');
  const existing = await db.one('SELECT * FROM logistics_bindings WHERE tracking_no = ?', tracking);
  if (existing) throw err('ALREADY_BOUND', `此單號已綁定訂單 ${existing.order_id}`, 409);
  const order = await db.one('SELECT order_id FROM orders WHERE order_id = ?', body.order_id);
  if (!order) throw err('ORDER_NOT_FOUND', '查無此訂單', 404);
  await db.run('INSERT INTO logistics_bindings (tracking_no, order_id, carrier, bound_at, bound_by) VALUES (?,?,?,?,?)',
    tracking, order.order_id, body.carrier || null, now(), actor.line_user_id);
  await audit.record({ actor: actor.line_user_id, action: 'logistics.bind', target: order.order_id, detail: { tracking }, result: 'ok' });
  return ok({ tracking_no: tracking, order_id: order.order_id });
});

get('/api/v1/logistics/list', async ({ actor, query }) => {
  auth.requireCap(actor, 'order.read');
  const rows = query.order_id
    ? await db.all('SELECT * FROM logistics_bindings WHERE order_id = ? ORDER BY bound_at DESC', query.order_id)
    : await db.all('SELECT * FROM logistics_bindings ORDER BY bound_at DESC LIMIT 200');
  return ok(rows);
});

module.exports = { itemsOf, procurementCoverage, notificationText, shipmentPayload, shipOrder, groupPending, closeGroupIfDone };

'use strict';
const QRCode = require('qrcode');
const db = require('../lib/db');
const { get, post, ok } = require('../lib/http');
const auth = require('../lib/auth');
const audit = require('../lib/audit');
const { STATUS, transition } = require('../lib/state');
const { uid, now } = require('../lib/ids');
const sig = require('../lib/signature');
const notify = require('../lib/notify');
const { itemsOf, procurementCoverage, notificationText, shipmentPayload, groupPending, closeGroupIfDone } = require('./orders');
const procKey = require('../lib/proc-key');

const err = (code, message, status = 400) => Object.assign(new Error(message), { code, status });

/**
 * F-18 例外攔截 — checks run IN ORDER and stop at the first failure.
 * red   = never overridable
 * yellow = overridable by 店主 with a written reason (audited)
 */
async function runChecks(raw) {
  const parsed = sig.parse(raw);
  if (!parsed) return { level: 'red', code: 'BAD_FORMAT', step: 1, message: '格式不是本店標籤' };

  const order = await db.one('SELECT * FROM orders WHERE order_id = ?', parsed.orderId);
  if (!order) return { level: 'red', code: 'ORDER_NOT_FOUND', step: 2, message: '查無此訂單', order_id: parsed.orderId };

  if (!sig.verify(parsed.orderId, parsed.signature)) {
    return { level: 'red', code: 'BAD_SIGNATURE', step: 3, message: '驗證碼不符，這張標籤不是系統印的', order_id: parsed.orderId };
  }

  const context = {
    order_id: order.order_id,
    status: order.status,
    nickname: ((await db.one('SELECT nickname FROM members WHERE line_user_id = ?', order.line_user_id)) || {}).nickname,
    items: (await itemsOf(order.order_id)).map((i) => ({ sku: i.sku, name_zh: i.name_zh, qty: i.qty })),
  };

  if (order.status === STATUS.SHIPPED) return { level: 'yellow', code: 'ALREADY_SHIPPED', step: 4, message: '這張單已經出過貨了', ...context };
  // 2026-12-21（QA A6）：併單的出貨單還有別張沒寄 → 黃燈，請整張出貨單一起寄
  const grp = await groupPending(order);
  if (grp) return { level: 'yellow', code: 'IN_SHIP_GROUP', step: 4, message: `這張單跟 ${grp.others.join('、')} 在同一張出貨單 ${grp.ship_group_id}，要整箱一起寄`, ship_group_id: grp.ship_group_id, ...context };
  if (!order.paid) return { level: 'yellow', code: 'UNPAID', step: 5, message: '這位客人還沒付款', ...context };
  const coverage = await procurementCoverage(order.order_id);
  if (!coverage.complete) return { level: 'yellow', code: 'INCOMPLETE_PROCUREMENT', step: 6, message: '這張單還有品項沒買到', missing: coverage.missing, ...context };

  return { level: 'green', code: 'PASS', step: 7, message: '核對通過，可以出貨', ...context };
}

// F-17 掃碼核對工作站 — verify only, never mutates.
post('/api/v1/scan/verify', async ({ actor, body }) => {
  auth.requireCap(actor, 'shipment.write');
  const result = await runChecks(body.code);
  await audit.record({ actor: actor.line_user_id, action: 'scan.verify', target: result.order_id || null,
    detail: { code: String(body.code || '').slice(0, 64), level: result.level, check: result.code },
    // 2026-12-21（QA A13）：只是「掃到」黃燈不是放行，記 ok（level 寫在 detail 裡）；真的覆寫出貨在 scan.commit 才記 warn
    result: result.level === 'red' ? 'blocked' : 'ok' });
  return ok(result);
});

/**
 * Commit a scan into an actual shipment. Re-runs the checks server-side so a
 * client cannot ship by claiming it saw a green light.
 */
post('/api/v1/scan/commit', async ({ actor, body }) => {
  auth.requireCap(actor, 'shipment.write');
  const result = await runChecks(body.code);
  const reason = body.override_reason ? String(body.override_reason).trim() : null;

  if (result.level === 'red') {
    await audit.record({ actor: actor.line_user_id, action: 'scan.commit', target: result.order_id || null, detail: { check: result.code }, result: 'blocked' });
    throw err(result.code, `${result.message}（紅燈不可覆寫）`, 409);
  }
  if (result.level === 'yellow') {
    if (!auth.can(actor, 'override.blocked')) {
      await audit.record({ actor: actor.line_user_id, action: 'scan.commit', target: result.order_id, detail: { check: result.code }, result: 'blocked' });
      throw err(result.code, `${result.message}（需店主覆寫）`, 403);
    }
    if (!reason) throw err('REASON_REQUIRED', `${result.message}，覆寫必須填寫原因`, 400);
    if (result.code === 'ALREADY_SHIPPED') throw err('ALREADY_SHIPPED', '這張單已經出過貨了，不可重複出貨', 409);
  }

  const order = await db.one('SELECT * FROM orders WHERE order_id = ?', result.order_id);
  if (order.status !== STATUS.ARRIVED) {
    await audit.record({ actor: actor.line_user_id, action: 'scan.commit', target: order.order_id, detail: { status: order.status }, result: 'blocked' });
    throw err('ILLEGAL_STATE', `狀態為「${order.status}」的訂單還不能出貨`, 409);
  }
  const text = await notificationText(order);
  // Shipment, status and the queued notification land together or not at all:
  // an order must never read 已出貨 with nobody scheduled to tell the customer.
  await db.tx(async () => {
    // 2026-12-21（QA O2）：鎖住再確認一次，同時掃兩次只會出一次貨
    const cur = await db.one('SELECT status FROM orders WHERE order_id = ? FOR UPDATE', order.order_id);
    if (!cur || cur.status !== STATUS.ARRIVED) throw err('ALREADY_SHIPPED', '這張單已經出過貨了，不可重複出貨', 409);
    await db.run('INSERT INTO shipments (shipment_id, order_id, shipped_at, verified_by_scan, operator, override_reason) VALUES (?,?,?,?,?,?)',
      uid('shp'), order.order_id, now(), true, actor.line_user_id, reason);
    await transition(order.order_id, STATUS.SHIPPED, { actor: actor.line_user_id, reason: reason || '掃碼核對通過' });
    await notify.queue({ kind: 'shipped', lineUserId: order.line_user_id, orderId: order.order_id,
      payload: await shipmentPayload(order, text) });
  });
  notify.poke();
  await closeGroupIfDone(order.ship_group_id);
  await audit.record({ actor: actor.line_user_id, action: 'scan.commit', target: order.order_id,
    detail: { check: result.code, override_reason: reason, verified_by_scan: true }, result: reason ? 'warn' : 'ok' });

  return ok({ order_id: order.order_id, status: STATUS.SHIPPED, verified_by_scan: true, override_reason: reason, notification: text });
});

/** 按下「列印」才記稽核（QA A13）。 */
post('/api/v1/labels/printed', async ({ actor, body }) => {
  auth.requireCap(actor, 'shipment.write');
  const ids = Array.isArray(body.order_ids) ? body.order_ids.map(String).slice(0, 500) : [];
  await audit.record({ actor: actor.line_user_id, action: 'label.print', detail: { count: ids.length, order_ids: ids.slice(0, 50) }, result: 'ok' });
  return ok({ count: ids.length });
});

// F-15 QR 出貨標籤產生器
get('/api/v1/labels/data', async ({ actor, query }) => {
  auth.requireCap(actor, 'shipment.write');
  const ids = String(query.order_ids || '').split(',').map((s) => s.trim()).filter(Boolean);
  let rows;
  if (ids.length) {
    rows = [];
    for (const id of ids) {
      const row = await db.one(`SELECT o.*, m.nickname FROM orders o JOIN members m ON m.line_user_id = o.line_user_id WHERE o.order_id = ?`, id);
      if (row) rows.push(row);
    }
  } else {
    rows = await db.all(`SELECT o.*, m.nickname FROM orders o JOIN members m ON m.line_user_id = o.line_user_id WHERE o.status = ? ORDER BY o.created_at`, STATUS.ARRIVED);
  }

  const labels = [];
  for (const o of rows) {
    const payload = sig.payload(o.order_id);
    // Error correction level Q (~25%), 4-module quiet zone — README F-15 標籤規格
    const svg = await QRCode.toString(payload, { type: 'svg', errorCorrectionLevel: 'Q', margin: 4, width: 200 });
    const items = await itemsOf(o.order_id);
    labels.push({
      order_id: o.order_id,
      nickname: o.nickname,
      pieces: items.reduce((s, i) => s + i.qty, 0),
      date: new Date().toISOString().slice(0, 10),
      shop: 'HEEEHABABY',
      payload,
      qr_svg: svg,
    });
  }
  // 2026-12-21（QA A13）：打開頁面只是預覽，不記「列印」；真的按列印才由前台呼叫 /labels/printed 記一筆
  return ok({ labels });
});

// F-19 出貨稽核軌跡
get('/api/v1/audit/list', async ({ actor, query }) => {
  auth.requireCap(actor, 'audit.read');
  const rows = await audit.list({ from: query.from, to: query.to, actor: query.actor, result: query.result, limit: Math.min(Math.max(parseInt(query.limit, 10) || 200, 1), 1000) });
  return ok(await labelAudit(rows));
});

/**
 * 稽核軌跡要給人看，不是給工程師看：把紀錄裡的內部編號換成看得懂的名字。
 *   人   → 「稱呼（會員編號）」，系統自動的操作 → 「系統自動」
 *   對象 → 採購項目、許願、喊單、團次換成品名／團名；訂單與對帳單編號本身就看得懂
 * 查不到的保持原樣（例如已刪除的資料），畫面上至少還有線索。
 */
async function labelAudit(rows) {
  const ids = new Set();
  for (const r of rows) {
    if (r.actor) ids.add(r.actor);
    if (r.target) ids.add(r.target);
    if (r.detail && r.detail.line_user_id) ids.add(r.detail.line_user_id);
  }
  const list = [...ids];
  const names = new Map();
  if (list.length) {
    const lookups = [
      ["SELECT line_user_id AS id, nickname || '（' || member_no || '）' AS label FROM members WHERE line_user_id = ANY(?::text[])"],
      [`SELECT p.proc_id AS id, coalesce(pr.name_zh, ${(await procKey.hasItemKey()) ? 'p.name, ' : ''}p.sku) AS label FROM procurements p LEFT JOIN products pr ON pr.sku = p.sku WHERE p.proc_id = ANY(?::text[])`],
      ['SELECT wish_id AS id, item_name AS label FROM wishlist WHERE wish_id = ANY(?::text[])'],
      ['SELECT send_id AS id, name AS label FROM broadcast WHERE send_id = ANY(?::text[])'],
      ["SELECT batch AS id, coalesce(name, batch) AS label FROM batches WHERE batch = ANY(?::text[])"],
    ];
    for (const [sql] of lookups) for (const x of await db.all(sql, list)) names.set(x.id, x.label);
  }
  names.set('n8n', '系統自動');
  names.set('ecpay', '綠界（自動）');
  names.set('cron', '系統自動（排程）');
  const nameOf = (id) => (id ? names.get(id) || null : null);
  return rows.map((r) => ({
    ...r,
    actor_label: nameOf(r.actor) || (r.actor ? '（已移除的成員）' : '系統自動'),
    target_label: nameOf(r.target),
    subject_label: r.detail && r.detail.line_user_id ? nameOf(r.detail.line_user_id) : null,
  }));
}

get('/api/v1/shipments/list', async ({ actor, query }) => {
  auth.requireCap(actor, 'order.read');
  const rows = await db.all(
    `SELECT s.*, o.status, m.nickname FROM shipments s
       JOIN orders o ON o.order_id = s.order_id
       JOIN members m ON m.line_user_id = o.line_user_id
      ORDER BY s.shipped_at DESC LIMIT ?`, Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 1000));
  return ok(rows.map((r) => ({ ...r, verified_by_scan: !!r.verified_by_scan })));
});

module.exports = { runChecks };

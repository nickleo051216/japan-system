'use strict';
/**
 * 已出貨 → 已送達（2026-12-21 第 3 輪追加 B）。
 *
 * Nick：以賣家角度，物流送達就算這筆結束，不要求客人按「已收到」。所以：
 *   - 店主／小幫手／理貨可以在後台「標記已送達」（單張或多選）
 *   - 每天晚上的排程（/api/v1/cron/statements，同一支）把出貨滿 N 天的單自動結案
 *     （settings.auto_deliver_days，預設 7；reason「出貨滿 N 天自動結案」）
 *   - 已送達不推客人通知（避免打擾）
 * 之後串綠界物流，改成由物流狀態回寫（交接檔有記）。
 * 買家的 POST /orders/received 保留（舊版前台不能壞），前台已不使用。
 */
const db = require('./db');
const audit = require('./audit');
const { STATUS, transition } = require('./state');

const DEFAULT_DAYS = 7;

async function autoDays() {
  const n = parseInt(await db.setting('auto_deliver_days', ''), 10);
  return Number.isInteger(n) && n >= 1 && n <= 60 ? n : DEFAULT_DAYS;
}

/** 一批訂單標成已送達。只動「已出貨」的；其他的跳過並說明。 */
async function markDelivered(orderIds, { actor, reason }) {
  const ids = [...new Set(orderIds.map(String).filter(Boolean))];
  const rows = ids.length ? await db.all(`SELECT order_id, status FROM orders WHERE order_id IN (${ids.map(() => '?').join(',')})`, ...ids) : [];
  const byId = new Map(rows.map((o) => [o.order_id, o]));
  const delivered = [];
  const skipped = [];
  for (const id of ids) {
    const o = byId.get(id);
    if (!o) { skipped.push({ order_id: id, code: 'ORDER_NOT_FOUND', reason: '查無此訂單' }); continue; }
    if (o.status === STATUS.DELIVERED) { skipped.push({ order_id: id, code: 'ALREADY_DELIVERED', reason: '已經是「已送達」' }); continue; }
    if (o.status !== STATUS.SHIPPED) { skipped.push({ order_id: id, code: 'NOT_SHIPPED', reason: `狀態是「${o.status}」，還沒出貨` }); continue; }
    try {
      await transition(id, STATUS.DELIVERED, { actor, reason });
      delivered.push(id);
    } catch (e) {
      if (e.code !== 'ILLEGAL_TRANSITION') throw e;
      skipped.push({ order_id: id, code: 'ALREADY_DELIVERED', reason: '剛剛已經被標記過了' });
    }
  }
  return { delivered, count: delivered.length, skipped };
}

/**
 * 出貨滿 N 天的自動結案。出貨時間看出貨紀錄（shipments.shipped_at），沒有的話看狀態紀錄轉成已出貨的時間。
 */
async function autoDeliver() {
  const days = await autoDays();
  // 2026-12-21（第 4 輪物流）：走綠界物流、還在路上／在門市等取貨／被退回的單不自動結案 ——
  // 客人取件時物流狀態會回寫成已送達；退回的要店主處理。029 沒跑之前沒有這個欄位，照舊。
  const viaLogistics = await require('./schema').hasColumn('orders', 'logistics_id');
  const skipLogistics = viaLogistics
    ? `AND NOT EXISTS (SELECT 1 FROM logistics_shipments ls WHERE ls.logistics_id = o.logistics_id AND ls.status IN ('created','shipped','arrived','returned'))`
    : '';
  const due = await db.all(
    `SELECT o.order_id FROM orders o
      WHERE o.status = ? ${skipLogistics}
        AND coalesce((SELECT max(s.shipped_at) FROM shipments s WHERE s.order_id = o.order_id),
                     (SELECT max(l.ts) FROM order_status_log l WHERE l.order_id = o.order_id AND l.to_status = ?))
            < now() - make_interval(days => ?::int)
      ORDER BY o.order_id LIMIT 500`, STATUS.SHIPPED, STATUS.SHIPPED, days);
  if (!due.length) return { days, delivered: [], count: 0 };
  const r = await markDelivered(due.map((o) => o.order_id), { actor: 'cron', reason: `出貨滿 ${days} 天自動結案` });
  await audit.record({ actor: 'cron', action: 'order.auto_deliver', detail: { days, delivered: r.delivered }, result: 'ok' });
  return { days, delivered: r.delivered, count: r.count };
}

module.exports = { markDelivered, autoDeliver, autoDays, DEFAULT_DAYS };

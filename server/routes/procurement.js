'use strict';
const fs = require('node:fs');
const path = require('node:path');
const db = require('../lib/db');
const { get, post, ok } = require('../lib/http');
const auth = require('../lib/auth');
const audit = require('../lib/audit');
const { STATUS, transition } = require('../lib/state');
const { uid, now } = require('../lib/ids');
const money = require('../lib/money');
const config = require('../lib/config');
const storage = require('../lib/storage');
const procKey = require('../lib/proc-key');
const schema = require('../lib/schema');
const customerNotify = require('../lib/customer-notify');

const err = (code, message, status = 400) => Object.assign(new Error(message), { code, status });

const UPLOAD_DIR = config.uploadDir;

async function notifyOwner({ kind, title, body, target }) {
  await db.run('INSERT INTO notifications (notif_id, audience, kind, title, body, target, created_at) VALUES (?,?,?,?,?,?,?)',
    uid('ntf'), 'owner', kind, title, body || null, target || null, now());
}

/**
 * procurements.state → order_items.item_status.
 *
 * 'partial' is deliberately absent. A board row aggregates demand for one sku
 * across several orders, so when only part of it was bought, which buyer's
 * line got filled is the owner's allocation call (補買 / 改品 / 退款) — the
 * notification raised in /procurement/result is what asks for it. Guessing
 * here would put a wrong 已到貨 in front of a customer.
 */
const ITEM_STATUS_BY_PROC_STATE = {
  open: '待採買',
  claimed: '採買中',
  got: '已到貨',
  out_of_stock: '缺貨',
};

/**
 * Mirror a procurement's state onto the order lines it covers. Only orders
 * still 已報價 are touched — once an order has moved on, its lines are history.
 */
async function syncItemStatus(proc, procState) {
  const to = ITEM_STATUS_BY_PROC_STATE[procState];
  if (!to || !proc || !proc.batch || (!proc.sku && !proc.item_key)) return 0;
  // 2026-12-07（B1）：沒有 sku 的列用 item_key（品名＋尺寸＋單價）找回對應的訂單品項
  const m = await procKey.itemsOfProcSql(proc, 'order_items');
  const res = await db.run(
    `UPDATE order_items SET item_status = ?
      WHERE ${m.sql} AND order_id IN (SELECT order_id FROM orders WHERE batch = ? AND status = ?)`,
    to, ...m.params, proc.batch, STATUS.QUOTED);
  return res.changes;
}

/**
 * Aggregate every 已報價 order in the batch into one row per sku.
 * Claims are never touched here — re-aggregating must not drop a claim.
 */
async function syncBoard(batch) {
  const demand = await db.all(
    `SELECT oi.sku, SUM(oi.qty) AS need_qty
       FROM order_items oi JOIN orders o ON o.order_id = oi.order_id
      WHERE o.batch = ? AND o.status = ? AND oi.sku IS NOT NULL
      GROUP BY oi.sku`, batch, STATUS.QUOTED);
  if (await procKey.hasItemKey()) await syncNoSku(batch);
  for (const d of demand) {
    const existing = await db.one('SELECT * FROM procurements WHERE batch = ? AND sku = ?', batch, d.sku);
    if (!existing) {
      await db.run('INSERT INTO procurements (proc_id, batch, sku, need_qty, state, updated_at) VALUES (?,?,?,?,?,?)',
        uid('prc'), batch, d.sku, d.need_qty, 'open', now());
    } else if (existing.need_qty !== d.need_qty) {
      await db.run('UPDATE procurements SET need_qty = ?, updated_at = ? WHERE proc_id = ?', d.need_qty, now(), existing.proc_id);
    }
  }
}

/**
 * 2026-12-07（B1，026）：沒有 sku 的品項（喊單／拍照／文字／許願轉單）照「品名＋尺寸＋單價」
 * 合併成一列。品名、照片、單價記在採買列上，清單才顯示得出來。
 */
async function syncNoSku(batch) {
  const key = procKey.itemKeySql('oi');
  const demand = await db.all(
    `SELECT ${key} AS item_key, SUM(oi.qty) AS need_qty, MIN(btrim(oi.name)) AS name, MIN(oi.size) AS size,
            MIN(oi.unit_price_twd) AS unit_price_twd, MIN(oi.source_image_url) AS image_url
       FROM order_items oi JOIN orders o ON o.order_id = oi.order_id
      WHERE o.batch = ? AND o.status = ? AND oi.sku IS NULL
      GROUP BY ${key}`, batch, STATUS.QUOTED);
  for (const d of demand) {
    const existing = await db.one('SELECT * FROM procurements WHERE batch = ? AND item_key = ?', batch, d.item_key);
    if (!existing) {
      await db.run(
        `INSERT INTO procurements (proc_id, batch, sku, item_key, name, size, unit_price_twd, image_url, need_qty, state, updated_at)
         VALUES (?,?,NULL,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
        uid('prc'), batch, d.item_key, d.name, d.size || null, d.unit_price_twd, d.image_url || null, d.need_qty, 'open', now());
    } else if (existing.need_qty !== d.need_qty || (!existing.image_url && d.image_url)) {
      await db.run('UPDATE procurements SET need_qty = ?, image_url = COALESCE(image_url, ?), updated_at = ? WHERE proc_id = ?',
        d.need_qty, d.image_url || null, now(), existing.proc_id);
    }
  }
}

async function boardRows(batch, actor) {
  await syncBoard(batch);
  const noSku = await procKey.hasItemKey();
  // 2026-12-07（B1）：LEFT JOIN —— 沒有 sku 的列沒有型錄資料，品名／照片／單價用採買列上記的
  const rows = await storage.resolve(await db.all(
    `SELECT pr.*, ${noSku ? 'coalesce(p.name_zh, pr.name)' : 'p.name_zh'} AS name_zh, p.name_local, p.brand,
            ${noSku ? 'coalesce(p.image_url, pr.image_url)' : 'p.image_url'} AS image_url,
            ${noSku ? 'coalesce(p.price_twd, pr.unit_price_twd)' : 'p.price_twd'} AS price_twd, p.est_cost_jpy,
            m.nickname AS claimed_by_nickname
       FROM procurements pr
       ${noSku ? 'LEFT JOIN' : 'JOIN'} products p ON p.sku = pr.sku
       LEFT JOIN members m ON m.line_user_id = pr.claimed_by
      WHERE pr.batch = ? ${noSku ? 'AND (pr.sku IS NOT NULL OR pr.item_key IS NOT NULL)' : ''}
      ORDER BY ${noSku ? 'coalesce(pr.sku, pr.item_key)' : 'pr.sku'}`, batch), 'image_url');

  // 採購線（019）：另外查，正式庫還沒跑 019 時沒有這欄，看板照常（全部算「待分類」）。
  let lineOf = new Map();
  try {
    lineOf = new Map((await db.all('SELECT sku, line FROM products WHERE sku = ANY(?::text[])', rows.map((r) => r.sku).filter(Boolean))).map((x) => [x.sku, x.line]));
  } catch { /* 019 還沒跑 */ }
  const enriched = [];
  for (const r of rows) {
    r.line = lineOf.get(r.sku) || null;
    const cost = await money.weightedCost(r.proc_id);
    const mine = await procKey.itemsOfProcSql(r, 'oi');
    const buyers = await db.all(
      `SELECT m.nickname, oi.qty FROM order_items oi
         JOIN orders o ON o.order_id = oi.order_id
         JOIN members m ON m.line_user_id = o.line_user_id
        WHERE o.batch = ? AND ${mine.sql} AND o.status = ?`, batch, ...mine.params, STATUS.QUOTED);
    enriched.push({
      ...r,
      no_sku: !r.sku,
      amount_edited: !!r.amount_edited,
      claimed_by_me: !!actor && r.claimed_by === actor.line_user_id,
      buyers,
      unit_cost_jpy: cost ? cost.unit_cost_jpy : null,
      unit_cost_twd: cost ? cost.unit_cost_twd : null,
      margin_pct: cost ? money.margin(r.price_twd, cost.unit_cost_twd) : null,
      receipts: cost ? cost.receipts : 0,
    });
  }

  // F-08: unclaimed first, then larger demand first.
  enriched.sort((a, b) => (a.claimed_by ? 1 : 0) - (b.claimed_by ? 1 : 0) || b.need_qty - a.need_qty);
  return enriched;
}

// F-08 現場採購看板
get('/api/v1/procurement/board', async ({ actor, query }) => {
  auth.requireCap(actor, 'procurement.read');
  const batch = query.batch || await db.setting('current_batch');
  return ok(auth.redact(actor, { batch, rows: await boardRows(batch, actor) }));
});

/**
 * F-08 認領 — conditional update. This is the whole point of the mechanism:
 * the write only lands when claimed_by is still NULL, so a concurrent second
 * claim changes zero rows and loses.
 */
post('/api/v1/procurement/claim', async ({ actor, body }) => {
  auth.requireCap(actor, 'procurement.write');
  return db.tx(async () => {
    const res = await db.run(
      'UPDATE procurements SET claimed_by = ?, claimed_at = ?, state = ?, updated_at = ? WHERE proc_id = ? AND claimed_by IS NULL RETURNING *',
      actor.line_user_id, now(), 'claimed', now(), body.proc_id);
    if (Number(res.changes) === 0) {
      const row = await db.one(`SELECT pr.claimed_by, m.nickname FROM procurements pr LEFT JOIN members m ON m.line_user_id = pr.claimed_by WHERE pr.proc_id = ?`, body.proc_id);
      if (!row) throw err('PROC_NOT_FOUND', '查無此採購項目', 404);
      await audit.record({ actor: actor.line_user_id, action: 'procurement.claim', target: body.proc_id, detail: { holder: row.claimed_by }, result: 'blocked' });
      throw err('ALREADY_CLAIMED', `已被 ${row.nickname || '其他人'} 認領`, 409);
    }
    const claimed = res.rows[0];
    await syncItemStatus(claimed, 'claimed');
    await audit.record({ actor: actor.line_user_id, action: 'procurement.claim', target: body.proc_id, result: 'ok' });
    return ok({ proc_id: body.proc_id, claimed_by: actor.line_user_id });
  });
});

post('/api/v1/procurement/release', async ({ actor, body }) => {
  auth.requireCap(actor, 'procurement.write');
  const res = await db.run(
    'UPDATE procurements SET claimed_by = NULL, claimed_at = NULL, state = ?, updated_at = ? WHERE proc_id = ? AND claimed_by = ? AND state = ? RETURNING *',
    'open', now(), body.proc_id, actor.line_user_id, 'claimed');
  if (Number(res.changes) === 0) throw err('NOT_CLAIMER', '只有認領者本人可以放掉，且已回報結果的項目不可放掉', 409);
  await syncItemStatus(res.rows[0], 'open');
  await audit.record({ actor: actor.line_user_id, action: 'procurement.release', target: body.proc_id, result: 'ok' });
  return ok({ proc_id: body.proc_id });
});

// F-08 採購結果回報
post('/api/v1/procurement/result', async ({ actor, body }) => {
  auth.requireCap(actor, 'procurement.write');
  const proc = await db.one('SELECT * FROM procurements WHERE proc_id = ?', body.proc_id);
  if (!proc) throw err('PROC_NOT_FOUND', '查無此採購項目', 404);
  if (proc.claimed_by && proc.claimed_by !== actor.line_user_id && actor.role !== 'owner') {
    throw err('NOT_CLAIMER', '這項由其他人認領，無法回報', 409);
  }
  const got = Math.max(0, Number(body.got_qty ?? 0));
  let state;
  if (got === 0) state = 'out_of_stock';
  else if (got >= proc.need_qty) { state = 'got'; }
  else state = 'partial';
  // F-08 例外 2: reporting ≥ need must be recorded as 買足, not partial.
  const gotQty = state === 'got' ? proc.need_qty : got;

  await db.run('UPDATE procurements SET got_qty = ?, state = ?, claimed_by = COALESCE(claimed_by, ?), updated_at = ? WHERE proc_id = ?',
    gotQty, state, actor.line_user_id, now(), proc.proc_id);
  // Before refreshOrderProgress, which may move orders out of 已報價.
  await syncItemStatus(proc, state);

  const product = proc.sku ? await db.one('SELECT name_zh FROM products WHERE sku = ?', proc.sku) : null;
  const itemName = (product && product.name_zh) || proc.name || '（未命名品項）';
  if (state !== 'got') {
    await notifyOwner({
      kind: state, target: proc.proc_id,
      title: state === 'partial' ? `部分買到：${itemName}` : `買不到：${itemName}`,
      body: `需求 ${proc.need_qty} 件，實際 ${gotQty} 件，需要決策（補買 / 改品 / 退款）`,
    });
  }
  await audit.record({ actor: actor.line_user_id, action: 'procurement.result', target: proc.proc_id, detail: { state, got_qty: gotQty }, result: state === 'got' ? 'ok' : 'warn' });
  await refreshOrderProgress(proc.batch, actor.line_user_id);
  return ok({ proc_id: proc.proc_id, state, got_qty: gotQty });
});

/**
 * Push order status forward as procurement completes. 已報價 → 已購買 only once
 * every line of the order is bought; a半買到 order simply stays 已報價.
 *
 * 2026-12-21（028）：以前這裡直接轉「已到貨」，但東西其實還在日本。改成「已購買」，
 * 回台後由店主或小幫手按「標記已到貨」（/orders/mark-arrived）。028 還沒在正式庫跑之前，
 * 資料庫不認得「已購買」，就照舊轉「已到貨」。
 */
async function refreshOrderProgress(batch, actorId) {
  const orders = await db.all('SELECT * FROM orders WHERE batch = ? AND status = ?', batch, STATUS.QUOTED);
  if (!orders.length) return;
  const match = await procKey.matchSql('pr', 'oi');
  const bought = await schema.hasBoughtStage();
  for (const o of orders) {
    const rows = await db.all(
      `SELECT pr.state, oi.name FROM order_items oi LEFT JOIN procurements pr ON ${match} AND pr.batch = ?
        WHERE oi.order_id = ?`, batch, o.order_id);
    if (!rows.length) continue;
    if (rows.every((r) => r.state === 'got')) {
      if (bought) {
        await transition(o.order_id, STATUS.BOUGHT, { actor: actorId, reason: '全部採購完成' });
        await customerNotify.orderBought(o, { names: rows.map((r) => r.name) });
      } else {
        await transition(o.order_id, STATUS.ARRIVED, { actor: actorId, reason: '全部採購完成（028 未執行，沿用舊流程）' });
      }
    }
  }
}

/**
 * F-07 收據 OCR — STUB.
 * Production sends the image to GPT-4o Vision with a prompt narrowed to
 * "return the amount only". The flow around it is the real deliverable:
 * the helper picks the product FIRST, so OCR only ever reads one number, and
 * the number ALWAYS needs human confirmation before it is written.
 */
post('/api/v1/procurement/ocr', async ({ actor, body }) => {
  auth.requireCap(actor, 'procurement.write');
  const proc = await db.one('SELECT pr.*, p.est_cost_jpy FROM procurements pr LEFT JOIN products p ON p.sku = pr.sku WHERE pr.proc_id = ?', body.proc_id);
  if (!proc) throw err('PROC_NOT_FOUND', '查無此採購項目', 404);

  let receiptUrl = null;
  if (body.image_data_url) {
    const m = /^data:(image\/[a-z+]+);base64,(.+)$/i.exec(body.image_data_url);
    if (!m) throw err('BAD_IMAGE', '圖片格式無法辨識');
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    const ext = m[1].split('/')[1].replace('jpeg', 'jpg');
    const name = `${uid('rcp')}.${ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, name), Buffer.from(m[2], 'base64'));
    receiptUrl = `/uploads/${name}`;
  }

  // Deterministic pseudo-reading so the demo is reproducible.
  const base = proc.est_cost_jpy || 1000;
  const jitter = (proc.proc_id.split('').reduce((s, c) => s + c.charCodeAt(0), 0) % 11) - 5;
  const amount = Math.max(1, Math.round((base * (1 + jitter / 100)) / 10) * 10);

  return ok({
    proc_id: proc.proc_id,
    receipt_url: receiptUrl,
    amount_jpy: amount,
    confidence: 0.82,
    source: 'stub',                 // 正式版為 GPT-4o Vision
    requires_confirmation: true,    // F-07 處理 3：必須等待人工確認
    note: '這是依預估成本帶入的參考金額，不是讀收據得到的，請照收據上的實際金額修改。',
  });
});

// F-07 小幫手拍照請款 — writes cost with an fx snapshot.
post('/api/v1/procurement/expense', async ({ actor, body }) => {
  auth.requireCap(actor, 'procurement.write');   // 非 helper/owner 不得寫入成本
  return ok(auth.redact(actor, await recordExpense(actor, body)));
});

/**
 * 記一筆採購成本（含匯率快照）。單張收據（/procurement/expense）和小幫手批次請款
 * （/helper/claims/create 裡帶 items 的收據）都走這裡。
 */
async function recordExpense(actor, body) {
  const noSku = await procKey.hasItemKey();
  const proc = await db.one(
    `SELECT pr.*, ${noSku ? 'coalesce(p.price_twd, pr.unit_price_twd)' : 'p.price_twd'} AS price_twd,
            ${noSku ? 'coalesce(p.name_zh, pr.name)' : 'p.name_zh'} AS name_zh
       FROM procurements pr LEFT JOIN products p ON p.sku = pr.sku WHERE pr.proc_id = ?`, body.proc_id);
  if (!proc) throw err('PROC_NOT_FOUND', '查無此採購項目', 404);

  const unitCost = Number(body.unit_cost_jpy);
  if (!Number.isFinite(unitCost) || unitCost <= 0) throw err('BAD_AMOUNT', '金額必須是大於 0 的數字');
  const qty = Math.max(1, Number(body.qty || proc.got_qty || proc.need_qty));
  const fx = await money.currentFxRate();         // F-23 snapshot at write time

  await db.run('INSERT INTO expenses (expense_id, proc_id, qty, unit_cost_jpy, fx_rate, receipt_url, amount_edited, created_by, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
    uid('exp'), proc.proc_id, qty, unitCost, fx, body.receipt_url || null, !!body.amount_edited, actor.line_user_id, now());

  const agg = await money.weightedCost(proc.proc_id);
  // amount_edited is boolean in Postgres — OR, not MAX.
  await db.run('UPDATE procurements SET unit_cost_jpy = ?, fx_rate = ?, receipt_url = COALESCE(?, receipt_url), amount_edited = (amount_edited OR ?), updated_at = ? WHERE proc_id = ?',
    agg.unit_cost_jpy, fx, body.receipt_url || null, !!body.amount_edited, now(), proc.proc_id);
  if (proc.sku) await db.run('UPDATE products SET actual_cost_jpy = ? WHERE sku = ?', agg.unit_cost_jpy, proc.sku);

  const marginPct = money.margin(proc.price_twd, agg.unit_cost_twd);
  await audit.record({ actor: actor.line_user_id, action: 'procurement.expense', target: proc.proc_id,
    detail: { unit_cost_jpy: unitCost, fx, qty, amount_edited: !!body.amount_edited, claim_id: body.claim_id || undefined }, result: 'ok' });

  return {
    proc_id: proc.proc_id,
    name_zh: proc.name_zh,
    qty,
    unit_cost_jpy: agg.unit_cost_jpy,
    fx_rate: fx,
    unit_cost_twd: agg.unit_cost_twd,
    price_twd: proc.price_twd,
    margin_pct: marginPct,
    receipts: agg.receipts,
    low_margin: marginPct != null && marginPct < money.LOW_MARGIN_THRESHOLD,
  };
}

get('/api/v1/procurement/expenses', async ({ actor, query }) => {
  auth.requireCap(actor, 'order.read.cost');
  return ok(await db.all(
    `SELECT e.*, pr.sku, ${(await procKey.hasItemKey()) ? 'coalesce(p.name_zh, pr.name)' : 'p.name_zh'} AS name_zh FROM expenses e JOIN procurements pr ON pr.proc_id = e.proc_id
       LEFT JOIN products p ON p.sku = pr.sku ${query.proc_id ? 'WHERE e.proc_id = ?' : ''} ORDER BY e.created_at DESC LIMIT 200`,
    ...(query.proc_id ? [query.proc_id] : [])));
});

module.exports = { syncBoard, boardRows, notifyOwner, refreshOrderProgress, syncItemStatus, recordExpense, ITEM_STATUS_BY_PROC_STATE };

'use strict';
/**
 * 採買端：掃標籤登記採買・補登漏喊商品（2026-11-25 照周小姐影片 3；020）。
 *
 * 小幫手在店裡拿到一件客人要的東西（客人忘了喊、或在 LINE 私訊說要），現場就登記：
 *   1. 拍條碼／QR（瀏覽器支援就自動讀）或手打貨號 → GET /purchase/lookup?code= 找商品（型錄、喊單）
 *   2. 選客人 → GET /purchase/customers?q=（暱稱或會員編號）→ GET /purchase/orders?member_no= 列他還能加的訂單
 *   3. 選「加進某張訂單」或「新增一筆到購物車」，填款式備註 → POST /purchase/record「確認已採買 1 件」
 * 加進訂單：品項直接是「已到貨」，訂單總額跟著加；已出對帳單或已付款的單不能加（改加購物車）。
 * 新增到購物車：客人在前台確認後才結帳，價錢由他自己看過。
 * 兩種都會 LINE 通知客人（種類 bought）。
 *
 * 2026-12-04（周小姐手機實測）：
 *   - 「📷 拍商品」：POST /purchase/photo 上傳商品或價格標籤照片 → 跟「多張照片上架」同一條 n8n 拍照辨識
 *     （listing_drafts，purpose = 'purchase'，023）→ GET /purchase/photo?photo_id= 輪詢，自動填品名和台幣售價。
 *     登記時帶 photo_id，照片會跟著放進客人的購物車／訂單品項。
 *   - 條碼／貨號完全對到型錄或喊單（或只找到一筆）時，/purchase/lookup 回 best，畫面直接帶出品名。
 */
const db = require('../lib/db');
const auth = require('../lib/auth');
const audit = require('../lib/audit');
const config = require('../lib/config');
const notify = require('../lib/notify');
const storage = require('../lib/storage');
const { get, post, ok } = require('../lib/http');
const { now, uid } = require('../lib/ids');
const { STATUS } = require('../lib/state');
const { err, num } = require('./buyer');

const ntd = (v) => 'NT$' + Math.round(Number(v) || 0).toLocaleString('en-US');
const text = (v, max) => (v === undefined || v === null ? null : String(v).trim().slice(0, max) || null);
const like = (q) => '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';

get('/api/v1/purchase/lookup', async ({ actor, query }) => {
  auth.requireCap(actor, 'procurement.write');
  const code = String(query.code || '').trim().slice(0, 60);
  if (!code) throw err('BAD_CODE', '請掃條碼或輸入貨號');
  const l = like(code);
  const [products, broadcasts] = await Promise.all([
    db.all(`SELECT sku, name_zh, brand, price_twd, image_url FROM products
             WHERE upper(sku) = upper(?) OR name_zh ILIKE ? OR name_local ILIKE ? OR brand ILIKE ? ORDER BY (upper(sku) = upper(?)) DESC, sku LIMIT 10`,
      code, l, l, l, code),
    db.all(`SELECT send_id, name, price_twd, image_url FROM broadcast
             WHERE upper(send_id) = upper(?) OR name ILIKE ? ORDER BY (upper(send_id) = upper(?)) DESC, created_at DESC LIMIT 10`,
      code, l, code),
  ]);
  const matches = [
    ...products.map((p) => ({ key: `sku:${p.sku}`, id: p.sku, name: p.name_zh, brand: p.brand || null, price_twd: num(p.price_twd), image_url: p.image_url || null, source_zh: '型錄' })),
    ...broadcasts.map((b) => ({ key: `bc:${b.send_id}`, id: b.send_id, name: b.name, brand: null, price_twd: num(b.price_twd), image_url: b.image_url || null, source_zh: '喊單' })),
  ];
  // 完全對到貨號或喊單編號、或只找到一筆 → best，畫面直接帶出品名和售價，不用再點一次。
  const exact = matches.filter((x) => x.id && x.id.toUpperCase() === code.toUpperCase());
  const best = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : null;
  const signed = await storage.resolve(matches, 'image_url');
  return ok({ code, matches: signed, best: best ? signed[matches.indexOf(best)] : null });
});

// ---- 📷 拍商品：AI 自動填品名和台幣售價（023）----------------------------

const listings = () => require('./listings');
const needs023 = (e) => {
  if (e.code === '42703' || e.code === '42P01') {
    return Object.assign(new Error('拍商品自動辨識還沒開通（資料庫要先執行 023），請先手打商品名稱'), { code: 'NOT_READY', status: 503 });
  }
  return e;
};

/** 回給畫面的形狀：跟「多張照片上架」同一套提示字。 */
function photoShape(d) {
  return {
    photo_id: d.draft_id, image_url: d.image_url, ocr: d.ocr, name: d.name, price_twd: d.price_twd,
    jpy_taxed: d.jpy_taxed, ai_confidence: d.ai_confidence,
    hint: d.ocr === 'failed' ? '照片沒辨識出來，請直接填商品名稱和台幣售價' : d.hint,
  };
}

async function purchasePhoto(id) {
  const row = await db.one("SELECT draft_id, purpose FROM listing_drafts WHERE draft_id = ?", String(id || ''))
    .catch((e) => { throw needs023(e); });
  if (!row || row.purpose !== 'purchase') throw err('PHOTO_NOT_FOUND', '找不到這張照片，請重拍', 404);
  return photoShape(await listings().one(row.draft_id));
}

post('/api/v1/purchase/photo', async ({ actor, body }) => {
  auth.requireCap(actor, 'procurement.write');
  const { IMG, IMG_MAX } = listings();
  const m = IMG.exec(String(body.data ?? ''));
  if (!m) throw err('BAD_IMAGE', '照片格式不對，請選 JPG、PNG 或 WebP');
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > IMG_MAX) throw err('BAD_IMAGE', '照片太大（上限 3 MB），請換一張');
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[m[1].toLowerCase()];
  const id = uid('PP');
  // 先確定 023 跑過，再存照片：沒跑過就不要留一張沒人用的照片在儲存空間。
  await db.one("SELECT purpose FROM listing_drafts WHERE false").catch((e) => { throw needs023(e); });
  let ref;
  try {
    ref = await storage.put(`purchase/photo-${id}.${ext}`, buf, m[1]);
  } catch (e) {
    console.error('[purchase] 照片上傳失敗：', e.message);
    throw Object.assign(new Error('照片上傳失敗，請再試一次'), { code: 'UPLOAD_FAILED', status: 503 });
  }
  await db.run("INSERT INTO listing_drafts (draft_id, created_by, image_path, purpose, created_at) VALUES (?,?,?,'purchase',?)",
    id, actor.line_user_id, ref, now());
  return ok(await purchasePhoto(id));
});

get('/api/v1/purchase/photo', async ({ actor, query }) => {
  auth.requireCap(actor, 'procurement.write');
  return ok(await purchasePhoto(query.photo_id));
});

get('/api/v1/purchase/customers', async ({ actor, query }) => {
  auth.requireCap(actor, 'procurement.write');
  const q = String(query.q || '').trim().slice(0, 40);
  if (!q) return ok([]);
  const l = like(q);
  const rows = await db.all(
    `SELECT member_no, nickname, display_name FROM members
      WHERE role = 'buyer' AND (nickname ILIKE ? OR display_name ILIKE ? OR member_no ILIKE ?)
      ORDER BY nickname LIMIT 20`, l, l, l);
  // 不給 LINE userId：小幫手只需要認得人，用會員編號選。
  return ok(rows.map((m) => ({ member_no: m.member_no, nickname: m.nickname, display_name: m.display_name || null })));
});

async function memberOf(memberNo) {
  const m = await db.one("SELECT * FROM members WHERE member_no = ? AND role = 'buyer'", String(memberNo || ''));
  if (!m) throw err('MEMBER_NOT_FOUND', '找不到這位客人（請用會員編號選）', 404);
  return m;
}

/** 這位客人還能加品項的訂單：待確認或已報價、還沒出對帳單、還沒付款。 */
const OPEN_ORDER_SQL = `line_user_id = ? AND status IN ('待確認','已報價','已購買') AND statement_id IS NULL AND payment_status = '待付款'`;
// 這段 SQL 也用在 FROM orders o 的查詢：欄位名稱沒有和其他表重複，不加 o. 也不會混淆。

get('/api/v1/purchase/orders', async ({ actor, query }) => {
  auth.requireCap(actor, 'procurement.write');
  const m = await memberOf(query.member_no);
  const rows = await db.all(
    `SELECT o.order_id, o.status, o.total_twd, o.created_at,
            (SELECT count(*) FROM order_items oi WHERE oi.order_id = o.order_id) AS items
       FROM orders o WHERE ${OPEN_ORDER_SQL}
      ORDER BY o.created_at DESC LIMIT 10`, m.line_user_id);
  return ok(auth.redact(actor, rows.map((o) => ({ ...o, total_twd: num(o.total_twd), items: Number(o.items) }))));
});

/** 掃標籤重複登記的防呆（同一程序內，10 秒）。 */
const RECORD_DEDUPE_MS = 10_000;
const recentRecords = new Map();

post('/api/v1/purchase/record', async ({ actor, body }) => {
  auth.requireCap(actor, 'procurement.write');
  const m = await memberOf(body.member_no);
  let item = null;
  if (body.key) {
    const km = /^(sku|bc):(.+)$/.exec(String(body.key));
    if (!km) throw err('BAD_KEY', '商品 key 不正確');
    item = km[1] === 'sku'
      ? await db.one('SELECT sku, name_zh AS name, price_twd, image_url FROM products WHERE sku = ?', km[2])
      : await db.one('SELECT NULL AS sku, name, price_twd, image_url FROM broadcast WHERE send_id = ?', km[2]);
    if (!item) throw err('NOT_FOUND', '找不到這個商品', 404);
  }
  const name = text(body.name, 60) || (item && item.name);
  if (!name) throw err('BAD_NAME', '請填商品名稱（或先掃條碼找商品）');
  const qty = body.qty === undefined ? 1 : Number(body.qty);
  if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw err('BAD_QTY', '數量要是 1～20');
  const priceIn = body.price_twd === undefined || body.price_twd === null || body.price_twd === '' ? null : Number(body.price_twd);
  if (priceIn !== null && !(priceIn > 0 && priceIn < 1000000)) throw err('BAD_PRICE', '台幣售價要大於 0');
  const priceTwd = priceIn ?? (item ? num(item.price_twd) : null);
  // 📷 拍商品的照片（023）：型錄或喊單沒有照片時，就用這張當品項照片，小幫手和客人都認得出是哪件。
  let photo = null;
  if (body.photo_id) {
    photo = await db.one("SELECT draft_id, image_path FROM listing_drafts WHERE draft_id = ? AND purpose = 'purchase'", String(body.photo_id))
      .catch((e) => { throw needs023(e); });
    if (!photo) throw err('PHOTO_NOT_FOUND', '找不到這張照片，請重拍', 404);
  }
  const imageRef = (item && item.image_url) || (photo && photo.image_path) || null;
  const note = text(body.note, 80);
  const code = text(body.code, 60);
  // 2026-12-07（B4）：同一個人 10 秒內把同一張標籤記到同一位客人兩次（手抖連掃、連點）→
  // 不再記第二筆，回第一次的結果（duplicate: true）。
  const sig = [actor.line_user_id, m.member_no, body.key || '', code || '', name, body.order_id || '', qty].join('\u0000');
  const prev = recentRecords.get(sig);
  if (prev && Date.now() - prev.at < RECORD_DEDUPE_MS) return ok({ ...prev.data, duplicate: true });
  const ref = uid('BUY');
  let target;
  let link;
  await db.tx(async () => {
    if (body.order_id) {
      const o = await db.one(`SELECT * FROM orders WHERE order_id = ? AND ${OPEN_ORDER_SQL} FOR UPDATE`, String(body.order_id), m.line_user_id);
      if (!o) throw err('ORDER_LOCKED', '這張訂單已經出了對帳單、付款或出貨，不能再加。請改成「新增一筆到購物車」', 409);
      if ([STATUS.QUOTED, STATUS.BOUGHT].includes(o.status) && !(priceTwd > 0)) throw err('BAD_PRICE', '這張訂單已經報價了，請填台幣售價');
      // 不掛 sku：這件已經買到了，掛 sku 會被現場採購看板當成「還要買」再算一次需求。
      await db.run(
        `INSERT INTO order_items (item_id, order_id, sku, name, qty, unit_price_twd, item_status, source, source_image_url)
         VALUES (?,?,NULL,?,?,?,'已到貨','text',?)`,
        uid('IT'), o.order_id, note ? `${name}（${note}）` : name, qty, priceTwd || 0, imageRef);
      if (priceTwd) await db.run('UPDATE orders SET total_twd = total_twd + ? WHERE order_id = ?', priceTwd * qty, o.order_id);
      target = { type: 'order', order_id: o.order_id };
      link = 'orders';
    } else {
      const cartId = uid('C');
      await db.run(
        `INSERT INTO cart_items (cart_id, line_user_id, source, ref, name, price_twd, qty, ai_confidence, status, note, image_url, created_at)
         VALUES (?,?,'text',?,?,?,?,'high','pending',?,?,?)`,
        cartId, m.line_user_id, body.key || code || null, name, priceTwd, qty,
        ['小幫手現場幫你買到了', note].filter(Boolean).join('：'), imageRef, now());
      target = { type: 'cart', cart_id: cartId };
      link = 'cart';
    }
    // 照片用掉了：離開辨識佇列（還沒辨識完的也不用再花錢辨識）。
    if (photo) await db.run("UPDATE listing_drafts SET status = 'removed' WHERE draft_id = ?", photo.draft_id);
  });
  // 通知放在交易外面：正式庫還沒跑 020 時種類不被接受，排不進去也不能讓登記本身失敗
  // （在交易裡出錯，整個交易會被 Postgres 作廢）。
  const where = target.type === 'order' ? `已加進你的訂單 ${target.order_id}` : '已放進你的購物車，請到購物車確認';
  const msg = `🛍️ 小幫手幫你買到了\n\n「${name}」${note ? `（${note}）` : ''}×${qty}${priceTwd ? `　${ntd(priceTwd * qty)}` : ''}\n${where}。\n\n`
    + `有問題直接回覆這則訊息 🙌\n${config.buyerLiffUrl}?path=${link}`;
  let notified = false;
  try {
    notified = await notify.queue({ kind: 'bought', lineUserId: m.line_user_id, payload: { ref, ...target, name, qty, path: link, text: msg } });
    if (notified) notify.poke();
  } catch (e) {
    console.warn('[purchase] 通知沒排進佇列（不影響登記）：', e.code || '', e.message);
  }
  await audit.record({ actor: actor.line_user_id, action: 'purchase.record', target: target.order_id || target.cart_id,
    detail: { name, qty, price_twd: priceTwd, to: target.type, member_no: m.member_no, code, photo_id: photo ? photo.draft_id : null }, result: 'ok' });
  const data = { ref, ...target, name, qty, price_twd: priceTwd, notified, member: { member_no: m.member_no, nickname: m.nickname } };
  recentRecords.set(sig, { at: Date.now(), data });
  for (const [k, v] of recentRecords) if (Date.now() - v.at >= RECORD_DEDUPE_MS) recentRecords.delete(k);
  return ok(data);
});

'use strict';
/**
 * 後台「客人購物車」（2026-11-26，周小姐實測回饋：客人上傳的拍照下單、按的 +1 都只在客人的購物車裡，
 * 結帳前後台完全看不到，她以為「後台沒有同步」）。
 *
 *   GET  /carts/admin-list?only=photo|all&q=   客人還沒結帳的品項（拍照下單、喊單 +1、文字下單、許願）
 *   POST /carts/quote                          替拍照下單填品名、報價 → LINE 通知客人到購物車確認
 *
 * 店家報價後：信心改成 high（之後 AI 的結果不會蓋掉店家填的）、不再送 AI 辨識、狀態回到「待確認」——
 * 客人確認了才算數，跟客人自己填一樣要按確認才能結帳。
 * 價格：填日幣就照價目表換算；超出級距或談好的價錢直接填台幣。
 *
 * 2026-12-04（周小姐手機實測）：「客人購物車」頁籤併進「連線採買清單」，小幫手採買時就看得到。
 *   - 每一件多 stage／stage_zh／buy_hint／can_buy：待報價 → 待客人確認 → 客人已確認（還沒結帳）→ 已結帳，
 *     避免小幫手買到客人還沒確認的東西。
 *   - ?include_ordered=1 也列出最近 14 天已經結帳的（cart_items.status = 'ordered'）。
 *   - 報價只有店主能用（小幫手看得到清單，但不能改價）。回應多 can_quote。
 */
const db = require('../lib/db');
const auth = require('../lib/auth');
const audit = require('../lib/audit');
const price = require('../lib/price');
const notify = require('../lib/notify');
const storage = require('../lib/storage');
const customerNotify = require('../lib/customer-notify');
const { link } = customerNotify;
const { get, post, ok } = require('../lib/http');
const drops = require('../lib/drops');
const { cartShape, err, num, OCR_MAX_ATTEMPTS } = require('./buyer');

const SOURCE_ZH = { image: '拍照下單', broadcast: '喊單 +1', text: '文字下單', wish: '許願', reorder: '再買一次' };
const ntd = (v) => 'NT$' + Math.round(Number(v) || 0).toLocaleString('en-US');

/**
 * 這件東西走到哪一步了、小幫手現在能不能買。
 *   quote    待報價：拍照下單還沒有價錢（AI 沒認出來、或還在辨識）→ 先不要買
 *   confirm  待客人確認：有價錢了，客人還沒按確認 → 先不要買
 *   checkout 客人已確認，還沒結帳 → 可以買，但客人結帳前還能取消
 *   ordered  已結帳：已經變成訂單 → 可以買
 */
const STAGE = {
  quote: ['待報價', '還沒有價錢，先不要買'],
  confirm: ['待客人確認', '客人還沒確認，先不要買'],
  checkout: ['客人已確認', '可以買；客人結帳前還能取消'],
  ordered: ['已結帳', '已經變成訂單，可以買'],
};
function stageOf(r) {
  if (r.status === 'ordered') return 'ordered';
  if (r.price_twd === null || r.price_twd === undefined) return 'quote';
  return r.status === 'confirmed' ? 'checkout' : 'confirm';
}
const isOwner = (actor) => !!actor && actor.role === 'owner';

get('/api/v1/carts/admin-list', async ({ actor, query }) => {
  auth.requireCap(actor, 'order.read');
  const onlyPhoto = query.only === 'photo';
  const withOrdered = query.include_ordered === '1' || query.include_ordered === 'true';
  const q = String(query.q || '').trim().slice(0, 40);
  const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  const rows = await db.all(
    `SELECT c.*, m.nickname, m.member_no FROM cart_items c JOIN members m ON m.line_user_id = c.line_user_id
      WHERE (c.status IN ('pending','confirmed') AND c.created_at > now() - interval '60 days'
             ${withOrdered ? "OR (c.status = 'ordered' AND c.created_at > now() - interval '14 days')" : ''})
        ${onlyPhoto ? "AND c.source = 'image'" : ''}
        ${q ? 'AND (c.name ILIKE ? OR m.nickname ILIKE ? OR m.member_no ILIKE ?)' : ''}
      ORDER BY (c.source = 'image' AND c.price_twd IS NULL AND c.status <> 'ordered') DESC, c.created_at DESC LIMIT 300`,
    ...(q ? [like, like, like] : []));
  const shaped = rows.map((r) => {
    const s = cartShape(r);
    const stage = stageOf(r);
    return { ...s, status: r.status, source_zh: SOURCE_ZH[r.source] || r.source, nickname: r.nickname, member_no: r.member_no || null,
      stage, stage_zh: STAGE[stage][0], buy_hint: STAGE[stage][1], can_buy: stage === 'checkout' || stage === 'ordered',
      needs_quote: r.status !== 'ordered' && r.source === 'image' && r.price_twd === null && s.ocr_status !== 'pending' };
  });
  const out = await storage.resolve(shaped, 'image_url');
  return ok(auth.redact(actor, {
    items: out,
    needs_quote: out.filter((i) => i.needs_quote).length,
    customers: new Set(out.map((i) => i.member_no || i.nickname)).size,
    stages: Object.fromEntries(Object.keys(STAGE).map((k) => [k, out.filter((i) => i.stage === k).length])),
    can_quote: isOwner(actor),
  }));
});

post('/api/v1/carts/quote', async ({ actor, body }) => {
  auth.requireCap(actor, 'order.write');
  // 2026-12-04：報價只有店主能用（價錢是店主定的；小幫手在採買清單看得到，但不能改價）。
  if (!isOwner(actor)) throw err('FORBIDDEN', '報價只有店主能用', 403);
  const c = await db.one('SELECT * FROM cart_items WHERE cart_id = ?', String(body.cart_id ?? ''));
  if (!c) throw err('CART_NOT_FOUND', '找不到這個品項', 404);
  if (!['pending', 'confirmed'].includes(c.status)) throw err('NOT_EDITABLE', '客人已經結帳或移除了這個品項', 409);
  if (c.source !== 'image') throw err('NOT_PHOTO', '只有拍照下單可以在這裡報價（其他品項的價格是喊單或許願定的）', 409);
  const name = String(body.name ?? '').trim().slice(0, 80);
  if (!name) throw err('BAD_NAME', '請填品名，客人才知道是什麼');
  const jpy = num(body.jpy_taxed);
  if (jpy !== null && !(Number.isInteger(jpy) && jpy > 0 && jpy <= 10_000_000)) throw err('BAD_JPY', '日幣含稅價要是正整數');
  let twd = num(body.price_twd);
  if (twd !== null && !(Number.isInteger(twd) && twd > 0 && twd <= 1_000_000)) throw err('BAD_PRICE', '台幣售價要是正整數');
  if (twd === null && jpy !== null) twd = await price.twdOf(jpy);
  if (!(twd > 0)) throw err('BAD_PRICE', jpy !== null ? '超出價目表級距，請直接填台幣售價' : '請填日幣含稅價或台幣售價');
  const first = c.price_twd === null;
  await db.run(
    `UPDATE cart_items SET name = ?, jpy_taxed = ?, price_twd = ?, ai_confidence = 'high', status = 'pending',
            ocr_attempts = GREATEST(ocr_attempts, ?), note = ? WHERE cart_id = ?`,
    name, jpy, twd, OCR_MAX_ATTEMPTS, '店家報價：請確認後結帳', c.cart_id);
  await audit.record({ actor: actor.line_user_id, action: 'cart.quote', target: c.cart_id,
    detail: { name, jpy_taxed: jpy, price_twd: twd, from_price: num(c.price_twd), customer: c.line_user_id }, result: 'ok' });
  // 第一次報價才通知（改價不重複發）。通知失敗不影響報價。
  if (first) {
    const text = `💰 你拍照下單的商品，店家報價了\n\n「${name}」×${c.qty}　${ntd(twd * c.qty)}\n`
      + `請到購物車確認，確認後就能結帳 🙏\n\n查看購物車 👉\n${link('cart')}`;
    try {
      if (await notify.queue({ kind: 'quoted', lineUserId: c.line_user_id, payload: { cart_id: c.cart_id, path: 'cart', price_twd: twd, text } })) notify.poke();
    } catch (e) { console.warn('[carts] 報價通知沒排進佇列（不影響報價）：', e.code || '', e.message); }
  }
  const fresh = await db.one('SELECT c.*, m.nickname, m.member_no FROM cart_items c JOIN members m ON m.line_user_id = c.line_user_id WHERE c.cart_id = ?', c.cart_id);
  return ok({ ...cartShape(fresh), nickname: fresh.nickname, member_no: fresh.member_no || null, notified: first });
});

// ---- 取消申請（2026-12-20，027）-------------------------------------------
//
// 客人確認過的品項（已經在採買清單上）要取消，得由店主同意或拒絕。只有店主能看、能處理。
//   GET  /cart-cancels/list                       等處理的取消申請
//   POST /cart-cancels/decide { cart_id, action: 'approve'|'reject', note? }
// 同意：品項移除（採買清單的需求跟著扣掉）。喊單的話剩餘數量補回去，並且照舊算一次棄單
//       （以前客人自己移除喊單就算棄單；鎖定之後改成店主同意取消時才算，規則不變）。
//       小幫手已經現場買到的（掃標籤補登的品項），回應帶 bought: true 和提醒，退款或轉賣要店主自己處理。
// 拒絕：可以寫原因，cancel_status 變 rejected，品項留在購物車。兩條路都會 LINE 通知客人。
const BOUGHT_NOTE = '小幫手現場幫你買到了';
const isBought = (c) => String(c.note || '').startsWith(BOUGHT_NOTE);
const BOUGHT_HINT = '小幫手已經買了，同意後要自行處理退款或轉賣';

function requireOwner(actor) {
  if (!isOwner(actor)) throw err('FORBIDDEN', '取消申請只有店主能處理', 403);
}

/**
 * 2026-12-21：修好之前（結帳沒擋申請取消的品項），有些申請取消的品項已經被結帳進訂單了。
 * cart_items 沒有記訂單編號，用「同一位客人、這件之後成立的訂單裡同品名同數量」找最可能的那張。
 */
async function orderOf(r) {
  if (r.status !== 'ordered') return null;
  const o = await db.one(
    `SELECT o.order_id FROM orders o JOIN order_items oi ON oi.order_id = o.order_id
      WHERE o.line_user_id = ? AND oi.name = ? AND oi.qty = ? AND o.created_at >= ?
      ORDER BY o.created_at LIMIT 1`, r.line_user_id, r.name, r.qty, r.created_at);
  return o ? o.order_id : null;
}

async function cancelShape(r) {
  const [x] = await storage.resolve([{ ...cartShape(r), image_url: r.image_url || null }], 'image_url');
  const ordered = r.status === 'ordered';
  const orderId = ordered ? await orderOf(r) : null;
  return {
    ordered, order_id: orderId,
    ordered_hint: ordered ? `已經結帳進訂單${orderId ? ` ${orderId}` : ''}，請到「訂單管理」把這一項移除（或拒絕這個申請）` : null,
    ...x, nickname: r.nickname, member_no: r.member_no || null, source_zh: SOURCE_ZH[r.source] || r.source,
    reason: r.cancel_reason || null, requested_at: r.cancel_requested_at,
    bought: isBought(r), bought_hint: isBought(r) ? BOUGHT_HINT : null,
    subtotal_twd: r.price_twd === null ? null : Number(r.price_twd) * r.qty,
  };
}

get('/api/v1/cart-cancels/list', async ({ actor }) => {
  requireOwner(actor);
  let rows = [];
  try {
    rows = await db.all(
      `SELECT c.*, m.nickname, m.member_no FROM cart_items c JOIN members m ON m.line_user_id = c.line_user_id
        WHERE c.cancel_status = 'requested' AND c.status IN ('confirmed','ordered') ORDER BY c.cancel_requested_at`);
  } catch (e) { if (e.code !== '42703') throw e; }   // 027 還沒跑：沒有申請
  return ok(await Promise.all(rows.map(cancelShape)));
});

post('/api/v1/cart-cancels/decide', async ({ actor, body }) => {
  requireOwner(actor);
  const action = String(body.action || '');
  if (!['approve', 'reject'].includes(action)) throw err('BAD_ACTION', 'action 要是 approve（同意）或 reject（拒絕）');
  const note = body.note === undefined || body.note === null ? null : String(body.note).trim().slice(0, 200) || null;
  const c = await db.one('SELECT c.*, m.nickname, m.member_no FROM cart_items c JOIN members m ON m.line_user_id = c.line_user_id WHERE c.cart_id = ?',
    String(body.cart_id ?? ''));
  if (!c) throw err('CART_NOT_FOUND', '找不到這個品項', 404);
  if (c.cancel_status !== 'requested') throw err('NOT_REQUESTED', '這個品項沒有在等處理的取消申請', 409);
  // 已經結帳進訂單（2026-12-21 修好之前留下的）：同意要到訂單管理移除那一項、重算金額，這裡不動訂單。拒絕照常。
  if (c.status === 'ordered' && action === 'approve') {
    const orderId = await orderOf(c);
    throw Object.assign(err('ALREADY_ORDERED', `這一項已經結帳進訂單${orderId ? ` ${orderId}` : ''}，請到「訂單管理」移除這一項後再處理`, 409),
      { details: { order_id: orderId } });
  }
  if (!['confirmed', 'ordered'].includes(c.status)) throw err('NOT_EDITABLE', '客人已經移除了這個品項', 409);
  const bought = isBought(c);
  let drop = null;
  // 2026-12-21（QA R6）：先用條件式 UPDATE 把申請「認領」下來（還是 requested、品項還是 confirmed 才改得到），
  // 改到了才回補喊單數量、累加棄單次數。同時按好幾次同意：只有第一個改得到，其他 409，不會重複回補（超賣）。
  await db.tx(async () => {
    if (action === 'approve') {
      const res = await db.run(`UPDATE cart_items SET status = 'removed', cancel_status = 'approved', cancel_decided_at = now(),
                     cancel_decided_by = ?, cancel_note = ? WHERE cart_id = ? AND cancel_status = 'requested' AND status = 'confirmed'`,
        actor.line_user_id, note, c.cart_id);
      if (Number(res.changes) !== 1) throw err('NOT_REQUESTED', '這個取消申請剛剛已經處理過了', 409);
      if (c.source === 'broadcast' && c.ref) {
        await db.run('UPDATE broadcast SET remaining = remaining + ? WHERE send_id = ?', c.qty, c.ref);
        const r = await db.run('UPDATE members SET shout_drops = shout_drops + 1 WHERE line_user_id = ? RETURNING shout_drops', c.line_user_id);
        drop = Number(r.rows[0].shout_drops);
      }
    } else {
      const res = await db.run(`UPDATE cart_items SET cancel_status = 'rejected', cancel_decided_at = now(),
                     cancel_decided_by = ?, cancel_note = ? WHERE cart_id = ? AND cancel_status = 'requested'`, actor.line_user_id, note, c.cart_id);
      if (Number(res.changes) !== 1) throw err('NOT_REQUESTED', '這個取消申請剛剛已經處理過了', 409);
    }
  });
  await audit.record({ actor: actor.line_user_id, action: `cart.cancel_${action}`, target: c.cart_id,
    detail: { customer: c.line_user_id, name: c.name, qty: c.qty, note, bought }, result: 'ok' });
  const text = action === 'approve'
    ? `✅ 取消申請已同意\n\n「${c.name}」×${c.qty} 已經從購物車移除。\n\n查看購物車 👉\n${link('cart')}`
    : `❌ 取消申請沒有通過\n\n「${c.name}」×${c.qty} 會照原本的安排幫你買。\n${note ? `店家說：${note}\n` : ''}`
      + `\n有問題歡迎直接回覆這則訊息。\n\n查看購物車 👉\n${link('cart')}`;
  const notified = await customerNotify.soft({ kind: 'cart_cancel', lineUserId: c.line_user_id,
    payload: { cart_id: c.cart_id, ref: `${c.cart_id}:${action}:${Date.now()}`, path: 'cart', text,
      title: `${action === 'approve' ? '取消申請已同意' : '取消申請沒有通過'}：${c.name}` } });
  const fresh = await db.one('SELECT c.*, m.nickname, m.member_no FROM cart_items c JOIN members m ON m.line_user_id = c.line_user_id WHERE c.cart_id = ?', c.cart_id);
  const lim = drop === null ? null : await drops.limit();
  return ok({ ...(await cancelShape(fresh)), action, status: fresh.status, notified,
    warning: action === 'approve' && bought ? BOUGHT_HINT : null,
    ...(drop === null ? {} : { shout_drops: drop, drops_limit: lim, shout_suspended: drop >= lim }) });
});

module.exports = {};

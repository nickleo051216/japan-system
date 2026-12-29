'use strict';
/**
 * 綠界物流（C2C 超商店到店、取貨不付款）（2026-12-21 第 4 輪，029）。
 *
 *   買家（LIFF）
 *     GET  /api/v1/logistics/config          物流有沒有開、可以選哪些超商、收件人姓名規則
 *     POST /api/v1/logistics/map-init        開一次電子地圖 → 回表單（前台整頁 POST 到綠界）；/logistics/cvs-map 是同一支
 *   綠界打回來（不經過會員身分，自己驗）
 *     POST /api/v1/logistics/map-reply       選好門市 → 寫會員預設門市 → 302 回前台
 *     POST /api/v1/logistics/status-reply    物流狀態回傳 → 驗 CheckMacValue（MD5）→ 回 1|OK
 *   後台
 *     GET  /api/v1/settings/logistics        物流設定（店主）
 *     POST /api/v1/settings/logistics        開關、環境、品牌、寄件人
 *     POST /api/v1/settings/logistics/credentials   物流金鑰（留空 use_payment = 沿用金流）
 *     POST /api/v1/logistics/create          勾選訂單批次建立寄件單
 *     POST /api/v1/logistics/print           列印託運單（回綠界列印頁的表單，前台另開視窗送出）
 *     GET  /api/v1/logistics/shipments       寄件代碼清單／物流狀態看板
 *     POST /api/v1/logistics/sync            手動補查（每天晚上的排程也會跑一次）
 *
 * 物流開關（settings.logistics_enabled）沒開時：買家端維持原本手動輸入門市的流程，什麼都不變。
 */
const db = require('../lib/db');
const auth = require('../lib/auth');
const audit = require('../lib/audit');
const config = require('../lib/config');
const lg = require('../lib/logistics');
const notify = require('../lib/notify');
const customerNotify = require('../lib/customer-notify');
const ownerNotify = require('../lib/owner-notify');
const deliver = require('../lib/deliver');
const { STATUS } = require('../lib/state');
const { get, post, raw, ok, readForm, sendText } = require('../lib/http');
const { uid, now } = require('../lib/ids');
const { bget, bpost } = require('./buyer');
const { shipOrder } = require('./orders');

const err = (code, message, status = 400, details) => Object.assign(new Error(message), { code, status, ...(details ? { details } : {}) });
const SYSTEM = { line_user_id: 'ecpay-logistics', role: 'system' };
const HOME = '宅配到府';

// ---- 共用 -------------------------------------------------------------------

async function requireActive() {
  const s = await lg.settings();
  if (!(await lg.ready())) throw err('NOT_READY', '資料庫還沒跑 029（綠界物流），請先執行 supabase/migrations/029_ecpay_logistics.sql', 503);
  if (!s.enabled) throw err('LOGISTICS_OFF', '綠界物流還沒開啟（後台「物流設定」）', 409);
  return s;
}

async function requireCreds(env) {
  const creds = await lg.credentials(env);
  if (!creds) throw err('NOT_CONFIGURED', `${env === 'live' ? '正式' : '測試'}環境的物流金鑰還沒填（金流也沒有可以沿用的）`, 409);
  if (!config.logisticsReplyBase) throw err('REPLY_URL_NOT_SET', '後端的公開網址還沒設定（環境變數 LOGISTICS_REPLY_BASE），綠界打不回來', 503);
  return creds;
}

const brandsShape = (subtypes) => subtypes.map((s) => ({ subtype: s, brand: lg.BRANDS[s].brand, label: lg.BRANDS[s].label }));

// ---- 買家：設定、電子地圖 ---------------------------------------------------

bget('/api/v1/logistics/config', async () => {
  const s = await lg.active();
  return ok({
    enabled: !!s,
    brands: s ? brandsShape(s.brands) : [],
    receiver_name_rule: s ? lg.NAME_RULE : null,
  });
});

async function mapInit({ me, body }) {
  const s = await requireActive();
  if (lg.endedBrand(body.brand || body.subtype)) throw err('BRAND_ENDED', lg.ENDED_MSG, 409);
  const subtype = lg.subtypeOf(body.brand || body.subtype);
  if (!subtype) throw err('BAD_BRAND', '超商只能是 7-11、全家、萊爾富');
  if (!s.brands.includes(subtype)) throw err('BRAND_OFF', `店家目前沒有開放 ${lg.BRANDS[subtype].brand} 取貨`, 409);
  // 回跳：return_url（完整網址，要在白名單裡）或 return_to（代號）
  let returnTo;
  if (body.return_url) {
    returnTo = String(body.return_url).slice(0, 500);
    if (!lg.returnUrlAllowed(returnTo)) throw err('BAD_RETURN_URL', '回跳網址不在允許的清單裡（要是買家 LIFF 網址）');
  } else {
    returnTo = String(body.return_to || 'checkout');
    if (!lg.RETURN_TO.includes(returnTo)) throw err('BAD_RETURN_TO', `return_to 只能是 ${lg.RETURN_TO.join('、')}`);
  }
  const creds = await requireCreds(s.env);
  const sessionId = lg.newTradeNo('MP');
  const expires = new Date(Date.now() + lg.MAP_TTL_MS);
  await db.run(
    `INSERT INTO logistics_map_sessions (session_id, line_user_id, env, subtype, return_to, expires_at, created_at)
     VALUES (?,?,?,?,?,?,?)`, sessionId, me.line_user_id, s.env, subtype, returnTo, expires.toISOString(), now());
  const form = lg.mapForm(creds, { sessionId, subtype, device: body.device === 'pc' ? '0' : '1' });
  return ok({ ...form, session_id: sessionId, expires_at: expires.toISOString() });
}

bpost('/api/v1/logistics/map-init', mapInit, { idempotent: false });
// 同一支，前台 #34 用的名字
bpost('/api/v1/logistics/cvs-map', mapInit, { idempotent: false });

/** 電子地圖選好門市，綠界讓客人的瀏覽器 POST 回來（不是伺服器對伺服器）。 */
async function handleMapReply(p) {
  const sessionId = String(p.MerchantTradeNo || '');
  const sess = /^[A-Za-z0-9]{1,20}$/.test(sessionId)
    ? await db.one('SELECT * FROM logistics_map_sessions WHERE session_id = ?', sessionId) : null;
  const back = (result, reason) => lg.returnUrl(sess ? sess.return_to : 'checkout', result, reason);
  const blocked = async (reason) => {
    await audit.record({ actor: 'ecpay-logistics', action: 'logistics.map', target: sessionId || null, detail: { reason }, result: 'blocked' });
    if (sess) await db.run('UPDATE logistics_map_sessions SET result = ? WHERE session_id = ? AND used_at IS NULL', reason, sessionId).catch(() => {});
    return back('fail', reason);
  };
  if (!sess) return blocked('unknown_session');
  if (!lg.mapSigOk(sessionId, p.ExtraData)) return blocked('bad_signature');
  const creds = await lg.credentials(sess.env);
  if (!creds || String(p.MerchantID || '') !== creds.merchantId) return blocked('merchant_mismatch');
  if (String(p.LogisticsSubType || '') !== sess.subtype) return blocked('subtype_mismatch');
  const storeId = String(p.CVSStoreID || '').trim().slice(0, 30);
  const storeName = String(p.CVSStoreName || '').trim().slice(0, 60);
  if (!storeId || !storeName) return blocked('no_store');
  // 只能用一次、而且要在有效期內：條件式 UPDATE 就是鎖（重新整理、上一頁重送都不會再寫一次）
  const used = await db.run(
    "UPDATE logistics_map_sessions SET used_at = now(), result = 'ok' WHERE session_id = ? AND used_at IS NULL AND expires_at > now()", sessionId);
  if (!used.changes) {
    const again = await db.one('SELECT used_at FROM logistics_map_sessions WHERE session_id = ?', sessionId);
    return blocked(again && again.used_at ? 'already_used' : 'expired');
  }
  await db.run(
    `UPDATE members SET cvs_brand = ?, cvs_store_id = ?, cvs_store_name = ?, cvs_addr = ?, cvs_subtype = ?, cvs_map_at = now()
      WHERE line_user_id = ?`,
    lg.BRANDS[sess.subtype].brand, storeId, storeName, String(p.CVSAddress || '').trim().slice(0, 200) || null, sess.subtype, sess.line_user_id);
  await audit.record({ actor: sess.line_user_id, action: 'logistics.map', target: sessionId,
    detail: { subtype: sess.subtype, store_id: storeId, outside: String(p.CVSOutSide || '') === '1' }, result: 'ok' });
  return back('ok');
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

raw('POST', '/api/v1/logistics/map-reply', async ({ req, res }) => {
  let location;
  try {
    location = await handleMapReply(await readForm(req));
  } catch (e) {
    console.error('[logistics] 電子地圖回傳處理失敗：', e.code || '', e.message);
    location = lg.returnUrl('checkout', 'fail', 'error');
  }
  redirect(res, location);
});

// ---- 後台：設定 ------------------------------------------------------------------

async function settingsShape() {
  const s = await lg.settings();
  const isReady = await lg.ready();
  return {
    ...s,
    ready: isReady,
    all_brands: brandsShape(lg.SUBTYPES),
    credentials: isReady ? { stage: await lg.credentialShape('stage'), live: await lg.credentialShape('live') } : null,
    reply_urls: config.logisticsReplyBase
      ? { map: lg.replyUrl(lg.MAP_REPLY_PATH), status: lg.replyUrl(lg.STATUS_REPLY_PATH) } : null,
    name_rule: lg.NAME_RULE,
  };
}

get('/api/v1/settings/logistics', async ({ actor }) => {
  auth.requireCap(actor, 'settings.write');
  return ok(await settingsShape());
});

post('/api/v1/settings/logistics', async ({ actor, body }) => {
  auth.requireCap(actor, 'settings.write');
  const cur = await lg.settings();
  const next = {};
  if (body.env !== undefined) {
    if (!lg.ENVS.includes(String(body.env))) throw err('BAD_ENV', '環境只能是測試（stage）或正式（live）');
    next.logistics_env = String(body.env);
  }
  if (body.brands !== undefined) {
    if (Array.isArray(body.brands) && body.brands.some(lg.endedBrand)) throw err('BRAND_ENDED', lg.ENDED_MSG);
    const list = Array.isArray(body.brands) ? body.brands.map(lg.subtypeOf) : null;
    if (!list || list.some((x) => !x)) throw err('BAD_BRANDS', '超商只能是 7-11、全家、萊爾富');
    if (!list.length) throw err('BAD_BRANDS', '至少要開一家超商');
    next.logistics_brands = JSON.stringify(lg.SUBTYPES.filter((s) => list.includes(s)));
  }
  if (body.sender_name !== undefined) {
    const v = String(body.sender_name || '').trim();
    if (v && !lg.nameOk(v)) throw err('BAD_SENDER_NAME', `寄件人姓名要${lg.NAME_RULE}`);
    next.logistics_sender_name = v;
  }
  if (body.sender_cellphone !== undefined) {
    const v = String(body.sender_cellphone || '').replace(/[\s-]/g, '');
    if (v && !lg.cellOk(v)) throw err('BAD_SENDER_PHONE', '寄件人手機要 09 開頭 10 碼');
    next.logistics_sender_cellphone = v;
  }
  if (body.enabled !== undefined) {
    const on = body.enabled === true || body.enabled === 'on';
    if (on) {
      if (!(await lg.ready())) throw err('NOT_READY', '資料庫還沒跑 029（綠界物流），開關打不開', 503);
      const env = next.logistics_env || cur.env;
      if (!(await lg.credentials(env))) throw err('NOT_CONFIGURED', `${env === 'live' ? '正式' : '測試'}環境還沒有物流金鑰（金流也沒有可以沿用的）`, 409);
      const name = next.logistics_sender_name ?? cur.sender_name;
      const phone = next.logistics_sender_cellphone ?? cur.sender_cellphone;
      if (!name || !phone) throw err('SENDER_NOT_SET', '要先填寄件人姓名和手機，才能開啟物流', 409);
    }
    next.logistics_enabled = on ? 'on' : '';
  }
  if (!Object.keys(next).length) throw err('NO_CHANGE', '沒有要更新的欄位');
  for (const [k, v] of Object.entries(next)) await db.putSetting(k, v);
  await audit.record({ actor: actor.line_user_id, action: 'settings.logistics', detail: next, result: 'ok' });
  return ok(await settingsShape());
});

post('/api/v1/settings/logistics/credentials', async ({ actor, body }) => {
  auth.requireCap(actor, 'settings.write');
  if (!(await lg.ready())) throw err('NOT_READY', '資料庫還沒跑 029（綠界物流）', 503);
  const env = String(body.env || '');
  if (!lg.ENVS.includes(env)) throw err('BAD_ENV', '環境只能是測試（stage）或正式（live）');
  if (body.use_payment === true) {
    await lg.clearCredentials(env);
    await audit.record({ actor: actor.line_user_id, action: 'settings.logistics_credentials', detail: { env, use_payment: true }, result: 'ok' });
    return ok(await settingsShape());
  }
  const merchantId = String(body.merchant_id || '').trim();
  const hashKey = String(body.hash_key || '').trim();
  const hashIv = String(body.hash_iv || '').trim();
  if (!/^\d{4,10}$/.test(merchantId)) throw err('BAD_MERCHANT_ID', '特店編號是 4–10 位數字');
  if (!/^[A-Za-z0-9]{8,64}$/.test(hashKey)) throw err('BAD_HASH_KEY', 'HashKey 格式不對：只會有英文和數字');
  if (!/^[A-Za-z0-9]{8,64}$/.test(hashIv)) throw err('BAD_HASH_IV', 'HashIV 格式不對：只會有英文和數字');
  const check = await lg.verifyCredentials({ env, merchantId, hashKey, hashIv });
  const detail = { env, merchant_id: merchantId, key_last4: hashKey.slice(-4), iv_last4: hashIv.slice(-4), verify: check.message };
  if (check.ok === false) {
    await audit.record({ actor: actor.line_user_id, action: 'settings.logistics_credentials', detail, result: 'blocked' });
    throw err('LOGISTICS_VERIFY_FAILED', check.message, 422);
  }
  await lg.saveCredentials(env, { merchantId, hashKey, hashIv, verifyOk: check.ok === true, verifyMsg: check.message }, actor.line_user_id);
  await audit.record({ actor: actor.line_user_id, action: 'settings.logistics_credentials', detail, result: 'ok' });
  return ok(await settingsShape());
});

// ---- 後台：建立寄件單 --------------------------------------------------------

/** 這張單要寄去哪裡：結帳時的快照；舊單沒有快照、但門市跟會員現在地圖選的一樣 → 用會員的。 */
function destOf(order, member) {
  const snap = order.logistics_dest && typeof order.logistics_dest === 'object' ? order.logistics_dest
    : (order.logistics_dest ? JSON.parse(order.logistics_dest) : null);
  if (snap && snap.subtype && snap.store_id) return snap;
  if (!member || !member.cvs_map_at || !member.cvs_subtype || !member.cvs_store_id) return null;
  const label = [member.cvs_brand, member.cvs_store_name].filter(Boolean).join(' ');
  if (order.pickup && order.pickup === label) {
    return { subtype: member.cvs_subtype, store_id: member.cvs_store_id, store_name: member.cvs_store_name, addr: member.cvs_addr || null };
  }
  return null;
}

const isPaid = (o) => !!o.paid || o.payment_status === '已核對';

/** 檢查一個寄件單位（一張單、或一張出貨單底下的幾張單）能不能建。回 { ok, … } 或 { ok:false, code, message }。 */
function checkUnit(orders, member, s) {
  const ids = orders.map((o) => o.order_id);
  const fail = (code, message) => ({ ok: false, order_ids: ids, code, message });
  for (const o of orders) {
    if (o.logistics_id) return fail('ALREADY_CREATED', `${o.order_id} 已經建過寄件單了`);
    if (o.status !== STATUS.ARRIVED) return fail('NOT_ARRIVED', `${o.order_id} 狀態是「${o.status}」，要「已到貨」才能建寄件單`);
    if (!isPaid(o)) return fail('UNPAID', `${o.order_id} 還沒付款`);
    if (o.pickup === HOME) return fail('NOT_CVS', `${o.order_id} 是宅配，這次只做超商店到店`);
  }
  const dest = destOf(orders[0], member);
  if (!dest) return fail('NO_MAP_STORE', `${ids[0]} 的門市不是用綠界地圖選的（請客人重新用地圖選門市，或手動出貨）`);
  if (!lg.BRANDS[dest.subtype]) return fail('BRAND_ENDED', `${ids[0]}：${lg.ENDED_MSG}（請客人重新用地圖選門市）`);
  if (!s.brands.includes(dest.subtype)) return fail('BRAND_OFF', `${lg.BRANDS[dest.subtype] ? lg.BRANDS[dest.subtype].brand : dest.subtype} 取貨沒有開放`);
  const receiver = String(orders[0].recipient_name || member.recipient_name || member.display_name || '').trim();
  if (!lg.nameOk(receiver)) return fail('BAD_RECIPIENT_NAME', `收件人「${receiver || '（空白）'}」不符合綠界規則：${lg.NAME_RULE}`);
  const cell = String(member.phone || '').replace(/[\s-]/g, '');
  if (!lg.cellOk(cell)) return fail('BAD_RECEIVER_PHONE', `收件人手機「${member.phone || '（空白）'}」要 09 開頭 10 碼`);
  const total = Math.round(orders.reduce((a, o) => a + Number(o.total_twd || 0), 0));
  return { ok: true, order_ids: ids, dest, receiver, cell, goodsAmount: Math.min(Math.max(total, 1), 20000) };
}

/** 勾選的單 → 寄件單位。出貨單（併單）底下還沒寄的單一起寄成一件。 */
async function unitsOf(orderIds) {
  const rows = await db.all('SELECT * FROM orders WHERE order_id = ANY(?::text[])', orderIds);
  const byId = new Map(rows.map((o) => [o.order_id, o]));
  const units = [];
  const seen = new Set();
  for (const id of orderIds) {
    if (seen.has(id)) continue;
    const o = byId.get(id);
    if (!o) { units.push({ missing: id }); seen.add(id); continue; }
    let list = [o];
    if (o.ship_group_id) {
      const g = await db.one('SELECT status FROM ship_groups WHERE ship_group_id = ?', o.ship_group_id);
      if (g && g.status === '待出貨') {
        list = await db.all(
          "SELECT * FROM orders WHERE ship_group_id = ? AND status NOT IN ('已取消','缺貨','已出貨','已送達') ORDER BY order_id", o.ship_group_id);
      }
    }
    list.forEach((x) => seen.add(x.order_id));
    units.push({ orders: list, ship_group_id: list.length > 1 ? o.ship_group_id : null });
  }
  return units;
}

async function createOne(unit, s, creds, actor) {
  const head = unit.orders[0];
  const member = await db.one('SELECT * FROM members WHERE line_user_id = ?', head.line_user_id);
  const c = checkUnit(unit.orders, member, s);
  if (!c.ok) return c;
  const logisticsId = lg.newTradeNo('LG');
  const ids = c.order_ids;
  // 冪等鎖：同一張單同時按兩次「建立寄件單」，第二個改不到 → ALREADY_CREATED，不會打兩次綠界
  try {
    await db.tx(async () => {
      // SKIP LOCKED：別的請求正在認領同一張單 → 直接當 0 筆（ALREADY_CREATED），不排隊等對方
      const claimed = await db.run(
        `UPDATE orders SET logistics_id = ? WHERE order_id IN (
           SELECT order_id FROM orders WHERE order_id = ANY(?::text[]) AND logistics_id IS NULL AND status = ?
              FOR UPDATE SKIP LOCKED)`,
        logisticsId, ids, STATUS.ARRIVED);
      if (Number(claimed.changes) !== ids.length) throw err('ALREADY_CREATED', `${ids.join('、')} 已經建過寄件單了（或狀態剛剛變了）`, 409);
      await db.run(
        `INSERT INTO logistics_shipments (logistics_id, env, line_user_id, order_ids, ship_group_id, subtype, goods_amount,
           receiver_name, receiver_cellphone, receiver_store_id, receiver_store_name, receiver_addr, status, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'creating',?,?,?)`,
        logisticsId, creds.env, head.line_user_id, ids, unit.ship_group_id, c.dest.subtype, c.goodsAmount,
        c.receiver, c.cell, c.dest.store_id, c.dest.store_name || null, c.dest.addr || null, actor.line_user_id, now(), now());
    });
  } catch (e) {
    if (e.code === 'ALREADY_CREATED') return { ok: false, order_ids: ids, code: e.code, message: e.message };
    throw e;
  }

  let r;
  try {
    r = await lg.create(creds, {
      logisticsId, subtype: c.dest.subtype, goodsAmount: c.goodsAmount,
      goodsName: ids.length > 1 ? `日本代購商品 ${ids.length} 張訂單` : '日本代購商品',
      senderName: s.sender_name, senderCellphone: s.sender_cellphone,
      receiverName: c.receiver, receiverCellphone: c.cell, receiverStoreId: c.dest.store_id,
      remark: ids.join(',').slice(0, 60),
    });
  } catch (e) {
    r = { ok: false, message: e.message, code: e.code };
  }
  await lg.markVerified(creds, r);
  if (!r.ok) {
    await db.tx(async () => {
      await db.run("UPDATE logistics_shipments SET status = 'failed', error_code = ?, error_msg = ?, updated_at = now() WHERE logistics_id = ?",
        r.code || 'ECPAY_REJECTED', r.message, logisticsId);
      await db.run('UPDATE orders SET logistics_id = NULL WHERE logistics_id = ?', logisticsId);
    });
    await audit.record({ actor: actor.line_user_id, action: 'logistics.create', target: ids.join(','), detail: { logistics_id: logisticsId, error: r.message }, result: 'warn' });
    return { ok: false, order_ids: ids, logistics_id: logisticsId, code: r.code || 'ECPAY_REJECTED', message: `綠界沒有接受：${r.message}` };
  }
  const d = r.data;
  await db.run(
    `UPDATE logistics_shipments SET status = 'created', allpay_logistics_id = ?, cvs_payment_no = ?, cvs_validation_no = ?,
       booking_note = ?, rtn_code = ?, rtn_msg = ?, status_at = now(), updated_at = now() WHERE logistics_id = ?`,
    d.AllPayLogisticsID, d.CVSPaymentNo || null, d.CVSValidationNo || null, d.BookingNote || null,
    d.RtnCode || null, d.RtnMsg ? String(d.RtnMsg).slice(0, 200) : null, logisticsId);
  await audit.record({ actor: actor.line_user_id, action: 'logistics.create', target: ids.join(','),
    detail: { logistics_id: logisticsId, allpay_logistics_id: d.AllPayLogisticsID, subtype: c.dest.subtype }, result: 'ok' });
  return {
    ok: true, order_ids: ids, logistics_id: logisticsId, allpay_logistics_id: d.AllPayLogisticsID,
    subtype: c.dest.subtype, brand: lg.BRANDS[c.dest.subtype].brand, store_name: c.dest.store_name || null,
    cvs_payment_no: d.CVSPaymentNo || null, cvs_validation_no: d.CVSValidationNo || null,
  };
}

post('/api/v1/logistics/create', async ({ actor, body }) => {
  auth.requireCap(actor, 'shipment.write');
  const s = await requireActive();
  if (!s.sender_name || !s.sender_cellphone) throw err('SENDER_NOT_SET', '物流設定還沒填寄件人姓名和手機', 409);
  const creds = await requireCreds(s.env);
  const ids = Array.isArray(body.order_ids) ? [...new Set(body.order_ids.map(String).filter(Boolean))] : [];
  if (!ids.length) throw err('NO_ORDERS', '請先勾選訂單');
  if (ids.length > 50) throw err('TOO_MANY', '一次最多 50 張');
  const results = [];
  for (const unit of await unitsOf(ids)) {
    if (unit.missing) { results.push({ ok: false, order_ids: [unit.missing], code: 'ORDER_NOT_FOUND', message: `查無 ${unit.missing}` }); continue; }
    results.push(await createOne(unit, s, creds, actor));
  }
  return ok({ results, created: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length });
}, { idempotent: true });

// ---- 後台：列印、清單 --------------------------------------------------------

post('/api/v1/logistics/print', async ({ actor, body }) => {
  auth.requireCap(actor, 'shipment.write');
  if (!(await lg.ready())) throw err('NOT_READY', '資料庫還沒跑 029（綠界物流）', 503);
  const ids = Array.isArray(body.logistics_ids) ? body.logistics_ids.map(String).slice(0, 100) : [];
  const orderIds = Array.isArray(body.order_ids) ? body.order_ids.map(String).slice(0, 100) : [];
  if (!ids.length && !orderIds.length) throw err('NO_SHIPMENTS', '請先勾選要列印的寄件單');
  const rows = await db.all(
    `SELECT * FROM logistics_shipments WHERE allpay_logistics_id IS NOT NULL AND status NOT IN ('failed','creating','cancelled')
        AND (logistics_id = ANY(?::text[]) OR order_ids && ?::text[]) ORDER BY created_at`, ids, orderIds);
  if (!rows.length) throw err('NO_SHIPMENTS', '勾選的單還沒有成功建立的寄件單', 404);
  const envs = [...new Set(rows.map((r) => r.env))];
  const forms = [];
  for (const env of envs) {
    const creds = await requireCreds(env);
    forms.push(...lg.printForms(creds, rows.filter((r) => r.env === env)));
  }
  await audit.record({ actor: actor.line_user_id, action: 'logistics.print', detail: { count: rows.length }, result: 'ok' });
  return ok({ forms, count: rows.length });
});

function shipmentRow(r) {
  const b = lg.BRANDS[r.subtype] || {};
  return {
    logistics_id: r.logistics_id, env: r.env, order_ids: r.order_ids || [], ship_group_id: r.ship_group_id || null,
    nickname: r.nickname || null, member_no: r.member_no || null,
    subtype: r.subtype, brand: b.brand || r.subtype, service: b.label || null,
    store_id: r.receiver_store_id, store_name: r.receiver_store_name, store_addr: r.receiver_addr,
    receiver_name: r.receiver_name, goods_amount: r.goods_amount,
    status: r.status, status_text: lg.STATUS_ZH[r.status] || r.status,
    allpay_logistics_id: r.allpay_logistics_id || null,
    cvs_payment_no: r.cvs_payment_no || null, cvs_validation_no: r.cvs_validation_no || null,
    // 寄件代碼：店家拿去超商寄件用的號碼（7-11 是寄件代碼＋驗證碼）
    send_code: [r.cvs_payment_no, b.needsValidation ? r.cvs_validation_no : null].filter(Boolean).join(' ') || null,
    rtn_code: r.rtn_code || null, rtn_msg: r.rtn_msg || null, status_at: r.status_at || null,
    arrived_at: r.arrived_at || null, pickup_deadline: r.pickup_deadline ? String(r.pickup_deadline instanceof Date ? r.pickup_deadline.toISOString() : r.pickup_deadline).slice(0, 10) : null,
    picked_up_at: r.picked_up_at || null,
    error_code: r.error_code || null, error_msg: r.error_msg || null,
    created_at: r.created_at,
  };
}

get('/api/v1/logistics/shipments', async ({ actor, query }) => {
  auth.requireCap(actor, 'shipment.write');
  if (!(await lg.ready())) return ok({ ready: false, shipments: [], counts: {} });
  const where = [];
  const args = [];
  if (query.status) { where.push('s.status = ?'); args.push(String(query.status)); }
  if (query.q) {
    where.push('(s.logistics_id ILIKE ? OR s.allpay_logistics_id ILIKE ? OR s.cvs_payment_no ILIKE ? OR array_to_string(s.order_ids, \',\') ILIKE ? OR m.nickname ILIKE ?)');
    const q = `%${String(query.q).slice(0, 40)}%`;
    args.push(q, q, q, q, q);
  }
  const rows = await db.all(
    `SELECT s.*, m.nickname, m.member_no FROM logistics_shipments s JOIN members m ON m.line_user_id = s.line_user_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s.created_at DESC LIMIT 300`, ...args);
  const counts = Object.fromEntries((await db.all('SELECT status, count(*) AS n FROM logistics_shipments GROUP BY status'))
    .map((r) => [r.status, Number(r.n)]));
  return ok({ ready: true, shipments: rows.map(shipmentRow), counts });
});

// ---- 物流狀態：回傳、補查、套用 ------------------------------------------------

/** 物流單底下還沒出貨的單 → 已出貨（沿用原本的出貨通知）。 */
async function shipOrders(ship) {
  const b = lg.BRANDS[ship.subtype] || {};
  const trackingNo = [ship.cvs_payment_no, b.needsValidation ? ship.cvs_validation_no : null].filter(Boolean).join('') || ship.allpay_logistics_id;
  for (const id of ship.order_ids || []) {
    const o = await db.one('SELECT * FROM orders WHERE order_id = ?', id);
    if (!o || o.status !== STATUS.ARRIVED) continue;
    try {
      await shipOrder(SYSTEM, o, { viaGroup: true, carrier: b.label || ship.subtype, trackingNo });
    } catch (e) {
      // 已經出貨了（例如店主同時手動出貨）就算了；其他錯誤記下來讓店主看
      if (!['ALREADY_SHIPPED', 'ILLEGAL_STATE'].includes(e.code)) {
        console.error('[logistics] 物流寄出了，但訂單轉已出貨失敗：', id, e.code || '', e.message);
        await ownerNotify.alert({ kind: 'logistics', title: `${id} 已經寄出，但訂單沒有自動變「已出貨」`, body: `原因：${e.message}。請到訂單管理手動出貨。`,
          target: id, ref: `shipfail:${ship.logistics_id}:${id}` });
      }
    }
  }
}

async function cvsArrivedNotice(ship) {
  // Nick（2026-12-21）：取貨期限照綠界，不自己算天數。綠界的狀態回傳沒有給期限 → 只寫「請盡快取貨」。
  const b = lg.BRANDS[ship.subtype] || {};
  const text = `🏪 包裹到門市了\n\n訂單 ${ship.order_ids.join('、')} 已送到 ${b.brand || ''} ${ship.receiver_store_name || ''}\n`
    + `請盡快取貨（取貨不用再付款）\n\n查看訂單 👉\n${customerNotify.link('orders')}`;
  await customerNotify.soft({ kind: 'cvs_arrived', lineUserId: ship.line_user_id, orderId: ship.order_ids[0],
    payload: { ref: ship.logistics_id, path: 'orders', order_ids: ship.order_ids, brand: b.brand || null,
      store_name: ship.receiver_store_name || null, pickup_deadline: null, text } });
}

/**
 * 套用一筆物流狀態（回傳或補查）。冪等：同一筆物流單、同一個代碼、同一個時間只算一次。
 * 回傳 { duplicate, category }。
 */
async function applyEvent(ship, { code, msg, statusDate = '', source, rawParams }) {
  const category = lg.categorize(code, msg);
  const ins = await db.run(
    `INSERT INTO logistics_events (event_id, logistics_id, allpay_logistics_id, rtn_code, rtn_msg, status_date, category, source, raw, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
    uid('lge'), ship.logistics_id, ship.allpay_logistics_id, String(code), msg ? String(msg).slice(0, 200) : null,
    String(statusDate || ''), category, source, JSON.stringify(rawParams || {}), now());
  if (!ins.changes) return { duplicate: true, category };

  // 寄件單的階段只往前走（退回例外）；文字和時間每次都更新，讓看板看得到最新一筆
  const target = ['shipped', 'arrived', 'picked_up', 'returned'].includes(category) ? category : null;
  let moved = false;
  await db.tx(async () => {
    const cur = await db.one('SELECT status FROM logistics_shipments WHERE logistics_id = ? FOR UPDATE', ship.logistics_id);
    const advance = target && cur && (target === 'returned' ? cur.status !== 'returned' && cur.status !== 'picked_up' : lg.RANK[target] > lg.RANK[cur.status]);
    if (advance) {
      moved = true;
      await db.run(
        `UPDATE logistics_shipments SET status = ?, rtn_code = ?, rtn_msg = ?, status_at = now(), updated_at = now(),
           arrived_at = CASE WHEN ? = 'arrived' THEN now() ELSE arrived_at END,
           picked_up_at = CASE WHEN ? = 'picked_up' THEN now() ELSE picked_up_at END
         WHERE logistics_id = ?`,
        target, String(code), msg ? String(msg).slice(0, 200) : null, target, target, ship.logistics_id);
    } else {
      await db.run('UPDATE logistics_shipments SET rtn_code = ?, rtn_msg = ?, status_at = now(), updated_at = now() WHERE logistics_id = ?',
        String(code), msg ? String(msg).slice(0, 200) : null, ship.logistics_id);
    }
  });
  if (!moved) {
    // 遺失、門市關轉、賣家逾期未寄、包裝異常、建立失敗、訂單取消：訂單不動，但要推給店主處理
    if (category === 'exception') {
      const who = await db.one('SELECT nickname FROM members WHERE line_user_id = ?', ship.line_user_id);
      await ownerNotify.alert({ kind: 'logistics', title: `${ship.order_ids.join('、')}：${lg.exceptionLabel(code)}`,
        body: `${(who && who.nickname) || '客人'}・${(lg.BRANDS[ship.subtype] || {}).brand || ''} ${ship.receiver_store_name || ''}\n綠界（${code}）：${msg || ''}`,
        target: ship.logistics_id, ref: `exception:${ship.logistics_id}:${code}` });
      await audit.record({ actor: 'ecpay-logistics', action: 'logistics.status', target: ship.logistics_id,
        detail: { code: String(code), category, source, order_ids: ship.order_ids }, result: 'warn' });
    }
    return { duplicate: false, category };
  }
  const fresh = await db.one('SELECT * FROM logistics_shipments WHERE logistics_id = ?', ship.logistics_id);
  if (target === 'shipped' || target === 'arrived' || target === 'picked_up') await shipOrders(fresh);
  if (target === 'arrived') await cvsArrivedNotice(fresh);
  if (target === 'picked_up') {
    await deliver.markDelivered(fresh.order_ids, { actor: 'ecpay-logistics', reason: '客人已在超商取貨（綠界物流）' });
  }
  if (target === 'returned') {
    const who = await db.one('SELECT nickname FROM members WHERE line_user_id = ?', fresh.line_user_id);
    await ownerNotify.alert({ kind: 'logistics', title: `${fresh.order_ids.join('、')} 包裹沒有取貨／已退回`,
      body: `${(who && who.nickname) || '客人'}・${(lg.BRANDS[fresh.subtype] || {}).brand || ''} ${fresh.receiver_store_name || ''}\n綠界：${msg || code}`,
      target: fresh.logistics_id, ref: `returned:${fresh.logistics_id}` });
  }
  await audit.record({ actor: 'ecpay-logistics', action: 'logistics.status', target: fresh.logistics_id,
    detail: { code: String(code), category, source, order_ids: fresh.order_ids }, result: 'ok' });
  return { duplicate: false, category, moved: true };
}

async function handleStatusReply(p) {
  const allpay = String(p.AllPayLogisticsID || '').trim();
  const tradeNo = String(p.MerchantTradeNo || '').trim();
  if (!p.CheckMacValue || (!allpay && !tradeNo)) return '0|Bad Request';
  const ship = await db.one(
    'SELECT * FROM logistics_shipments WHERE (allpay_logistics_id = ? AND ? <> \'\') OR logistics_id = ? LIMIT 1', allpay, allpay, tradeNo);
  const env = ship ? ship.env : (await lg.settings()).env;
  const creds = await lg.credentials(env);
  if (!creds) return '0|Not Configured';
  if (!lg.verifyMac(p, creds.hashKey, creds.hashIv)) {
    await audit.record({ actor: 'ecpay-logistics', action: 'logistics.status', target: allpay || tradeNo, detail: { reason: 'bad_mac' }, result: 'blocked' });
    return '0|CheckMacValue Error';
  }
  if (String(p.MerchantID || '') !== creds.merchantId) {
    await audit.record({ actor: 'ecpay-logistics', action: 'logistics.status', target: allpay || tradeNo, detail: { reason: 'merchant_mismatch' }, result: 'blocked' });
    return '0|MerchantID Error';
  }
  if (!ship) {
    // 驗得過、但不是這個系統建的單（例如在綠界後台手動建的）：記下來、回 1|OK 讓綠界別再重送
    await audit.record({ actor: 'ecpay-logistics', action: 'logistics.status', target: allpay || tradeNo, detail: { reason: 'unknown_shipment', code: p.RtnCode }, result: 'warn' });
    return '1|OK';
  }
  if (!ship.allpay_logistics_id && allpay) {
    await db.run('UPDATE logistics_shipments SET allpay_logistics_id = ? WHERE logistics_id = ? AND allpay_logistics_id IS NULL', allpay, ship.logistics_id);
    ship.allpay_logistics_id = allpay;
  }
  if (!ship.allpay_logistics_id) return '1|OK';
  const fields = ['MerchantID', 'MerchantTradeNo', 'RtnCode', 'RtnMsg', 'AllPayLogisticsID', 'LogisticsType', 'LogisticsSubType',
    'GoodsAmount', 'UpdateStatusDate', 'CVSPaymentNo', 'CVSValidationNo', 'BookingNote'];
  await applyEvent(ship, { code: String(p.RtnCode ?? ''), msg: p.RtnMsg, statusDate: p.UpdateStatusDate, source: 'reply',
    rawParams: Object.fromEntries(fields.filter((k) => p[k] !== undefined).map((k) => [k, String(p[k]).slice(0, 200)])) });
  return '1|OK';
}

raw('POST', '/api/v1/logistics/status-reply', async ({ req, res }) => {
  let reply;
  try {
    reply = await handleStatusReply(await readForm(req));
  } catch (e) {
    console.error('[logistics] 物流狀態回傳處理失敗：', e.code || '', e.message);
    reply = '0|Error';
  }
  sendText(res, 200, reply);
});

/** 補查：還沒結束的寄件單逐筆問綠界（QueryLogisticsTradeInfo），以防回傳漏掉。 */
async function syncShipments(ids = null) {
  if (!(await lg.ready())) return { checked: 0, updated: 0, errors: [] };
  const rows = ids && ids.length
    ? await db.all("SELECT * FROM logistics_shipments WHERE logistics_id = ANY(?::text[]) AND allpay_logistics_id IS NOT NULL", ids)
    : await db.all(
      `SELECT * FROM logistics_shipments WHERE allpay_logistics_id IS NOT NULL AND status IN ('created','shipped','arrived')
          AND created_at > now() - interval '60 days' ORDER BY updated_at LIMIT 100`);
  let updated = 0;
  const errors = [];
  const credsByEnv = {};
  for (const r of rows) {
    try {
      credsByEnv[r.env] = credsByEnv[r.env] || await lg.credentials(r.env);
      if (!credsByEnv[r.env]) throw err('NOT_CONFIGURED', '沒有物流金鑰');
      const d = await lg.query(credsByEnv[r.env], r.allpay_logistics_id);
      const code = String(d.LogisticsStatus || d.RtnCode || '');
      if (!code) continue;
      const res = await applyEvent(r, { code, msg: d.LogisticsStatusName || d.RtnMsg || null, statusDate: d.UpdateStatusDate || '', source: 'query',
        rawParams: { LogisticsStatus: code, ShipmentNo: d.ShipmentNo || null, TradeDate: d.TradeDate || null } });
      if (res.moved) updated += 1;
    } catch (e) {
      errors.push({ logistics_id: r.logistics_id, code: e.code || 'ERROR', message: e.message });
    }
  }
  return { checked: rows.length, updated, errors };
}

post('/api/v1/logistics/sync', async ({ actor, body }) => {
  auth.requireCap(actor, 'shipment.write');
  const ids = Array.isArray(body.logistics_ids) ? body.logistics_ids.map(String).slice(0, 100) : null;
  return ok(await syncShipments(ids));
});

module.exports = { handleMapReply, handleStatusReply, applyEvent, syncShipments, destOf, checkUnit };

'use strict';
/**
 * 後台「把東西放進店裡」的入口 —— 開團、開喊單、許願報價、訂單報價、對帳單。
 *
 * 買家 API（routes/buyer*.js）是「拿」的那一側。這個檔案是「放」的那一側：
 * 沒有它，前台接上去是一間空的店 —— 首頁沒有團別與喊單、許願永遠待處理、
 * 報價寫不進價格、對帳單永遠是空的。
 *
 * 權限沿用 F-21 能力表：開團＝settings.write、喊單＝broadcast（店主），
 * 報價＝order.write（店主與小幫手），對帳＝payment.reconcile（店主）。
 */
const db = require('../lib/db');
const orderLock = require('../lib/order-lock');
const auth = require('../lib/auth');
const audit = require('../lib/audit');
const price = require('../lib/price');
const notify = require('../lib/notify');
const { currentBatch } = require('../lib/batch');
const { STATUS, transition } = require('../lib/state');
const { get, post, raw, ok, send, fail } = require('../lib/http');
const statementDays = require('../lib/statement-days');
const { now, uid, nextOrderId } = require('../lib/ids');
const shipfee = require('../lib/shipfee');
const drops = require('../lib/drops');
const storage = require('../lib/storage');
const config = require('../lib/config');
const wishRule = require('../lib/wish');
const customerNotify = require('../lib/customer-notify');
const wishBudget = require('../lib/wish-budget');

const err = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const round = (n) => Math.round(Number(n) * 100) / 100;

/** 台灣日期的 MMDD / YYYYMMDD —— 編號給人看，要跟業主的日曆對得上。 */
function twDate(d = new Date()) {
  const t = new Date(d.getTime() + 8 * 3600_000).toISOString();
  return { ymd: t.slice(0, 10).replace(/-/g, ''), md: t.slice(5, 10).replace('-', '') };
}


const isoOrNull = (v, label) => {
  if (v === undefined || v === null || v === '') return null;
  const t = new Date(v);
  if (Number.isNaN(t.getTime())) throw err('BAD_TIME', `${label}時間格式不正確`);
  return t.toISOString();
};

// ---- 開團 -----------------------------------------------------------------

post('/api/v1/settings/batch/create', async ({ actor, body }) => {
  auth.requireCap(actor, 'settings.write');
  const batch = String(body.batch ?? '').trim();
  if (!/^[A-Za-z0-9-]{3,20}$/.test(batch)) throw err('BAD_BATCH', '團號請用 3–20 個英數字或連字號，例：T-261015');
  const name = String(body.name ?? '').trim();
  if (!name) throw err('BAD_NAME', '請填團名，例：10/15 大阪採買');
  const res = await db.run(
    `INSERT INTO batches (batch, name, region, close_at, buy_at, back_at, ship_at, stage, opened_at, created_at)
     VALUES (?,?,?,?,?,?,?,0,?,?) ON CONFLICT (batch) DO NOTHING`,
    batch, name, body.region || null, isoOrNull(body.close_at, '截單'),
    body.buy_at || null, body.back_at || null, body.ship_at || null, now(), now());
  if (res.changes === 0) throw err('BATCH_EXISTS', '這個團號已經存在', 409);
  // 新開的團預設就是「目前團別」—— 開團卻還停在舊團，是最容易漏掉的一步。
  if (body.make_current !== false) await db.putSetting('current_batch', batch);
  await audit.record({ actor: actor.line_user_id, action: 'batch.create', target: batch, result: 'ok' });
  return ok(await db.one('SELECT * FROM batches WHERE batch = ?', batch));
});

/**
 * 改團名、截止時間（2026-11-26：周小姐開團時「這一趟叫什麼」填了「0」，後台一直顯示「0（T-261113）」，
 * 以前沒有地方可以改）。團號不能改（喊單、訂單、對帳都掛在團號上）。只有店主。
 */
post('/api/v1/settings/batch/update', async ({ actor, body }) => {
  auth.requireCap(actor, 'settings.write');
  const b = await db.one('SELECT * FROM batches WHERE batch = ?', String(body.batch ?? ''));
  if (!b) throw err('BATCH_NOT_FOUND', '找不到這個團號', 404);
  const sets = {};
  if (body.name !== undefined) {
    const name = String(body.name ?? '').trim();
    if (!name) throw err('BAD_NAME', '團名不能空白，例：11/20 大阪採買');
    if (name.length > 40) throw err('BAD_NAME', '團名最多 40 個字');
    sets.name = name;
  }
  if (body.close_at !== undefined) sets.close_at = isoOrNull(body.close_at, '截單');
  // 2026-12-04：前台團卡的地區、採買／回台／出貨日、進度，開團後也要能改。
  if (body.region !== undefined) {
    const v = body.region === null ? null : String(body.region).trim().slice(0, 20) || null;
    sets.region = v;
  }
  for (const [k, label] of [['buy_at', '採買日'], ['back_at', '回台日'], ['ship_at', '出貨日']]) {
    if (body[k] === undefined) continue;
    const v = body[k] === null ? null : String(body[k]).trim();
    if (v && v.length > 20) throw err('BAD_DATE', `${label}最多 20 個字（例：12/10 或 12/10～12/12）`);
    sets[k] = v || null;
  }
  if (body.stage !== undefined) {
    const st = Number(body.stage);
    if (!Number.isInteger(st) || st < 0 || st > 4) throw err('BAD_STAGE', '進度要是 0～4（0 收單中、1 採買中、2 回台中、3 出貨中、4 完成）');
    sets.stage = st;
  }
  const keys = Object.keys(sets);
  if (!keys.length) throw err('BAD_REQUEST', '請帶要改的欄位（name、close_at、region、buy_at、back_at、ship_at、stage）');
  await db.run(`UPDATE batches SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE batch = ?`,   // 欄名寫死
    ...keys.map((k) => sets[k]), b.batch);
  await audit.record({ actor: actor.line_user_id, action: 'batch.update', target: b.batch,
    detail: { from: Object.fromEntries(keys.map((k) => [k, b[k]])), to: sets }, result: 'ok' });
  return ok(await db.one('SELECT * FROM batches WHERE batch = ?', b.batch));
});

// ---- 喊單 -----------------------------------------------------------------

const broadcastShape = (b) => ({
  send_id: b.send_id, batch: b.batch, name: b.name, jpy_taxed: num(b.jpy_taxed), price_twd: num(b.price_twd),
  quantity: b.quantity, remaining: b.remaining, sold: b.quantity - b.remaining,
  deadline_at: b.deadline_at, note: b.note || '', image_url: b.image_url || null, created_at: b.created_at,
  listed_at: b.created_at,
  images: Array.isArray(b.images) && b.images.length ? [...b.images] : (b.image_url ? [b.image_url] : []),
  sizes: Array.isArray(b.sizes) && b.sizes.length ? b.sizes : null,
  open: b.remaining > 0 && (!b.deadline_at || new Date(b.deadline_at).getTime() > Date.now()),
  waitlist: b.waitlist === undefined ? undefined : b.waitlist,
});

/** 照片是私有 bucket 的 `storage:` 參照，給畫面前換成短效簽名網址。 */
const signedShape = async (rows) => {
  const out = rows.map(broadcastShape);
  await storage.resolve(out, 'image_url');
  return storage.resolveList(out, 'images');
};

/** 尺寸選項：['90','100'] 或 '90,100' → 陣列；沒填 → null（這件不用選尺寸）。 */
function parseSizes(v) {
  if (v === undefined || v === null || v === '') return null;
  const list = (Array.isArray(v) ? v : String(v).split(/[,，、\s]+/)).map((x) => String(x).trim()).filter(Boolean);
  const uniq = [...new Set(list)];
  if (!uniq.length) return null;
  if (uniq.length > 20) throw err('BAD_SIZES', '尺寸最多 20 種');
  if (uniq.some((x) => x.length > 12)) throw err('BAD_SIZES', '每個尺寸最多 12 個字');
  return uniq;
}
const MAX_IMAGES = 4;

get('/api/v1/broadcast/admin-list', async ({ actor, query }) => {
  auth.requireCap(actor, 'broadcast');
  const batch = query.batch || await currentBatch();
  const rows = await db.all(
    `SELECT b.*, (SELECT count(*) FROM restock_watch w
                   WHERE w.item_ref = b.send_id AND w.kind = 'waitlist') AS waitlist
       FROM broadcast b WHERE (?::text IS NULL OR b.batch = ?) ORDER BY b.created_at DESC`, batch, batch);
  return ok({ batch, broadcasts: await signedShape(rows) });
});

/**
 * 開喊單的表單需要知道的事：目前團別、價目表上限。
 * 價目表上限給「超過請直接填台幣」的提示用 —— 周小姐第一次開喊單就是卡在這裡。
 */
get('/api/v1/broadcast/form-info', async ({ actor }) => {
  auth.requireCap(actor, 'broadcast');
  const [batch, table] = await Promise.all([
    currentBatch().then((b) => (b ? db.one('SELECT batch, name, close_at, region, buy_at, back_at, ship_at, stage FROM batches WHERE batch = ?', b) : null)),
    price.table(),
  ]);
  return ok({ batch: batch || null, price_max_jpy: table.length ? table[table.length - 1].jpy_taxed_max : null });
});

/**
 * 還沒開團時，開喊單順便開一團（Nick 2026-11-09 決定）。
 * 「團」在這裡是「這一趟採買」，喊單、訂單、對帳都掛在它底下；沒有團的喊單會從
 * 後台「本團喊單」消失、客人卻還能搶，所以不讓喊單掛空。
 * 團號自動用台灣日期 T-YYMMDD，同一天開第二團接 -2、-3。
 */
async function ensureBatch(actor, batchName) {
  const cur = await currentBatch();
  if (cur) return cur;
  const name = String(batchName ?? '').trim();
  if (!name) throw err('NO_BATCH', '還沒開團：請先填「這一趟叫什麼」（例：11/20 大阪採買），系統會一起開團', 409);
  if (name.length > 40) throw err('BAD_NAME', '團名最多 40 個字');
  auth.requireCap(actor, 'settings.write');
  const base = `T-${twDate().ymd.slice(2)}`;
  for (let i = 1; i <= 9; i++) {
    const batch = i === 1 ? base : `${base}-${i}`;
    const res = await db.run(
      `INSERT INTO batches (batch, name, stage, opened_at, created_at) VALUES (?,?,0,?,?) ON CONFLICT (batch) DO NOTHING`,
      batch, name, now(), now());
    if (res.changes > 0) {
      await db.putSetting('current_batch', batch);
      await audit.record({ actor: actor.line_user_id, action: 'batch.create', target: batch,
        detail: { via: 'broadcast' }, result: 'ok' });
      return batch;
    }
  }
  throw err('BUSY', '今天已經開了太多團，請到「開團」手動填團號', 409);
}

/**
 * 開一張喊單：驗證 → （沒團就順便開團）→ 配 BC-MMDD-NNN 編號 → 寫入。
 * 後台「開喊單」和許願牆「轉成喊單」共用這一段，規則只寫一次。
 * imageUrl 是已經驗過的自家 bucket 參照（呼叫的人負責），沒有就 null。
 */
async function createBroadcast(actor, body, imageUrl) {
  const name = String(body.name ?? '').trim();
  if (!name) throw err('BAD_NAME', '請填品名');
  const quantity = Number(body.quantity);
  if (!Number.isInteger(quantity) || quantity <= 0 || quantity > 9999) throw err('BAD_QTY', '數量請填 1–9999 的整數');
  const jpy = num(body.jpy_taxed);
  if (jpy !== null && !(jpy > 0)) throw err('BAD_PRICE', '日幣金額不正確');
  // 售價以查表為準；只有超出級距（或大型品加價）才讓店主直接填台幣。
  let twd = num(body.price_twd);
  if (twd === null && jpy !== null) twd = await price.twdOf(jpy);
  if (!(twd > 0)) {
    if (jpy === null) throw err('BAD_PRICE', '請填日幣金額或台幣售價');
    const table = await price.table();
    const max = table.length ? table[table.length - 1].jpy_taxed_max : null;
    throw err('BAD_PRICE', max
      ? `日幣 ¥${jpy.toLocaleString('en-US')} 超過價目表上限 ¥${max.toLocaleString('en-US')}，請直接填台幣售價`
      : '價目表是空的，請直接填台幣售價');
  }
  const deadline = isoOrNull(body.deadline_at, '截止');
  if (deadline && new Date(deadline).getTime() <= Date.now()) throw err('BAD_TIME', '截止時間要在現在之後');
  const sizes = parseSizes(body.sizes);
  // 驗證都過了才開團：不然填錯價錢也會多出一個空團。
  const batch = await ensureBatch(actor, body.batch_name);
  const { md } = twDate();
  // 編號沿用營運習慣 BC-MMDD-NNN。同時開兩張撞號時，主鍵擋下，換下一號重試。
  for (let attempt = 0; attempt < 5; attempt++) {
    const last = await db.one(
      "SELECT send_id FROM broadcast WHERE send_id LIKE ? ORDER BY send_id DESC LIMIT 1", `BC-${md}-%`);
    const seq = (last ? parseInt(last.send_id.split('-')[2], 10) || 0 : 0) + 1 + attempt;
    const sendId = `BC-${md}-${String(seq).padStart(3, '0')}`;
    // 012 的欄位（images、sizes）有用到才寫：正式庫還沒跑 012 時，一般開喊單照常。
    const cols = ['send_id', 'batch', 'name', 'jpy_taxed', 'price_twd', 'quantity', 'remaining', 'deadline_at', 'note', 'image_url', 'created_at'];
    const vals = [sendId, batch, name, jpy, twd, quantity, quantity, deadline, body.note || null, imageUrl, now()];
    if (imageUrl) { cols.push('images'); vals.push([imageUrl]); }
    if (sizes) { cols.push('sizes'); vals.push(sizes); }
    const res = await db.run(
      `INSERT INTO broadcast (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(',')}) ON CONFLICT (send_id) DO NOTHING`,
      ...vals);
    if (res.changes > 0) {
      await audit.record({ actor: actor.line_user_id, action: 'broadcast.create', target: sendId,
        detail: { quantity, price_twd: twd, ...(sizes ? { sizes } : {}), ...(body.from_wish ? { from_wish: body.from_wish } : {}) }, result: 'ok' });
      return db.one('SELECT * FROM broadcast WHERE send_id = ?', sendId);
    }
  }
  throw err('BUSY', '同時開單的人太多，請再按一次', 409);
}

post('/api/v1/broadcast/create', async ({ actor, body }) => {
  auth.requireCap(actor, 'broadcast');
  // 照片一律走 /broadcast/image 上傳；這裡只收自己 bucket 裡喊單資料夾的參照，不收任意網址。
  const imageUrl = typeof body.image_url === 'string' && body.image_url.startsWith(storage.PREFIX + 'broadcast/')
    ? body.image_url : null;
  const row = await createBroadcast(actor, { ...body, from_wish: undefined }, imageUrl);
  return ok((await signedShape([row]))[0]);
});

/**
 * 喊單照片：開喊單之後上傳，也可以之後補上或更換。
 * 後台在瀏覽器先壓縮（長邊 1200px、JPEG）再送，這裡再擋一次大小與格式。
 * 每次換照片用新檔名，避免客人看到瀏覽器快取的舊照片。
 */
const BC_IMAGE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;
const BC_IMAGE_MAX = 3 * 1024 * 1024;

post('/api/v1/broadcast/image', async ({ actor, body }) => {
  auth.requireCap(actor, 'broadcast');
  const sendId = String(body.send_id ?? '');
  const row = await db.one('SELECT * FROM broadcast WHERE send_id = ?', sendId);
  if (!row) throw err('NOT_FOUND', '找不到這張喊單', 404);
  const m = BC_IMAGE.exec(String(body.data ?? ''));
  if (!m) throw err('BAD_IMAGE', '照片格式不對，請選 JPG、PNG 或 WebP');
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > BC_IMAGE_MAX) throw err('BAD_IMAGE', '照片太大（上限 3 MB），請換一張');
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[m[1].toLowerCase()];
  // mode：replace（預設，換掉全部，只留這一張）或 append（加一張，最多 4 張，給「每日連線」的 2×2）。
  const append = body.mode === 'append';
  const current = Array.isArray(row.images) && row.images.length ? row.images : (row.image_url ? [row.image_url] : []);
  if (append && current.length >= MAX_IMAGES) throw err('TOO_MANY_IMAGES', `一件商品最多 ${MAX_IMAGES} 張照片`, 409);
  let ref;
  try {
    ref = await storage.put(`broadcast/${sendId}-${Date.now()}.${ext}`, buf, m[1]);
  } catch (e) {
    console.error('[broadcast] 照片上傳失敗：', e.message);
    throw Object.assign(new Error('照片上傳失敗，請再試一次'), { code: 'UPLOAD_FAILED', status: 503 });
  }
  const images = append ? [...current, ref] : [ref];
  if (row.images === undefined) {
    // 正式庫還沒跑 012：只有封面一張
    await db.run('UPDATE broadcast SET image_url = ? WHERE send_id = ?', ref, sendId);
  } else {
    await db.run('UPDATE broadcast SET image_url = ?, images = ? WHERE send_id = ?', images[0], images, sendId);
  }
  await audit.record({ actor: actor.line_user_id, action: 'broadcast.image', target: sendId,
    detail: { replaced: !append && !!row.image_url, added: append, count: images.length }, result: 'ok' });
  return ok((await signedShape([await db.one('SELECT * FROM broadcast WHERE send_id = ?', sendId)]))[0]);
});

/** 拿掉一張照片（index 從 0 算）。拿掉第 1 張時，第 2 張變封面。 */
post('/api/v1/broadcast/image/remove', async ({ actor, body }) => {
  auth.requireCap(actor, 'broadcast');
  const sendId = String(body.send_id ?? '');
  const row = await db.one('SELECT * FROM broadcast WHERE send_id = ?', sendId);
  if (!row) throw err('NOT_FOUND', '找不到這張喊單', 404);
  const images = Array.isArray(row.images) ? [...row.images] : [];
  const i = Number(body.index);
  if (!Number.isInteger(i) || i < 0 || i >= images.length) throw err('BAD_INDEX', '沒有這張照片');
  images.splice(i, 1);
  await db.run('UPDATE broadcast SET images = ?, image_url = ? WHERE send_id = ?', images, images[0] || null, sendId);
  await audit.record({ actor: actor.line_user_id, action: 'broadcast.image', target: sendId,
    detail: { removed: i, count: images.length }, result: 'ok' });
  return ok((await signedShape([await db.one('SELECT * FROM broadcast WHERE send_id = ?', sendId)]))[0]);
});

/** 改尺寸選項（開喊單後才想到要分尺寸）。已經在購物車的不受影響。 */
post('/api/v1/broadcast/sizes', async ({ actor, body }) => {
  auth.requireCap(actor, 'broadcast');
  const sendId = String(body.send_id ?? '');
  const sizes = parseSizes(body.sizes);
  const res = await db.run('UPDATE broadcast SET sizes = ? WHERE send_id = ?', sizes, sendId);
  if (res.changes === 0) throw err('NOT_FOUND', '找不到這張喊單', 404);
  await audit.record({ actor: actor.line_user_id, action: 'broadcast.sizes', target: sendId, detail: { sizes }, result: 'ok' });
  return ok((await signedShape([await db.one('SELECT * FROM broadcast WHERE send_id = ?', sendId)]))[0]);
});

/** 提前截止。已被搶走的不受影響，只是之後不能再搶。 */
post('/api/v1/broadcast/close', async ({ actor, body }) => {
  auth.requireCap(actor, 'broadcast');
  const res = await db.run(
    `UPDATE broadcast SET deadline_at = now()
      WHERE send_id = ? AND (deadline_at IS NULL OR deadline_at > now())`, String(body.send_id ?? ''));
  if (res.changes === 0) throw err('NOT_OPEN', '找不到這個喊單，或它已經截止了', 409);
  await audit.record({ actor: actor.line_user_id, action: 'broadcast.close', target: body.send_id, result: 'ok' });
  return ok((await signedShape([await db.one('SELECT * FROM broadcast WHERE send_id = ?', body.send_id)]))[0]);
});

/**
 * 加減數量 —— 現場多找到幾件、或少拿到幾件。
 * 跟搶單一樣用條件式 UPDATE：減量時不能扣到已被搶走的那一份。
 */
post('/api/v1/broadcast/adjust', async ({ actor, body }) => {
  auth.requireCap(actor, 'broadcast');
  const delta = Number(body.delta);
  // 2026-12-21（QA O11）：3e9 會超過 int 範圍 → 500；一次最多 ±10000
  if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 10000) throw err('BAD_QTY', '請填要增加或減少的數量（一次最多 ±10000）');
  const res = await db.run(
    `UPDATE broadcast SET quantity = quantity + ?, remaining = remaining + ?
      WHERE send_id = ? AND remaining + ? >= 0`, delta, delta, String(body.send_id ?? ''), delta);
  if (res.changes === 0) throw err('SOLD_OUT', '已經被搶走的數量不能扣回來', 409);
  await audit.record({ actor: actor.line_user_id, action: 'broadcast.adjust', target: body.send_id,
    detail: { delta }, result: 'ok' });
  return ok((await signedShape([await db.one('SELECT * FROM broadcast WHERE send_id = ?', body.send_id)]))[0]);
});

// ---- 許願報價 -------------------------------------------------------------

const WISH_MARKS = ['待處理', '現場缺貨', '保留下團'];
/**
 * 2026-12-20 後台「更新進度」改用周小姐的三個字：
 *   許願中 → 待處理｜已找到 → 已報價（同時要填台幣單價＝報價）｜缺貨 → 現場缺貨
 * 舊的值（待處理／現場缺貨／保留下團）照樣收。
 */
const WISH_PROGRESS_LABELS = { 許願中: '待處理', 缺貨: '現場缺貨', 已找到: '已報價' };

const WALL_STATUSES = ['private', 'pending', 'public', 'hidden'];

/**
 * 許願列表。依「想要的人數」排 —— 想要的人越多越該先處理。
 * ?wall=pending 只看「客人勾了公開、等審核」的；?status= 照許願狀態篩。
 */
get('/api/v1/wishes/admin-list', async ({ actor, query }) => {
  auth.requireCap(actor, 'order.read');
  const status = query.status || '待處理';
  const wall = WALL_STATUSES.includes(query.wall) ? query.wall : null;
  const rows = await db.all(
    `SELECT w.*, m.nickname,
            (SELECT count(*) FROM wish_votes v WHERE v.wish_id = w.wish_id) AS votes
       FROM wishlist w JOIN members m ON m.line_user_id = w.line_user_id
      WHERE (?::text IS NOT NULL AND w.wall_status = ?)
         OR (?::text IS NULL AND (? = '全部' OR w.wish_status = ?))
      ORDER BY votes DESC, w.wished_at`, wall, wall, wall, status, status);
  const budgets = await wishBudget.summaryMany(rows.map((w) => w.wish_id));
  const shaped = rows.map((w) => ({ ...w, quote_twd: num(w.quote_twd), votes: Number(w.votes),
    unreadable: wishRule.isUnreadable(w),
    // v1.8：幾個人設了預算、數字的分布（不給是誰）
    // 預算是金額資訊：看不到售價的人（包貨）也不給。
    budget: auth.can(actor, 'order.read.price') ? (budgets.get(w.wish_id) || { count: 0, auto_buy_max: [], reject_above: [] }) : null }));
  return ok(auth.redact(actor, await storage.resolve(shaped, 'picture')));
});

/**
 * 許願牆審核：public＝放上牆、hidden＝收下來。
 * 客人沒勾「公開」的（private）店家也不能放上去：那是客人的隱私，由這裡擋。
 * 放上牆就是對所有客人發佈內容，所以跟開喊單一樣只有店主能做。
 *
 * 放上牆時可以順便補品名（item_name）：照片許願的品名預設是「照片許願」，
 * 不補的話其他客人看不懂是什麼。品名是「照片許願」又沒有照片的，不能上牆。
 */
post('/api/v1/wishes/wall', async ({ actor, body }) => {
  auth.requireCap(actor, 'broadcast');
  const to = body.status;
  if (!['public', 'hidden'].includes(to)) throw err('BAD_STATUS', '只能放上牆（public）或收下來（hidden）');
  const w = await db.one('SELECT * FROM wishlist WHERE wish_id = ?', String(body.wish_id ?? ''));
  if (!w) throw err('NOT_FOUND', '找不到這個許願', 404);
  if (w.wall_status === 'private') throw err('NOT_SHARED', '客人沒有勾「公開到許願牆」，不能放上去', 409);

  let name = null;
  if (to === 'public' && body.item_name !== undefined && body.item_name !== null) {
    name = String(body.item_name).trim();
    if (!name) throw err('BAD_NAME', '品名不能是空的');
    if (name.length > 60) throw err('BAD_NAME', '品名最多 60 個字');
    if (name === w.item_name) name = null;
  }
  if (to === 'public' && wishRule.isUnreadable({ item_name: name ?? w.item_name, picture: w.picture })) {
    throw err('UNREADABLE', '這則照片許願沒有照片，品名也還是「照片許願」，其他客人看不懂是什麼。請先補品名再放上牆，或收下來', 409);
  }
  const res = await db.run(
    `UPDATE wishlist SET wall_status = ?,
            wall_at = CASE WHEN ? = 'public' AND wall_status <> 'public' THEN now() ELSE wall_at END,
            item_name = coalesce(?, item_name)
      WHERE wish_id = ? AND wall_status <> 'private'`, to, to, name, w.wish_id);
  if (res.changes === 0) throw err('NOT_SHARED', '客人剛剛取消公開了', 409);
  await audit.record({ actor: actor.line_user_id, action: 'wish.wall', target: w.wish_id,
    detail: { from: w.wall_status, to, ...(name ? { renamed: { from: w.item_name, to: name } } : {}) }, result: 'ok' });
  return ok(await db.one('SELECT * FROM wishlist WHERE wish_id = ?', w.wish_id));
});

/**
 * 許願一鍵轉成喊單，並通知想要的人（許願的人＋按過 +1 的人）。
 * 喊單的規則（價目表、數量、截止、沒團順便開團）跟一般開喊單完全一樣；
 * 品名預設用許願的名稱、照片沿用許願的照片。
 * 整段一筆交易，並先鎖住這則許願：連按兩下也只會開出一張喊單、只通知一次。
 */
const ntd = (v) => 'NT$' + Math.round(Number(v) || 0).toLocaleString('en-US');

post('/api/v1/wishes/to-broadcast', async ({ actor, body }) => {
  auth.requireCap(actor, 'broadcast');
  const wishId = String(body.wish_id ?? '');
  let row;
  let notified = 0;
  await db.tx(async () => {
    const w = await db.one('SELECT * FROM wishlist WHERE wish_id = ? FOR UPDATE', wishId);
    if (!w) throw err('NOT_FOUND', '找不到這個許願', 404);
    if (w.broadcast_send_id) throw err('ALREADY_BROADCAST', `這則許願已經開成喊單 ${w.broadcast_send_id} 了`, 409);
    const imageUrl = typeof w.picture === 'string' && w.picture.startsWith(storage.PREFIX) ? w.picture : null;
    row = await createBroadcast(actor,
      { ...body, name: String(body.name ?? '').trim() || w.item_name, from_wish: w.wish_id }, imageUrl);
    await db.run('UPDATE wishlist SET broadcast_send_id = ? WHERE wish_id = ?', row.send_id, w.wish_id);

    // 想要的人：許願的人＋按過 +1 的人，每人一則。
    const people = await db.all(
      `SELECT line_user_id FROM wish_votes WHERE wish_id = ?
       UNION SELECT ? AS line_user_id`, w.wish_id, w.line_user_id);
    const deadline = row.deadline_at
      ? new Date(new Date(row.deadline_at).getTime() + 8 * 3600_000).toISOString().replace('T', ' ').slice(5, 16).replace('-', '/')
      : null;
    for (const p of people) {
      const own = p.line_user_id === w.line_user_id;
      const text = `🙌 ${own ? '你許的願' : '你按了 +1 的許願'}開喊單了！\n\n`
        + `「${row.name}」\n${ntd(row.price_twd)}｜限量 ${row.quantity} 個`
        + (deadline ? `｜${deadline} 截止` : '')
        + `\n\n先搶先贏，點這裡直接到喊單頁 👉\n${config.buyerLiffUrl}?path=live`;
      if (await notify.queue({ kind: 'wish_broadcast', lineUserId: p.line_user_id,
        payload: { send_id: row.send_id, wish_id: w.wish_id, path: 'live', text } })) notified += 1;
    }
    await audit.record({ actor: actor.line_user_id, action: 'wish.to_broadcast', target: w.wish_id,
      detail: { send_id: row.send_id, notified }, result: 'ok' });
  });
  notify.poke();
  return ok({ broadcast: (await signedShape([row]))[0], notified });
});

post('/api/v1/wishes/quote', async ({ actor, body }) => {
  auth.requireCap(actor, 'order.write');
  auth.requireCap(actor, 'price.write');   // 2026-12-21（Y11）
  const w = await db.one('SELECT * FROM wishlist WHERE wish_id = ?', String(body.wish_id ?? ''));
  if (!w) throw err('NOT_FOUND', '找不到這個許願', 404);
  return ok(await quoteWish(actor, w, body));
});

/** 許願報價（/wishes/quote 和「更新進度」選「已找到」共用）。 */
async function quoteWish(actor, w, body) {
  if (w.wish_status === '已下單') throw err('NOT_EDITABLE', '客人已經下單了，改價請到訂單報價', 409);
  const jpy = num(body.jpy_taxed);
  let twd = num(body.quote_twd);
  if (twd === null && jpy !== null) twd = await price.twdOf(jpy);
  if (!(twd > 0)) throw err('BAD_PRICE', jpy !== null ? '超出價目表級距，請直接填台幣售價' : '請填日幣金額或台幣售價');
  await db.run(
    `UPDATE wishlist SET wish_status = '已報價', quote_twd = ?,
            item_name = coalesce(?, item_name), item_name_ja = coalesce(?, item_name_ja), brand = coalesce(?, brand)
      WHERE wish_id = ?`,
    twd, body.item_name || null, body.item_name_ja || null, body.brand || null, w.wish_id);
  // v1.8：照每個人設的預算各自判斷（自動放進購物車／自動略過／等他決定），並排通知。
  const auto = await wishBudget.onQuote(w.wish_id, actor);
  await audit.record({ actor: actor.line_user_id, action: 'wish.quote', target: w.wish_id,
    detail: { quote_twd: twd, auto: auto.counts || {} }, result: 'ok' });
  const quotedWish = await db.one('SELECT * FROM wishlist WHERE wish_id = ?', w.wish_id);
  // 許願的人被自動處理了，就只發那一則（「已幫你保留」或「先幫你略過」），不再發一般的「報價好了」。
  if (!auto.owner_auto) await customerNotify.wishQuoted(quotedWish);
  return { ...quotedWish, quote_twd: num(quotedWish.quote_twd),
    auto: { auto_buy: 0, auto_reject: 0, pending: 0, ...(auto.counts || {}) } };
}

/** 報價前試算：報這個價會自動幫幾個人放進購物車、略過幾個、要問幾個（不給是誰）。 */
get('/api/v1/wishes/budget-preview', async ({ actor, query }) => {
  auth.requireCap(actor, 'order.write');
  const w = await db.one('SELECT wish_id FROM wishlist WHERE wish_id = ?', String(query.wish_id ?? ''));
  if (!w) throw err('NOT_FOUND', '找不到這個許願', 404);
  const jpy = num(query.jpy_taxed);
  let twd = num(query.quote_twd);
  if (twd === null && jpy !== null) twd = await price.twdOf(jpy);
  if (!(twd > 0)) throw err('BAD_PRICE', '請填日幣金額或台幣售價');
  return ok({ wish_id: w.wish_id, quote_twd: twd, ...(await wishBudget.preview(w.wish_id, twd)),
    budget: await wishBudget.summary(w.wish_id) });
});

post('/api/v1/wishes/mark', async ({ actor, body }) => {
  auth.requireCap(actor, 'order.write');
  if (!WISH_MARKS.includes(body.status)) throw err('BAD_STATUS', `狀態只能是：${WISH_MARKS.join('、')}`);
  const res = await db.run(
    "UPDATE wishlist SET wish_status = ? WHERE wish_id = ? AND wish_status <> '已下單'",
    body.status, String(body.wish_id ?? ''));
  if (res.changes === 0) throw err('NOT_EDITABLE', '找不到這個許願，或客人已經下單了', 409);
  await audit.record({ actor: actor.line_user_id, action: 'wish.mark', target: body.wish_id,
    detail: { status: body.status }, result: 'ok' });
  const marked = await db.one('SELECT * FROM wishlist WHERE wish_id = ?', body.wish_id);
  if (body.status === '現場缺貨') await customerNotify.wishOutOfStock(marked);
  return ok(marked);
});

/**
 * 許願與＋1 排行（2026-11-25 照周小姐影片 2；018）。
 * 依「想要的人數」（許願的人＋按 +1 的人）排，可以搜尋品名、品牌、客人，照尋找進度篩。
 *   ?q=  搜尋　?progress=finding|quoted|out|later|ordered|broadcast|all（預設 all，不含已下單）
 */
const PROGRESS = {
  finding: "w.wish_status = '待處理' AND w.broadcast_send_id IS NULL",
  quoted: "w.wish_status = '已報價' AND w.broadcast_send_id IS NULL",
  out: "w.wish_status = '現場缺貨'",
  later: "w.wish_status = '保留下團'",
  ordered: "w.wish_status = '已下單'",
  broadcast: 'w.broadcast_send_id IS NOT NULL',
  all: "w.wish_status <> '已下單'",
};
const PROGRESS_ZH = (w) => (w.broadcast_send_id ? '已開喊單' : { 待處理: '尋找中', 已報價: '已報價', 現場缺貨: '現場缺貨', 保留下團: '保留下團', 已下單: '已下單' }[w.wish_status] || w.wish_status);

get('/api/v1/wishes/ranking', async ({ actor, query }) => {
  auth.requireCap(actor, 'order.read');
  const filter = PROGRESS[query.progress] || PROGRESS.all;
  const q = String(query.q || '').trim().slice(0, 40);
  const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  const rows = await db.all(
    `SELECT w.*, m.nickname, m.member_no,
            (SELECT count(*) FROM wish_votes v WHERE v.wish_id = w.wish_id) AS votes
       FROM wishlist w JOIN members m ON m.line_user_id = w.line_user_id
      WHERE ${filter}
        ${q ? 'AND (w.item_name ILIKE ? OR w.brand ILIKE ? OR w.item_name_ja ILIKE ? OR m.nickname ILIKE ? OR m.member_no ILIKE ?)' : ''}
      ORDER BY votes DESC, w.wished_at LIMIT 200`, ...(q ? [like, like, like, like, like] : []));
  const budgets = await wishBudget.summaryMany(rows.map((w) => w.wish_id));
  const shaped = rows.map((w, i) => ({
    budget: auth.can(actor, 'order.read.price') ? (budgets.get(w.wish_id) || { count: 0, auto_buy_max: [], reject_above: [] }) : null,
    rank: i + 1, wish_id: w.wish_id, item_name: w.item_name, brand: w.brand || null, picture: w.picture || null,
    nickname: w.nickname, member_no: w.member_no || null, quantity: w.quantity, note: w.note || '',
    wants: Number(w.votes) + 1, votes: Number(w.votes), wall_status: w.wall_status,
    wish_status: w.wish_status, progress: PROGRESS_ZH(w), quote_twd: num(w.quote_twd),
    progress_note: w.progress_note || null, progress_at: w.progress_at || null,
    broadcast_send_id: w.broadcast_send_id || null, wished_at: w.wished_at,
  }));
  return ok(auth.redact(actor, await storage.resolve(shaped, 'picture')));
});

/**
 * 更新尋找進度：一句話給客人看（progress_note），可以順便改狀態（尋找中／現場缺貨／保留下團）。
 * 改成現場缺貨照樣會 LINE 通知許願的人（跟 /wishes/mark 同一套）。
 */
post('/api/v1/wishes/progress', async ({ actor, body }) => {
  auth.requireCap(actor, 'order.write');
  const w = await db.one('SELECT * FROM wishlist WHERE wish_id = ?', String(body.wish_id ?? ''));
  if (!w) throw err('NOT_FOUND', '找不到這個許願', 404);
  const note = body.note === undefined || body.note === null ? null : String(body.note).trim().slice(0, 120);
  const raw = body.status ? String(body.status) : null;
  const status = raw && WISH_PROGRESS_LABELS[raw] ? WISH_PROGRESS_LABELS[raw] : raw;
  if (status && status !== '已報價' && !WISH_MARKS.includes(status)) {
    throw err('BAD_STATUS', `狀態只能是：${Object.keys(WISH_PROGRESS_LABELS).join('、')}`);
  }
  if (status === '已報價') auth.requireCap(actor, 'price.write');   // 2026-12-21（Y11）：「已找到」就是報價，只有店主
  if (status && w.wish_status === '已下單') throw err('NOT_EDITABLE', '客人已經下單了', 409);
  if (!note && !status) throw err('BAD_REQUEST', '請寫一句進度，或選一個狀態');
  if (status === '已報價') {
    // 「已找到」＝報價：一定要有台幣單價（price_twd），或日幣（jpy_taxed）照價目表換
    if (num(body.price_twd) === null && num(body.quote_twd) === null && num(body.jpy_taxed) === null) {
      throw err('BAD_PRICE', '選「已找到」要同時填台幣單價');
    }
    const quoted = await quoteWish(actor, w, { quote_twd: body.price_twd ?? body.quote_twd, jpy_taxed: body.jpy_taxed });
    if (note) await db.run('UPDATE wishlist SET progress_note = ?, progress_at = now() WHERE wish_id = ?', note, w.wish_id);
    else await db.run('UPDATE wishlist SET progress_at = now() WHERE wish_id = ?', w.wish_id);
    const fresh = await db.one('SELECT * FROM wishlist WHERE wish_id = ?', w.wish_id);
    return ok({ wish_id: fresh.wish_id, wish_status: fresh.wish_status, progress: PROGRESS_ZH(fresh),
      progress_label: '已找到', quote_twd: num(fresh.quote_twd), auto: quoted.auto,
      progress_note: fresh.progress_note, progress_at: fresh.progress_at });
  }
  await db.run(
    `UPDATE wishlist SET progress_note = coalesce(?, progress_note), progress_at = now(),
            wish_status = coalesce(?, wish_status) WHERE wish_id = ?`, note || null, status, w.wish_id);
  await audit.record({ actor: actor.line_user_id, action: 'wish.progress', target: w.wish_id,
    detail: { note, status, from: w.wish_status }, result: 'ok' });
  const fresh = await db.one('SELECT * FROM wishlist WHERE wish_id = ?', w.wish_id);
  if (status === '現場缺貨' && w.wish_status !== '現場缺貨') await customerNotify.wishOutOfStock(fresh);
  return ok({ wish_id: fresh.wish_id, wish_status: fresh.wish_status, progress: PROGRESS_ZH(fresh),
    progress_label: { 待處理: '許願中', 現場缺貨: '缺貨' }[fresh.wish_status] || PROGRESS_ZH(fresh),
    progress_note: fresh.progress_note, progress_at: fresh.progress_at });
});

// ---- 訂單報價 -------------------------------------------------------------

/**
 * 文字、拍照下單常常沒有日幣價，結帳時以 0 元計入總額。這支把價格補上、
 * 重算總額，並（預設）把訂單推到「已報價」。
 *
 * 品項價格的來源優先序：店主直接填的台幣 > 日幣查表。直接填台幣是給
 * 超出級距或大型品加價用的；一般情況填日幣，售價跟其他下單方式一致。
 */
post('/api/v1/orders/quote', async ({ actor, body }) => {
  auth.requireCap(actor, 'order.write');
  auth.requireCap(actor, 'price.write');   // 2026-12-21（Y11）：報價、改價、改運費只有店主
  const order = await db.one('SELECT * FROM orders WHERE order_id = ?', String(body.order_id ?? ''));
  if (!order) throw err('ORDER_NOT_FOUND', '查無此訂單', 404);
  if (![STATUS.PENDING, STATUS.QUOTED].includes(order.status)) {
    throw err('NOT_EDITABLE', `訂單已是「${order.status}」，不能再改價`, 409);
  }
  // 2026-12-21：已付款／已開對帳單的訂單金額鎖定
  orderLock.assertAmountEditable(order);
  const edits = Array.isArray(body.items) ? body.items : [];
  const current = await db.all('SELECT * FROM order_items WHERE order_id = ?', order.order_id);
  const byId = new Map(current.map((i) => [i.item_id, i]));

  // 先全部算好再寫，一項填錯不會留下半套價格。
  const planned = [];
  for (const e of edits) {
    const it = byId.get(String(e.item_id ?? ''));
    if (!it) throw err('ITEM_NOT_FOUND', '品項不屬於這張訂單', 404);
    const jpy = e.jpy_taxed !== undefined ? num(e.jpy_taxed) : num(it.jpy_taxed);
    let twd = num(e.unit_price_twd);
    if (twd === null && e.jpy_taxed !== undefined && jpy !== null) {
      twd = await price.twdOf(jpy);
      if (twd === null) throw err('BAD_PRICE', `「${it.name}」超出價目表級距，請直接填台幣售價`);
    }
    if (twd !== null && !(Number.isInteger(twd) && twd > 0 && twd <= 1000000)) throw err('BAD_PRICE', `「${it.name}」的售價要是 1～1,000,000 的整數`);
    if (jpy !== null && !(Number.isInteger(jpy) && jpy > 0 && jpy <= 10000000)) throw err('BAD_PRICE', `「${it.name}」的日幣要是正整數`);
    planned.push({ it, jpy, twd: twd === null ? num(it.unit_price_twd) : twd, name: e.name ? String(e.name).trim() : null });
  }
  // 運費：店主有填就照填的（例如跟客人談好的優惠）；沒填（null 或不送）就照
  // 取貨方式與滿額免運重算 —— 文字、拍照下單結帳時常是 0 元，補上價錢後才知道有沒有到門檻。
  const manualFee = body.ship_fee_twd === undefined || body.ship_fee_twd === null || body.ship_fee_twd === ''
    ? null : num(body.ship_fee_twd);
  if (manualFee !== null && !(Number.isInteger(manualFee) && manualFee >= 0 && manualFee <= 100000)) throw err('BAD_PRICE', '運費要是 0～100,000 的整數');

  const advance = body.advance !== false && order.status === STATUS.PENDING;
  let shipFee;
  await db.tx(async () => {
    for (const p of planned) {
      await db.run('UPDATE order_items SET jpy_taxed = ?, unit_price_twd = ?, name = coalesce(?, name) WHERE item_id = ?',
        p.jpy, p.twd, p.name, p.it.item_id);
    }
    const sum = await db.one('SELECT coalesce(sum(qty * unit_price_twd), 0) AS s FROM order_items WHERE order_id = ?', order.order_id);
    shipFee = manualFee !== null ? manualFee : await shipfee.feeFor(shipfee.pickupTypeOf(order), Number(sum.s));
    await db.run('UPDATE orders SET total_twd = ?, ship_fee_twd = ? WHERE order_id = ?',
      round(Number(sum.s) + shipFee), shipFee, order.order_id);
    // 推到「已報價」時 state.transition 會再檢查一次沒有 0 元品項。
    if (advance) await transition(order.order_id, STATUS.QUOTED, { actor: actor.line_user_id, reason: '報價' });
  });
  // v1.6：第一次報好價（待確認 → 已報價）就 LINE 通知客人。之後改價不再通知（同一張訂單只通知一次）。
  if (advance) {
    const quoted = await db.one('SELECT * FROM orders WHERE order_id = ?', order.order_id);
    await customerNotify.orderQuoted(quoted, { itemCount: current.length, pieces: current.reduce((a, i) => a + Number(i.qty), 0),
      statementDaysRaw: await db.setting('statement_days', '') });
  }
  await audit.record({ actor: actor.line_user_id, action: 'order.quote', target: order.order_id,
    detail: { items: planned.map((p) => ({ item_id: p.it.item_id, unit_price_twd: p.twd })), ship_fee_twd: shipFee, ship_fee_auto: manualFee === null },
    result: 'ok' });
  const fresh = await db.one('SELECT * FROM orders WHERE order_id = ?', order.order_id);
  return ok({
    order_id: fresh.order_id, status: fresh.status, total_twd: num(fresh.total_twd), ship_fee_twd: num(fresh.ship_fee_twd),
    items: (await db.all('SELECT item_id, name, qty, jpy_taxed, unit_price_twd FROM order_items WHERE order_id = ? ORDER BY item_id', order.order_id))
      .map((i) => ({ ...i, jpy_taxed: num(i.jpy_taxed), unit_price_twd: num(i.unit_price_twd) })),
  });
});

// ---- 對帳單 ---------------------------------------------------------------

/** 店主本人，或排程（n8n 帶機器金鑰）。其他人一律擋。 */
function requireBilling(actor, req) {
  if (actor && auth.can(actor, 'payment.reconcile')) return actor.line_user_id;
  notify.requireMachine(req);
  return 'n8n';
}

get('/api/v1/statements/admin-list', async ({ actor, query }) => {
  auth.requireCap(actor, 'payment.reconcile');
  const rows = await db.all(
    `SELECT s.*, m.nickname, (SELECT count(*) FROM orders o WHERE o.statement_id = s.statement_id) AS order_count
       FROM statements s JOIN members m ON m.line_user_id = s.line_user_id
      WHERE (?::text IS NULL OR s.payment_status = ?)
        ${query.overdue === '1' ? "AND s.payment_status = '待付款' AND s.created_at < now() - make_interval(days => ?::int)" : ''}
      ORDER BY s.created_at DESC LIMIT 500`,
    query.status || null, query.status || null,
    ...(query.overdue === '1' ? [parseInt(await db.setting('payment_deadline_days', '2'), 10) || 2] : []));
  // 2026-12-21（QA O10）：overdue=1 只列逾期的（首頁「逾期付款」點進來，數字跟清單一樣）
  // v1.8：客人回報匯款附的截圖（私有 Storage），換成 15 分鐘的簽名網址。
  return ok(await storage.resolve(rows.map((s) => ({ ...s, total_amount: num(s.total_amount), transfer_proof: s.transfer_proof || null })), 'transfer_proof'));
});

/**
 * 結算：把「已報價以上、尚未入帳、還沒付清」的訂單，依客人歸成一張對帳單。
 *
 * 重跑是安全的 —— 已經歸進對帳單的訂單不會再被挑出來。兩個人同時按（或排程
 * 剛好撞上店主手動按）也不會重複開單：交易一開始先拿同一把 advisory lock，
 * 第二個人會等第一個做完，再看到的就是已經結算過的訂單。
 */
/**
 * 結算：把還沒進對帳單、已報價以上的訂單，依客人各開一張對帳單，並排 LINE 通知。
 * 店主手動按「結算」和每月自動結算（/cron/statements）共用這一段。
 * 整段一筆交易＋advisory lock：手動和排程同時跑也不會把同一張訂單結兩次。
 */
async function generateStatements(by, lineUserId = null) {
  const deadlineDays = parseInt(await db.setting('payment_deadline_days', '2'), 10) || 2;
  const created = await db.tx(async () => {
    await db.one("SELECT pg_advisory_xact_lock(hashtext('statements.generate')) AS locked");
    const orders = await db.all(
      `SELECT order_id, line_user_id, total_twd FROM orders
        WHERE statement_id IS NULL AND payment_status <> '已核對'
          AND status IN ('已報價','已購買','已到貨','已出貨','已送達')
          AND (?::text IS NULL OR line_user_id = ?)
        ORDER BY line_user_id, order_id FOR UPDATE`,
      lineUserId, lineUserId);
    const byUser = new Map();
    for (const o of orders) {
      if (!byUser.has(o.line_user_id)) byUser.set(o.line_user_id, []);
      byUser.get(o.line_user_id).push(o);
    }
    const { ymd } = twDate();
    const last = await db.one(
      'SELECT statement_id FROM statements WHERE statement_id LIKE ? ORDER BY statement_id DESC LIMIT 1', `STMT-${ymd}-%`);
    let seq = last ? parseInt(last.statement_id.split('-')[2], 10) || 0 : 0;

    const out = [];
    for (const [user, list] of byUser) {
      const statementId = `STMT-${ymd}-${String(++seq).padStart(4, '0')}`;
      const total = round(list.reduce((a, o) => a + Number(o.total_twd), 0));
      await db.run(
        "INSERT INTO statements (statement_id, line_user_id, total_amount, payment_status, created_at) VALUES (?,?,?,'待付款',?)",
        statementId, user, total, now());
      await db.run('UPDATE orders SET statement_id = ? WHERE order_id = ANY(?::text[])',
        statementId, list.map((o) => o.order_id));
      const deadline = new Date(Date.now() + deadlineDays * 86400_000).toISOString();
      const sp = { statement_id: statementId, total_amount: total, order_ids: list.map((o) => o.order_id), pay_by: deadline, path: 'stmt' };
      await notify.queue({ kind: 'statement', lineUserId: user, statementId,
        payload: { ...sp, text: customerNotify.statementText(sp) } });
      out.push({ statement_id: statementId, line_user_id: user, total_amount: total, order_count: list.length });
    }
    return out;
  });
  if (created.length) notify.poke();
  return created;
}

post('/api/v1/statements/generate', async ({ actor, body, req }) => {
  const by = requireBilling(actor, req);
  const created = await generateStatements(by, body.line_user_id || null);
  await audit.record({ actor: by, action: 'statements.generate', detail: { created: created.length }, result: 'ok' });
  return ok({ created });
}, { idempotent: false });

/**
 * 每月自動結算（2026-11-25）。Vercel Cron 每天台灣時間 23 點多打一次（vercel.json），
 * 這裡判斷今天是不是結算日（店家設定「對帳單結算日」，預設 15,月底），是才結算。
 *   - 同一天只結算一次（settings.statements_auto_last 記住日期），重送不會重複開單。
 *   - 店主可以在「店家與收款設定」把「自動結算」關掉（留一手：最後決定權在店主）。
 *   - 身分：Vercel Cron 帶 Authorization: Bearer <CRON_SECRET>；n8n 或手動補跑可以帶 X-Notify-Token。
 */
function requireCron(req) {
  const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const secret = config.cronSecret;
  if (secret && given) {
    const a = Buffer.from(secret); const b = Buffer.from(given);
    if (a.length === b.length && require('node:crypto').timingSafeEqual(a, b)) return 'cron';
  }
  notify.requireMachine(req);
  return 'n8n';
}

async function runAutoStatements(req) {
  const by = requireCron(req);
  const today = statementDays.taipeiToday();
  const [days, autoMode, last] = await Promise.all([
    db.setting('statement_days', ''), db.setting('statement_auto', ''), db.setting('statements_auto_last', '')]);
  // 逾期提醒每天都跑（跟今天是不是結算日無關）；提醒失敗不擋結算。
  let reminded = 0;
  try { reminded = await remindOverdue(); } catch (e) { console.error('[cron] 逾期提醒失敗：', e.message); }
  // 2026-12-21（第 3 輪 B）：已出貨滿 N 天自動變已送達。每天都跑；失敗不擋結算。
  let autoDelivered = null;
  try { autoDelivered = await require('../lib/deliver').autoDeliver(); } catch (e) { console.error('[cron] 自動結案失敗：', e.message); }
  // 2026-12-21（第 4 輪）：綠界物流補查（以防狀態回傳漏掉）。每天都跑；失敗不擋結算。
  let logisticsSync = null;
  try { logisticsSync = await require('./logistics').syncShipments(); } catch (e) { console.error('[cron] 物流補查失敗：', e.message); }
  const base = { date: today.ymd, statement_days: days || statementDays.DEFAULT, reminded,
    auto_delivered: autoDelivered ? autoDelivered.count : null,
    logistics_synced: logisticsSync ? logisticsSync.checked : null };
  if (autoMode === 'off') return { ...base, ran: false, reason: '店主關掉了自動結算' };
  if (!statementDays.isDue(days)) return { ...base, ran: false, reason: '今天不是結算日', next: statementDays.nextDue(days) };
  if (last === today.ymd) return { ...base, ran: false, reason: '今天已經結算過了' };
  const created = await generateStatements(by);
  await db.putSetting('statements_auto_last', today.ymd);
  await audit.record({ actor: 'cron', action: 'statements.generate',
    detail: { created: created.length, auto: true, date: today.ymd }, result: 'ok' });
  return { ...base, ran: true, created: created.length };
}

/**
 * 結算紀錄：每次鬧鐘來敲門都記一筆「上次檢查」，後台首頁和對帳單頁看得到。
 * 沒有這個的話，自動結算成功或被擋下來都不留痕跡 —— 要等客人問「怎麼沒收到對帳單」才會發現。
 *
 * 被擋下來（鑰匙不對）也要記，但只記 Vercel 排程自己的請求（User-Agent 是 vercel-cron）：
 * 這支網址是公開的，路人亂打不該把後台的燈弄成紅的。
 */
const AUTO_CHECK_KEY = 'statements_auto_check';

async function recordAutoCheck(entry) {
  const line = { at: new Date().toISOString(), ...entry };
  console.log('[cron] 自動結算檢查：', JSON.stringify(line));
  try { await db.putSetting(AUTO_CHECK_KEY, JSON.stringify(line)); } catch (e) { console.error('[cron] 結算紀錄寫不進去：', e.message); }
}

raw('GET', '/api/v1/cron/statements', async ({ req, res }) => {
  const fromVercel = /vercel-cron/i.test(String(req.headers['user-agent'] || ''));
  try {
    const out = await runAutoStatements(req);
    await recordAutoCheck({ result: out.ran ? 'ran' : 'skipped', reason: out.reason || null, created: out.created ?? null,
      date: out.date, next: out.next || null, via: fromVercel ? 'vercel' : 'other' });
    send(res, 200, ok(out));
  } catch (e) {
    if (!e.status) console.error('[cron] 自動結算失敗：', e.message);
    if (e.status === 401 || e.status === 503) {
      // 2026-12-21（QA Y3）：User-Agent 誰都能假裝，不能拿來決定要不要把燈弄紅。沒鑰匙的請求一律只記 log；
      // 真的是 Vercel 排程的鑰匙壞掉，36 小時沒有成功的檢查，燈號也會自己變紅（autoStatementStatus 的 stale）。
      console.warn(`[cron] 擋下一個鑰匙不對的請求（${fromVercel ? 'UA 是 vercel-cron' : '不是 Vercel 排程'}），不記結算紀錄`);
    } else {
      await recordAutoCheck({ result: 'error', reason: e.status ? e.message : '自動結算失敗，明天會再試', via: fromVercel ? 'vercel' : 'other' });
    }
    send(res, e.status || 500, fail(e.code || 'INTERNAL', e.status ? e.message : '自動結算失敗，稍後會再試'));
  }
});

/**
 * 自動結算的燈號：開著沒、上次檢查的結果、下一個結算日。
 *   green  上次檢查正常（結算了，或今天不是結算日）
 *   red    上次被擋下來或出錯，或開著自動結算卻超過 36 小時沒有檢查（鬧鐘每天一次）
 *   grey   還沒檢查過 / 自動結算關掉了
 */
async function autoStatementStatus() {
  const [raw_, autoMode, days, last] = await Promise.all([
    db.setting(AUTO_CHECK_KEY, ''), db.setting('statement_auto', ''), db.setting('statement_days', ''), db.setting('statements_auto_last', '')]);
  let check = null;
  try { check = raw_ ? JSON.parse(raw_) : null; } catch { check = null; }
  const on = autoMode !== 'off';
  const stale = !!check && Date.now() - new Date(check.at).getTime() > 36 * 3600e3;
  let light = 'grey';
  let say = on ? '還沒有收到排程的檢查。到 Vercel → Settings → Cron Jobs 按 Run 試一次。' : '自動結算已關掉，要到「對帳單」手動按「立即結算」。';
  if (on && check) {
    if (check.result === 'blocked' || check.result === 'error') { light = 'red'; say = check.reason; }
    else if (stale) { light = 'red'; say = '超過一天半沒有收到排程的檢查，請到 Vercel 看 Cron Jobs 是不是還開著。'; }
    else { light = 'green'; say = check.result === 'ran' ? `自動結算了 ${check.created} 張對帳單` : (check.reason || '正常'); }
  }
  return {
    on, light, say, last_check: check, last_ran_date: last || null,
    next_date: on ? statementDays.nextDue(days) : null, statement_days: days || statementDays.DEFAULT,
  };
}

get('/api/v1/statements/auto-status', async ({ actor }) => {
  auth.requireCap(actor, 'payment.reconcile');
  return ok(await autoStatementStatus());
});

/**
 * 核帳：確認對帳單的錢真的進來了。對帳單與底下每一張訂單一起標成已核對。
 * 金額對不上時不自動認列（F-06 例外），要店主明確確認差額。
 */
post('/api/v1/statements/reconcile', async ({ actor, body }) => {
  auth.requireCap(actor, 'payment.reconcile');
  const s = await db.one('SELECT * FROM statements WHERE statement_id = ?', String(body.statement_id ?? ''));
  if (!s) throw err('STATEMENT_NOT_FOUND', '找不到這張對帳單', 404);
  return ok(await reconcileStatement(s, { amount: body.amount_twd, by: actor.line_user_id, method: body.method,
    last5: body.last5, acceptDifference: !!body.accept_difference }));
});

/**
 * 核帳本體：手動核帳（/statements/reconcile）和銀行入帳配對（/bank-credits，v1.8）共用。
 * 對帳單與底下每張訂單一起標成已核對、記一筆 payments、恢復喊單資格、發「收到款項」通知。
 * extra() 會在同一筆交易裡執行（銀行入帳要把入帳紀錄一起標成已配對，兩件事不能只成功一半）。
 */
async function reconcileStatement(s, { amount, by, method = 'transfer', last5 = null, acceptDifference = false, auditExtra = {}, extra = null }) {
  if (s.payment_status === '已核對') throw err('ALREADY_PAID', '這張對帳單已經核對過了', 409);
  amount = Number(amount);
  if (!(amount > 0)) throw err('BAD_AMOUNT', '金額必須大於 0');
  const diff = round(amount - Number(s.total_amount));
  if (Math.abs(diff) > 0.01 && !acceptDifference) {
    throw err('AMOUNT_MISMATCH', `金額與對帳單相差 NT$${diff}，請確認後再認列`, 409);
  }
  await db.tx(async () => {
    const res = await db.run("UPDATE statements SET payment_status = '已核對', paid_at = ? WHERE statement_id = ? AND payment_status <> '已核對'", now(), s.statement_id);
    if (!res.changes) throw err('ALREADY_PAID', '這張對帳單剛剛已經核對過了', 409);
    await db.run(
      `INSERT INTO payments (payment_id, statement_id, amount_twd, method, last5, received_at, reconciled_by)
       VALUES (?,?,?,?,?,?,?)`,
      uid('pay'), s.statement_id, amount, method || 'transfer',
      last5 || s.last_five_matched || null, now(), by);
    // orders.paid 是生成欄位，寫 payment_status 就好。
    await db.run("UPDATE orders SET payment_status = '已核對', paid_at = ? WHERE statement_id = ? AND status NOT IN ('已取消','缺貨')", now(), s.statement_id);
    if (extra) await extra();
  });
  await audit.record({ actor: by, action: 'statement.reconcile', target: s.statement_id,
    detail: { amount, diff, ...auditExtra }, result: diff ? 'warn' : 'ok' });
  // 業主確認單：對帳單付款完成就恢復喊單資格（還有別張沒付清的不算）。
  const shoutRestored = await drops.restoreIfPaidUp(s.line_user_id, by);
  await customerNotify.transferVerified({ lineUserId: s.line_user_id, statementId: s.statement_id, amount });
  return { statement_id: s.statement_id, payment_status: '已核對', difference_twd: diff, shout_restored: shoutRestored };
}

/**
 * 逾期提醒（v1.8）：對帳單開出超過付款期限天數（settings.payment_deadline_days，預設 2）還是「待付款」，
 * 發一次 LINE 提醒（payment_reminder）。每張帳單只發一次（022 的唯一索引）。
 * 客人已經回報匯款（待官方確認）的不提醒 —— 他付了，只是店家還沒核。
 * 每天的自動結算排程會順便跑；店主也可以在後台按。
 */
async function remindOverdue() {
  const days = parseInt(await db.setting('payment_deadline_days', '2'), 10) || 2;
  const rows = await db.all(
    `SELECT s.* FROM statements s
      WHERE s.payment_status = '待付款' AND s.created_at < now() - (? || ' days')::interval
        AND NOT EXISTS (SELECT 1 FROM notification_outbox n WHERE n.kind = 'payment_reminder' AND n.statement_id = s.statement_id)
      ORDER BY s.created_at LIMIT 200`, String(days));
  let reminded = 0;
  for (const s of rows) {
    const due = new Date(new Date(s.created_at).getTime() + days * 86400e3);
    const text = `⏰ 付款提醒\n\n對帳單 ${s.statement_id} 合計 NT$${Math.round(Number(s.total_amount)).toLocaleString('en-US')}，`
      + `付款期限 ${customerNotify.mdOf(due.toISOString())} 已經過了。\n已經付了的話可以忽略這則，或到對帳單回報匯款末五碼 🙏\n\n`
      + `查看對帳單 👉\n${customerNotify.link('stmt')}`;
    try {
      if (await notify.queue({ kind: 'payment_reminder', lineUserId: s.line_user_id, statementId: s.statement_id,
        payload: { statement_id: s.statement_id, total_amount: num(s.total_amount), path: 'stmt', text } })) reminded++;
    } catch (e) { console.warn('[remind] 提醒沒排進佇列：', s.statement_id, e.code || '', e.message); }
  }
  if (reminded) notify.poke();
  return reminded;
}

post('/api/v1/statements/remind-overdue', async ({ actor }) => {
  auth.requireCap(actor, 'payment.reconcile');
  const reminded = await remindOverdue();
  await audit.record({ actor: actor.line_user_id, action: 'statements.remind', detail: { reminded }, result: 'ok' });
  return ok({ reminded });
});
// ---- 代客下單 ---------------------------------------------------------------
//
// 客人在 LINE 私訊或電話裡說要買什麼，店家直接在後台替他建單。同類的代購／團購
// 系統幾乎都有這個入口（「代客下單」「批次建單」）：不是每位客人都會自己開前台。
//
// 跟客人自己結帳走同一條路：訂單一律從「待確認」開始、品項從「待採買」開始、
// 台幣售價照價目表換算；店家已經談好價錢的品項才直接填台幣。沒有價錢的品項
// 以 0 元先記著，之後在「訂單報價」補上 —— 狀態機會擋住「還有 0 元品項就報價」。

const MEMBER_NO = /^HB-\d{5,}$/;

/** 用會員編號、稱呼或 LINE 名稱找客人。只回畫面需要的欄位，不回 LINE userId。 */
get('/api/v1/members/lookup', async ({ actor, query }) => {
  auth.requireCap(actor, 'order.write');
  const q = String(query.q || '').trim().slice(0, 40);
  if (!q) return ok([]);
  const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  const rows = await db.all(
    `SELECT member_no, nickname, display_name, role, cvs_brand, cvs_store_name, cvs_addr, home_addr
       FROM members
      WHERE status <> '停用' AND (member_no ILIKE ? OR nickname ILIKE ? OR display_name ILIKE ?)
      ORDER BY created_at DESC LIMIT 10`, like, like, like);
  return ok(rows.map((m) => ({
    member_no: m.member_no, nickname: m.nickname, display_name: m.display_name, role: m.role,
    cvs: [m.cvs_brand, m.cvs_store_name].filter(Boolean).join(' ') || null,
    home_addr: m.home_addr || null,
  })));
});

post('/api/v1/orders/create', async ({ actor, body }) => {
  auth.requireCap(actor, 'order.write');
  const memberNo = String(body.member_no || '').trim().toUpperCase();
  if (!MEMBER_NO.test(memberNo)) throw err('BAD_MEMBER_NO', '請先選擇客人（會員編號）');
  const member = await db.one('SELECT * FROM members WHERE member_no = ?', memberNo);
  if (!member) throw err('MEMBER_NOT_FOUND', `找不到會員編號 ${memberNo}`, 404);
  if (member.status === '停用') throw err('MEMBER_DISABLED', '這位會員已停用', 409);

  const raw = Array.isArray(body.items) ? body.items : [];
  if (!raw.length) throw err('NO_ITEMS', '至少要有一個品項');
  if (raw.length > 50) throw err('TOO_MANY_ITEMS', '一張訂單最多 50 個品項');
  const items = [];
  for (const [i, it] of raw.entries()) {
    const n = i + 1;
    const name = String((it && it.name) || '').trim();
    if (!name || name.length > 80) throw err('BAD_ITEM', `第 ${n} 項：請填品名（80 字以內）`);
    const qty = Number(it.qty ?? 1);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw err('BAD_QTY', `第 ${n} 項：數量要是 1–99 的整數`);
    const jpy = num(it.jpy_taxed);
    if (jpy !== null && (!Number.isInteger(jpy) || jpy < 1 || jpy > 10_000_000)) {
      throw err('BAD_JPY', `第 ${n} 項：日幣含稅價要是正整數`);
    }
    const manual = num(it.price_twd);
    if (manual !== null && (!Number.isInteger(manual) || manual < 0 || manual > 1_000_000)) {
      throw err('BAD_PRICE', `第 ${n} 項：台幣售價要是 0 以上的整數`);
    }
    // 台幣售價：店家直接填的優先（已經跟客人談好的價錢），否則照價目表換算。
    const twd = manual !== null ? manual : (jpy !== null ? await price.twdOf(jpy) : null);
    items.push({ name, qty, jpy, twd, note: String(it.note || '').trim().slice(0, 200) || null });
  }

  const pickupType = String(body.pickup_type || 'cvs');
  if (!['cvs', 'home'].includes(pickupType)) throw err('BAD_PICKUP', '取貨方式只能是超商或宅配');
  // 2026-12-21（QA A14）：跟客人結帳同一套檢查 —— 超商要有門市、宅配要有手機和地址（收件人沒填用 LINE 名稱）。
  // 不齊回 PICKUP_INCOMPLETE（details.missing），請客人先在前台「收件資料」填好，或請店主到成員頁補。
  require('../lib/pickup').resolve(member, { type: pickupType });
  const pickup = pickupType === 'cvs'
    ? [member.cvs_brand, member.cvs_store_name].filter(Boolean).join(' ') || '超商取貨'
    : shipfee.HOME_PICKUP;
  const pickupAddr = pickupType === 'cvs' ? (member.cvs_addr || '') : (member.home_addr || '');
  const subtotal = items.reduce((a, i) => a + (i.twd || 0) * i.qty, 0);
  const fee = await shipfee.feeFor(pickupType, subtotal);
  const note = ['代客下單', String(body.note || '').trim().slice(0, 300)].filter(Boolean).join('：');

  const orderId = await db.tx(async () => {
    await db.setLocal('app.actor', actor.line_user_id);
    const id = await nextOrderId(db);
    await db.run(
      `INSERT INTO orders (order_id, line_user_id, batch, status, payment_status, total_twd,
                           ship_fee_twd, pickup, pickup_addr, note, created_at)
       VALUES (?,?,?,'待確認','待付款',?,?,?,?,?,?)`,
      id, member.line_user_id, await currentBatch(), subtotal + fee, fee, pickup, pickupAddr, note, now());
    for (const i of items) {
      await db.run(
        `INSERT INTO order_items (item_id, order_id, name, qty, jpy_taxed, unit_price_twd, item_status, source)
         VALUES (?,?,?,?,?,?,'待採買','text')`,
        uid('IT'), id, i.note ? `${i.name}（${i.note}）` : i.name, i.qty, i.jpy, i.twd || 0);
    }
    return id;
  });

  const unpriced = items.filter((i) => i.twd === null).length;
  await audit.record({ actor: actor.line_user_id, action: 'order.create', target: orderId,
    detail: { line_user_id: member.line_user_id, items: items.length, total_twd: subtotal + fee, unpriced }, result: 'ok' });
  return ok({
    order_id: orderId, member_no: member.member_no, nickname: member.nickname,
    total_twd: subtotal + fee, ship_fee_twd: fee, items: items.length, unpriced,
    next: unpriced ? `還有 ${unpriced} 個品項沒有價錢，請到訂單報價補上` : '訂單已成立，確認後即可報價',
  });
});


module.exports = { autoStatementStatus, createBroadcast, signedShape, generateStatements, reconcileStatement, remindOverdue };

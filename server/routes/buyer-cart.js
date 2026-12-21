'use strict';
/**
 * 買家 API —— 購物車、喊單、許願（合約端點 4～17）。
 *
 * 喊單是這裡唯一真正困難的部分：同一件限量商品，二十個人在同一秒按下去，
 * 不能賣掉二十一個。所以扣量完全交給資料庫的 shout()（列鎖＋原子扣量），
 * 程式端只負責把結果包成合約的形狀。任何「先讀 remaining 再減」的寫法都是錯的。
 */
const db = require('../lib/db');
const price = require('../lib/price');
const storage = require('../lib/storage');
const { ok, post } = require('../lib/http');
const notify = require('../lib/notify');
const drops = require('../lib/drops');
const { now, uid } = require('../lib/ids');
const { READABLE_SQL, PHOTO_PLACEHOLDER } = require('../lib/wish');
const audit = require('../lib/audit');
const ownerNotify = require('../lib/owner-notify');
const { OCR_MAX_ATTEMPTS, PHOTO_ORDER_NAME, ocrState, looksLikeFile, cartShape, bget, bpost, err, num } = require('./buyer');
const budget = require('../lib/wish-budget');
const ocrHealth = require('../lib/ocr-health');
const schema = require('../lib/schema');
const customerNotify = require('../lib/customer-notify');

/**
 * 2026-12-20（027）：確認過的品項已經送到小幫手的採買清單 → 客人不能自己移除或修改，要「申請取消」。
 * 027 還沒跑（沒有 cancel_status 欄）就不鎖，照舊。
 */
const CART_LOCKED_MSG = '已送給小幫手採買，要取消請按「申請取消」';
async function assertUnlocked(row) {
  if (row.status === 'confirmed' && (await schema.hasColumn('cart_items', 'cancel_status'))) {
    throw err('CART_LOCKED', CART_LOCKED_MSG, 409);
  }
}

// 合約 v1.2 #4：末八碼放寬為 [0-9a-z]，原本只收十六進位會把示範帳號擋掉。
const IMAGE_NAME = /^ocr_temp_[0-9a-z]{8}_\d{15}\.(jpg|png|webp|heic)$/i;
const DATA_URL = /^data:(image\/[a-z+]+);base64,(.+)$/i;
// Vercel 單一請求本體上限 4.5 MB，base64 又會膨脹約 1.33 倍。
// 超過這個大小的圖在到達這裡之前就會被 Vercel 擋掉 —— 前台要先壓縮再傳。
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;

/** 把一批購物車品項的圖片參照換成可顯示的短效網址。 */
const shapeAll = async (rows) => storage.resolve(rows.map(cartShape), 'image_url');
const shapeOne = async (row) => (await shapeAll([row]))[0];

// 2026-12-21（QA O11／Y5）：金額要是正整數、有上限；文字欄位有長度上限（以前小數、1e300、200KB 品名會 500 或拖垮資料庫）。
const MONEY_MAX = 1000000;
const NAME_MAX = 120;
const NOTE_MAX = 300;
function money(v, label) {
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > MONEY_MAX) throw err('BAD_PRICE', `${label}要是 1～${MONEY_MAX.toLocaleString('en-US')} 的整數`);
  return n;
}
const clipText = (v, max) => String(v ?? '').trim().slice(0, max);

const qtyOf = (v, fallback = 1) => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0 || n > 999) throw err('BAD_QTY', '數量請填 1–999 的整數');
  return n;
};

/** 只回這位客人自己的購物車列，查不到一律 404，不透露是否存在於別人名下。 */
async function mine(cartId, user) {
  const row = await db.one(
    "SELECT * FROM cart_items WHERE cart_id = ? AND line_user_id = ? AND status IN ('pending','confirmed')",
    cartId, user);
  if (!row) throw err('CART_NOT_FOUND', '找不到這個品項', 404);
  return row;
}

// ---- 4 購物車列表 ----------------------------------------------------------

bget('/api/v1/cart/list', async ({ me }) => ok(await shapeAll(
  await db.all(
    `SELECT * FROM cart_items WHERE line_user_id = ? AND status IN ('pending','confirmed')
      ORDER BY created_at, cart_id`, me.line_user_id))));

// ---- 5 文字下單 ------------------------------------------------------------

bpost('/api/v1/cart/add-text', async ({ me, body }) => {
  const name = clipText(body.name, NAME_MAX);
  if (!name) throw err('BAD_NAME', '品名不能空白');
  const qty = qtyOf(body.qty);
  const jpy = body.jpy_taxed === undefined || body.jpy_taxed === null || body.jpy_taxed === ''
    ? null : money(body.jpy_taxed, '日幣金額');
  const source = body.source === 'reorder' ? 'reorder' : 'text';
  const cartId = uid('C');
  await db.run(
    `INSERT INTO cart_items (cart_id, line_user_id, source, name, jpy_taxed, price_twd, qty,
                             ai_confidence, status, note, created_at)
     VALUES (?,?,?,?,?,?,?,'high','pending',?,?)`,
    cartId, me.line_user_id, source, name, jpy, await price.twdOf(jpy), qty,
    clipText(body.note, NOTE_MAX) || null, now());
  return ok(await shapeOne(await db.one('SELECT * FROM cart_items WHERE cart_id = ?', cartId)));
});

// ---- 6 拍照下單 ------------------------------------------------------------

/**
 * 只負責把圖收下來、先回一筆「待辨識」的品項。辨識由 n8n 做，完成後回寫。
 * 先回是刻意的：辨識要好幾秒，而 Vercel 單次請求上限 15 秒，客人也不該對著
 * 轉圈等。前台輪詢 /cart/list，price_twd 有值就代表報好價了。
 */
bpost('/api/v1/cart/add-image', async ({ me, body }) => {
  const fileName = String(body.file_name ?? '');
  if (!IMAGE_NAME.test(fileName)) {
    throw err('BAD_FILE_NAME', '圖片檔名不符規則，請從 LINE 內重新拍照上傳');
  }
  const m = DATA_URL.exec(String(body.data ?? ''));
  let imageUrl = null;
  if (m) {
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > MAX_IMAGE_BYTES) throw err('BAD_IMAGE', '圖片太大，請重新拍一張');
    try {
      // 依客人分資料夾。檔名已通過上面的白名單比對，不含路徑分隔字元。
      imageUrl = await storage.put(`cart/${me.line_user_id}/${fileName}`, buf, m[1]);
    } catch (e) {
      // 圖存不下來就不建品項 —— 沒有圖的拍照品項永遠辨識不了，只會卡在「辨識中」。
      // 回 5xx 讓前台自動重試；重試帶同一把 Idempotency-Key，不會多出一筆。
      console.error('[buyer] 圖片上傳失敗：', e.message);
      throw Object.assign(new Error('照片上傳失敗，請再試一次'), { code: 'UPLOAD_FAILED', status: 503 });
    }
  }
  const cartId = uid('C');
  await db.run(
    `INSERT INTO cart_items (cart_id, line_user_id, source, ref, name, jpy_taxed, price_twd, qty,
                             ai_confidence, status, file_name, image_url, note, created_at)
     VALUES (?,?,'image',?,?,NULL,NULL,?,'low','pending',?,?,?,?)`,
    // 品名先寫「拍照下單」：前台以前帶的 orig_name 是相機檔名（IMG_6740.jpeg），給客人和店家看都沒意義（11/26 前端回報）。
    cartId, me.line_user_id, fileName, PHOTO_ORDER_NAME,
    qtyOf(body.qty), fileName, imageUrl, 'AI 辨識中，完成後自動更新', now());
  return ok(await shapeOne(await db.one('SELECT * FROM cart_items WHERE cart_id = ?', cartId)));
});

// ---- 7 確認品項 ------------------------------------------------------------

bpost('/api/v1/cart/confirm', async ({ me, body }) => {
  const ids = Array.isArray(body.cart_ids) ? body.cart_ids.map(String) : [];
  if (!ids.length) return ok({ confirmed: [], skipped: [] });
  // 2026-12-21（正式環境實測）：拍照下單 AI 還在辨識（還沒有品名、價錢）就按確認 →
  // 品項鎖住、AI 再也不處理，客人一直看到「辨識中」。辨識中的先不給確認：
  //   只確認這一件 → 409 OCR_PENDING；一次確認好幾件 → 這幾件跳過，其他照常，回應帶 skipped。
  // 辨識失敗（試滿 5 次或逾時）的照舊可以確認，變成「待現場報價」，由店家報價。
  const rows = await db.all(
    `SELECT * FROM cart_items WHERE line_user_id = ? AND status = 'pending' AND cart_id = ANY(?::text[])`, me.line_user_id, ids);
  const reading = rows.filter((r) => ocrState(r) === 'pending');
  if (reading.length && ids.length === 1) {
    throw err('OCR_PENDING', 'AI 還在辨識這張照片，好了再確認', 409);
  }
  const skip = new Set(reading.map((r) => r.cart_id));
  const go = rows.filter((r) => !skip.has(r.cart_id)).map((r) => r.cart_id);
  const res = go.length ? await db.run(
    `UPDATE cart_items SET status = 'confirmed'
      WHERE line_user_id = ? AND status = 'pending' AND cart_id = ANY(?::text[])
      RETURNING cart_id`, me.line_user_id, go) : { rows: [] };
  return ok({
    confirmed: res.rows.map((r) => r.cart_id),
    skipped: reading.map((r) => ({ cart_id: r.cart_id, code: 'OCR_PENDING', reason: 'AI 還在辨識這張照片，好了再確認' })),
  });
});

// ---- 8 修改品項 ------------------------------------------------------------

bpost('/api/v1/cart/update', async ({ me, body }) => {
  const row = await mine(String(body.cart_id ?? ''), me.line_user_id);
  if (row.source === 'broadcast') {
    throw err('NOT_EDITABLE', '喊單品項不能修改內容，如不需要請直接移除', 409);
  }
  await assertUnlocked(row);
  const name = body.name !== undefined ? clipText(body.name, NAME_MAX) : row.name;
  if (!name) throw err('BAD_NAME', '品名不能空白');
  const qty = body.qty !== undefined ? qtyOf(body.qty) : row.qty;
  const note = body.note !== undefined ? (clipText(body.note, NOTE_MAX) || null) : row.note;
  // 2026-12-21（QA A3／前台 #33）：價格只在客人真的改價時才動。
  //   帶 jpy_taxed → 照價目表重算台幣；帶 price_twd（台幣）→ 直接用、日幣清空；兩個都沒帶 → 價格維持原樣
  //   （以前沒帶 jpy 也會用空的 jpy 重算，AI 讀到台幣價的照片品項，客人一改數量就變 NT$0）。
  let jpy = num(row.jpy_taxed);
  let twd = num(row.price_twd);
  let priceEdited = false;
  if (body.price_twd !== undefined && body.price_twd !== null && body.price_twd !== '') {
    twd = money(body.price_twd, '台幣售價');
    jpy = null;
    priceEdited = true;
  } else if (body.jpy_taxed !== undefined) {
    jpy = body.jpy_taxed === null || body.jpy_taxed === '' ? null : money(body.jpy_taxed, '日幣金額');
    twd = await price.twdOf(jpy);
    priceEdited = true;
  }
  // 2026-12-21（QA Y6）：AI 還在辨識的照片，只改數量／備註不算「客人確認了內容」—— 不提高信心、不自動確認，
  // 讓 AI 繼續把品名和價格填進來（確認一樣走 /cart/confirm，辨識中會擋）。客人自己填了價格就算確認。
  const ocrPending = row.source === 'image' && ocrState(row) === 'pending';
  const confirmNow = !ocrPending || priceEdited;
  // 2026-12-21（第 3 輪 C，028）：客人改了價格 → 記 price_edited_by_buyer，AI 的信心度保留原樣（後台抽查看得到）。
  // 028 還沒跑：照舊把信心提到 high（AI 不會再覆蓋、自動報價也當可信）。
  const has028 = await schema.hasColumn('cart_items', 'price_edited_by_buyer');
  await db.run(
    `UPDATE cart_items SET name = ?, jpy_taxed = ?, price_twd = ?, qty = ?, note = ?
            ${confirmNow ? (has028 ? ", status = 'confirmed'" : ", ai_confidence = 'high', status = 'confirmed'") : ''}
            ${has028 && priceEdited ? ', price_edited_by_buyer = true' : ''}
      WHERE cart_id = ?`,
    name, jpy, twd, qty, note, row.cart_id);
  return ok(await shapeOne(await db.one('SELECT * FROM cart_items WHERE cart_id = ?', row.cart_id)));
});

// ---- 9 改數量 --------------------------------------------------------------

bpost('/api/v1/cart/set-qty', async ({ me, body }) => {
  const row = await mine(String(body.cart_id ?? ''), me.line_user_id);
  await assertUnlocked(row);
  const qty = qtyOf(body.qty);
  const delta = qty - row.qty;
  if (delta === 0) return ok(await shapeOne(row));

  await db.tx(async () => {
    if (row.source === 'broadcast' && row.ref) {
      // 條件式 UPDATE 就是鎖：餘量不夠時這句改不到任何列，不會有讀寫之間的空窗。
      const sql = delta > 0
        ? 'UPDATE broadcast SET remaining = remaining - ? WHERE send_id = ? AND remaining >= ?'
        : 'UPDATE broadcast SET remaining = remaining + ? WHERE send_id = ?';
      const args = delta > 0 ? [delta, row.ref, delta] : [-delta, row.ref];
      const res = await db.run(sql, ...args);
      if (res.changes === 0) throw err('SOLD_OUT', '剩餘數量不足', 409);
    }
    await db.run('UPDATE cart_items SET qty = ? WHERE cart_id = ?', qty, row.cart_id);
  });
  return ok(await shapeOne(await db.one('SELECT * FROM cart_items WHERE cart_id = ?', row.cart_id)));
});

// ---- 10 移除品項 -----------------------------------------------------------

bpost('/api/v1/cart/remove', async ({ me, body }) => {
  const row = await mine(String(body.cart_id ?? ''), me.line_user_id);
  await assertUnlocked(row);
  let dropCount = me.shout_drops;
  await db.tx(async () => {
    if (row.source === 'broadcast' && row.ref) {
      // 餘量回補與棄單計數必須同一筆交易：只回補不計次，等於讓人無限佔位。
      await db.run('UPDATE broadcast SET remaining = remaining + ? WHERE send_id = ?', row.qty, row.ref);
      const r = await db.run(
        'UPDATE members SET shout_drops = shout_drops + 1 WHERE line_user_id = ? RETURNING shout_drops',
        me.line_user_id);
      dropCount = r.rows[0].shout_drops;
    }
    await db.run("UPDATE cart_items SET status = 'removed' WHERE cart_id = ?", row.cart_id);
  });
  const lim = await drops.limit();
  return ok({ cart_id: row.cart_id, shout_drops: dropCount, drops_limit: lim, shout_suspended: dropCount >= lim });
});

// ---- 10b 申請取消（2026-12-20，027）------------------------------------------
//
// 確認過的品項（已經送到小幫手的採買清單）不能自己移除：送一筆取消申請給店主，
// 店主同意才移除（/cart-cancels/decide，在 carts-admin.js）。
bpost('/api/v1/cart/cancel-request', async ({ me, body }) => {
  const row = await mine(String(body.cart_id ?? ''), me.line_user_id);
  if (!('cancel_status' in row)) {
    throw Object.assign(new Error('申請取消還沒開通（資料庫還沒更新），請直接聯絡店家'), { code: 'NOT_READY', status: 503 });
  }
  if (row.status !== 'confirmed') throw err('NOT_LOCKED', '這個品項還沒送出，可以直接移除', 409);
  if (row.cancel_status === 'requested') return ok(await shapeOne(row));   // 已經在等店主處理
  // liff#27：店主拒絕過就不能再申請（前台 rejected 狀態也不顯示申請鈕）
  if (row.cancel_status === 'rejected') throw err('CANCEL_REJECTED', '店家已決定不取消，有問題請私訊店家', 409);
  const reason = body.reason === undefined || body.reason === null ? null : String(body.reason).trim().slice(0, 200) || null;
  await db.run(
    `UPDATE cart_items SET cancel_status = 'requested', cancel_reason = ?, cancel_requested_at = now(),
            cancel_decided_at = NULL, cancel_decided_by = NULL, cancel_note = NULL
      WHERE cart_id = ?`, reason, row.cart_id);
  await audit.record({ actor: me.line_user_id, action: 'cart.cancel_request', target: row.cart_id,
    detail: { name: row.name, qty: row.qty, reason }, result: 'ok' });
  // 通知店主：後台站內通知＋LINE（每一位店主）
  const who = me.nickname || '客人';
  const title = `${who} 申請取消：${row.name} ×${row.qty}`;
  await db.run('INSERT INTO notifications (notif_id, audience, kind, title, body, target, created_at) VALUES (?,?,?,?,?,?,?)',
    uid('ntf'), 'owner', 'cart_cancel', title, reason ? `原因：${reason}` : null, row.cart_id, now());
  const text = `🙋 取消申請\n\n${who} 想取消「${row.name}」×${row.qty}\n${reason ? `原因：${reason}\n` : ''}`
    + '\n請到後台首頁「今天要處理」同意或拒絕。';
  for (const o of await db.all("SELECT line_user_id FROM members WHERE role = 'owner' AND status <> '停用'")) {
    await customerNotify.soft({ kind: 'cart_cancel', lineUserId: o.line_user_id,
      payload: { cart_id: row.cart_id, ref: `${row.cart_id}:req:${Date.now()}`, text } });
  }
  return ok(await shapeOne(await db.one('SELECT * FROM cart_items WHERE cart_id = ?', row.cart_id)));
});

// ---- 11 喊單 ---------------------------------------------------------------

/** shout() 內部用 raise exception 表達業務錯誤，這裡翻成合約的錯誤碼。 */
function mapShoutError(e, lim) {
  if (e && e.code === 'P0002') {
    return err('SUSPENDED', `棄單已達 ${lim} 次，暫停喊單資格；對帳單付清後會自動恢復`, 403);
  }
  if (e && e.code === 'P0001') {
    if (/NOT_FOUND/.test(e.message || '')) return err('NOT_FOUND', '找不到這個喊單', 404);
    if (/BAD_QTY/.test(e.message || '')) return err('BAD_QTY', '數量不正確');
  }
  return e;
}

/**
 * 同一會員對同一喊單只留一筆（合約 §11）。shout() 每次都插新列，所以扣完量
 * 之後在同一筆交易裡併起來。併的是這位客人自己的列，數量總帳仍然由資料庫掌握。
 */
async function mergeRows(user, sendId, size = null) {
  // 同一件、同一個尺寸才合成一筆；90 和 100 是兩筆。
  const rows = await db.all(
    `SELECT cart_id, qty FROM cart_items
      WHERE line_user_id = ? AND source = 'broadcast' AND ref = ? AND status IN ('pending','confirmed')
        ${size === null ? '' : 'AND size IS NOT DISTINCT FROM ?'}
      ORDER BY created_at, cart_id`, user, sendId, ...(size === null ? [] : [size]));
  if (rows.length <= 1) return rows[0] ? rows[0].cart_id : null;
  const total = rows.reduce((a, r) => a + r.qty, 0);
  await db.run('UPDATE cart_items SET qty = ? WHERE cart_id = ?', total, rows[0].cart_id);
  await db.run('DELETE FROM cart_items WHERE cart_id = ANY(?::text[])',
    rows.slice(1).map((r) => r.cart_id));
  return rows[0].cart_id;
}

bpost('/api/v1/broadcast/shout', async ({ me, body }) => {
  const sendId = String(body.send_id ?? '');
  const qty = qtyOf(body.qty);
  // v1.6 尺寸：這件有尺寸選項就一定要選，而且要是選項裡的；沒有選項就不收尺寸。
  const bc = await db.one('SELECT * FROM broadcast WHERE send_id = ?', sendId);
  const sizes = bc && Array.isArray(bc.sizes) && bc.sizes.length ? bc.sizes : null;
  let size = null;
  if (sizes) {
    size = String(body.size ?? '').trim();
    if (!size) throw err('SIZE_REQUIRED', `請選尺寸：${sizes.join('／')}`);
    if (!sizes.includes(size)) throw err('BAD_SIZE', `沒有這個尺寸，可以選：${sizes.join('／')}`);
  }
  let result, cartId;
  try {
    ({ result, cartId } = await db.tx(async () => {
      const r = await db.one('SELECT granted, remaining FROM shout(?,?,?)', sendId, me.line_user_id, qty);
      if (r.granted > 0 && size !== null) {
        // shout() 剛插入的那一筆：同一筆交易裡 now() 不變，所以 created_at = now() 就是它。
        await db.run(
          `UPDATE cart_items SET size = ?
            WHERE line_user_id = ? AND source = 'broadcast' AND ref = ? AND created_at = now()`,
          size, me.line_user_id, sendId);
      }
      const id = r.granted > 0 ? await mergeRows(me.line_user_id, sendId, size) : null;
      return { result: r, cartId: id };
    }));
  } catch (e) { throw mapShoutError(e, e && e.code === 'P0002' ? await drops.limit() : null); }

  if (result.granted === 0) {
    // shout() 對「過期」和「搶完」都回 granted=0。到這裡才分辨是哪一種 ——
    // 這一讀只用來挑錯誤訊息，不參與任何數量的帳。
    const b = await db.one('SELECT deadline_at, remaining FROM broadcast WHERE send_id = ?', sendId);
    if (b && b.deadline_at && new Date(b.deadline_at).getTime() <= Date.now()) {
      throw err('DEADLINE_PASSED', '這個喊單已經截止了', 409);
    }
    throw err('SOLD_OUT', '已經被搶完了', 409);
  }

  const cart = await db.one('SELECT * FROM cart_items WHERE cart_id = ?', cartId);
  const rank = await db.one(
    `SELECT count(DISTINCT line_user_id) AS n FROM cart_items
      WHERE source = 'broadcast' AND ref = ? AND status IN ('pending','confirmed','ordered')
        AND created_at <= ?`, sendId, cart.created_at);
  return ok({
    granted: result.granted, remaining: result.remaining, rank: Number(rank.n),   // 第幾位喊單（前台 #33）
    cart_item: await shapeOne(cart),
  });
});

// ---- 12 候補 ---------------------------------------------------------------

bpost('/api/v1/broadcast/waitlist', async ({ me, body }) => {
  const sendId = String(body.send_id ?? '');
  if (!sendId) throw err('BAD_SRC', '缺少喊單編號');
  if (body.on === false) {
    await db.run(
      "DELETE FROM restock_watch WHERE line_user_id = ? AND item_ref = ? AND kind = 'waitlist'",
      me.line_user_id, sendId);
    return ok({ send_id: sendId, waitlisted: false });
  }
  await db.run(
    `INSERT INTO restock_watch (line_user_id, item_ref, kind, created_at)
     VALUES (?,?,'waitlist',?) ON CONFLICT DO NOTHING`,
    me.line_user_id, sendId, now());
  return ok({ send_id: sendId, waitlisted: true });
});

// ---- 13–17 許願 ------------------------------------------------------------

const wishShape = (w) => ({
  wish_id: w.wish_id, item_name: w.item_name, item_name_ja: w.item_name_ja || null,
  brand: w.brand || null, ref_url: w.ref_url || null, quantity: w.quantity,
  note: w.note || '', wish_status: w.wish_status, quote_twd: num(w.quote_twd),
  picture: w.picture || null, file_name: w.file_name || null, wished_at: w.wished_at,
  // 許願牆（v1.5）：private／pending（等店家審核）／public／hidden（店家收下來了）
  wall_status: w.wall_status || 'private',
  votes: Number(w.votes || 0),
  broadcast_send_id: w.broadcast_send_id || null,
  // v1.6：店家寫的尋找進度（018），例如「大阪店問過了，下週補貨」；沒寫是 null
  progress_note: w.progress_note || null, progress_at: w.progress_at || null,
});
/** 照片是私有 bucket 的參照，回給畫面前換成 15 分鐘的簽名網址。
 *  user 有帶的話，每一則多 my_budget（我的預算，v1.8）和 my_decision（我最新一次的自動決定）。 */
const wishesOut = async (rows, user = null) => {
  const out = rows.map(wishShape);
  if (user) {
    const { budgets, decisions } = await budget.mineMany(out.map((w) => w.wish_id), user);
    for (const w of out) {
      w.my_budget = budget.shape(budgets.get(w.wish_id));
      w.my_decision = budget.decisionShape(decisions.get(w.wish_id));
    }
  }
  return storage.resolve(out, 'picture');
};

const WISH_COLS = `w.*, (SELECT count(*) FROM wish_votes v WHERE v.wish_id = w.wish_id) AS votes`;
const oneWish = async (wishId, user = null) =>
  (await wishesOut([await db.one(`SELECT ${WISH_COLS} FROM wishlist w WHERE w.wish_id = ?`, wishId)], user))[0];

async function myWish(wishId, user) {
  const w = await db.one('SELECT * FROM wishlist WHERE wish_id = ? AND line_user_id = ?', wishId, user);
  if (!w) throw err('NOT_FOUND', '找不到這個許願', 404);
  return w;
}

/**
 * 我的許願（2026-12-20 改版：三個分頁，分類由後端算好）。
 *   tab = 'opened'      已開團：已報價或已開喊單，可以下單
 *         'buying'      待採購：尋找中，或已經下單但還沒買到
 *         'unavailable' 暫時找不到：現場缺貨、保留下團
 * 已經下單而且買到了（或品項被移除）的不列。
 * 每一筆多 name、image_url、want_count（想要人數，含 +1）、price_twd（報價或喊單價，沒有就 null）、can_order。
 * ?q= 搜尋品名／日文名／品牌／備註；?sort=want（想要人數多的先）｜new（新的先，預設）。
 */
const WISH_TAB_ZH = { opened: '已開團', buying: '待採購', unavailable: '暫時找不到' };
// 已下單的許願：購物車還沒結帳，或結帳了但那張單的這一項還沒到貨 → 還算「待採購」
const WISH_ORDERED_OPEN_SQL = `EXISTS (
  SELECT 1 FROM cart_items c WHERE c.source = 'wish' AND c.ref = w.wish_id AND c.line_user_id = w.line_user_id
     AND (c.status IN ('pending','confirmed')
          OR (c.status = 'ordered' AND EXISTS (
                SELECT 1 FROM order_items oi JOIN orders o ON o.order_id = oi.order_id
                 WHERE o.line_user_id = w.line_user_id AND oi.source = 'wish' AND oi.name = c.name
                   AND oi.item_status <> '已到貨' AND o.status IN ('待確認','已報價')))))`;

function wishTab(w) {
  if (w.wish_status === '已下單') return 'buying';
  if (w.broadcast_send_id || w.wish_status === '已報價') return 'opened';
  if (w.wish_status === '現場缺貨' || w.wish_status === '保留下團') return 'unavailable';
  return 'buying';
}

bget('/api/v1/wishes/list', async ({ me, query }) => {
  const q = String(query.q || '').trim().slice(0, 40);
  const like = '%' + q.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
  const sort = query.sort === 'want' ? 'votes DESC, w.wished_at DESC' : 'w.wished_at DESC';
  const rows = await db.all(
    `SELECT ${WISH_COLS}, b.price_twd AS bc_price_twd, b.remaining AS bc_remaining, b.deadline_at AS bc_deadline_at
       FROM wishlist w LEFT JOIN broadcast b ON b.send_id = w.broadcast_send_id
      WHERE w.line_user_id = ? AND (w.wish_status <> '已下單' OR ${WISH_ORDERED_OPEN_SQL})
        ${q ? 'AND (w.item_name ILIKE ? OR w.item_name_ja ILIKE ? OR w.brand ILIKE ? OR w.note ILIKE ?)' : ''}
      ORDER BY ${sort}`, me.line_user_id, ...(q ? [like, like, like, like] : []));
  const out = await wishesOut(rows, me.line_user_id);
  return ok(out.map((x, i) => {
    const r = rows[i];
    const tab = wishTab(r);
    const bcOpen = !!r.broadcast_send_id && Number(r.bc_remaining) > 0 && (!r.bc_deadline_at || new Date(r.bc_deadline_at) > new Date());
    return {
      ...x, tab, tab_zh: WISH_TAB_ZH[tab], name: x.item_name, image_url: x.picture,
      want_count: x.votes + 1,
      price_twd: x.quote_twd ?? num(r.bc_price_twd),
      can_order: r.wish_status === '已報價' || (r.wish_status !== '已下單' && bcOpen),
    };
  }));
});

const WISH_IMAGE_EXT = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'image/heic': 'heic', 'image/heif': 'heif' };

bpost('/api/v1/wishes/create', async ({ me, body }) => {
  const src = String(body.src ?? '');
  if (!['photo', 'link', 'text'].includes(src)) throw err('BAD_SRC', '請選擇許願方式');
  let name = clipText(body.item_name, NAME_MAX);   // QA Y5：長度上限
  if (src === 'link') {
    if (!/^https?:\/\/.+/i.test(String(body.ref_url ?? '')) || String(body.ref_url).length > 1000) {
      throw err('BAD_URL', '請貼完整的商品連結（要有 https://）');
    }
    if (!name) name = String(body.ref_url).slice(0, NAME_MAX);
  } else if (src === 'text') {
    if (!name) throw err('BAD_NAME', '請描述你想要的商品');
  } else {
    if (!body.file_name || !body.data) throw err('BAD_IMAGE', '請附上商品照片');
    if (!name) name = '照片許願';
  }
  const myBudget = budget.parse(body);   // v1.8 選填：報價 ≤ auto_buy_max 自動買、> reject_above 自動不要
  const wishId = uid('W');
  // 照片許願的圖要存下來：店家報價要看，上了許願牆大家也要看。
  // 以前只存檔名、圖本身丟掉了（v1.5 修正）。
  let picture = null;
  const m = src === 'photo' ? DATA_URL.exec(String(body.data)) : null;
  if (m) {
    const ext = WISH_IMAGE_EXT[m[1].toLowerCase()];
    if (!ext) throw err('BAD_IMAGE', '照片格式不對，請選 JPG、PNG 或 WebP');
    const buf = Buffer.from(m[2], 'base64');
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) throw err('BAD_IMAGE', '照片太大（上限 3 MB），請重新拍一張');
    try {
      // 路徑不放 LINE user ID：這張圖上了許願牆，簽名網址會被別的客人看到。
      picture = await storage.put(`wish/${wishId}.${ext}`, buf, m[1]);
    } catch (e) {
      console.error('[buyer] 許願照片上傳失敗：', e.message);
      throw Object.assign(new Error('照片上傳失敗，請再試一次'), { code: 'UPLOAD_FAILED', status: 503 });
    }
  }
  // 公開到許願牆要客人自己勾（預設不公開），而且要等店家審核才會上牆。
  const wall = body.public === true ? 'pending' : 'private';
  await db.run(
    `INSERT INTO wishlist (wish_id, line_user_id, item_name, ref_url, quantity, note,
                           wish_status, picture, file_name, wall_status, wished_at)
     VALUES (?,?,?,?,?,?,'待處理',?,?,?,?)`,
    wishId, me.line_user_id, name, body.ref_url || null,
    Math.min(99, Math.max(1, parseInt(body.quantity, 10) || 1)), clipText(body.note, NOTE_MAX) || null,   // QA Y5：數量 1～99、備註有上限
    picture, body.file_name || null, wall, now());
  if (myBudget) await budget.save(wishId, me.line_user_id, myBudget);
  return ok(await oneWish(wishId, me.line_user_id));
});

/**
 * 許願建立之後，客人自己改要不要公開。
 * 公開 → 回到「等店家審核」；不公開 → 立刻從牆上下來（已經按的 +1 保留，再公開時還在）。
 * 店家收下來的（hidden）客人不能自己再放上去 —— 最後決定權在店家。
 */
bpost('/api/v1/wishes/share', async ({ me, body }) => {
  const w = await myWish(String(body.wish_id ?? ''), me.line_user_id);
  if (typeof body.public !== 'boolean') throw err('BAD_PUBLIC', 'public 要是 true 或 false');
  if (body.public) {
    if (w.wall_status === 'hidden') throw err('HIDDEN_BY_SHOP', '店家已經把這則從許願牆收下來了，有問題請直接私訊店家', 409);
    if (w.wall_status === 'private') {
      await db.run("UPDATE wishlist SET wall_status = 'pending' WHERE wish_id = ? AND wall_status = 'private'", w.wish_id);
    }
  } else if (w.wall_status !== 'hidden') {
    await db.run("UPDATE wishlist SET wall_status = 'private' WHERE wish_id = ?", w.wish_id);
  }
  return ok(await oneWish(w.wish_id, me.line_user_id));
});

/**
 * 許願牆：店家審核通過的許願，依「想要的人數」排。
 * 只給商品資訊和人數，不給是誰許的、誰按了 +1（客人之間互相看不到身分）。
 * 已經轉成喊單的：喊單還開著就留在牆上並附喊單編號（前台改成「去搶」按鈕），截止或搶完就下牆。
 * 看不懂的許願（品名是「照片許願」又沒有照片）不列，見 lib/wish.js。
 */
const BOARD_SORTS = {
  hot: 'votes DESC, w.wall_at DESC',
  new: 'w.wall_at DESC',
};

bget('/api/v1/wishes/board', async ({ me, query }) => {
  const order = BOARD_SORTS[query.sort] || BOARD_SORTS.hot;
  const rows = await db.all(
    `SELECT w.*, (w.line_user_id = ?) AS mine,
            (SELECT count(*) FROM wish_votes v WHERE v.wish_id = w.wish_id) AS votes,
            EXISTS (SELECT 1 FROM wish_votes v WHERE v.wish_id = w.wish_id AND v.line_user_id = ?) AS voted,
            b.price_twd AS bc_price, b.remaining AS bc_remaining, b.deadline_at AS bc_deadline
       FROM wishlist w LEFT JOIN broadcast b ON b.send_id = w.broadcast_send_id
      WHERE w.wall_status = 'public' AND ${READABLE_SQL}
        AND (w.broadcast_send_id IS NULL OR (b.remaining > 0 AND (b.deadline_at IS NULL OR b.deadline_at > now())))
      ORDER BY ${order}
      LIMIT 100`, me.line_user_id, me.line_user_id);
  const shaped = rows.map((r) => ({
    wish_id: r.wish_id, item_name: r.item_name, item_name_ja: r.item_name_ja || null, brand: r.brand || null,
    ref_url: r.ref_url || null, picture: r.picture || null,
    votes: Number(r.votes),                 // 按了 +1 的人數（不含許願的人）
    wants: Number(r.votes) + 1,             // 想要的人數 ＝ 許願的人 ＋ 按 +1 的人
    voted: !!r.voted, mine: !!r.mine,
    // 報價只在許願的人自己那一則才顯示：報價是給他的，別人照喊單價格買。
    quote_twd: r.mine && r.wish_status === '已報價' ? num(r.quote_twd) : null,
    broadcast: r.broadcast_send_id
      ? { send_id: r.broadcast_send_id, price_twd: num(r.bc_price), remaining: r.bc_remaining, deadline_at: r.bc_deadline }
      : null,
    wall_at: r.wall_at,
    progress_note: r.progress_note || null, progress_at: r.progress_at || null,   // v1.6（018）
  }));
  // v1.8：我按過 +1（或是我許的）那幾則，附上我的預算和我最新的自動決定。
  const { budgets, decisions } = await budget.mineMany(shaped.filter((w) => w.voted || w.mine).map((w) => w.wish_id), me.line_user_id);
  for (const w of shaped) {
    w.my_budget = budget.shape(budgets.get(w.wish_id));
    w.my_decision = budget.decisionShape(decisions.get(w.wish_id));
  }
  return ok(await storage.resolve(shaped, 'picture'));
});

/** 我也想要 +1（on:false 取消）。只能對牆上的許願按，不能對自己的許願按。 */
bpost('/api/v1/wishes/plus', async ({ me, body }) => {
  const wishId = String(body.wish_id ?? '');
  const w = await db.one(
    `SELECT w.wish_id, w.line_user_id FROM wishlist w WHERE w.wish_id = ? AND w.wall_status = 'public' AND ${READABLE_SQL}`, wishId);
  if (!w) throw err('NOT_FOUND', '這則許願已經不在許願牆上了', 404);
  if (w.line_user_id === me.line_user_id) throw err('OWN_WISH', '這是你自己的許願，不用再 +1 喔', 409);
  const myBudget = body.on === false ? undefined : budget.parse(body);
  if (body.on === false) {
    await db.run('DELETE FROM wish_votes WHERE wish_id = ? AND line_user_id = ?', wishId, me.line_user_id);
    await budget.dropVoter(wishId, me.line_user_id);   // 取消 +1 就從預算名單移除
  } else {
    await db.run(
      'INSERT INTO wish_votes (wish_id, line_user_id, created_at) VALUES (?,?,?) ON CONFLICT DO NOTHING',
      wishId, me.line_user_id, now());
    await budget.save(wishId, me.line_user_id, myBudget);
  }
  const { n } = await db.one('SELECT count(*) AS n FROM wish_votes WHERE wish_id = ?', wishId);
  const mineB = body.on === false ? null : await budget.mine(wishId, me.line_user_id);
  return ok({ wish_id: wishId, voted: body.on !== false, votes: Number(n), wants: Number(n) + 1, my_budget: budget.shape(mineB) });
});

bpost('/api/v1/wishes/to-cart', async ({ me, body }) => {
  const w = await myWish(String(body.wish_id ?? ''), me.line_user_id);
  // 已下單的許願也可以再加（例如想多買幾個）：只要報過價。
  if (w.wish_status !== '已報價' && !(w.wish_status === '已下單' && num(w.quote_twd) > 0)) {
    throw err('NOT_QUOTED', '這個許願還沒報價，請等店家回覆', 409);
  }
  // 2026-12-20：可以帶 qty（1～99），沒帶就用許願時填的數量
  let qty = w.quantity;
  if (body.qty !== undefined && body.qty !== null && body.qty !== '') {
    qty = Number(body.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99) throw err('BAD_QTY', '數量請填 1～99');
  }
  // liff#27：同一個許願已經在購物車（還沒結帳）→ 合併數量（上限 99），不新增一筆。
  // 2026-12-21（QA O5）：許願轉購物車一加進來就是 confirmed（直接送採買），以前只找 pending → 永遠合併不到、每按一次多一筆。
  // 改成 pending 或 confirmed 都合併（只是多買幾個，採買清單照新數量），申請取消中的不動。
  const has027 = await schema.hasColumn('cart_items', 'cancel_status');
  const open = await db.one(
    `SELECT * FROM cart_items WHERE line_user_id = ? AND source = 'wish' AND ref = ? AND status IN ('pending','confirmed')
       ${has027 ? "AND cancel_status IS DISTINCT FROM 'requested'" : ''}
      ORDER BY created_at DESC LIMIT 1`, me.line_user_id, w.wish_id);
  let cartId;
  let merged = false;
  await db.tx(async () => {
    if (open) {
      cartId = open.cart_id;
      merged = true;
      await db.run('UPDATE cart_items SET qty = LEAST(99, qty + ?) WHERE cart_id = ?', qty, cartId);
    } else {
      cartId = uid('C');
      await db.run(
        `INSERT INTO cart_items (cart_id, line_user_id, source, ref, name, jpy_taxed, price_twd, qty,
                                 ai_confidence, status, note, created_at)
         VALUES (?,?,'wish',?,?,NULL,?,?,'high','confirmed',?,?)`,
        cartId, me.line_user_id, w.wish_id, w.item_name, num(w.quote_twd), qty,
        w.note || null, now());
    }
    if (w.wish_status !== '已下單') await db.run("UPDATE wishlist SET wish_status = '已下單' WHERE wish_id = ?", w.wish_id);
    // 有在等我決定的（報價在預算中間），就當作我說「要」了。
    try {
      await db.run(`UPDATE wish_decisions SET status = 'accepted', cart_id = ?, decided_at = ?
                     WHERE wish_id = ? AND line_user_id = ? AND status = 'open'`, cartId, now(), w.wish_id, me.line_user_id);
    } catch (e) { if (!budget.missing(e)) throw e; }
  });
  return ok({
    wish: await oneWish(w.wish_id, me.line_user_id),
    cart_item: await shapeOne(await db.one('SELECT * FROM cart_items WHERE cart_id = ?', cartId)),
    merged,
  });
});

// ---- v1.8 許願預算（022）-------------------------------------------------

/** 許願的人或按了 +1 的人，才能對這則設預算。 */
async function budgetable(wishId, user) {
  const w = await db.one('SELECT * FROM wishlist WHERE wish_id = ?', wishId);
  if (!w) throw err('NOT_FOUND', '找不到這個許願', 404);
  if (w.line_user_id === user) return { w, role: 'owner' };
  const v = await db.one('SELECT 1 AS ok FROM wish_votes WHERE wish_id = ? AND line_user_id = ?', wishId, user);
  if (!v) throw err('NOT_VOTED', '要先按「我也想要 +1」才能設預算', 409);
  return { w, role: 'voter' };
}

/** 設定／修改／清掉我的預算。兩個都送 null = 清掉。改預算不影響已經報過價的結果（報價當下存了快照）。 */
bpost('/api/v1/wishes/budget', async ({ me, body }) => {
  const wishId = String(body.wish_id ?? '');
  await budgetable(wishId, me.line_user_id);
  const b = budget.parse(body);
  if (b === undefined) throw err('BAD_BUDGET', '請帶 auto_buy_max 或 reject_above（兩個都送 null 是清掉）');
  await budget.save(wishId, me.line_user_id, b);
  return ok({ wish_id: wishId, my_budget: budget.shape(await budget.mine(wishId, me.line_user_id)) });
});

/** 我所有的自動決定（新的在前），「我的許願」頁的「自動處理紀錄」用。 */
bget('/api/v1/wishes/decisions', async ({ me }) => {
  let rows = [];
  try {
    rows = await db.all(
      `SELECT d.*, w.item_name, w.picture FROM wish_decisions d JOIN wishlist w ON w.wish_id = d.wish_id
        WHERE d.line_user_id = ? ORDER BY d.created_at DESC LIMIT 50`, me.line_user_id);
  } catch (e) { if (!budget.missing(e)) throw e; }
  return ok(await storage.resolve(rows.map((d) => ({ wish_id: d.wish_id, item_name: d.item_name, picture: d.picture || null,
    role: d.role, ...budget.decisionShape(d) })), 'picture'));
});

/** 報價在預算中間（等我決定）：accept:true 放進購物車（數量 1），false 不要。 */
bpost('/api/v1/wishes/decide', async ({ me, body }) => {
  const wishId = String(body.wish_id ?? '');
  if (typeof body.accept !== 'boolean') throw err('BAD_REQUEST', 'accept 要是 true 或 false');
  let d;
  try {
    d = await db.one(`SELECT * FROM wish_decisions WHERE wish_id = ? AND line_user_id = ? AND status = 'open'
                       ORDER BY created_at DESC LIMIT 1`, wishId, me.line_user_id);
  } catch (e) { if (budget.missing(e)) d = null; else throw e; }
  if (!d) throw err('NOTHING_TO_DECIDE', '這則許願沒有在等你決定的報價', 409);
  const w = await db.one('SELECT * FROM wishlist WHERE wish_id = ?', wishId);
  let cartId = null;
  await db.tx(async () => {
    if (body.accept) {
      cartId = await budget.addToCart(w, me.line_user_id, num(d.quote_twd), '報價在預算中間，自己確認要');
      if (d.role === 'owner') await db.run("UPDATE wishlist SET wish_status = '已下單' WHERE wish_id = ?", wishId);
    }
    const res = await db.run(`UPDATE wish_decisions SET status = ?, cart_id = ?, decided_at = ? WHERE decision_id = ? AND status = 'open'`,
      body.accept ? 'accepted' : 'declined', cartId, now(), d.decision_id);
    if (!res.changes) throw err('NOTHING_TO_DECIDE', '剛剛已經決定過了', 409);
  });
  await audit.record({ actor: me.line_user_id, action: 'wish.decide', target: wishId, detail: { accept: body.accept, decision_id: d.decision_id }, result: 'ok' });
  const fresh = await db.one('SELECT * FROM wish_decisions WHERE decision_id = ?', d.decision_id);
  return ok({ wish_id: wishId, my_decision: budget.decisionShape(fresh),
    cart_item: cartId ? await shapeOne(await db.one('SELECT * FROM cart_items WHERE cart_id = ?', cartId)) : null });
});

/** 取消自動保留：還沒結帳（購物車裡）才能取消。許願的人取消後，許願回到「已報價」。 */
bpost('/api/v1/wishes/auto-cancel', async ({ me, body }) => {
  const wishId = String(body.wish_id ?? '');
  let d;
  try {
    d = await db.one(`SELECT * FROM wish_decisions WHERE wish_id = ? AND line_user_id = ? AND decision = 'auto_buy'`, wishId, me.line_user_id);
  } catch (e) { if (budget.missing(e)) d = null; else throw e; }
  if (!d || d.status !== 'accepted') throw err('NOTHING_TO_CANCEL', '這則許願沒有自動保留的品項', 409);
  const c = d.cart_id ? await db.one('SELECT * FROM cart_items WHERE cart_id = ?', d.cart_id) : null;
  if (c && c.status === 'ordered') throw err('ALREADY_ORDERED', '已經結帳了，要取消請直接聯絡店家', 409);
  await db.tx(async () => {
    if (c && c.status !== 'removed') await db.run("UPDATE cart_items SET status = 'removed' WHERE cart_id = ?", c.cart_id);
    await db.run("UPDATE wish_decisions SET status = 'cancelled', decided_at = ? WHERE decision_id = ?", now(), d.decision_id);
    if (d.role === 'owner') await db.run("UPDATE wishlist SET wish_status = '已報價' WHERE wish_id = ? AND wish_status = '已下單'", wishId);
  });
  await audit.record({ actor: me.line_user_id, action: 'wish.auto_cancel', target: wishId, detail: { decision_id: d.decision_id }, result: 'ok' });
  return ok({ wish_id: wishId, my_decision: budget.decisionShape(await db.one('SELECT * FROM wish_decisions WHERE decision_id = ?', d.decision_id)) });
});

bpost('/api/v1/wishes/keep', async ({ me, body }) => {
  const w = await myWish(String(body.wish_id ?? ''), me.line_user_id);
  // 2026-12-21（QA O6）：已經下單的許願不能改成「保留下團」（不然採買和訂單對不起來）
  if (w.wish_status === '已下單') throw err('NOT_EDITABLE', '已經下單的許願不能改成保留下團', 409);
  await db.run("UPDATE wishlist SET wish_status = '保留下團' WHERE wish_id = ? AND wish_status <> '已下單'", w.wish_id);
  return ok(await oneWish(w.wish_id, me.line_user_id));
});

bpost('/api/v1/wishes/remove', async ({ me, body }) => {
  const w = await myWish(String(body.wish_id ?? ''), me.line_user_id);
  if (w.wish_status === '已下單') throw err('NOT_EDITABLE', '已經下單的許願不能刪除', 409);
  await db.run('DELETE FROM wishlist WHERE wish_id = ?', w.wish_id);
  return ok({ wish_id: w.wish_id, removed: true });
});

// ---- n8n 領取待辨識的圖 ----------------------------------------------------
//
// 跟出貨通知佇列同一套模式：一句 UPDATE … FOR UPDATE SKIP LOCKED 同時挑出與蓋章，
// 兩個 n8n 執行不會領到同一張；租約 10 分鐘，逾時沒回寫就回到佇列；
// 同一張圖最多試 5 次，壞圖不會被無限重試。沒有圖的拍照品項不發出去 ——
// 那種品項辨識不了，前台輪詢一分鐘後會請客人自己填。
const OCR_LEASE_MINUTES = 10;

/**
 * 照片許願的辨識工作（011）。只有 n8n 帶 include_wishes: true 才會拿到 ——
 * 舊版流程不認得許願，給它只會回寫失敗、整條變紅。
 * 品名還是「照片許願」、有照片、還沒辨識完的才發出去。
 * 正式庫還沒跑 011 時這張表不存在：直接當作沒有許願要辨識，購物車的辨識照常。
 */
async function claimWishJobs(n) {
  if (n <= 0) return [];
  let res;
  try {
    res = await db.run(
      `WITH due AS (
         SELECT w.wish_id FROM wishlist w LEFT JOIN wish_ocr o ON o.wish_id = w.wish_id
          WHERE w.item_name = ? AND w.picture IS NOT NULL AND o.done_at IS NULL
            AND coalesce(o.attempts, 0) < ?
            AND (o.claimed_at IS NULL OR o.claimed_at < now() - (? || ' minutes')::interval)
          ORDER BY w.wished_at LIMIT ? FOR UPDATE OF w SKIP LOCKED)
       INSERT INTO wish_ocr (wish_id, claimed_at, attempts) SELECT wish_id, now(), 1 FROM due
       ON CONFLICT (wish_id) DO UPDATE SET claimed_at = now(), attempts = wish_ocr.attempts + 1
       RETURNING wish_id, attempts`,
      PHOTO_PLACEHOLDER, OCR_MAX_ATTEMPTS, String(OCR_LEASE_MINUTES), n);
  } catch (e) {
    if (e.code === '42P01') return [];        // wish_ocr 不存在：011 還沒跑
    throw e;
  }
  if (!res.rows.length) return [];
  const rows = await db.all(
    'SELECT wish_id, line_user_id, item_name, picture, file_name, wished_at FROM wishlist WHERE wish_id = ANY(?::text[])',
    res.rows.map((r) => r.wish_id));
  const attempts = new Map(res.rows.map((r) => [r.wish_id, r.attempts]));
  return storage.resolve(rows.map((w) => ({
    kind: 'wish', wish_id: w.wish_id, line_user_id: w.line_user_id, file_name: w.file_name,
    image_url: w.picture, name: w.item_name, created_at: w.wished_at, ocr_attempts: attempts.get(w.wish_id),
  })), 'image_url', storage.JOB_SIGN_TTL);
}

post('/api/v1/ocr/pending', async ({ body, req }) => {
  notify.requireMachine(req);
  const n = Math.min(Math.max(parseInt(body && body.limit, 10) || 10, 1), 50);
  const res = await db.run(
    `UPDATE cart_items SET ocr_claimed_at = now(), ocr_attempts = ocr_attempts + 1
      WHERE cart_id IN (
        SELECT cart_id FROM cart_items
         WHERE source = 'image' AND ai_confidence = 'low' AND price_twd IS NULL
           -- 2026-12-21：已經確認、還沒進訂單的也撈（以前確認了 AI 就不再處理，卡在「辨識中」）
           AND status IN ('pending','confirmed') AND image_url IS NOT NULL AND ocr_attempts < ?
           AND (ocr_claimed_at IS NULL OR ocr_claimed_at < now() - (? || ' minutes')::interval)
         ORDER BY created_at LIMIT ? FOR UPDATE SKIP LOCKED)
      RETURNING cart_id, line_user_id, file_name, image_url, name, created_at, ocr_attempts`,
    OCR_MAX_ATTEMPTS, String(OCR_LEASE_MINUTES), n);
  // 給 n8n 的是 15 分鐘就失效的簽名網址，不是永久連結。
  const jobs = await storage.resolve(res.rows.map((r) => ({ kind: 'cart', ...r })), 'image_url', storage.JOB_SIGN_TTL);
  // 購物車優先（客人在等），再來是店主正在上架的照片（017），剩下的名額才給許願。
  // 舊版流程不認得上架照片，所以要 n8n 帶 include_listings: true 才給。
  if (body && body.include_listings === true) jobs.push(...await require('./listings').claimListingJobs(n - jobs.length));
  if (body && body.include_wishes === true) jobs.push(...await claimWishJobs(n - jobs.length));
  return ok({ jobs, count: jobs.length, lease_minutes: OCR_LEASE_MINUTES });
}, { idempotent: false });

// ---- n8n 回寫辨識結果 ------------------------------------------------------
//
// 前台輪詢等的就是這一支。沒有它，拍照下單的品項會永遠停在「辨識中」——
// 輪詢再勤也等不到結果。
//
// 這是機器對機器的介面，身分驗 X-Notify-Token（跟通知佇列同一把），不走會員
// token —— n8n 不是會員。刻意不是冪等路由：同一張圖辨識兩次應該以最後一次為準，
// 而不是回放第一次的答案。
/**
 * 照片許願的辨識結果（011）。
 * 品名還是「照片許願」才寫回 —— 客人或店家已經改過名就不動，人永遠贏過 AI。
 * AI 認不出來（信心 low 或品名空白）也算辨識結束，不會再送去花錢。
 */
async function wishResult(body) {
  const wishId = String(body.wish_id);
  const w = await db.one('SELECT wish_id FROM wishlist WHERE wish_id = ?', wishId);
  if (!w) throw err('NOT_FOUND', '找不到這個許願', 404);
  let name = String(body.name ?? '').trim().slice(0, 60);
  if (!['high', 'medium'].includes(body.ai_confidence) || name === PHOTO_PLACEHOLDER) name = '';
  let applied = false;
  await db.tx(async () => {
    if (name) {
      const r = await db.run(
        `UPDATE wishlist SET item_name = ?, item_name_ja = coalesce(item_name_ja, ?)
          WHERE wish_id = ? AND item_name = ?`, name, body.name_ja || null, wishId, PHOTO_PLACEHOLDER);
      applied = r.changes > 0;
    }
    await db.run(
      `INSERT INTO wish_ocr (wish_id, attempts, done_at, result) VALUES (?, 1, now(), ?)
       ON CONFLICT (wish_id) DO UPDATE SET done_at = now(), result = excluded.result`, wishId, name || null);
  });
  if (applied) {
    await audit.record({ actor: 'n8n', action: 'wish.ai_name', target: wishId,
      detail: { name, confidence: body.ai_confidence }, result: 'ok' });
  }
  return { wish_id: wishId, applied,
    reason: applied ? null : name ? '品名已經被改過，不覆蓋' : 'AI 認不出來，維持原樣',
    wish: await oneWish(wishId) };
}

/**
 * n8n 辨識失敗也回寫（2026-11-26）：{ cart_id | wish_id | listing_id, failed: true, reason }。
 * 以前失敗是默默跳過，照片要等 10 分鐘租約過了才重試，店家也不知道為什麼。
 * 現在：記下原因（後台首頁的「AI 辨識」燈號看得到）、馬上放回佇列下一分鐘再試；
 * 試滿 5 次就算辨識結束，請客人自己填（客人那邊顯示「沒辨識出來」，不會一直等）。
 */
async function ocrFailed(body) {
  const reason = String(body.reason || '').slice(0, 300) || null;
  if (body.wish_id !== undefined && body.wish_id !== null) {
    const id = String(body.wish_id);
    await ocrHealth.record(false, { reason, kind: 'wish' });
    try {
      await db.run(`UPDATE wish_ocr SET claimed_at = NULL, done_at = CASE WHEN attempts >= ? THEN now() ELSE done_at END WHERE wish_id = ? AND done_at IS NULL`,
        OCR_MAX_ATTEMPTS, id);
    } catch (e) { if (e.code !== '42P01') throw e; }
    return { wish_id: id, applied: false, failed: true };
  }
  if (body.listing_id !== undefined && body.listing_id !== null) {
    const id = String(body.listing_id);
    await ocrHealth.record(false, { reason, kind: 'listing' });
    await db.run(`UPDATE listing_drafts SET ocr_claimed_at = NULL, ocr_done_at = CASE WHEN ocr_attempts >= ? THEN now() ELSE ocr_done_at END
                   WHERE draft_id = ? AND ocr_done_at IS NULL`, OCR_MAX_ATTEMPTS, id);
    return { listing_id: id, applied: false, failed: true };
  }
  const cartId = String(body.cart_id ?? '');
  const row = await db.one('SELECT * FROM cart_items WHERE cart_id = ?', cartId);
  if (!row) throw err('CART_NOT_FOUND', '找不到這個品項', 404);
  await ocrHealth.record(false, { reason, kind: 'cart' });
  const done = Number(row.ocr_attempts) >= OCR_MAX_ATTEMPTS;
  await db.run(
    `UPDATE cart_items SET ocr_claimed_at = NULL, note = CASE WHEN ? THEN ? ELSE note END
      WHERE cart_id = ? AND ai_confidence = 'low' AND price_twd IS NULL`,
    done, '照片沒辨識出來，請自行填寫品名和價格（或等店家報價）', cartId);
  // 2026-12-21（第 3 輪 A）：試滿次數還認不出來 → 要人工報價，通知店主（同一位客人 30 分鐘內合併）
  if (done && row.price_twd === null) {
    const m = await db.one('SELECT nickname FROM members WHERE line_user_id = ?', row.line_user_id);
    await ownerNotify.ocrFailed({ lineUserId: row.line_user_id, nickname: m && m.nickname, cartId });
  }
  return { cart_id: cartId, applied: false, failed: true, done,
    cart_item: await shapeOne(await db.one('SELECT * FROM cart_items WHERE cart_id = ?', cartId)) };
}

post('/api/v1/ocr/result', async ({ body, req }) => {
  notify.requireMachine(req);
  if (body.failed === true) return ok(await ocrFailed(body));
  if (body.wish_id !== undefined || body.listing_id !== undefined || body.cart_id !== undefined) {
    await ocrHealth.record(true, { model: body.model || null, kind: body.wish_id ? 'wish' : body.listing_id ? 'listing' : 'cart' });
  }
  if (body.wish_id !== undefined && body.wish_id !== null) return ok(await wishResult(body));
  if (body.listing_id !== undefined && body.listing_id !== null) return ok(await require('./listings').listingResult(body));
  const cartId = String(body.cart_id ?? '');
  const row = await db.one(
    "SELECT * FROM cart_items WHERE cart_id = ? AND status IN ('pending','confirmed')", cartId);
  if (!row) throw err('CART_NOT_FOUND', '找不到這個品項', 404);
  if (row.source !== 'image') throw err('NOT_EDITABLE', '這個品項不是拍照下單', 409);

  // 客人已經自己改過內容（信心被提到 high）就不要覆蓋 ——
  // 人工判斷永遠贏過 AI，晚到的辨識結果不該把客人剛打的字蓋掉。
  if (row.ai_confidence !== 'low') {
    return ok({ cart_id: cartId, applied: false, reason: '客人已自行確認，不覆蓋' });
  }

  // 2026-12-21：只填空的欄位（品名還是「拍照下單」、價錢還空著），跟上架照片同一套規則。
  // 客人已經確認（confirmed）的品項也一樣：狀態不動、只補空的。
  const name = looksLikeFile(row.name) || row.name === PHOTO_ORDER_NAME ? (String(body.name ?? '').trim() || row.name) : row.name;
  const jpy = body.jpy_taxed === undefined || body.jpy_taxed === null || body.jpy_taxed === ''
    ? null : Number(body.jpy_taxed);
  if (jpy !== null && (!Number.isFinite(jpy) || jpy <= 0)) throw err('BAD_QTY', '日幣金額不正確');
  // 2026-12-20：照片上貼的是台幣價格標（$350）→ n8n 送 price_twd。直接當售價，不換算，日幣留空。
  // 以前一律當日幣，「$350」被讀成「税込 ¥350」再換算成 NT$180。
  const twdIn = body.price_twd === undefined || body.price_twd === null || body.price_twd === '' ? null : Number(body.price_twd);
  const twd = twdIn !== null && Number.isFinite(twdIn) && twdIn > 0 && twdIn < 1000000 ? Math.round(twdIn) : null;
  const confidence = ['high', 'medium', 'low'].includes(body.ai_confidence) ? body.ai_confidence : 'medium';

  // 售價：讀到台幣就用台幣；只讀到日幣就後端查表換算；兩個都沒有就留空。
  // 回寫過就離開佇列（次數直接記滿）：AI 說「認不出來」也是一個答案，
  // 再送去辨識只會花錢得到同一句話，前台也會一直停在「辨識中」。
  const jpyOut = num(row.jpy_taxed) ?? (twd !== null ? null : jpy);
  const priceOut = num(row.price_twd) ?? (twd !== null ? twd : await price.twdOf(jpy));
  await db.run(
    `UPDATE cart_items SET name = ?, name_ja = ?, jpy_taxed = ?, price_twd = ?,
                           ai_confidence = ?, note = ?, ocr_attempts = GREATEST(ocr_attempts, ?)
      WHERE cart_id = ?`,
    name, body.name_ja || row.name_ja, jpyOut, priceOut, confidence,
    priceOut === null ? '無法辨識金額，請自行填寫' : null, OCR_MAX_ATTEMPTS, cartId);
  // 2026-12-21（第 3 輪 A）：AI 讀不到價錢 → 要人工報價，通知店主（同一位客人 30 分鐘內合併）
  if (priceOut === null) {
    const m = await db.one('SELECT nickname FROM members WHERE line_user_id = ?', row.line_user_id);
    await ownerNotify.ocrFailed({ lineUserId: row.line_user_id, nickname: m && m.nickname, cartId });
  }
  return ok({ cart_id: cartId, applied: true,
    cart_item: await shapeOne(await db.one('SELECT * FROM cart_items WHERE cart_id = ?', cartId)) });
}, { idempotent: false });

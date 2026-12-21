'use strict';
/**
 * Request handling, shared by both entry points:
 *   server/index.js — long-running local server (npm start)
 *   api/index.js    — Vercel serverless function
 *
 * Everything the frontend can do goes through /api/v1/{resource}/{action}
 * (README I-02). The frontend holds no secrets and no business rules; roles,
 * state transitions and signature verification are all enforced here.
 */
const fs = require('node:fs');
const path = require('node:path');
const config = require('./lib/config');
const auth = require('./lib/auth');
const liff = require('./lib/liff');
const httpLib = require('./lib/http');

const WEB_DIR = path.join(__dirname, '..', 'web');
const UPLOAD_DIR = config.uploadDir;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon' };

let booted = false;

/**
 * Register routes. Idempotent because a serverless instance calls it on every
 * invocation but only the first does work. Schema belongs to
 * supabase/migrations and demo data to `npm run reset`, so boot() never writes
 * anything.
 *
 * It deliberately does NOT open the connection pool: lib/db opens lazily on the
 * first query, so a deployment with no DATABASE_URL can still answer
 * /api/v1/health with "that is exactly what is missing" instead of failing
 * before routing even happens.
 */
function boot() {
  if (booted) return false;
  // Route modules register themselves on require.
  require('./routes/health');
  require('./routes/auth');
  require('./routes/orders');
  require('./routes/procurement');
  require('./routes/shipping');
  require('./routes/dashboard');
  // 買家 API（BUYER_API_CONTRACT.md）。buyer.js 要先載入 —— 另外兩支共用它的
  // 身分包裝與資料形狀。
  require('./routes/buyer');
  require('./routes/buyer-cart');
  require('./routes/buyer-orders');
  // 後台「放東西進店裡」的入口：開團、喊單、許願報價、訂單報價、對帳單。
  require('./routes/admin-shop');
  // 出貨申請（併單／拆單）與出貨單：客人申請、店主審核。
  require('./routes/ship-requests');
  // 小幫手工作台：邀請碼、我的採買清單、批次收據請款。
  require('./routes/helper');
  // 站內通知中心：客人看自己的通知紀錄（跟 LINE 同一份）。
  require('./routes/inbox');
  // 多張照片一次上架（017）。
  require('./routes/listings');
  // 商品資料庫（型錄＋喊單合在一起看；019）。
  require('./routes/catalog');
  // 採買端：掃標籤登記採買、補登漏喊商品（020）。
  require('./routes/purchase');
  // 後台設定：價目表、成員與權限。
  require('./routes/admin-config');
  // 綠界：付款結果回調、後台金流設定。
  require('./routes/ecpay');
  // 2026-12-21（第 4 輪，029）：綠界物流（電子地圖選門市、批次建寄件單、物流狀態回傳）。
  require('./routes/logistics');
  // v1.8（022）：銀行入帳自動對帳、營運成本表、結帳偏好。
  require('./routes/bank-credits');
  require('./routes/costs');
  require('./routes/checkout-prefs');
  // 2026-11-26：後台看得到客人還沒結帳的購物車、替拍照下單報價。
  require('./routes/carts-admin');
  booted = true;
  return true;
}

function serveFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

/** 正在處理中的冪等請求（同一程序內）：鍵是「發話者 + Idempotency-Key」。 */
const inFlight = new Map();

/** 2026-12-21（QA O1）：網址裡有不合法的 % 編碼，decodeURIComponent 會丟 URIError —— 以前在 try 外面，整個程序掛掉。 */
function safePath(url) {
  try { return decodeURIComponent(url.pathname); } catch { return null; }
}

async function handleApi(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = safePath(url);
  if (pathname === null) return httpLib.send(res, 400, httpLib.fail('BAD_URL', '網址格式不正確'));

  const idemKey = req.headers['idempotency-key'] || null;
  try {
    // Inside the try: boot() now throws when DATABASE_URL is missing, and a
    // misconfigured deployment must still answer in the I-03 error shape.
    boot();

    const hit = httpLib.match(req.method, pathname);
    if (!hit) return httpLib.send(res, 404, httpLib.fail('NOT_FOUND', '找不到這個 API'));

    // 外部服務的回調（綠界 ReturnURL）：自己驗簽、自己決定回應格式，不經過會員身分。
    if (hit.route.raw) return await hit.route.handler({ req, res, query: Object.fromEntries(url.searchParams) });

    // /notify/* 是 n8n 對打的機器介面，身分由路由自己驗共用金鑰，
    // 不經過會員 token —— n8n 不是會員。/health 則必須在資料庫掛掉時還答得出話。
    const isPublic = pathname === '/api/v1/auth/login' || pathname === '/api/v1/auth/personas'
      || pathname === '/api/v1/auth/line' || pathname === '/api/v1/auth/config'
      || pathname === '/api/v1/health' || pathname.startsWith('/api/v1/notify/')
      || pathname === '/api/v1/ocr/result' || pathname === '/api/v1/ocr/pending'
      || pathname === '/api/v1/statements/generate';

    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || null;
    let actor = null;
    try {
      // 兩種憑證，同一個出口：後端自簽的 session token（兩段）給後台與自動化，
      // LINE 的 ID Token（JWT，三段）給 LIFF 買家。路由拿到的一律是 members 一列，
      // 不必各自判斷身分是從哪來的。
      actor = await auth.resolve(token);
      if (!actor && token && token.split('.').length === 3) {
        // via = 'liff'：買家端進來的（店主用自己的 LINE 開 LIFF 也一樣），同路徑兩種形狀的端點回買家形狀。
        actor = { ...(await liff.fromIdToken(token)), via: 'liff' };
      }
    } catch (e) {
      // 解析 token 要查資料庫。資料庫不通時，公開路由不該跟著一起 500 ——
      // /health 的工作就是在這種時候告訴你哪裡壞了。
      if (!isPublic) throw e;
      console.warn('[auth] 公開路由解析 token 失敗，視為未登入：', e.message);
    }
    if (!actor && !isPublic) return httpLib.send(res, 401, httpLib.fail('UNAUTHENTICATED', '尚未登入'));

    // 查冪等快取必須在身分解析之後 —— 快取鍵綁定發話者，否則猜中一把
    // Idempotency-Key 就能在完全不驗身分的情況下領走別人的回應。
    const actorId = actor ? actor.line_user_id : null;
    const idem = req.method === 'POST' && hit.route.idempotent && idemKey;
    const flightKey = idem ? `${actorId || '-'}\u0000${pathname}\u0000${idemKey}` : null;
    // 2026-12-07（B4）：手機連點兩下，兩個請求幾乎同時到。第一個還沒寫進快取前，
    // 第二個查不到就會再做一次。同一個人、同一把 key 的請求排隊：等前一個做完再查快取。
    // 「等完 → 佔位」中間不能有 await，否則兩個請求會同時通過檢查。
    if (idem) while (inFlight.has(flightKey)) await inFlight.get(flightKey).catch(() => {});
    const run = (async () => {
      if (idem) {
        const cached = await httpLib.idempotencyLookup(idemKey, actorId, pathname);
        if (cached) return cached;
      }
      const body = req.method === 'POST' ? await httpLib.readJson(req) : {};
      const query = Object.fromEntries(url.searchParams);
      const payload = await hit.route.handler({ actor, body, query, params: hit.params, req });
      if (idem) await httpLib.idempotencyStore(idemKey, payload, actorId, pathname);
      return payload;
    })();
    if (idem) inFlight.set(flightKey, run);
    let payload;
    try { payload = await run; } finally { if (idem && inFlight.get(flightKey) === run) inFlight.delete(flightKey); }
    return httpLib.send(res, 200, payload);
  } catch (e) {
    // 有明確 status 的是我們自己丟的，訊息本來就是寫給人看的（例如「後台登入
    // 尚未設定密碼」），照原樣回。先前一律用 status >= 500 判斷，結果刻意丟的
    // 503 也被收斂成「系統忙碌中」—— 設定漏了卻看不出漏在哪，剛好違背初衷。
    // 沒帶 status 的才是沒預期到的例外，一律收斂：I-03 規定使用者不該看到技術細節。
    if (e.status) {
      if (e.status >= 500) console.error('[error]', pathname, e.code, e.message);
      // e.details：409 PRICE_CHANGED 之類要讓畫面直接用的資料（新金額）。一樣是我們自己組的，不含技術細節。
      return httpLib.send(res, e.status, httpLib.fail(e.code || 'ERROR', e.message, e.details));
    }
    console.error('[error]', pathname, e);
    return httpLib.send(res, 500, httpLib.fail('INTERNAL', '系統忙碌中，稍後再試'));
  }
}

/** Local server also serves the static frontend; on Vercel that is done by the CDN. */
async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = safePath(url);
  if (pathname === null) { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Bad Request'); return; }

  if (pathname.startsWith('/api/')) return handleApi(req, res);

  if (pathname.startsWith('/uploads/')) {
    return serveFile(res, path.join(UPLOAD_DIR, path.basename(pathname)));
  }
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
  const file = path.join(WEB_DIR, rel);
  if (!file.startsWith(WEB_DIR)) { res.writeHead(403); return res.end('Forbidden'); }
  return serveFile(res, fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(WEB_DIR, 'index.html'));
}

module.exports = { boot, handleApi, handleRequest, serveFile, UPLOAD_DIR, WEB_DIR };

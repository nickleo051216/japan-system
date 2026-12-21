'use strict';
/**
 * Tiny router + the I-02 API Gateway conventions:
 *   路徑    /api/v1/{resource}/{action}
 *   回應    { ok, data, error }
 *   寫入    需 Idempotency-Key header
 * Errors shown to users never carry technical detail (I-03 rule 3); the real
 * error goes to the server log instead.
 */
const db = require('./db');
const { now } = require('./ids');

const routes = [];
const add = (method, path, handler, opts = {}) => routes.push({ method, path, handler, ...opts });

const get = (path, handler, opts) => add('GET', path, handler, opts);
/**
 * 外部服務打進來的回調（例如綠界的 ReturnURL）：不走會員身分、不走 JSON、
 * 回應格式由對方規定（綠界要純文字 1|OK）。handler 拿到 req／res 自己處理，
 * 身分由 handler 自己驗簽。
 */
const raw = (method, path, handler) => add(method, path, handler, { raw: true });
const post = (path, handler, opts) => add('POST', path, handler, { idempotent: true, ...opts });

function match(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const rp = r.path.split('/');
    const pp = pathname.split('/');
    if (rp.length !== pp.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < rp.length; i++) {
      // pathname 在 app.js 已經 decode 過一次，不要再 decode（%25E0 → 500，QA O1）
      if (rp[i].startsWith(':')) params[rp[i].slice(1)] = pp[i];
      else if (rp[i] !== pp[i]) { ok = false; break; }
    }
    if (ok) return { route: r, params };
  }
  return null;
}

const ok = (data) => ({ ok: true, data, error: null });
const fail = (code, message, details) => ({ ok: false, data: null, error: details ? { code, message, details } : { code, message } });

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 8 * 1024 * 1024) throw Object.assign(new Error('payload too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('請求格式錯誤'), { status: 400, code: 'BAD_JSON' }); }
  // 2026-12-21（QA Y1）：body 是 null、數字、字串、陣列 → 當成空物件，路由自己回 400，不會 500。
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

/** application/x-www-form-urlencoded → 物件。回調的內容不大，上限 64 KB。 */
async function readForm(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw Object.assign(new Error('payload too large'), { status: 413, code: 'PAYLOAD_TOO_LARGE' });
    chunks.push(c);
  }
  return Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
}

function sendText(res, status, text) {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(text);
}

/**
 * Replay protection for writes — I-02 rule 4.
 *
 * 快取鍵綁定發話者。Idempotency-Key 由客戶端自己產生，不是祕密；只用它當鍵的話，
 * 猜中一把就能把別人的回應整包領走 —— 例如 /settings/shop 的回應裡有收款帳號。
 * 加上 actor 之後，重播最多只能拿回自己本來就看得到的東西。
 * 前綴進的是既有的 key 欄位，不動資料表結構。
 */
//
// 2026-12-07（B4 補充）：再加上路徑，並且 24 小時後失效。
//   - 前台每個動作用固定前綴的 key（例："checkout"、"plus:<wish_id>"），不同端點同一把 key 不會互相回放。
//   - 隔天同一位客人用到同一把 key，舊結果已經過期，會照常重新執行。
const scopedKey = (key, actorId, path) => `${actorId || 'anon'}:${path ? `${path}:` : ''}${key}`;
const IDEMPOTENCY_TTL_HOURS = 24;

async function idempotencyLookup(key, actorId, path) {
  if (!key) return null;
  const row = await db.one(
    `SELECT response FROM idempotency WHERE key = ? AND created_at > now() - interval '${IDEMPOTENCY_TTL_HOURS} hours'`,
    scopedKey(key, actorId, path));
  return row ? JSON.parse(row.response) : null;
}
async function idempotencyStore(key, payload, actorId, path) {
  if (!key) return;
  await db.run(
    'INSERT INTO idempotency (key, response, created_at) VALUES (?,?,?) ' +
    'ON CONFLICT (key) DO UPDATE SET response = excluded.response, created_at = excluded.created_at',
    scopedKey(key, actorId, path), JSON.stringify(payload), now());
}

module.exports = { get, post, raw, add, match, ok, fail, send, sendText, readJson, readForm, idempotencyLookup, idempotencyStore, routes };

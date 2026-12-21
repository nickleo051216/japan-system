'use strict';
/**
 * Config. Every secret comes from the environment (README §0.2 rule 3, §10).
 * Nothing here is ever written to disk or returned by an API.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Minimal .env loader so the prototype starts without extra dependencies.
const envFile = path.join(__dirname, '..', '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const ON_VERCEL = !!process.env.VERCEL;

// Prototype convenience: an unset signing key gets an ephemeral random one so
// nobody is tempted to commit a default. Labels printed before a restart stop
// verifying after it — which is the correct behaviour for a rotated key.
//
// On Vercel one deployment answers from several instances, and a per-instance
// random key would make a token issued by one instance fail on the next. So the
// demo derives a key from the deployment's own public URL — stable across the
// instances of one deployment, different for every deployment, and not a secret
// committed to the repository. Setting the real env var overrides it, and any
// deployment handling real orders MUST set it.
const DERIVED_KEYS = [];
function keyOrEphemeral(name) {
  const v = process.env[name];
  if (v && v.trim()) return v.trim();
  // Remember the fallback so /api/v1/health can report the key as unset
  // without ever reading — let alone returning — its value.
  DERIVED_KEYS.push(name);
  if (ON_VERCEL) {
    const anchor = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL || 'hb-demo';
    console.warn(`[config] ${name} 未設定，示範站以部署網址推導金鑰。正式環境必須設定真正的金鑰。`);
    return crypto.createHash('sha256').update(`hb-demo:${name}:${anchor}`).digest('hex');
  }
  const generated = crypto.randomBytes(32).toString('hex');
  console.warn(`[config] ${name} 未設定，本次啟動使用臨時隨機金鑰（重啟後失效）。正式環境必須設定。`);
  return generated;
}

// Receipt images only. The database itself lives in Supabase (DATABASE_URL);
// nothing durable is kept on disk any more. Serverless filesystems are
// read-only apart from /tmp, so on Vercel uploads land there and disappear on
// a cold start — acceptable for the demo, replaced by object storage later.
const defaultUploadDir = ON_VERCEL
  ? '/tmp/hb-prototype/uploads'
  : path.join(__dirname, '..', '..', 'data', 'uploads');

module.exports = {
  onVercel: ON_VERCEL,
  port: Number(process.env.PORT || 3000),
  // 哪幾把簽章金鑰是推導出來的（＝環境變數沒設）。健檢用，只回報名稱不回報值。
  derivedKeys: DERIVED_KEYS,
  // Supabase → Connect → Transaction pooler (port 6543). Read by lib/db.js
  // straight from the environment; exposed here only so startup can tell the
  // operator it is missing instead of failing on the first query.
  databaseUrl: process.env.DATABASE_URL || '',
  uploadDir: path.resolve(process.env.UPLOAD_DIR || defaultUploadDir),
  // 後台登入的共用密碼。刻意沒有預設值也沒有推導 fallback —— 沒設就是任何人
  // 都登不進去（fail closed）。這是 LIFF ID Token 上線前的過渡措施，
  // 因為雛型的 /auth/login 只比對 line_user_id，而那支 API 是公開的。
  adminLoginPassword: (process.env.ADMIN_LOGIN_PASSWORD || '').trim(),
  // LINE Login channel ID（買家 LIFF 的 ID Token 就是用它核發的）。
  // 沒設的話買家 API 一律 503 —— 同樣是 fail closed，不會退化成不驗身分。
  lineLoginChannelId: (process.env.LINE_LOGIN_CHANNEL_ID || '').trim(),
  // 後台的 LINE 登入：同一個 LINE Login channel 底下另開一個 LIFF app，
  // Endpoint URL 指向後台首頁。LIFF ID 不是機密（本來就會出現在網頁上）。
  adminLiffId: (process.env.ADMIN_LIFF_ID || '').trim(),
  // 買家前台的 LIFF 網址，通知文案裡的「點這裡」用。LIFF ID 不是機密（客人分享出去的連結就是它）。
  // 換 LIFF app 時設 BUYER_LIFF_URL 覆蓋；沒設就用目前正式的那一個。
  buyerLiffUrl: (process.env.BUYER_LIFF_URL || 'https://liff.line.me/2011699944-c5n725TF').trim().replace(/\/+$/, ''),
  // 共用密碼入口是 LINE 登入之前的過渡措施。LINE 登入確認可用後設成 off，
  // 後台就只剩 LINE 一扇門。預設開著，免得部署當下兩扇門都打不開。
  adminPasswordLogin: !/^(off|false|0|no)$/i.test((process.env.ADMIN_PASSWORD_LOGIN || '').trim()),
  // 通知佇列：n8n 取件時要帶的共用金鑰，以及後端排隊後戳 n8n 的網址。
  // 兩者都沒設也不影響出貨 —— 通知會留在佇列裡等人來拿。
  notifyToken: (process.env.NOTIFY_SHARED_SECRET || '').trim(),
  // Vercel Cron 打排程路由時帶 Authorization: Bearer <CRON_SECRET>（Vercel 自動附上）。沒設就只認 X-Notify-Token。
  cronSecret: (process.env.CRON_SECRET || '').trim(),
  notifyHookUrl: (process.env.NOTIFY_HOOK_URL || '').trim(),
  // Supabase Storage：客人照片的私有存放處。service key 只在伺服器端。
  supabaseUrl: (process.env.SUPABASE_URL || '').trim(),
  supabaseServiceKey: (process.env.SUPABASE_SERVICE_KEY || '').trim(),
  supabaseBucket: (process.env.SUPABASE_BUCKET || 'cart-images').trim(),
  // 綠界（ECPay）的特店編號與 HashKey／HashIV 不放環境變數：店主在後台「金流設定」填，
  // 存在 Supabase Vault（見 lib/ecpay.js、009_ecpay.sql）。這裡只留回調網址：
  // 綠界付款完成後要打回來的公開網址。沒設就用 Vercel 的正式網域推出來。
  ecpayReturnUrl: (process.env.ECPAY_RETURN_URL || '').trim()
    || (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}/api/v1/ecpay/return` : ''),
  // 2026-12-21（第 4 輪）：綠界物流要打回來的公開網址（電子地圖選好門市、物流狀態回傳）。
  // 只要網域（例如 https://xxx.vercel.app），後面的路徑後端自己接。沒設就用 Vercel 的正式網域。
  logisticsReplyBase: ((process.env.LOGISTICS_REPLY_BASE || '').trim()
    || (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '')).replace(/\/+$/, ''),
  qrSigningKey: keyOrEphemeral('QR_SIGNING_KEY'),
  sessionSigningKey: keyOrEphemeral('SESSION_SIGNING_KEY'),
  defaultFxRate: Number(process.env.FX_JPY_TWD || 0.215),
};

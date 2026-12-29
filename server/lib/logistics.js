'use strict';
/**
 * 綠界物流（C2C 超商店到店、取貨不付款）（2026-12-21 第 4 輪，029）。
 *
 * 這個檔案只管「跟綠界講話」和「物流規則」：檢查碼（物流是 MD5）、金鑰、設定、
 * 電子地圖、建立寄件單、列印、補查、狀態代碼對照。路由在 routes/logistics.js。
 *
 * 金鑰：跟金流一樣存 Supabase Vault（ecpay_logistics_<env>_hash_key／_hash_iv），
 * logistics_credentials 只放特店編號、末四碼、驗證結果。物流沒填金鑰 = 沿用金流同一個環境那一組
 * （周的正式特店物流金鑰可能跟金流相同）。完整金鑰不會離開這個檔案。
 *
 * 環境：settings.logistics_env = 'stage' | 'live'（沒設是 stage），跟金流的 ecpay_env 分開。
 */
const crypto = require('node:crypto');
const db = require('./db');
const config = require('./config');
const ecpay = require('./ecpay');

const ENVS = ['stage', 'live'];
const BASE = {
  stage: 'https://logistics-stage.ecpay.com.tw',
  live: 'https://logistics.ecpay.com.tw',
};
const PATHS = {
  map: '/Express/map',
  create: '/Express/Create',
  query: '/Helper/QueryLogisticsTradeInfo/V2',
};

// ---- 品牌（C2C 物流子類型）-------------------------------------------------

/** 子類型 → 給人看的品牌名（寫進 members.cvs_brand，跟手動輸入的「7-11／全家」同一種寫法）、列印頁。 */
const BRANDS = {
  UNIMARTC2C: { brand: '7-11', label: '7-ELEVEN 交貨便', print: '/Express/PrintUniMartC2COrderInfo', needsValidation: true,
    track: 'https://eservice.7-11.com.tw/e-tracking/search.aspx' },
  FAMIC2C: { brand: '全家', label: '全家店到店', print: '/Express/PrintFAMIC2COrderInfo', needsValidation: false,
    track: 'https://fmec.famiport.com.tw/FP_Entrance/QueryBox' },
  HILIFEC2C: { brand: '萊爾富', label: '萊爾富店到店', print: '/Express/PrintHILIFEC2COrderInfo', needsValidation: false,
    track: 'https://www.hilife.com.tw/serviceInfo_search.aspx' },
};
const SUBTYPES = Object.keys(BRANDS);

/** 前台可能送子類型（UNIMARTC2C）或品牌名（7-11、全家…），都接。 */
function subtypeOf(v) {
  const s = String(v || '').trim();
  if (BRANDS[s.toUpperCase()]) return s.toUpperCase();
  const lower = s.toLowerCase().replace(/[\s-]/g, '');
  const alias = { '711': 'UNIMARTC2C', '7eleven': 'UNIMARTC2C', unimart: 'UNIMARTC2C', '全家': 'FAMIC2C', family: 'FAMIC2C',
    familymart: 'FAMIC2C', fami: 'FAMIC2C', '萊爾富': 'HILIFEC2C', hilife: 'HILIFEC2C' };
  return alias[lower] || null;
}

/**
 * 已經停止服務的品牌（綠界物流貨態代碼表異動歷程 2026-06-04：OK 超商 C2C 於 2026/7/1 終止服務）。
 * 前台、舊設定、舊會員資料還帶 OK 的 → 回這句話（BRAND_ENDED），不要當成一般的「沒開放」。
 */
const ENDED_MSG = 'OK 超商店到店已在 2026/7/1 停止服務，請改選 7-11、全家或萊爾富';
function endedBrand(v) {
  const lower = String(v || '').trim().toLowerCase().replace(/[\s-]/g, '');
  return ['okmartc2c', 'ok', 'okmart', 'ok超商', 'ok便利商店'].includes(lower);
}

// ---- 檢查碼（CheckMacValue，物流是 MD5）------------------------------------
// 規則跟金流一樣（排序、夾 HashKey／HashIV、PHP urlencode、轉小寫），只有最後的雜湊換成 MD5。

function checkMac(params, hashKey, hashIv) {
  const body = Object.keys(params).filter((k) => k !== 'CheckMacValue').sort(ecpay.byKey)
    .map((k) => `${k}=${params[k] ?? ''}`).join('&');
  const raw = `HashKey=${hashKey}&${body}&HashIV=${hashIv}`;
  return crypto.createHash('md5').update(ecpay.ecpayUrlEncode(raw), 'utf8').digest('hex').toUpperCase();
}

function verifyMac(params, hashKey, hashIv) {
  const got = Buffer.from(String(params.CheckMacValue || '').toUpperCase());
  const want = Buffer.from(checkMac(params, hashKey, hashIv));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// ---- 設定 --------------------------------------------------------------------

async function settings() {
  const [enabled, env, brandsRaw, senderName, senderPhone] = await Promise.all([
    db.setting('logistics_enabled', ''), db.setting('logistics_env', ''), db.setting('logistics_brands', ''),
    db.setting('logistics_sender_name', ''), db.setting('logistics_sender_cellphone', ''),
  ]);
  let brands = SUBTYPES;
  if (brandsRaw) {
    try { const list = JSON.parse(brandsRaw); if (Array.isArray(list)) brands = SUBTYPES.filter((s) => list.includes(s)); } catch { /* 壞掉就全開 */ }
  }
  return {
    enabled: enabled === 'on',
    env: env === 'live' ? 'live' : 'stage',
    brands,
    sender_name: senderName || '',
    sender_cellphone: senderPhone || '',
  };
}

/** 029 跑了沒有（看 logistics_shipments 在不在）。沒跑之前物流開關打不開、買家端完全不碰新表。 */
async function ready() {
  const r = await db.one("SELECT 1 AS ok FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'logistics_shipments'");
  return !!r;
}

/** 物流有沒有在用：開關打開而且 029 跑過。 */
async function active() {
  const s = await settings();
  if (!s.enabled) return null;
  if (!(await ready())) return null;
  return s;
}

// ---- 金鑰 --------------------------------------------------------------------

const secretName = (env, part) => `ecpay_logistics_${env}_${part}`;

async function credentialRow(env) {
  return db.one('SELECT * FROM logistics_credentials WHERE env = ?', env);
}

/**
 * 完整金鑰。物流自己有填就用物流的，沒填就沿用金流同一個環境那一組（source = 'payment'）。
 * 回傳 null = 兩邊都沒有。
 */
async function credentials(env) {
  const row = await credentialRow(env).catch(() => null);
  if (row) {
    const [hashKey, hashIv] = await Promise.all([ecpay.readSecret(secretName(env, 'hash_key')), ecpay.readSecret(secretName(env, 'hash_iv'))]);
    if (hashKey && hashIv) return { env, merchantId: row.merchant_id, hashKey, hashIv, source: 'logistics', verified: !!row.verify_ok };
  }
  const pay = await ecpay.credentials(env);
  return pay ? { ...pay, source: 'payment' } : null;
}

async function saveCredentials(env, { merchantId, hashKey, hashIv, verifyOk, verifyMsg }, actor) {
  await db.tx(async () => {
    await ecpay.writeSecret(secretName(env, 'hash_key'), hashKey);
    await ecpay.writeSecret(secretName(env, 'hash_iv'), hashIv);
    await db.run(
      `INSERT INTO logistics_credentials (env, merchant_id, key_last4, iv_last4, verified_at, verify_ok, verify_msg, updated_by, updated_at)
       VALUES (?,?,?,?,now(),?,?,?,now())
       ON CONFLICT (env) DO UPDATE SET merchant_id = excluded.merchant_id, key_last4 = excluded.key_last4,
         iv_last4 = excluded.iv_last4, verified_at = now(), verify_ok = excluded.verify_ok, verify_msg = excluded.verify_msg,
         updated_by = excluded.updated_by, updated_at = now()`,
      env, merchantId, ecpay.last4(hashKey), ecpay.last4(hashIv), !!verifyOk, verifyMsg || null, actor);
  });
}

/** 改回「沿用金流的金鑰」：刪掉物流自己那一組。 */
async function clearCredentials(env) {
  await db.tx(async () => {
    await db.run('DELETE FROM logistics_credentials WHERE env = ?', env);
    await db.run('DELETE FROM vault.secrets WHERE name IN (?, ?)', secretName(env, 'hash_key'), secretName(env, 'hash_iv'));
  });
}

/** 後台看的樣子：沒有完整金鑰。 */
async function credentialShape(env) {
  const row = await credentialRow(env).catch(() => null);
  if (row) {
    return { source: 'logistics', merchant_id: row.merchant_id, key_last4: row.key_last4, iv_last4: row.iv_last4,
      verify_ok: !!row.verify_ok, verify_msg: row.verify_msg || null, verified_at: row.verified_at || null };
  }
  const pay = await ecpay.credentialRow(env);
  return pay ? { source: 'payment', merchant_id: pay.merchant_id, key_last4: pay.key_last4, iv_last4: pay.iv_last4,
    verify_ok: null, verify_msg: '沿用金流設定的金鑰', verified_at: null } : { source: null };
}

// ---- 跟綠界講話 --------------------------------------------------------------

const parseEncoded = (text) => Object.fromEntries(new URLSearchParams(String(text || '').trim()));

async function postForm(env, path, params, { timeout = 10000 } = {}) {
  let res;
  try {
    res = await fetch(BASE[env] + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(timeout),
    });
  } catch {
    throw Object.assign(new Error('暫時連不上綠界物流，請稍後再試'), { code: 'LOGISTICS_UNREACHABLE', status: 502 });
  }
  if (!res.ok) throw Object.assign(new Error(`綠界物流回 HTTP ${res.status}`), { code: 'LOGISTICS_HTTP', status: 502 });
  return res.text();
}

/** 新的 MerchantTradeNo：前綴 + 台灣時間 12 碼 + 隨機，共 20 碼英數。 */
function newTradeNo(prefix) {
  const t = ecpay.taipeiStamp().replace(/\D/g, '').slice(2);
  const n = 20 - prefix.length - t.length;
  const rand = crypto.randomBytes(12).toString('base64').replace(/[^A-Za-z0-9]/g, '').padEnd(n, '0').slice(0, n);
  return `${prefix}${t}${rand}`;
}

const replyUrl = (path) => (config.logisticsReplyBase ? `${config.logisticsReplyBase}${path}` : '');
const MAP_REPLY_PATH = '/api/v1/logistics/map-reply';
const STATUS_REPLY_PATH = '/api/v1/logistics/status-reply';

// ---- 電子地圖 ----------------------------------------------------------------
//
// 綠界的 ExtraData 只有 20 個字，放不下會員和回跳頁。所以：
//   session_id（= MerchantTradeNo，20 碼）存在 logistics_map_sessions（會員、回跳頁、有效期、只能用一次），
//   ExtraData 放 session_id 的 HMAC（用 SESSION_SIGNING_KEY），回來時兩個都要對得上。

const MAP_TTL_MS = 30 * 60_000;

function mapSig(sessionId) {
  return crypto.createHmac('sha256', config.sessionSigningKey).update(`lgmap:${sessionId}`).digest('base64url').slice(0, 20);
}

function mapSigOk(sessionId, extra) {
  const a = Buffer.from(String(extra || ''));
  const b = Buffer.from(mapSig(sessionId));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** 回跳頁白名單：前台只送一個代號，網址由後端組（不收任意網址，免得被拿去轉址到別的網站）。 */
const RETURN_TO = ['checkout', 'ship', 'profile', 'cart', 'orders'];

/**
 * 前台也可以直接給完整的回跳網址（return_url，前台 #34 的做法）。只收白名單：
 * 買家 LIFF 網址（BUYER_LIFF_URL，例如 https://liff.line.me/{liffId}）開頭的，
 * 或環境變數 BUYER_RETURN_ORIGINS（逗號分隔的網域，例如前台的 Vercel 網址）。其他一律拒絕，免得被拿去轉址到別的網站。
 */
function returnUrlAllowed(url) {
  let u;
  try { u = new URL(String(url)); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  const liff = new URL(config.buyerLiffUrl);
  if (u.origin === liff.origin && (u.pathname === liff.pathname || u.pathname.startsWith(liff.pathname + '/'))) return true;
  const extra = String(process.env.BUYER_RETURN_ORIGINS || '').split(',').map((x) => x.trim().replace(/\/+$/, '')).filter(Boolean);
  return extra.includes(u.origin);
}

/** 失敗原因 → 給客人看的一句話（cvs_msg）。 */
const FAIL_MSG = {
  expired: '選門市的時間太久了，請再選一次',
  already_used: '這次的門市已經選過了，請重新整理看看',
  no_store: '沒有選到門市，請再選一次',
  error: '系統忙碌中，請稍後再選一次',
};
const failMsg = (reason) => FAIL_MSG[reason] || '門市沒有選成功，請再試一次';

/** returnTo 是白名單代號（checkout…）或完整網址（已在開地圖時檢查過）。 */
function returnUrl(returnTo, result, reason) {
  const extra = result === 'ok' ? { cvs: 'ok' } : { cvs: 'fail', reason: reason || 'error', cvs_msg: failMsg(reason) };
  if (returnTo && /^https:\/\//.test(returnTo) && returnUrlAllowed(returnTo)) {
    const u = new URL(returnTo);
    for (const k of ['cvs', 'reason', 'cvs_msg']) u.searchParams.delete(k);
    for (const [k, v] of Object.entries(extra)) u.searchParams.set(k, v);
    return u.toString();
  }
  const key = RETURN_TO.includes(returnTo) ? returnTo : 'checkout';
  return `${config.buyerLiffUrl}?${new URLSearchParams({ path: key, ...extra }).toString()}`;
}

function mapForm(creds, { sessionId, subtype, device = '1' }) {
  return {
    action: BASE[creds.env] + PATHS.map,
    method: 'POST',
    fields: {
      MerchantID: creds.merchantId,
      MerchantTradeNo: sessionId,
      LogisticsType: 'CVS',
      LogisticsSubType: subtype,
      IsCollection: 'N',
      ServerReplyURL: replyUrl(MAP_REPLY_PATH),
      ExtraData: mapSig(sessionId),
      Device: device,
    },
  };
}

// ---- 姓名、電話規則 ------------------------------------------------------------

/** 綠界：收件人／寄件人姓名中文 2～5 字、或英文 4～10 字（不能有數字、符號）。 */
const NAME_RULE = '中文 2～5 個字，或英文 4～10 個字母（不能有數字、符號、空白）';
function nameOk(v) {
  const s = String(v || '').trim();
  return /^[\u4e00-\u9fff]{2,5}$/.test(s) || /^[A-Za-z]{4,10}$/.test(s);
}
const cellOk = (v) => /^09\d{8}$/.test(String(v || ''));

// ---- 建立寄件單 --------------------------------------------------------------

/**
 * 呼叫 Express/Create。回 { ok, data, message }：
 *   成功：綠界回「1|AllPayLogisticsID=…&CVSPaymentNo=…&…」，data 是解析後的欄位（已驗檢查碼）
 *   失敗：「0|錯誤訊息」或其他，message 是綠界的原話
 */
async function create(creds, p) {
  const params = {
    MerchantID: creds.merchantId,
    MerchantTradeNo: p.logisticsId,
    MerchantTradeDate: ecpay.taipeiStamp(),
    LogisticsType: 'CVS',
    LogisticsSubType: p.subtype,
    GoodsAmount: String(p.goodsAmount),
    IsCollection: 'N',
    GoodsName: p.goodsName,
    SenderName: p.senderName,
    SenderCellPhone: p.senderCellphone,
    ReceiverName: p.receiverName,
    ReceiverCellPhone: p.receiverCellphone,
    ReceiverStoreID: p.receiverStoreId,
    ServerReplyURL: replyUrl(STATUS_REPLY_PATH),
    LogisticsC2CReplyURL: replyUrl(STATUS_REPLY_PATH),
    Remark: p.remark || '',
  };
  params.CheckMacValue = checkMac(params, creds.hashKey, creds.hashIv);
  const text = String(await postForm(creds.env, PATHS.create, params)).trim();
  const bar = text.indexOf('|');
  const head = bar >= 0 ? text.slice(0, bar) : '';
  const rest = bar >= 0 ? text.slice(bar + 1) : text;
  if (head !== '1') return { ok: false, message: (rest || text || '綠界沒有回應內容').slice(0, 200) };
  const data = parseEncoded(rest);
  if (data.CheckMacValue && !verifyMac(data, creds.hashKey, creds.hashIv)) {
    return { ok: false, message: '綠界回傳的檢查碼對不上（金鑰可能不正確）', suspicious: true };
  }
  if (!data.AllPayLogisticsID) return { ok: false, message: (data.RtnMsg || '綠界沒有回物流單號').slice(0, 200) };
  return { ok: true, data };
}

// ---- 補查 --------------------------------------------------------------------

async function query(creds, allPayLogisticsId) {
  const params = {
    MerchantID: creds.merchantId,
    AllPayLogisticsID: allPayLogisticsId,
    TimeStamp: String(Math.floor(Date.now() / 1000)),
  };
  params.CheckMacValue = checkMac(params, creds.hashKey, creds.hashIv);
  const data = parseEncoded(await postForm(creds.env, PATHS.query, params, { timeout: 8000 }));
  if (data.CheckMacValue && !verifyMac(data, creds.hashKey, creds.hashIv)) {
    throw Object.assign(new Error('綠界回傳的檢查碼對不上'), { code: 'LOGISTICS_BAD_MAC', status: 502 });
  }
  return data;
}

/**
 * 用一筆不存在的物流單號問綠界，看金鑰對不對。
 * 回 { ok: true|false|null, message }：null = 判斷不出來（照樣存，但標「未驗證」）。
 */
// 2026-12-29（總指揮實測 stage）：綠界拿不存在的物流單號去查，不管金鑰對錯一律回 HTTP 500，
// 所以查詢常常判斷不出來。判斷不出來時講白話，第一次建寄件單成功（回傳的檢查碼也驗過）時再自動標成已驗證。
const VERIFY_LATER = '綠界目前無法用查詢驗證金鑰，第一次建立寄件單時會自動確認';

async function verifyCredentials(creds) {
  let text;
  try {
    const params = { MerchantID: creds.merchantId, AllPayLogisticsID: '1', TimeStamp: String(Math.floor(Date.now() / 1000)) };
    params.CheckMacValue = checkMac(params, creds.hashKey, creds.hashIv);
    text = String(await postForm(creds.env, PATHS.query, params, { timeout: 8000 }));
  } catch (e) {
    if (e.code === 'LOGISTICS_UNREACHABLE') return { ok: null, message: '暫時連不上綠界物流，金鑰先存起來，第一次建立寄件單時會自動確認' };
    return { ok: null, message: VERIFY_LATER };            // HTTP 500 之類
  }
  const data = parseEncoded(text);
  if (data.CheckMacValue) {
    return verifyMac(data, creds.hashKey, creds.hashIv)
      ? { ok: true, message: '綠界物流驗證通過' }
      : { ok: false, message: '綠界回傳的檢查碼對不上：HashKey 或 HashIV 不正確' };
  }
  const msg = String(data.RtnMsg || data.ErrorMessage || text).slice(0, 100);
  if (/CheckMacValue|檢查碼/i.test(msg)) return { ok: false, message: 'HashKey 或 HashIV 不正確（綠界：檢查碼驗證失敗）' };
  if (/MerchantID|特店/i.test(msg)) return { ok: false, message: `特店編號不正確或沒有開通物流（綠界：${msg}）` };
  return { ok: null, message: VERIFY_LATER };             // 查無此單之類：看不出金鑰對錯
}

/**
 * 建寄件單之後回寫金鑰的驗證結果（只對物流自己填的那組；沿用金流的不動）：
 *   成功而且回傳的檢查碼驗過 → 已驗證；綠界說檢查碼錯 → 驗證失敗。其他失敗（門市、收件人）跟金鑰無關，不動。
 */
async function markVerified(creds, result) {
  if (!creds || creds.source !== 'logistics') return;
  let ok = null;
  let msg = null;
  if (result.ok) { ok = true; msg = '第一次建立寄件單成功，金鑰已確認'; }
  else if (result.suspicious || /CheckMacValue|檢查碼/i.test(String(result.message || ''))) {
    ok = false; msg = 'HashKey 或 HashIV 不正確（建立寄件單時綠界說檢查碼驗證失敗）';
  }
  if (ok === null) return;
  await db.run(
    `UPDATE logistics_credentials SET verify_ok = ?, verify_msg = ?, verified_at = now()
      WHERE env = ? AND merchant_id = ? AND (verify_ok IS DISTINCT FROM ? OR verify_msg IS DISTINCT FROM ?)`,
    ok, msg, creds.env, creds.merchantId, ok, msg).catch((e) => console.warn('[logistics] 金鑰驗證結果寫不進去：', e.message));
}

// ---- 列印 --------------------------------------------------------------------

/** 一個品牌一張表單；多筆用逗號串（綠界 C2C 列印頁支援一次多筆）。 */
function printForms(creds, rows) {
  const by = new Map();
  for (const r of rows) {
    if (!BRANDS[r.subtype] || !r.allpay_logistics_id) continue;
    if (!by.has(r.subtype)) by.set(r.subtype, []);
    by.get(r.subtype).push(r);
  }
  const forms = [];
  for (const [subtype, list] of by) {
    const b = BRANDS[subtype];
    const fields = {
      MerchantID: creds.merchantId,
      AllPayLogisticsID: list.map((r) => r.allpay_logistics_id).join(','),
      CVSPaymentNo: list.map((r) => r.cvs_payment_no || '').join(','),
    };
    if (b.needsValidation) fields.CVSValidationNo = list.map((r) => r.cvs_validation_no || '').join(',');
    fields.CheckMacValue = checkMac(fields, creds.hashKey, creds.hashIv);
    forms.push({ subtype, brand: b.brand, label: b.label, count: list.length,
      logistics_ids: list.map((r) => r.logistics_id), action: BASE[creds.env] + b.print, method: 'POST', fields });
  }
  return forms;
}

// ---- 物流狀態代碼 → 我們的階段 ---------------------------------------------------
//
// 依綠界官方「物流貨態代碼表」（developers.ecpay.com.tw/logistics_status/，異動歷程最新 2026-11-11），
// 總指揮 2026-12-21 核對。7-11 是 20xx、全家是 30xx、萊爾富混用，另有 4xxx／5xxx／7xxx／9999 的共用代碼。
//   shipped    賣家已寄件／物流中心驗收 → 訂單已出貨
//   arrived    包裹到取件門市（含重新配達）→ 通知客人取貨
//   picked_up  客人取件 → 訂單已送達
//   returned   逾期未領、退回、銷毀 → 通知店主
//   exception  遺失、門市關轉、賣家逾期未出貨、包裝異常、建立失敗、訂單取消 → 通知店主，訂單不動
// 對不到代碼時再看綠界給的中文（RtnMsg）判斷；都對不到的記成 info（只留紀錄，不動訂單）。

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => String(a + i));
const CODE_MAP = {
  shipped: ['2068', '2030', '3024', '3032'],
  arrived: ['2063', '2073', '3018', '3029', '2098'],
  picked_up: ['2067', '3022'],
  returned: ['2074', '2072', '2069', '2070', '3019', '3020', '3025',
    '2065', '2075', '2076', '2077', '2078', ...range(2079, 2089), '2092', '2093', '3021', '3023', '4002', '7035'],
  exception: ['2042', '7006', '7007', '7018', '7020', '5002',          // 遺失
    '2037', '2104', '7011', '7032', '2016', '2026',                    // 門市關轉，請重選門市
    '7013', '2036',                                                    // 超過驗收期限，賣家未出貨
    '2048', '2061', '2094', '5009', '7008', '7009', '7010', '7016', '2033', '2034', // 包裝或包裹異常
    '4444',                                                            // 建立失敗
    '9999'],                                                           // 訂單取消
};

/** exception 的細項（給店主看的標題）。 */
const EXCEPTION_KIND = {
  lost: [['2042', '7006', '7007', '7018', '7020', '5002'], '包裹遺失'],
  store: [['2037', '2104', '7011', '7032', '2016', '2026'], '取件門市關轉，要請客人重選門市'],
  overdue: [['7013', '2036'], '超過驗收期限，賣家還沒寄件'],
  package: [['2048', '2061', '2094', '5009', '7008', '7009', '7010', '7016', '2033', '2034'], '包裝或包裹異常'],
  failed: [['4444'], '綠界建立物流單失敗'],
  cancelled: [['9999'], '物流訂單已取消'],
};
function exceptionLabel(code) {
  for (const [list, label] of Object.values(EXCEPTION_KIND)) if (list.includes(String(code))) return label;
  return '物流異常';
}

function categorize(code, msg) {
  const c = String(code || '');
  for (const [cat, list] of Object.entries(CODE_MAP)) if (list.includes(c)) return cat;
  const m = String(msg || '');
  if (/取件成功|成功取件|已取件|取貨成功|已取貨/.test(m)) return 'picked_up';
  if (/遺失|關轉|閉店|重選門市|異常|破損/.test(m)) return 'exception';
  if (/退回|退貨|未取|未領|逾期|銷毀/.test(m)) return 'returned';
  if (/配達|到店|已到門市|到達門市|抵達門市/.test(m)) return 'arrived';
  if (/寄件|收件|驗收成功|物流中心/.test(m)) return 'shipped';
  return 'info';
}

/** 寄件單的階段（只往前走；退回是另一條路）。 */
const RANK = { creating: 0, failed: 0, created: 1, shipped: 2, arrived: 3, picked_up: 4, returned: 5, cancelled: 5 };

/** 給買家看的狀態（沿用合約 shipments[].status 的四個值）。 */
const BUYER_STATUS = { created: 'created', shipped: 'shipped', arrived: 'arrived_store', picked_up: 'picked_up', returned: 'returned' };
const STATUS_ZH = {
  creating: '寄件單建立中', failed: '寄件單建立失敗', created: '寄件單已建立，等店家寄出', shipped: '已寄出，運送中',
  arrived: '已到門市，可以取貨', picked_up: '已取貨', returned: '已退回店家', cancelled: '已取消',
};

/**
 * 出貨申請改了寄送地點時，這張單新的門市快照：
 *   超商、而且就是會員用地圖選的那一家（沿用預設、或店號一樣）→ 地圖的門市；其他（宅配、手打的門市）→ null。
 */
function destForPickup(member, p) {
  if (!p || p.type !== 'cvs' || !member || !member.cvs_map_at || !member.cvs_subtype || !member.cvs_store_id) return null;
  if (!p.from_default && String(p.store_id || '') !== String(member.cvs_store_id)) return null;
  return { subtype: member.cvs_subtype, store_id: member.cvs_store_id, store_name: member.cvs_store_name, addr: member.cvs_addr || null };
}

module.exports = {
  destForPickup,
  ENVS, BASE, PATHS, BRANDS, SUBTYPES, subtypeOf, checkMac, verifyMac,
  settings, ready, active,
  credentials, credentialRow, saveCredentials, clearCredentials, credentialShape,
  parseEncoded, newTradeNo, replyUrl, MAP_REPLY_PATH, STATUS_REPLY_PATH,
  MAP_TTL_MS, mapSig, mapSigOk, RETURN_TO, returnUrl, returnUrlAllowed, failMsg, mapForm,
  NAME_RULE, nameOk, cellOk,
  create, query, verifyCredentials, markVerified, VERIFY_LATER, printForms,
  CODE_MAP, categorize, exceptionLabel, RANK, BUYER_STATUS, STATUS_ZH, ENDED_MSG, endedBrand,
};

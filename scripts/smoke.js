'use strict';
/**
 * End-to-end smoke test. Boots the server against the PGlite harness (a real
 * Postgres speaking the wire protocol, same as Supabase) on freshly reset demo
 * data, and walks the acceptance conditions that matter most in README §4.
 *
 *   node scripts/pg-harness.mjs        # in another terminal, then
 *   DATABASE_URL=… npm run smoke
 *
 * With no DATABASE_URL set it starts a harness of its own. It never touches
 * the production Supabase project.
 */
const { spawn, spawnSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const PORT = 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const ROOT = path.join(__dirname, '..');

/**
 * 假的 Supabase Storage：照 Supabase 的 REST 介面回應（上傳、批次簽名網址），
 * 讓驗收真的走過 lib/storage.js 的程式路徑。路徑含 failfail 的上傳會回 500，
 * 用來驗「照片存不下來時不建品項」。
 */
const http = require('node:http');
const storageMock = { objects: new Map(), requests: [] };
function startStorageMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        storageMock.requests.push({ method: req.method, url: req.url, apikey: req.headers.apikey, auth: req.headers.authorization });
        const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
        const sign = /^\/storage\/v1\/object\/sign\/cart-images$/.exec(req.url);
        const up = /^\/storage\/v1\/object\/cart-images\/(.+)$/.exec(req.url);
        if (req.method === 'POST' && sign) {
          const { expiresIn, paths } = JSON.parse(body.toString() || '{}');
          storageMock.lastExpiresIn = expiresIn;
          return send(200, paths.map((p) => storageMock.objects.has(p)
            ? { path: p, signedURL: `/object/sign/cart-images/${p}?token=t${expiresIn}`, error: null }
            : { path: p, signedURL: null, error: 'Object not found' }));
        }
        if (req.method === 'POST' && up) {
          const key = decodeURIComponent(up[1]);
          if (key.includes('failfail')) return send(500, { error: 'boom' });
          storageMock.objects.set(key, body);
          return send(200, { Key: `cart-images/${key}` });
        }
        send(404, { error: 'not found' });
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}
let STORAGE_MOCK_URL = '';

// 第 4 輪物流：假綠界的狀態檔（補查要回的代碼）和建單紀錄
const LG_STATE_FILE = path.join(require('node:os').tmpdir(), `smoke-lg-state-${process.pid}.json`);
const LG_LOG_FILE = path.join(require('node:os').tmpdir(), `smoke-lg-log-${process.pid}.jsonl`);

/** PGlite serves one connection at a time, hence DB_POOL_MAX=1. */
const envFor = (databaseUrl) => ({
  ...process.env,
  PORT: String(PORT),
  DATABASE_URL: databaseUrl,
  DB_POOL_MAX: '1',
  // harness 一次只服務一條連線；伺服器閒置的連線 200ms 就還，測試直連資料庫（sqlq）才不用排隊等 10 秒
  DB_IDLE_MS: '200',
  QR_SIGNING_KEY: 'smoke-test-signing-key',
  SESSION_SIGNING_KEY: 'smoke-test-session-key',
  ADMIN_LOGIN_PASSWORD: 'smoke-admin-password-0123456789',
  LINE_LOGIN_CHANNEL_ID: '2011699944',
  // 後台 LINE 登入。LINE 的驗證端點由 scripts/line-verify-mock.cjs 換成假資料。
  ADMIN_LIFF_ID: '2011699944-smokeAdm',
  // 綠界的查詢 API（後台驗證金鑰用）由 scripts/ecpay-mock.cjs 換成假資料。
  // 綠界物流（建寄件單、補查）由 scripts/ecpay-logistics-mock.cjs 換成假資料（第 4 輪）。
  NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts', 'line-verify-mock.cjs')} --require ${path.join(ROOT, 'scripts', 'ecpay-mock.cjs')} --require ${path.join(ROOT, 'scripts', 'ecpay-logistics-mock.cjs')}`,
  LOGISTICS_REPLY_BASE: 'https://smoke.example',
  LOGISTICS_MOCK_STATE: LG_STATE_FILE,
  LOGISTICS_MOCK_LOG: LG_LOG_FILE,
  SUPABASE_URL: STORAGE_MOCK_URL,
  SUPABASE_SERVICE_KEY: 'smoke-supabase-secret',
  // 綠界的金鑰改存資料庫（Vault），由測試在後台「金流設定」填。這裡只給回調網址。
  ECPAY_RETURN_URL: 'https://smoke.example/api/v1/ecpay/return',
  NOTIFY_SHARED_SECRET: 'smoke-notify-secret',
  CRON_SECRET: 'smoke-cron-secret',
  // NOTIFY_HOOK_URL 刻意不設：驗證「沒接 n8n 也照常出貨」
  FX_JPY_TWD: '0.215',
});

/** Start scripts/pg-harness.mjs and resolve with the DATABASE_URL it prints. */
function startHarness(port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'pg-harness.mjs')],
      { cwd: ROOT, env: port ? { ...process.env, PG_HARNESS_PORT: String(port) } : process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const timer = setTimeout(() => reject(new Error('harness 啟動逾時')), 120000);
    child.stdout.on('data', (d) => {
      buf += d.toString();
      const m = /DATABASE_URL=(\S+)/.exec(buf);
      if (m) { clearTimeout(timer); resolve({ child, url: m[1] }); }
    });
    child.stderr.on('data', (d) => process.stderr.write(d));
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error(`harness 結束，代碼 ${code}`)); });
  });
}

let passed = 0, failed = 0;
const check = (name, cond, extra) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}${extra ? ' — ' + JSON.stringify(extra) : ''}`); }
};
const section = (t) => console.log(`\n${t}`);

async function api(method, url, { token, body, idem, headers: extra } = {}) {
  const headers = { 'Content-Type': 'application/json', ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (idem) headers['Idempotency-Key'] = idem;
  const res = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json() };
}
const ADMIN_PW = 'smoke-admin-password-0123456789';
const login = async (id) =>
  (await api('POST', '/api/v1/auth/login', { body: { line_user_id: id, password: ADMIN_PW } })).json.data.token;

(async () => {
  const storageSrv = await startStorageMock();
  STORAGE_MOCK_URL = `http://127.0.0.1:${storageSrv.address().port}`;
  let harness = null;
  let databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    harness = await startHarness();
    databaseUrl = harness.url;
    console.log(`[smoke] 已啟動 harness：${databaseUrl}`);
  }

  // --reset wipes the demo tables and re-seeds; the schema itself belongs to
  // supabase/migrations and is already in place.
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js'), '--reset'],
    { cwd: ROOT, env: envFor(databaseUrl), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stderr.on('data', (d) => { const s = d.toString(); if (!/Warning/.test(s)) process.stderr.write(s); });
  for (let i = 0; i < 300; i++) {
    try { await fetch(BASE + '/api/v1/health'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }

  try {
    const owner = await login('U_owner');
    const helper = await login('U_helper1');
    const helper2 = await login('U_helper2');
    const packer = await login('U_packer');
    const buyer = await login('U_buyer1');
    // 先拿好：後面「登入的門」會把本機來源鎖住，之後不能再登入。成員權限那節用它驗升降級。
    const buyer2 = await login('U_buyer2');

    section('F-21 權限（伺服器端強制）');
    check('店主可讀成本清單', (await api('GET', '/api/v1/procurement/expenses', { token: owner })).status === 200);
    check('助手直接呼叫成本 API 回 403', (await api('GET', '/api/v1/procurement/expenses', { token: helper })).status === 403);
    check('理貨直接呼叫成本 API 回 403', (await api('GET', '/api/v1/procurement/expenses', { token: packer })).status === 403);
    check('無 token 被擋下', (await api('GET', '/api/v1/orders/list')).status === 401);

    const boardOwner = (await api('GET', '/api/v1/procurement/board', { token: owner })).json.data;
    const boardHelper = (await api('GET', '/api/v1/procurement/board', { token: helper })).json.data;
    check('店主看得到毛利欄位', 'margin_pct' in boardOwner.rows[0]);
    check('助手看板不含成本/毛利欄位', !('margin_pct' in boardHelper.rows[0]) && !('unit_cost_twd' in boardHelper.rows[0]));
    check('助手看板仍可見售價', 'price_twd' in boardHelper.rows[0]);
    const packing = (await api('GET', '/api/v1/packing/list', { token: packer })).json.data;
    check('理貨看不到售價欄位', packing.length > 0 && !('total_twd' in packing[0]));

    section('F-03 訂單查詢隔離');
    const mine = (await api('GET', '/api/v1/orders/list', { token: buyer })).json.data;
    const allIds = (await api('GET', '/api/v1/orders/list?limit=500', { token: owner })).json.data.map((o) => o.order_id);
    check('買家只查得到自己的訂單',
      mine.length > 0 && mine.length < allIds.length && !mine.some((o) => o.order_id === 'HB2608-005'),
      { mine: mine.length, all: allIds.length });
    check('買家拿到的是合約形狀（含 items / status_log / shipments）',
      mine.every((o) => Array.isArray(o.items) && Array.isArray(o.status_log) && Array.isArray(o.shipments))
      && !('line_user_id' in mine[0]), mine[0]);
    check('買家查他人訂單回 403', (await api('GET', '/api/v1/orders/detail?order_id=HB2608-005', { token: buyer })).status === 403);

    // 品項層級的「部分到貨」：order_items.item_status 跟著採購狀態走
    const itemStatusOf = async (orderId, sku) => {
      const d = (await api('GET', `/api/v1/orders/detail?order_id=${orderId}`, { token: owner })).json.data;
      const it = d.items.find((i) => i.sku === sku);
      return it ? it.item_status : null;
    };
    const quotedOrderWith = async (sku) => {
      const rows = (await api('GET', '/api/v1/orders/list?status=已報價', { token: owner })).json.data;
      const hit = rows.find((o) => o.items.some((i) => i.sku === sku));
      return hit ? hit.order_id : null;
    };

    section('F-08 認領併發（條件更新）');
    const open = boardOwner.rows.find((r) => r.state === 'open');
    const [a, b] = await Promise.all([
      api('POST', '/api/v1/procurement/claim', { token: helper, body: { proc_id: open.proc_id } }),
      api('POST', '/api/v1/procurement/claim', { token: helper2, body: { proc_id: open.proc_id } }),
    ]);
    const wins = [a, b].filter((r) => r.json.ok).length;
    check('同時認領只有一個成功', wins === 1, { a: a.json, b: b.json });
    check('落敗者收到「已被認領」', [a, b].some((r) => r.json.error && r.json.error.code === 'ALREADY_CLAIMED'));
    check('非認領者不可放掉', (await api('POST', '/api/v1/procurement/release', { token: packer, body: { proc_id: open.proc_id } })).status !== 200);

    section('品項狀態（部分到貨在品項層級）');
    const tracked = await quotedOrderWith(open.sku);
    check('認領後品項轉為採買中', tracked && (await itemStatusOf(tracked, open.sku)) === '採買中', { tracked, sku: open.sku });

    section('F-08 回報結果');
    const r1 = await api('POST', '/api/v1/procurement/result', { token: helper, body: { proc_id: open.proc_id, got_qty: open.need_qty + 5 } });
    check('回報數量 ≥ 需求記為買足', r1.json.data.state === 'got' && r1.json.data.got_qty === open.need_qty);
    check('買足後品項轉為已到貨', tracked && (await itemStatusOf(tracked, open.sku)) === '已到貨', { tracked, sku: open.sku });
    const oos = boardOwner.rows.find((r) => r.state === 'claimed');
    if (oos) {
      await api('POST', '/api/v1/procurement/result', { token: owner, body: { proc_id: oos.proc_id, got_qty: 0 } });
      const dash = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
      check('缺貨立即產生店主待辦', dash.todo.some((t) => t.kind === 'out_of_stock'));
    }

    section('F-07 請款：匯率快照與毛利');
    const target = (await api('GET', '/api/v1/procurement/board', { token: owner })).json.data.rows.find((r) => r.state === 'got' && r.receipts === 0)
      || (await api('GET', '/api/v1/procurement/board', { token: owner })).json.data.rows.find((r) => r.state === 'got');
    const ocr = (await api('POST', '/api/v1/procurement/ocr', { token: helper, body: { proc_id: target.proc_id } })).json.data;
    check('OCR 結果標記必須人工確認', ocr.requires_confirmation === true);
    const exp = (await api('POST', '/api/v1/procurement/expense', { token: helper, body: { proc_id: target.proc_id, unit_cost_jpy: 1000, qty: 1 } })).json;
    check('助手可寫入成本', exp.ok);
    check('助手拿不到毛利回傳值', !('margin_pct' in exp.data));
    const ownerExp = (await api('POST', '/api/v1/procurement/expense', { token: owner, body: { proc_id: target.proc_id, unit_cost_jpy: 1000, qty: 1 } })).json.data;
    check('店主看得到毛利率', typeof ownerExp.margin_pct === 'number');
    check('金額 ≤ 0 被拒絕', (await api('POST', '/api/v1/procurement/expense', { token: helper, body: { proc_id: target.proc_id, unit_cost_jpy: 0 } })).status === 400);
    const costBefore = ownerExp.unit_cost_twd;
    await api('POST', '/api/v1/settings/fx', { token: owner, body: { fx_jpy_twd: 0.3 } });
    const after = (await api('GET', '/api/v1/procurement/board', { token: owner })).json.data.rows.find((r) => r.proc_id === target.proc_id);
    check('改匯率後既有紀錄台幣成本不變', Math.abs(after.unit_cost_twd - costBefore) < 0.01, { costBefore, after: after.unit_cost_twd });
    check('助手改匯率回 403', (await api('POST', '/api/v1/settings/fx', { token: helper, body: { fx_jpy_twd: 0.2 } })).status === 403);
    await api('POST', '/api/v1/settings/fx', { token: owner, body: { fx_jpy_twd: 0.215 } });

    section('F-18 掃碼六段攔截');
    const label = (await api('GET', '/api/v1/labels/data?order_ids=HB2608-004', { token: packer })).json.data.labels[0];
    check('標籤內容為純 ASCII', /^[\x20-\x7E]+$/.test(label.payload));
    const v = async (code) => (await api('POST', '/api/v1/scan/verify', { token: packer, body: { code } })).json.data;
    check('1 格式錯誤 → 紅', (await v('隨便一串')).code === 'BAD_FORMAT');
    check('2 查無訂單 → 紅', (await v('HB|HB2608-999|ABCD')).code === 'ORDER_NOT_FOUND');
    check('3 竄改簽章 → 紅', (await v(label.payload.slice(0, -1) + (label.payload.slice(-1) === 'Z' ? 'Y' : 'Z'))).code === 'BAD_SIGNATURE');
    const shipped = (await api('GET', '/api/v1/labels/data?order_ids=HB2608-006', { token: packer })).json.data.labels[0];
    check('4 已出貨 → 黃', (await v(shipped.payload)).code === 'ALREADY_SHIPPED');
    const unpaid = (await api('GET', '/api/v1/labels/data?order_ids=HB2608-007', { token: packer })).json.data.labels[0];
    check('5 未付款 → 黃', (await v(unpaid.payload)).code === 'UNPAID');
    const partial = (await api('GET', '/api/v1/labels/data?order_ids=HB2608-005', { token: packer })).json.data.labels[0];
    check('6 品項未買齊 → 黃', (await v(partial.payload)).code === 'INCOMPLETE_PROCUREMENT');
    const green = await v(label.payload);
    check('全部通過 → 綠', green.level === 'green' && green.code === 'PASS');

    section('F-18 覆寫規則');
    check('理貨覆寫黃燈被擋', (await api('POST', '/api/v1/scan/commit', { token: packer, body: { code: unpaid.payload, override_reason: '客人說會補' } })).status === 403);
    check('店主覆寫黃燈需填原因', (await api('POST', '/api/v1/scan/commit', { token: owner, body: { code: unpaid.payload } })).status === 400);
    const ov = await api('POST', '/api/v1/scan/commit', { token: owner, body: { code: unpaid.payload, override_reason: '客人現場付現，已收款' } });
    check('店主填原因後可覆寫', ov.json.ok, ov.json);
    check('紅燈永遠不可覆寫', (await api('POST', '/api/v1/scan/commit', { token: owner, body: { code: 'HB|HB2608-999|ABCD', override_reason: '硬出' } })).status === 409);

    section('F-17/F-10 掃碼出貨與通知');
    const commit = (await api('POST', '/api/v1/scan/commit', { token: packer, body: { code: label.payload } })).json.data;
    check('綠燈掃碼即出貨', commit.status === '已出貨' && commit.verified_by_scan === true);
    check('產生出貨通知文案', typeof commit.notification === 'string' && commit.notification.includes('出貨通知'));
    check('重複掃同一張 → 已出貨黃燈', (await v(label.payload)).code === 'ALREADY_SHIPPED');

    section('出貨推播佇列');
    const NKEY = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const claim = (limit = 20) => api('POST', '/api/v1/notify/pending', { ...NKEY, body: { limit } });
    check('沒帶金鑰的取件被擋', (await api('POST', '/api/v1/notify/pending', { body: {} })).status === 401);
    check('金鑰錯誤的取件被擋',
      (await api('POST', '/api/v1/notify/pending', { headers: { 'X-Notify-Token': 'wrong' }, body: {} })).status === 401);
    const batch1 = (await claim()).json.data;
    // 這一輪測試前已出貨兩張單（HB2608-007 覆寫、HB2608-004 掃碼）
    check('出貨後通知進佇列，一張單一筆', batch1.count === 2
      && new Set(batch1.notifications.map((n) => n.order_id)).size === 2
      && batch1.notifications.every((n) => n.kind === 'shipped'), batch1.notifications.map((n) => n.order_id));
    check('通知內容含文案與訂單資訊',
      batch1.notifications.every((n) => n.payload && typeof n.payload.text === 'string'
        && n.payload.text.includes('出貨通知') && n.payload.order_id));
    check('取件即上鎖，第二次拿不到同一批', (await claim()).json.data.count === 0);

    const first = batch1.notifications[0], second = batch1.notifications[1];
    check('回報成功後不會再被取件',
      (await api('POST', '/api/v1/notify/result', { ...NKEY, body: { notif_id: first.notif_id, ok: true } })).json.ok);
    const failed = (await api('POST', '/api/v1/notify/result', { ...NKEY,
      body: { notif_id: second.notif_id, ok: false, error: '429 rate limit', line_response: { message: 'quota' } } })).json;
    check('回報失敗會排重試，不會立刻再拿到',
      failed.ok && failed.data.status === 'failed' && failed.data.gave_up === false
      && (await claim()).json.data.count === 0, failed.data);
    check('查無通知回 404',
      (await api('POST', '/api/v1/notify/result', { ...NKEY, body: { notif_id: 'nope', ok: true } })).status === 404);

    section('F-19 稽核軌跡');
    const logs = (await api('GET', '/api/v1/audit/list?limit=300', { token: owner })).json.data;
    check('覆寫留下 warn 紀錄', logs.some((l) => l.action === 'scan.commit' && l.result === 'warn' && l.detail && l.detail.override_reason));
    check('被擋下的操作留下 blocked 紀錄', logs.some((l) => l.result === 'blocked'));
    const ships = (await api('GET', '/api/v1/shipments/list', { token: owner })).json.data;
    check('出貨紀錄標記是否經掃碼', ships.every((s) => typeof s.verified_by_scan === 'boolean'));

    section('F-04 拆單');
    // 2026-12-21：已付款／已開對帳單的訂單不能拆（金額鎖定）。
    // 種子裡的已報價單全都付過了 → 先確認會被擋，再暫時改回待付款來測拆單本身，拆完把父子單都還原成已核對。
    check('已付款的單不能拆 → 409 ORDER_PAID', (await api('POST', '/api/v1/orders/split', { token: owner, body: { order_id: 'HB2608-003', items: [{ item_id: 'x', qty: 1 }] } })).json.error?.code === 'ORDER_PAID');
    const pgq = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    await pgq("UPDATE orders SET payment_status = '待付款' WHERE order_id = 'HB2608-003'");
    const detail = (await api('GET', '/api/v1/orders/detail?order_id=HB2608-003', { token: owner })).json.data;
    const totalBefore = detail.total_twd;
    const split = (await api('POST', '/api/v1/orders/split', { token: owner, body: { order_id: 'HB2608-003', items: [{ item_id: detail.items[0].item_id, qty: 1 }] } })).json;
    await pgq("UPDATE orders SET payment_status = '已核對' WHERE order_id = 'HB2608-003' OR parent_order_id = 'HB2608-003'");
    check('拆單成功', split.ok, split);
    check('拆分前後總額一致', Math.abs(split.data.parent_total_twd + split.data.child_total_twd - totalBefore) < 0.01);
    check('助手不可拆單', (await api('POST', '/api/v1/orders/split', { token: helper, body: { order_id: 'HB2608-002', items: [{ item_id: 'x', qty: 1 }] } })).status === 403);
    check('已出貨訂單不可拆', (await api('POST', '/api/v1/orders/split', { token: owner, body: { order_id: 'HB2608-006', items: [{ item_id: 'x', qty: 1 }] } })).status === 409);

    section('狀態機（資料庫為唯一真相）');
    check('不可跳躍狀態', (await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: 'HB2608-002', to: '已送達' } })).status === 409);
    check('狀態被擋下後資料庫未改變',
      (await api('GET', '/api/v1/orders/detail?order_id=HB2608-002', { token: owner })).json.data.status === '已報價');
    check('強制修正需填原因', (await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: 'HB2608-002', to: '已送達', force: true } })).status === 400);
    const shippedLog = (await api('GET', '/api/v1/orders/detail?order_id=HB2608-004', { token: owner })).json.data.status_log;
    check('一次狀態轉換只留一筆紀錄', shippedLog.filter((l) => l.to_status === '已出貨').length === 1, shippedLog);

    section('F-06 對帳 / I-02 冪等');
    const key = 'smoke-idem-1';
    const p1 = await api('POST', '/api/v1/payments/reconcile', { token: owner, idem: key, body: { order_id: 'HB2608-001', amount_twd: 1300 } });
    const p2 = await api('POST', '/api/v1/payments/reconcile', { token: owner, idem: key, body: { order_id: 'HB2608-001', amount_twd: 1300 } });
    check('相同 Idempotency-Key 不重複認列', JSON.stringify(p1.json) === JSON.stringify(p2.json));
    check('金額不符不自動認列', (await api('POST', '/api/v1/payments/reconcile', { token: owner, body: { order_id: 'HB2608-002', amount_twd: 1 } })).status === 409);

    section('F-22 儀表板毛利規則');
    const dash = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
    check('未登錄成本的營收另行揭露', typeof dash.uncosted_revenue_twd === 'number');
    check('毛利分母不含未登錄成本品項', dash.margin_basis_revenue_twd + dash.uncosted_revenue_twd <= dash.revenue_twd + 0.01);
    const dashHelper = (await api('GET', '/api/v1/dashboard/summary', { token: helper })).json.data;
    check('助手看不到毛利數字', !('gross_profit_twd' in dashHelper) && !('margin_pct' in dashHelper));

    section('店家與收款設定');
    check('助手讀店家設定回 403', (await api('GET', '/api/v1/settings/shop', { token: helper })).status === 403);
    const shop0 = (await api('GET', '/api/v1/settings/shop', { token: owner })).json.data;
    check('店主可讀，且標出未填的必填欄位', Array.isArray(shop0.missing) && shop0.missing.length > 0, shop0.missing);
    check('銀行代碼非 3 碼被拒絕',
      (await api('POST', '/api/v1/settings/shop', { token: owner, body: { bank_code: '12' } })).status === 400);
    check('結算日超出 1–28 被拒絕',
      (await api('POST', '/api/v1/settings/shop', { token: owner, body: { statement_days: '1,40' } })).status === 400);
    check('加價下限高於上限被拒絕',
      (await api('POST', '/api/v1/settings/shop', { token: owner, body: { bulky_add_min: 80, bulky_add_max: 50 } })).status === 400);
    const ACCT = '1234567890123';
    const saved = (await api('POST', '/api/v1/settings/shop', { token: owner, body: {
      shop_name: 'HEEEHABABY', bank_name: '測試銀行', bank_code: '008', bank_account: ACCT,
      payment_deadline_days: 2, statement_days: '16,1', bulky_add_min: 30, bulky_add_max: 50 } })).json;
    check('店主可寫入，寫完不再有缺項', saved.ok && saved.data.missing.length === 0, saved);
    check('結算日已正規化為 1,16', saved.ok && saved.data.values.statement_days === '1,16');
    check('助手寫店家設定回 403',
      (await api('POST', '/api/v1/settings/shop', { token: helper, body: { bank_name: '亂改' } })).status === 403);
    const auditAll = JSON.stringify((await api('GET', '/api/v1/audit/list?limit=300', { token: owner })).json.data);
    check('稽核紀錄不含收款帳號，只記改了哪些欄位',
      !auditAll.includes(ACCT) && auditAll.includes('settings.shop') && auditAll.includes('bank_account'));

    section('F-20 物流綁定');
    check('綁定成功', (await api('POST', '/api/v1/logistics/bind', { token: owner, body: { tracking_no: 'BX123', order_id: 'HB2608-002', carrier: '黑貓' } })).json.ok);
    check('重複單號被擋下', (await api('POST', '/api/v1/logistics/bind', { token: owner, body: { tracking_no: 'BX123', order_id: 'HB2608-004' } })).status === 409);
    check('一單多包裹可綁', (await api('POST', '/api/v1/logistics/bind', { token: owner, body: { tracking_no: 'BX124', order_id: 'HB2608-002' } })).json.ok);

    section('後台登入的門');
    check('沒帶密碼拿不到人員名單',
      (await api('GET', '/api/v1/auth/personas')).status === 401);
    check('密碼錯了拿不到人員名單',
      (await api('GET', '/api/v1/auth/personas', { headers: { 'X-Admin-Password': 'wrong' } })).status === 401);
    const pl = await api('GET', '/api/v1/auth/personas', { headers: { 'X-Admin-Password': ADMIN_PW } });
    check('密碼正確才列出人員', pl.status === 200 && pl.json.data.length > 0);
    check('後台登入名單只列員工，不列客人', pl.status === 200 && pl.json.data.every((p) => p.role !== 'buyer'),
      pl.json.data.map((p) => p.role));
    check('後台登入名單帶會員編號（畫面上顯示它，不顯示 LINE userId）',
      pl.json.data.every((p) => /^HB-\d{5,}$/.test(p.member_no)), pl.json.data.map((p) => p.member_no));
    check('沒帶密碼不發 token',
      (await api('POST', '/api/v1/auth/login', { body: { line_user_id: 'U_owner' } })).status === 401);
    check('密碼錯了不發 token',
      (await api('POST', '/api/v1/auth/login', { body: { line_user_id: 'U_owner', password: 'wrong' } })).status === 401);
    check('密碼對但查無此人回 404，不是 401（不洩漏密碼對錯以外的事）',
      (await api('POST', '/api/v1/auth/login', { body: { line_user_id: 'U-nobody', password: ADMIN_PW } })).status === 404);
    // 登入回應含 token，被冪等快取存起來等於多一條不用密碼就能拿到它的路
    const idem = 'smoke-login-replay';
    const relogin = await api('POST', '/api/v1/auth/login', { body: { line_user_id: 'U_owner', password: ADMIN_PW }, idem });
    check('登入本身成功', relogin.status === 200 && !!relogin.json.data.token);
    check('同一把 Idempotency-Key 重播、但不帶密碼，仍然被擋下',
      (await api('POST', '/api/v1/auth/login', { body: { line_user_id: 'U_owner' }, idem })).status === 401);
    // 冪等快取綁定身分：猜中別人的 key 也領不走別人的回應
    const shopKey = 'smoke-shop-scope';
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { shop_name: 'HEEEHABABY' }, idem: shopKey });
    check('助手用同一把 Idempotency-Key 領不到店主的回應',
      (await api('POST', '/api/v1/settings/shop', { token: helper, body: { shop_name: 'X' }, idem: shopKey })).status === 403);

    // 這一項放在最後：它會把這個來源鎖住幾分鐘，後面的檢查都改用既有 token。
    let locked = 0;
    for (let i = 0; i < 6; i++) {
      locked = (await api('POST', '/api/v1/auth/login', { body: { line_user_id: 'U_owner', password: 'nope' } })).status;
    }
    check('連續打錯會被鎖住（429），不是無限次讓人猜', locked === 429, { locked });
    // 沒預期到的例外仍然只回 INTERNAL，不洩漏技術細節（I-03）
    const boom = await api('GET', '/api/v1/orders/detail?order_id=' + encodeURIComponent("x'"), { token: owner });
    check('沒預期到的錯誤只回 INTERNAL 或一般 4xx，不含技術細節',
      boom.status < 500 || (boom.json.error.code === 'INTERNAL' && !/pg|postgres|syntax|SELECT/i.test(boom.json.error.message)),
      boom.json);

    section('買家 API（BUYER_API_CONTRACT）— 會員與首頁');
    const B = (m, u, o) => api(m, u, { token: buyer, ...o });
    // 2026-12-20（027）：確認過的品項（喊單一喊就是確認過）鎖定，客人不能自己移除 →
    // 要「申請取消」、店主同意。喊單照舊算一次棄單、餘量補回。
    const dropShout = async (cartId, who = B) => {
      await who('POST', '/api/v1/cart/cancel-request', { body: { cart_id: cartId } });
      return (await api('POST', '/api/v1/cart-cancels/decide', { token: owner, body: { cart_id: cartId, action: 'approve' } })).json.data;
    };
    check('未帶 token 一律 401', (await api('GET', '/api/v1/home/summary')).status === 401);
    const prof = (await B('GET', '/api/v1/me/profile')).json.data;
    check('會員資料欄位齊全',
      ['line_user_id','nickname','cvs_store_name','carrier','shout_drops'].every((k) => k in prof), prof);
    check('手機格式錯 → BAD_PHONE',
      (await B('POST', '/api/v1/me/update', { body: { phone: '123' } })).json.error?.code === 'BAD_PHONE');
    check('載具格式錯 → BAD_CARRIER',
      (await B('POST', '/api/v1/me/update', { body: { carrier: 'ABC' } })).json.error?.code === 'BAD_CARRIER');
    const upd = (await B('POST', '/api/v1/me/update',
      { body: { nickname: '小周', cvs_brand: '全家', cvs_store_name: '板橋溪城店', carrier: '/AB12+3C' } })).json.data;
    check('更新暱稱與取貨門市', upd.nickname === '小周' && upd.cvs_store_name === '板橋溪城店');
    // 2026-12-07（B3）：結帳要有門市名稱、手機條碼。第二位測試客人也先把資料填好（跟真的客人一樣）
    await api('POST', '/api/v1/me/update', { token: buyer2, body: { cvs_brand: '7-11', cvs_store_name: '板橋民生門市', carrier: '/CD34+5E' } });

    const home = (await B('GET', '/api/v1/home/summary')).json.data;
    check('首頁一次取回 shop/batch/價目表/喊單/待辦',
      ['shop','batch','price_table','broadcast','todo'].every((k) => k in home));
    check('價目表 11 級距且第二級 220', home.price_table.length === 11 && home.price_table[1].twd === 220);
    check('已截止的喊單 open=false',
      home.broadcast.find((b) => b.send_id === 'BC-SEED-001').open === false);
    check('銀行資訊備妥旗標', home.shop.bank_ready === true);

    section('買家 API — 購物車');
    check('空白品名 → BAD_NAME',
      (await B('POST', '/api/v1/cart/add-text', { body: { name: '  ' } })).json.error?.code === 'BAD_NAME');
    const t1 = (await B('POST', '/api/v1/cart/add-text',
      { body: { name: 'Pigeon 奶瓶', jpy_taxed: 1000, qty: 2 }, idem: 'bk-text-1' })).json.data;
    check('文字下單 → pending 且套用級距價', t1.status === 'pending' && t1.price_twd === 400, { p: t1.price_twd });
    const t1b = (await B('POST', '/api/v1/cart/add-text',
      { body: { name: 'Pigeon 奶瓶', jpy_taxed: 1000, qty: 2 }, idem: 'bk-text-1' })).json.data;
    check('同一 Idempotency-Key 不重複建立', t1b.cart_id === t1.cart_id);
    check('圖片檔名不符規則 → BAD_FILE_NAME',
      (await B('POST', '/api/v1/cart/add-image', { body: { file_name: 'IMG_001.jpg', data: 'x' } }))
        .json.error?.code === 'BAD_FILE_NAME');
    const im = (await B('POST', '/api/v1/cart/add-image',
      { body: { file_name: 'ocr_temp_2993299f_202609221430123.jpg', data: 'x' } })).json.data;
    check('拍照下單 → pending、低信心、待報價',
      im.status === 'pending' && im.ai_confidence === 'low' && im.price_twd === null);
    check('2026-11-26 沒有存到照片的拍照品項 → 直接標成「沒辨識出來」，請客人自己填（不讓客人空等）',
      im.ocr_done === true && im.ocr_status === 'failed' && /沒辨識出來/.test(im.ocr_message), im);
    check('n8n 沒帶金鑰寫不回辨識結果',
      (await api('POST', '/api/v1/ocr/result', { body: { cart_id: im.cart_id, jpy_taxed: 1000 } })).status === 401);
    const ocrBack = await api('POST', '/api/v1/ocr/result', {
      headers: { 'X-Notify-Token': 'smoke-notify-secret' },
      body: { cart_id: im.cart_id, name: '貝親 母乳實感奶嘴', jpy_taxed: 649, ai_confidence: 'high' } });
    check('n8n 回寫辨識結果 → 套用級距價、辨識完成',
      ocrBack.json.data.cart_item.price_twd === 250 && ocrBack.json.data.cart_item.ocr_done === true, ocrBack.json);
    {
      // 2026-12-20：照片上貼的是台幣價格標（$350）→ n8n 送 price_twd，直接當售價、不換算
      const MKH = { 'X-Notify-Token': 'smoke-notify-secret' };
      const img = async (n) => (await B('POST', '/api/v1/cart/add-image', { body: { file_name: `ocr_temp_twd0000${n}_20261220093000${n}.jpg`, data: 'x' } })).json.data;
      const [x1, x2, x3] = [await img(1), await img(2), await img(3)];
      const w1 = (await api('POST', '/api/v1/ocr/result', { headers: MKH, body: { cart_id: x1.cart_id, name: '台幣標 湯匙', price_twd: 350, jpy_taxed: null, ai_confidence: 'high' } })).json.data;
      check('2026-12-20 照片上是 $350 → 售價 NT$350（不換算）、日幣留空', w1.applied && w1.cart_item.price_twd === 350 && w1.cart_item.jpy_taxed === null, w1);
      const w2 = (await api('POST', '/api/v1/ocr/result', { headers: MKH, body: { cart_id: x2.cart_id, name: '日幣標 叉子', jpy_taxed: 649, price_twd: null, ai_confidence: 'high' } })).json.data;
      check('照片上是 ¥649 → 照價目表換成 NT$250', w2.cart_item.price_twd === 250 && w2.cart_item.jpy_taxed === 649, w2);
      const w3 = (await api('POST', '/api/v1/ocr/result', { headers: MKH, body: { cart_id: x3.cart_id, name: '看不出幣別 碗', jpy_taxed: null, price_twd: null, ai_confidence: 'medium' } })).json.data;
      check('兩個都沒有 → 售價留空，請客人自己填', w3.cart_item.price_twd === null && w3.cart_item.jpy_taxed === null && /自行填寫/.test(w3.cart_item.note || ''), w3);
      await B('POST', '/api/v1/cart/remove', { body: { cart_id: x1.cart_id } });
      await B('POST', '/api/v1/cart/remove', { body: { cart_id: x2.cart_id } });
      await B('POST', '/api/v1/cart/remove', { body: { cart_id: x3.cart_id } });
    }
    check('客人已自行確認過就不覆蓋',
      (await api('POST', '/api/v1/ocr/result', {
        headers: { 'X-Notify-Token': 'smoke-notify-secret' },
        body: { cart_id: im.cart_id, name: '蓋掉它', jpy_taxed: 100 } })).json.data.applied === false);
    const ed = (await B('POST', '/api/v1/cart/update',
      { body: { cart_id: im.cart_id, name: 'EDWIN 牛仔褲', jpy_taxed: 2519 } })).json.data;
    check('修改內容 → 自動確認並重算價格', ed.status === 'confirmed' && ed.price_twd === 890);
    check('確認品項', (await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [t1.cart_id] } }))
      .json.data.confirmed.includes(t1.cart_id));

    section('買家 API — 喊單（原子搶量）');
    const sh = (await B('POST', '/api/v1/broadcast/shout', { body: { send_id: 'BC-SEED-002', qty: 9 } })).json.data;
    check('喊 9 但只剩 3 → 得 3、餘 0', sh.granted === 3 && sh.remaining === 0, sh);
    check('喊單品項直接為 confirmed', sh.cart_item.status === 'confirmed');
    check('搶完 → 409 SOLD_OUT',
      (await B('POST', '/api/v1/broadcast/shout', { body: { send_id: 'BC-SEED-002', qty: 1 } })).status === 409);
    check('已截止 → 409 DEADLINE_PASSED',
      (await B('POST', '/api/v1/broadcast/shout', { body: { send_id: 'BC-SEED-001', qty: 1 } }))
        .json.error?.code === 'DEADLINE_PASSED');
    check('喊單品項不能改內容 → 409 NOT_EDITABLE',
      (await B('POST', '/api/v1/cart/update', { body: { cart_id: sh.cart_item.cart_id, name: '改名' } }))
        .json.error?.code === 'NOT_EDITABLE');
    check('排候補',
      (await B('POST', '/api/v1/broadcast/waitlist', { body: { send_id: 'BC-SEED-002', on: true } }))
        .json.data.waitlisted === true);
    check('2026-12-20 喊單一喊就鎖定：客人不能自己移除 → 409 CART_LOCKED',
      (await B('POST', '/api/v1/cart/remove', { body: { cart_id: sh.cart_item.cart_id } })).json.error?.code === 'CART_LOCKED');
    const drop = await dropShout(sh.cart_item.cart_id);
    check('取消喊單（客人申請、店主同意）→ 記一次棄單', drop.shout_drops === 1, drop);
    check('餘量已回補',
      (await B('GET', '/api/v1/home/summary')).json.data.broadcast
        .find((b) => b.send_id === 'BC-SEED-002').remaining === 3);

    section('喊單棄單上限（業主確認單：1 次就暫停，付清才恢復）');
    check('預設上限 1 次：棄單後立刻被暫停', drop.drops_limit === 1 && drop.shout_suspended === true, drop);
    const susp = await B('POST', '/api/v1/broadcast/shout', { body: { send_id: 'BC-SEED-002', qty: 1 } });
    check('被暫停時喊單 → 403 SUSPENDED，訊息照實際上限寫、告訴客人怎麼恢復',
      susp.status === 403 && susp.json.error?.code === 'SUSPENDED' && /1 次/.test(susp.json.error.message)
        && /付清/.test(susp.json.error.message), susp.json);
    const prof1 = (await B('GET', '/api/v1/me/profile')).json.data;
    check('/me/profile 回 drops_limit 與 shout_suspended，前台不用寫死次數',
      prof1.drops_limit === 1 && prof1.shout_suspended === true && prof1.shout_drops === 1, prof1);
    check('小幫手不能改棄單上限',
      (await api('POST', '/api/v1/settings/shop', { token: helper, body: { shout_drop_limit: 5 } })).status === 403);
    check('棄單上限不能是 0',
      (await api('POST', '/api/v1/settings/shop', { token: owner, body: { shout_drop_limit: 0 } })).status === 400);
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { shout_drop_limit: 3 } });
    const prof3 = (await B('GET', '/api/v1/me/profile')).json.data;
    const sh3 = await B('POST', '/api/v1/broadcast/shout', { body: { send_id: 'BC-SEED-002', qty: 1 } });
    check('店主把上限改成 3 → 客人立刻恢復可喊（資料庫跟著同一個設定）',
      prof3.drops_limit === 3 && prof3.shout_suspended === false && sh3.status === 200, { prof3, sh3: sh3.json });
    await dropShout(sh3.json.data.cart_item.cart_id);
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { shout_drop_limit: '' } });
    check('清空上限回到預設 1；棄單 2 次 → 暫停',
      (await B('POST', '/api/v1/broadcast/shout', { body: { send_id: 'BC-SEED-002', qty: 1 } })).json.error?.code === 'SUSPENDED');
    const buyerRow = () => api('GET', '/api/v1/members/admin-list?q=HB-00005', { token: owner })
      .then((r) => r.json.data.buyers.find((m) => m.member_no === 'HB-00005'));
    check('成員與權限看得到客人的棄單次數', (await buyerRow())?.shout_drops === 2);
    check('小幫手不能手動恢復喊單資格',
      (await api('POST', '/api/v1/members/reset-drops', { token: helper, body: { line_user_id: 'U_buyer1' } })).status === 403);
    const rd = await api('POST', '/api/v1/members/reset-drops', { token: owner, body: { line_user_id: 'U_buyer1' } });
    check('店主手動恢復 → 棄單歸零、可以再喊',
      rd.json.data?.changed === true && rd.json.data.member.shout_drops === 0
        && (await B('GET', '/api/v1/me/profile')).json.data.shout_suspended === false, rd.json);
    // 後面的對帳單段落會驗「付清就自動恢復」：先讓這位客人再棄單一次。
    const reDrop = (await B('POST', '/api/v1/broadcast/shout', { body: { send_id: 'BC-SEED-002', qty: 1 } })).json.data;
    await dropShout(reDrop.cart_item.cart_id);
    // 下面的併發測試要真的能喊：暫時放寬上限，對帳單段落再改回預設。
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { shout_drop_limit: 5 } });

    section('買家 API — 二十人搶五個名額');
    const race = await Promise.all(Array.from({ length: 20 }, () =>
      B('POST', '/api/v1/broadcast/shout', { body: { send_id: 'BC-SEED-003', qty: 1 } })));
    const granted = race.filter((r) => r.json.ok).reduce((a, r) => a + r.json.data.granted, 0);
    const left = (await B('GET', '/api/v1/home/summary')).json.data.broadcast
      .find((b) => b.send_id === 'BC-SEED-003').remaining;
    check('二十次併發喊單不超賣', granted + left === 14 && left >= 0 && granted > 0, { granted, left });

    section('買家 API — 許願');
    check('連結不完整 → BAD_URL',
      (await B('POST', '/api/v1/wishes/create', { body: { src: 'link', ref_url: 'rakuten.co.jp/x' } }))
        .json.error?.code === 'BAD_URL');
    const w = (await B('POST', '/api/v1/wishes/create',
      { body: { src: 'text', item_name: '阪急嬰兒襪', quantity: 3 } })).json.data;
    check('文字許願 → 待處理', w.wish_status === '待處理');
    check('未報價不能加購物車 → 409 NOT_QUOTED',
      (await B('POST', '/api/v1/wishes/to-cart', { body: { wish_id: w.wish_id } }))
        .json.error?.code === 'NOT_QUOTED');
    const q = (await B('POST', '/api/v1/wishes/to-cart', { body: { wish_id: 'W-SEED-002' } })).json.data;
    check('已報價許願 → 加入購物車（已確認）',
      q.cart_item.status === 'confirmed' && q.wish.wish_status === '已下單');
    check('別人的許願查不到 → 404',
      (await api('POST', '/api/v1/wishes/to-cart', { token: owner, body: { wish_id: 'W-SEED-002' } })).status === 404);

    section('買家 API — 結帳');
    await B('POST', '/api/v1/cart/add-text', { body: { name: '還沒確認的品項', qty: 1 } });
    const cart = (await B('GET', '/api/v1/cart/list')).json.data;
    check('結帳前購物車有待確認品項', cart.some((c) => c.status === 'pending'));
    check('含未確認品項 → 409 NOT_CONFIRMED',
      (await B('POST', '/api/v1/orders/checkout',
        { body: { cart_ids: cart.map((c) => c.cart_id), pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } }))
        .json.error?.code === 'NOT_CONFIRMED');
    const conf = cart.filter((c) => c.status === 'confirmed').map((c) => c.cart_id);
    check('統編非 8 碼 → BAD_TAX_ID',
      (await B('POST', '/api/v1/orders/checkout',
        { body: { cart_ids: conf, pickup: { type: 'cvs' }, invoice: { type: 'tax', tax_id: '123' } } }))
        .json.error?.code === 'BAD_TAX_ID');
    const co = await B('POST', '/api/v1/orders/checkout', {
      body: { cart_ids: conf, pickup: { type: 'cvs' }, invoice: { type: 'carrier' }, note: '低調包裝' },
      idem: 'bk-checkout-1' });
    const order = co.json.data;
    check('送出訂單 → 待確認／待付款',
      order.status === '待確認' && order.payment_status === '待付款', { id: order.order_id, t: order.total_twd });
    check('運費為超商 70', order.ship_fee_twd === 70);
    check('取貨資訊由會員資料帶入，不由前台傳', /全家|板橋溪城店/.test(order.pickup), { pickup: order.pickup });
    check('結帳重送不會成立第二張單',
      (await B('POST', '/api/v1/orders/checkout', {
        body: { cart_ids: conf, pickup: { type: 'cvs' }, invoice: { type: 'carrier' } },
        idem: 'bk-checkout-1' })).json.data.order_id === order.order_id);
    check('已送出品項離開購物車',
      !(await B('GET', '/api/v1/cart/list')).json.data.some((c) => conf.includes(c.cart_id)));
    check('待確認訂單不能申請先出貨 → 409 NOT_SPLITTABLE',
      (await B('POST', '/api/v1/orders/split-request', { body: { order_id: order.order_id, on: true } }))
        .json.error?.code === 'NOT_SPLITTABLE');
    check('未出貨不能按「我已收到」→ 409 ILLEGAL_TRANSITION',
      (await B('POST', '/api/v1/orders/received', { body: { order_id: order.order_id } }))
        .json.error?.code === 'ILLEGAL_TRANSITION');
    // 走完一張單：已報價 → 已到貨 → 出貨 → 客人按已收到 → 查物流。
    // /shipments/track 在已送達時要讀狀態紀錄，欄位名錯過一次（changed_at），正式站回 500。
    const tr = (await B('POST', '/api/v1/orders/checkout', { body: {
      cart_ids: [(await B('POST', '/api/v1/cart/update', { body: {
        cart_id: (await B('POST', '/api/v1/cart/add-text', { body: { name: '物流測試品', jpy_taxed: 500, qty: 1 } })).json.data.cart_id,
        name: '物流測試品' } })).json.data.cart_id],
      pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: tr.order_id, to: '已報價' } });
    await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: tr.order_id, to: '已到貨' } });
    await api('POST', '/api/v1/orders/ship', { token: owner, body: { order_id: tr.order_id, override_reason: '測試', verified_by_scan: false } });
    check('已出貨 → 客人按「我已收到」→ 已送達',
      (await B('POST', '/api/v1/orders/received', { body: { order_id: tr.order_id } })).json.data?.status === '已送達');
    const trk = await B('GET', `/api/v1/shipments/track?order_id=${tr.order_id}`);
    check('已送達的單查物流：含出貨與送達兩筆事件',
      trk.status === 200 && trk.json.data[0].events.map((e) => e.status).join('>') === '已出貨>已送達', trk.json);
    check('別人的訂單一律 404',
      (await B('POST', '/api/v1/orders/received', { body: { order_id: 'HB2608-005' } })).status === 404);

    section('買家 API — 對帳單與付款');
    const st = (await B('GET', '/api/v1/statements/list')).json.data;
    check('對帳單列表＋未結算彙總', Array.isArray(st.statements) && 'unbilled' in st);
    check('末五碼非 5 碼 → BAD_LAST5',
      (await B('POST', '/api/v1/statements/report-transfer',
        { body: { statement_id: 'STMT-SEED-001', last5: '12' } })).json.error?.code === 'BAD_LAST5');
    check('回報末五碼 → 待官方確認',
      (await B('POST', '/api/v1/statements/report-transfer',
        { body: { statement_id: 'STMT-SEED-001', last5: '48210' } })).json.data.payment_status === '待官方確認');
    check('已付清不能再付 → 409 ALREADY_PAID',
      (await B('POST', '/api/v1/statements/pay-init',
        { body: { statement_id: 'STMT-SEED-002', payway: 'credit' } })).json.error?.code === 'ALREADY_PAID');
    check('LINE Pay 第一波不支援 → BAD_PAYWAY',
      (await B('POST', '/api/v1/statements/pay-init',
        { body: { statement_id: 'STMT-SEED-001', payway: 'linepay' } })).json.error?.code === 'BAD_PAYWAY');
    const pay = await B('POST', '/api/v1/statements/pay-init',
      { body: { statement_id: 'STMT-SEED-001', payway: 'credit' } });
    check('店主還沒在後台填綠界金鑰 → 503 NOT_CONFIGURED（請客人改用轉帳）',
      pay.status === 503 && pay.json.error?.code === 'NOT_CONFIGURED', pay.json);

    section('後台 — 開團');
    check('小幫手不能開團',
      (await api('POST', '/api/v1/settings/batch/create', { token: helper, body: { batch: 'T-SMOKE', name: 'x' } })).status === 403);
    const nb = await api('POST', '/api/v1/settings/batch/create',
      { token: owner, body: { batch: 'T-SMOKE-01', name: '10/15 大阪採買', region: '大阪' } });
    check('店主開團成功', nb.status === 200 && nb.json.data.batch === 'T-SMOKE-01', nb.json);
    check('重複團號 → 409',
      (await api('POST', '/api/v1/settings/batch/create', { token: owner, body: { batch: 'T-SMOKE-01', name: 'x' } })).status === 409);
    check('新開的團自動成為目前團別，客人首頁看得到',
      (await B('GET', '/api/v1/home/summary')).json.data.batch?.batch === 'T-SMOKE-01');

    section('後台 — 開喊單');
    check('小幫手不能開喊單（僅店主）',
      (await api('POST', '/api/v1/broadcast/create', { token: helper, body: { name: 'x', jpy_taxed: 500, quantity: 1 } })).status === 403);
    const overMax = (await api('POST', '/api/v1/broadcast/create', { token: owner, body: { name: 'x', jpy_taxed: 99999, quantity: 1 } })).json;
    check('超出級距又沒填台幣 → BAD_PRICE，訊息寫出價目表上限，周小姐知道該填台幣',
      overMax.error?.code === 'BAD_PRICE' && /¥2,519/.test(overMax.error.message) && /台幣/.test(overMax.error.message), overMax.error);
    const fInfo = (await api('GET', '/api/v1/broadcast/form-info', { token: owner })).json.data;
    check('開喊單表單拿得到目前團別與價目表上限', fInfo.batch?.batch === 'T-SMOKE-01' && fInfo.price_max_jpy === 2519, fInfo);
    check('小幫手拿不到開喊單表單資訊', (await api('GET', '/api/v1/broadcast/form-info', { token: helper })).status === 403);
    const inHour = new Date(Date.now() + 3600_000).toISOString();
    const bc = (await api('POST', '/api/v1/broadcast/create',
      { token: owner, body: { name: '西松屋 紗布巾', jpy_taxed: 1639, quantity: 4, deadline_at: inHour } })).json.data;
    check('開喊單 → 售價查表（¥1639 → 600）、歸入目前團', bc.price_twd === 600 && bc.batch === 'T-SMOKE-01', bc);
    const seen = (await B('GET', '/api/v1/home/summary')).json.data.broadcast.find((b) => b.send_id === bc.send_id);
    check('客人首頁立刻看到新喊單、可以搶', !!seen && seen.open === true);

    section('喊單照片（後台上傳、私有空間、簽名網址）');
    const jpgData = 'data:image/jpeg;base64,' + Buffer.from('fake-broadcast-jpeg').toString('base64');
    const BI = (token, body) => api('POST', '/api/v1/broadcast/image', { token, body });
    check('小幫手不能上傳喊單照片', (await BI(helper, { send_id: bc.send_id, data: jpgData })).status === 403);
    check('找不到的喊單 → 404', (await BI(owner, { send_id: 'BC-0000-999', data: jpgData })).status === 404);
    check('不是照片 → BAD_IMAGE', (await BI(owner, { send_id: bc.send_id, data: 'data:text/plain;base64,aGk=' })).json.error?.code === 'BAD_IMAGE');
    check('太大 → BAD_IMAGE',
      (await BI(owner, { send_id: bc.send_id, data: 'data:image/jpeg;base64,' + Buffer.alloc(3 * 1024 * 1024 + 10).toString('base64') })).json.error?.code === 'BAD_IMAGE');
    const up1 = (await BI(owner, { send_id: bc.send_id, data: jpgData })).json.data;
    const bcKeys = () => [...storageMock.objects.keys()].filter((k) => k.startsWith(`broadcast/${bc.send_id}-`));
    check('照片存進私有空間的 broadcast/ 資料夾', bcKeys().length === 1 && storageMock.objects.get(bcKeys()[0]).toString() === 'fake-broadcast-jpeg', bcKeys());
    check('回傳的是簽名網址，不是存放路徑', /\/object\/sign\/cart-images\/broadcast\/.+token=t43200/.test(up1.image_url || ''), up1.image_url);
    const homeBc = (await B('GET', '/api/v1/home/summary')).json.data.broadcast.find((x) => x.send_id === bc.send_id);
    check('客人首頁的喊單照片是 12 小時簽名網址（前台過期會重抓）',
      /token=t43200/.test(homeBc?.image_url || '') && !/^storage:/.test(homeBc.image_url), homeBc?.image_url);
    const adminBc = (await api('GET', '/api/v1/broadcast/admin-list', { token: owner })).json.data.broadcasts.find((x) => x.send_id === bc.send_id);
    check('後台喊單列表的縮圖也是簽名網址', /token=t43200/.test(adminBc?.image_url || ''), adminBc?.image_url);
    await BI(owner, { send_id: bc.send_id, data: jpgData });
    check('更換照片 → 用新檔名（客人不會看到快取的舊照片）', bcKeys().length === 2);
    const imgLogs = (await api('GET', '/api/v1/audit/list?limit=50', { token: owner })).json.data.filter((l) => l.action === 'broadcast.image');
    check('加照片、換照片都記在稽核', imgLogs.length === 2 && imgLogs.some((l) => l.detail.replaced === true), imgLogs.map((l) => l.detail));
    const evil = (await api('POST', '/api/v1/broadcast/create', { token: owner,
      body: { name: '外部圖片測試', price_twd: 100, quantity: 1, image_url: 'https://evil.example/x.jpg' } })).json.data;
    check('開喊單不收外部網址當照片（只能走上傳）', evil.image_url === null, evil);
    await B('POST', '/api/v1/broadcast/shout', { body: { send_id: bc.send_id, qty: 3 } });
    check('減量不能扣到已被搶走的份 → 409',
      (await api('POST', '/api/v1/broadcast/adjust', { token: owner, body: { send_id: bc.send_id, delta: -2 } })).status === 409);
    check('現場多找到 2 件 → 加量',
      (await api('POST', '/api/v1/broadcast/adjust', { token: owner, body: { send_id: bc.send_id, delta: 2 } })).json.data.remaining === 3);
    check('提前截止後，客人首頁顯示不可搶',
      (await api('POST', '/api/v1/broadcast/close', { token: owner, body: { send_id: bc.send_id } })).status === 200
      && (await B('GET', '/api/v1/home/summary')).json.data.broadcast.find((b) => b.send_id === bc.send_id).open === false);

    {
    section('每日連線＋1（v1.6）：上架日期、多張照片、尺寸');
    const pic = (t) => 'data:image/jpeg;base64,' + Buffer.from(t).toString('base64');
    const BI2 = (body) => api('POST', '/api/v1/broadcast/image', { token: owner, body });
    const sz = (await api('POST', '/api/v1/broadcast/create', { token: owner,
      body: { name: '西松屋 連身衣', price_twd: 450, quantity: 5, sizes: '90, 100,110,90' } })).json.data;
    check('開喊單帶尺寸 → 去掉重複、照順序存', JSON.stringify(sz.sizes) === '["90","100","110"]', sz.sizes);
    check('尺寸太多 → BAD_SIZES', (await api('POST', '/api/v1/broadcast/create', { token: owner,
      body: { name: 'x', price_twd: 100, quantity: 1, sizes: Array.from({ length: 21 }, (_, i) => String(i)) } })).json.error?.code === 'BAD_SIZES');
    await BI2({ send_id: sz.send_id, data: pic('p1'), mode: 'append' });
    await BI2({ send_id: sz.send_id, data: pic('p2'), mode: 'append' });
    await BI2({ send_id: sz.send_id, data: pic('p3'), mode: 'append' });
    const four = (await BI2({ send_id: sz.send_id, data: pic('p4'), mode: 'append' })).json.data;
    check('一張一張加到 4 張，第 1 張是封面（image_url）', four.images.length === 4 && four.image_url === four.images[0]
      && four.images.every((u) => /token=t43200/.test(u)), four.images);
    check('超過 4 張 → TOO_MANY_IMAGES', (await BI2({ send_id: sz.send_id, data: pic('p5'), mode: 'append' })).json.error?.code === 'TOO_MANY_IMAGES');
    const rm = (await api('POST', '/api/v1/broadcast/image/remove', { token: owner, body: { send_id: sz.send_id, index: 0 } })).json.data;
    check('拿掉第 1 張 → 剩 3 張，原本的第 2 張變封面', rm.images.length === 3 && rm.image_url === rm.images[0] && rm.images[0] === four.images[1], rm.images);
    check('拿掉不存在的那張 → BAD_INDEX', (await api('POST', '/api/v1/broadcast/image/remove', { token: owner, body: { send_id: sz.send_id, index: 9 } })).json.error?.code === 'BAD_INDEX');
    check('小幫手不能改照片與尺寸', (await api('POST', '/api/v1/broadcast/sizes', { token: helper, body: { send_id: sz.send_id, sizes: '80' } })).status === 403);
    const hb = (await B('GET', '/api/v1/home/summary')).json.data.broadcast.find((x) => x.send_id === sz.send_id);
    check('客人首頁：上架時間、3 張簽名照片、尺寸選項', !!hb && !!hb.listed_at && hb.images.length === 3
      && hb.images.every((u) => /token=t43200/.test(u)) && JSON.stringify(hb.sizes) === '["90","100","110"]', hb);
    const plain = (await B('GET', '/api/v1/home/summary')).json.data.broadcast.find((x) => x.send_id === 'BC-SEED-002');
    check('沒尺寸的喊單 sizes = null、沒照片 images = []', plain.sizes === null && Array.isArray(plain.images), plain);
    const SH = (body) => B('POST', '/api/v1/broadcast/shout', { body: { send_id: sz.send_id, ...body } });
    check('有尺寸的喊單沒選尺寸 → SIZE_REQUIRED（訊息列出可選的）', (await SH({ qty: 1 })).json.error?.code === 'SIZE_REQUIRED');
    check('選了沒有的尺寸 → BAD_SIZE', (await SH({ qty: 1, size: '120' })).json.error?.code === 'BAD_SIZE');
    const s90 = (await SH({ qty: 1, size: '90' })).json.data;
    check('喊 90 → 購物車品項記住尺寸', s90.cart_item.size === '90', s90.cart_item);
    const s90b = (await SH({ qty: 1, size: '90' })).json.data;
    check('同一尺寸再喊 → 合併成同一筆、數量 2', s90b.cart_item.cart_id === s90.cart_item.cart_id && s90b.cart_item.qty === 2, s90b.cart_item);
    const s100 = (await SH({ qty: 1, size: '100' })).json.data;
    check('換尺寸 100 → 另一筆', s100.cart_item.cart_id !== s90.cart_item.cart_id && s100.cart_item.size === '100');
    check('尺寸共用數量：剩 2（5 − 3）', s100.remaining === 2, s100);
    const plainBc = (await api('POST', '/api/v1/broadcast/create', { token: owner, body: { name: '不分尺寸的襪子', price_twd: 120, quantity: 3 } })).json.data;
    const plainShout = (await B('POST', '/api/v1/broadcast/shout', { body: { send_id: plainBc.send_id, qty: 1, size: '90' } })).json.data;
    check('沒尺寸的喊單帶 size 也照常，不記尺寸', plainShout.granted === 1 && plainShout.cart_item.size === null, plainShout.cart_item);
    const sizedIds = (await B('GET', '/api/v1/cart/list')).json.data.filter((c) => c.ref === sz.send_id || c.ref === plainBc.send_id).map((c) => c.cart_id);
    const ord = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: sizedIds, pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    check('結帳後訂單品項帶著尺寸', ord && ord.items.some((i) => i.size === '90' && i.qty === 2) && ord.items.some((i) => i.size === '100'), ord && ord.items);
    const adminOrd = (await api('GET', `/api/v1/orders/detail?order_id=${ord.order_id}`, { token: owner })).json.data;
    check('後台訂單明細看得到尺寸（理貨照這個裝）', adminOrd.items.some((i) => i.size === '90'), adminOrd.items.map((i) => i.size));
    const upd = (await api('POST', '/api/v1/broadcast/sizes', { token: owner, body: { send_id: sz.send_id, sizes: '' } })).json.data;
    check('店主可以把尺寸選項拿掉 → null', upd.sizes === null);
    }

    section('後台 — 許願報價');
    const aw = (await B('POST', '/api/v1/wishes/create', { body: { src: 'text', item_name: 'Combi 吸乳器', quantity: 1 } })).json.data;
    check('店主看得到待處理的許願',
      (await api('GET', '/api/v1/wishes/admin-list', { token: owner })).json.data.some((w) => w.wish_id === aw.wish_id));
    const qw = (await api('POST', '/api/v1/wishes/quote', { token: owner, body: { wish_id: aw.wish_id, jpy_taxed: 2519 } })).json.data;
    check('報價 → 已報價、查表 890', qw.wish_status === '已報價' && Number(qw.quote_twd) === 890, qw);
    check('報價後客人就能加入購物車',
      (await B('POST', '/api/v1/wishes/to-cart', { body: { wish_id: aw.wish_id } })).json.data.cart_item.price_twd === 890);
    check('已下單的許願不能再改價 → 409',
      (await api('POST', '/api/v1/wishes/quote', { token: owner, body: { wish_id: aw.wish_id, quote_twd: 1 } })).status === 409);

    {
    section('許願牆（客人勾公開 → 店主審核 → 大家 +1 → 一鍵轉喊單並通知）');
    const B2 = (m, u, o) => api(m, u, { token: buyer2, ...o });
    const wishJpg = 'data:image/jpeg;base64,' + Buffer.from('fake-wish-jpeg').toString('base64');
    const pw = (await B('POST', '/api/v1/wishes/create', { body: {
      src: 'photo', item_name: '阿卡將 限定口水巾', file_name: 'IMG_1.jpg', data: wishJpg, quantity: 1, public: true } })).json.data;
    check('勾「公開到許願牆」→ 等店主審核，不會直接上牆', pw.wall_status === 'pending' && pw.votes === 0, pw);
    const wishKey = `wish/${pw.wish_id}.jpg`;
    check('照片許願的圖有存下來（以前只存檔名）', storageMock.objects.get(wishKey)?.toString() === 'fake-wish-jpeg', [...storageMock.objects.keys()]);
    check('回給客人的是簽名網址', /\/object\/sign\/cart-images\/wish\/.+token=t43200/.test(pw.picture || ''), pw.picture);
    const pv = (await B('POST', '/api/v1/wishes/create', { body: { src: 'text', item_name: '私人許願 不公開' } })).json.data;
    check('沒勾公開 → 只有自己看得到（private）', pv.wall_status === 'private');
    const board = async (who = B2, sort = '') => (await who('GET', '/api/v1/wishes/board' + (sort ? `?sort=${sort}` : ''))).json.data;
    check('還沒審核的不會出現在許願牆', !(await board()).some((x) => x.wish_id === pw.wish_id));
    check('還沒上牆的不能 +1 → 404',
      (await B2('POST', '/api/v1/wishes/plus', { body: { wish_id: pw.wish_id } })).status === 404);

    const WALL = (token, wish_id, status) => api('POST', '/api/v1/wishes/wall', { token, body: { wish_id, status } });
    check('小幫手不能審核上牆（對所有客人發佈＝店主才行）', (await WALL(helper, pw.wish_id, 'public')).status === 403);
    check('客人沒勾公開的，店主也不能放上牆 → 409 NOT_SHARED',
      (await WALL(owner, pv.wish_id, 'public')).json.error?.code === 'NOT_SHARED');
    check('狀態只能 public／hidden', (await WALL(owner, pw.wish_id, 'private')).json.error?.code === 'BAD_STATUS');
    const pub = (await WALL(owner, pw.wish_id, 'public')).json.data;
    check('店主放上牆 → public，記下上牆時間', pub.wall_status === 'public' && !!pub.wall_at, pub);
    const onWall = (await board()).find((x) => x.wish_id === pw.wish_id);
    check('其他客人在許願牆看得到：品名、照片、想要人數', !!onWall && onWall.item_name === '阿卡將 限定口水巾'
      && onWall.wants === 1 && onWall.votes === 0 && onWall.voted === false && onWall.mine === false
      && /token=t43200/.test(onWall.picture || ''), onWall);
    check('許願牆看不到是誰許的（沒有會員編號、暱稱、備註）',
      !['line_user_id', 'nickname', 'member_no', 'note'].some((k) => k in onWall) && !JSON.stringify(onWall).includes('U_buyer1'), onWall);
    check('許願的人自己看是 mine=true', (await board(B)).find((x) => x.wish_id === pw.wish_id)?.mine === true);

    const PLUS = (who, on) => who('POST', '/api/v1/wishes/plus', { body: { wish_id: pw.wish_id, ...(on === undefined ? {} : { on }) } });
    check('不能對自己的許願 +1 → 409 OWN_WISH', (await PLUS(B)).json.error?.code === 'OWN_WISH');
    const p1 = (await PLUS(B2)).json.data;
    check('別人按 +1 → 1 票、想要 2 人', p1.voted === true && p1.votes === 1 && p1.wants === 2, p1);
    check('連按兩次不會變 2 票（一人一票）', (await PLUS(B2)).json.data.votes === 1);
    const HP = (m, u, o) => api(m, u, { token: helper, ...o });
    check('第三個人也按 +1 → 2 票', (await PLUS(HP)).json.data.votes === 2);
    check('取消 +1 → 1 票', (await PLUS(B2, false)).json.data.votes === 1);
    await PLUS(B2, true);
    const mineView = (await board()).find((x) => x.wish_id === pw.wish_id);
    check('許願牆顯示我按過了、想要 3 人', mineView.voted === true && mineView.wants === 3, mineView);
    const hot = (await api('GET', '/api/v1/wishes/admin-list?wall=public', { token: owner })).json.data;
    check('後台許願依想要人數排，第一筆是 2 票的', hot[0]?.wish_id === pw.wish_id && hot[0].votes === 2, hot.map((x) => [x.wish_id, x.votes]));
    check('後台縮圖也是簽名網址', /token=t43200/.test(hot[0]?.picture || ''), hot[0]?.picture);
    check('後台「待上牆」分頁只列等審核的',
      (await api('GET', '/api/v1/wishes/admin-list?wall=pending', { token: owner })).json.data.every((x) => x.wall_status === 'pending'));
    check('客人自己的許願清單也看得到票數', (await B('GET', '/api/v1/wishes/list')).json.data.find((x) => x.wish_id === pw.wish_id)?.votes === 2);

    const SHARE = (pub) => B('POST', '/api/v1/wishes/share', { body: { wish_id: pw.wish_id, public: pub } });
    check('客人改成不公開 → 立刻從牆上下來', (await SHARE(false)).json.data.wall_status === 'private'
      && !(await board()).some((x) => x.wish_id === pw.wish_id));
    check('再改回公開 → 要重新審核（pending）', (await SHARE(true)).json.data.wall_status === 'pending');
    await WALL(owner, pw.wish_id, 'public');
    check('重新上牆，之前的 +1 還在', (await board()).find((x) => x.wish_id === pw.wish_id)?.votes === 2);
    check('別人不能改我的許願公開設定 → 404',
      (await B2('POST', '/api/v1/wishes/share', { body: { wish_id: pw.wish_id, public: false } })).status === 404);
    await WALL(owner, pw.wish_id, 'hidden');
    check('店主收下來 → 牆上看不到', !(await board()).some((x) => x.wish_id === pw.wish_id));
    check('店主收下來的，客人不能自己再放上去 → 409 HIDDEN_BY_SHOP', (await SHARE(true)).json.error?.code === 'HIDDEN_BY_SHOP');
    await WALL(owner, pw.wish_id, 'public');

    const TB = (token, body) => api('POST', '/api/v1/wishes/to-broadcast', { token, body: { wish_id: pw.wish_id, ...body } });
    check('小幫手不能轉成喊單', (await TB(helper, { jpy_taxed: 1639, quantity: 3 })).status === 403);
    const bcCount = async () => (await api('GET', '/api/v1/broadcast/admin-list', { token: owner })).json.data.broadcasts.length;
    const before = await bcCount();
    const bad = (await TB(owner, { jpy_taxed: 99999, quantity: 3 })).json;
    check('價錢超過價目表 → BAD_PRICE，而且沒有開出半張喊單、許願沒被標記',
      bad.error?.code === 'BAD_PRICE' && (await bcCount()) === before
      && !(await B('GET', '/api/v1/wishes/list')).json.data.find((x) => x.wish_id === pw.wish_id).broadcast_send_id, bad.error);
    const tb = (await TB(owner, { jpy_taxed: 1639, quantity: 3, deadline_at: new Date(Date.now() + 2 * 3600_000).toISOString() })).json.data;
    check('一鍵轉成喊單：品名沿用許願、售價查表 600、歸入目前團',
      tb.broadcast.name === '阿卡將 限定口水巾' && tb.broadcast.price_twd === 600 && tb.broadcast.batch === 'T-SMOKE-01', tb);
    check('喊單沿用許願的照片（簽名網址）', /\/cart-images\/wish\/.+token=t43200/.test(tb.broadcast.image_url || ''), tb.broadcast.image_url);
    check('通知想要的 3 個人（許願的人＋2 個 +1）', tb.notified === 3, tb);
    check('同一則許願不能轉兩次 → 409 ALREADY_BROADCAST',
      (await TB(owner, { jpy_taxed: 1639, quantity: 3 })).json.error?.code === 'ALREADY_BROADCAST');
    const wn = (await api('POST', '/api/v1/notify/pending', { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { limit: 50 } }))
      .json.data.notifications.filter((n) => n.kind === 'wish_broadcast');
    const wp = (n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload);
    check('排了 3 則 LINE 通知，每人一則，附喊單編號、文案、直接到喊單頁的連結（?path=live）',
      wn.length === 3 && new Set(wn.map((n) => n.line_user_id)).size === 3
      && wn.every((n) => wp(n).send_id === tb.broadcast.send_id && /阿卡將 限定口水巾/.test(wp(n).text) && /NT\$600/.test(wp(n).text)
        && wp(n).text.includes('https://liff.line.me/2011699944-c5n725TF?path=live')),
      wn.map((n) => [n.line_user_id, wp(n).text]));
    check('許願的人收到「你許的願開喊單了」，按 +1 的收到「你按了 +1 的許願」',
      /你許的願/.test(wp(wn.find((n) => n.line_user_id === 'U_buyer1')).text)
      && /你按了 \+1/.test(wp(wn.find((n) => n.line_user_id === 'U_buyer2')).text));
    const bcOnWall = (await board()).find((x) => x.wish_id === pw.wish_id);
    check('許願牆上這則變成「去搶」：附喊單編號、售價、剩餘',
      bcOnWall?.broadcast?.send_id === tb.broadcast.send_id && bcOnWall.broadcast.price_twd === 600 && bcOnWall.broadcast.remaining === 3, bcOnWall);
    check('客人的許願清單記著開成哪張喊單',
      (await B('GET', '/api/v1/wishes/list')).json.data.find((x) => x.wish_id === pw.wish_id)?.broadcast_send_id === tb.broadcast.send_id);
    const wallLogs = (await api('GET', '/api/v1/audit/list?limit=80', { token: owner })).json.data;
    check('稽核記下上牆、收下來、轉成喊單（通知人數）',
      wallLogs.some((l) => l.action === 'wish.wall' && l.detail.to === 'public')
      && wallLogs.some((l) => l.action === 'wish.wall' && l.detail.to === 'hidden')
      && wallLogs.some((l) => l.action === 'wish.to_broadcast' && l.detail.notified === 3 && l.detail.send_id === tb.broadcast.send_id)
      && wallLogs.some((l) => l.action === 'broadcast.create' && l.detail.from_wish === pw.wish_id));
    await api('POST', '/api/v1/broadcast/close', { token: owner, body: { send_id: tb.broadcast.send_id } });
    check('喊單截止後，這則從許願牆下來', !(await board()).some((x) => x.wish_id === pw.wish_id));
    check('排序參數 sort=new 也能用', Array.isArray(await board(B2, 'new')));

    // 看不懂的許願：照片許願沒存到圖（v1.5 以前的舊資料就是這樣），品名又是預設的「照片許願」
    const blank = (await B('POST', '/api/v1/wishes/create', { body: {
      src: 'photo', file_name: 'IMG_old.jpg', data: 'legacy-no-image', public: true } })).json.data;
    check('沒附圖的照片許願：品名是「照片許願」、沒有照片', blank.item_name === '照片許願' && blank.picture === null, blank);
    const ad = (await api('GET', '/api/v1/wishes/admin-list?wall=pending', { token: owner })).json.data.find((x) => x.wish_id === blank.wish_id);
    check('後台列表標出「看不懂」，提醒先補品名', ad?.unreadable === true, ad);
    const un = (await WALL(owner, blank.wish_id, 'public')).json;
    check('沒照片又沒品名 → 不能上牆（409 UNREADABLE），訊息叫店家先補品名',
      un.error?.code === 'UNREADABLE' && /補品名/.test(un.error.message), un.error);
    check('品名填空白 → BAD_NAME',
      (await api('POST', '/api/v1/wishes/wall', { token: owner, body: { wish_id: blank.wish_id, status: 'public', item_name: '  ' } })).json.error?.code === 'BAD_NAME');
    check('補的品名還是「照片許願」→ 一樣不能上牆',
      (await api('POST', '/api/v1/wishes/wall', { token: owner, body: { wish_id: blank.wish_id, status: 'public', item_name: '照片許願' } })).json.error?.code === 'UNREADABLE');
    check('擋下來之後不在牆上、不能 +1',
      !(await board()).some((x) => x.wish_id === blank.wish_id)
      && (await B2('POST', '/api/v1/wishes/plus', { body: { wish_id: blank.wish_id } })).status === 404);
    const named = (await api('POST', '/api/v1/wishes/wall',
      { token: owner, body: { wish_id: blank.wish_id, status: 'public', item_name: '西松屋 六重紗布衣 80cm' } })).json.data;
    check('店家放上牆時補品名 → 上牆，品名改成店家補的', named?.wall_status === 'public' && named.item_name === '西松屋 六重紗布衣 80cm', named);
    check('補了品名的許願出現在牆上（沒照片也看得懂）',
      (await board()).find((x) => x.wish_id === blank.wish_id)?.item_name === '西松屋 六重紗布衣 80cm');
    check('許願的客人自己的清單也看到新品名',
      (await B('GET', '/api/v1/wishes/list')).json.data.find((x) => x.wish_id === blank.wish_id)?.item_name === '西松屋 六重紗布衣 80cm');
    const renameLog = (await api('GET', '/api/v1/audit/list?limit=20', { token: owner })).json.data
      .find((l) => l.action === 'wish.wall' && l.target === blank.wish_id && l.detail.to === 'public');
    check('稽核記下品名從「照片許願」改成什麼', renameLog?.detail.renamed?.from === '照片許願'
      && renameLog.detail.renamed.to === '西松屋 六重紗布衣 80cm', renameLog?.detail);
    check('品名太長 → BAD_NAME',
      (await api('POST', '/api/v1/wishes/wall', { token: owner, body: { wish_id: blank.wish_id, status: 'public', item_name: 'x'.repeat(61) } })).json.error?.code === 'BAD_NAME');
    await WALL(owner, blank.wish_id, 'hidden');
    }

    {
    section('後台首頁大按鈕版（2026-11-19）：本團摘要、訂單狀態數字格、今天要處理');
    const dash = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
    check('首頁拿得到本團摘要（團號、團名）與開放中喊單數',
      dash.batch_info && dash.batch_info.batch === dash.batch && typeof dash.open_broadcasts === 'number', dash.batch_info);
    const sc = dash.status_counts || {};
    check('訂單狀態 6 格都有數字', ['unpaid', 'to_buy', 'to_ship', 'shipping', 'done', 'failed'].every((k) => Number.isInteger(sc[k])), sc);
    const listOf = async (qs) => (await api('GET', `/api/v1/orders/list?batch=${encodeURIComponent(dash.batch)}&${qs}`, { token: owner })).json.data;
    const unpaidList = await listOf('unpaid=1');
    check('點「待收款」的清單筆數跟數字一樣，而且都是還沒付、沒取消的',
      unpaidList.length === sc.unpaid && unpaidList.every((o) => !o.paid && !['缺貨', '已取消'].includes(o.status)), [unpaidList.length, sc.unpaid]);
    const buyList = await listOf('status=' + encodeURIComponent('待確認,已報價'));
    check('點「待採購」（兩種狀態一起）筆數跟數字一樣',
      buyList.length === sc.to_buy && buyList.every((o) => ['待確認', '已報價'].includes(o.status)), [buyList.length, sc.to_buy]);
    check('點「已到貨待出貨」筆數跟數字一樣', (await listOf('status=' + encodeURIComponent('已到貨'))).length === sc.to_ship);
    check('點「缺貨・取消」筆數跟數字一樣', (await listOf('status=' + encodeURIComponent('缺貨,已取消'))).length === sc.failed);
    check('今天要處理：有等報價的許願就列出來，點了到許願頁',
      dash.wishes_to_quote > 0 && dash.todo.some((t) => t.kind === 'wish' && t.link === '#/wishes'), dash.todo.map((t) => t.kind));
    check('小幫手也看得到首頁（但看不到營收）',
      (await api('GET', '/api/v1/dashboard/summary', { token: helper })).json.data.status_counts !== undefined);

    section('營運總覽（2026-11-25 照影片 2）：彩色數字格、優先確認，點了跳到篩選好的清單');
    const ov = dash.overview;
    check('數字格 7 格都有數字和連結', ov && ['to_buy', 'wish_votes', 'to_ship', 'payment_info', 'active_orders', 'arriving_7d', 'open_issues']
      .every((k) => Number.isInteger(ov.tiles[k]?.n) && /^#\//.test(ov.tiles[k].link)), ov && ov.tiles);
    check('優先確認 4 個 chip：待確認、逾期付款、即將到貨、缺貨與延遲', ['pending', 'overdue', 'arriving', 'delayed']
      .every((k) => Number.isInteger(ov.action[k]?.n) && /^#\//.test(ov.action[k].link)), ov && ov.action);
    const pendAll = (await api('GET', '/api/v1/orders/list?status=' + encodeURIComponent('待確認'), { token: owner })).json.data;
    check('「待確認」chip 的數字跟點進去的清單一樣（不分團）', pendAll.length === ov.action.pending.n, [pendAll.length, ov.action.pending.n]);
    const activeList = await listOf('status=' + encodeURIComponent('待確認,已報價,已到貨,已出貨'));
    check('「進行中訂單」的數字跟點進去的清單一樣（這一團）', activeList.length === ov.tiles.active_orders.n, [activeList.length, ov.tiles.active_orders.n]);
    check('首頁附客人頁網址（開啟客人頁 ↗）', /^https:\/\/liff\.line\.me\//.test(dash.buyer_url), dash.buyer_url);
    const ovHelper = (await api('GET', '/api/v1/dashboard/summary', { token: helper })).json.data.overview;
    check('小幫手看得到數字格，但看不到小幫手請款的待核對數（那是店主的）', !!ovHelper && ovHelper.helper_claims === null);

    section('客人首頁的團卡開關（show_trip_card）');
    const tripOf = async () => (await B('GET', '/api/v1/home/summary')).json.data.shop.show_trip_card;
    check('沒設定 → null（前台照有沒有開團自動決定）', (await tripOf()) === null);
    check('選項以外的值 → BAD_SETTING',
      (await api('POST', '/api/v1/settings/shop', { token: owner, body: { show_trip_card: 'maybe' } })).json.error?.code === 'BAD_SETTING');
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { show_trip_card: 'hide' } });
    check('設成一律隱藏 → false', (await tripOf()) === false);
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { show_trip_card: 'show' } });
    check('設成一律顯示 → true', (await tripOf()) === true);
    check('小幫手不能改團卡開關', (await api('POST', '/api/v1/settings/shop', { token: helper, body: { show_trip_card: '' } })).status === 403);
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { show_trip_card: '' } });
    check('改回自動 → null', (await tripOf()) === null);

    section('照片許願自動取名（011）：跟拍照下單同一條辨識佇列');
    const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const wjpg = 'data:image/jpeg;base64,' + Buffer.from('fake-wish-ocr').toString('base64');
    const pw1 = (await B('POST', '/api/v1/wishes/create', { body: { src: 'photo', file_name: 'IMG_7001.jpg', data: wjpg } })).json.data;
    const pw2 = (await B('POST', '/api/v1/wishes/create', { body: { src: 'photo', file_name: 'IMG_7002.jpg', data: wjpg } })).json.data;
    const pend = async (extra) => (await api('POST', '/api/v1/ocr/pending', { ...MK, body: { limit: 20, ...extra } })).json.data.jobs;
    check('舊版 n8n（沒說要許願）拿不到許願工作，不會回寫失敗', (await pend({})).every((j) => j.kind === 'cart'));
    const wjobs = (await pend({ include_wishes: true })).filter((j) => j.kind === 'wish');
    check('新版 n8n 帶 include_wishes 才拿到照片許願，照片是簽名網址',
      wjobs.some((j) => j.wish_id === pw1.wish_id) && wjobs.some((j) => j.wish_id === pw2.wish_id)
      && wjobs.every((j) => /token=t900/.test(j.image_url)), wjobs);
    check('領走之後 10 分鐘內不會再發一次', !(await pend({ include_wishes: true })).some((j) => j.kind === 'wish' && j.wish_id === pw1.wish_id));
    check('沒帶機器金鑰不能回寫',
      (await api('POST', '/api/v1/ocr/result', { body: { wish_id: pw1.wish_id, name: 'x', ai_confidence: 'high' } })).status === 401);
    const r1 = (await api('POST', '/api/v1/ocr/result', { ...MK,
      body: { wish_id: pw1.wish_id, name: 'Combi 手口濕巾 80 抽', name_ja: 'コンビ 手口ふき', ai_confidence: 'high' } })).json.data;
    check('AI 的品名寫回許願，回應帶新的許願', r1.applied === true && r1.wish.item_name === 'Combi 手口濕巾 80 抽'
      && r1.wish.item_name_ja === 'コンビ 手口ふき', r1);
    await api('POST', '/api/v1/wishes/wall', { token: owner, body: { wish_id: pw2.wish_id, status: 'public', item_name: 'x' } });
    await B('POST', '/api/v1/wishes/share', { body: { wish_id: pw2.wish_id, public: true } });
    const named2 = (await api('POST', '/api/v1/wishes/wall', { token: owner, body: { wish_id: pw2.wish_id, status: 'public', item_name: '店家取的名字' } })).json.data;
    const r2 = (await api('POST', '/api/v1/ocr/result', { ...MK,
      body: { wish_id: pw2.wish_id, name: 'AI 晚到的名字', ai_confidence: 'high' } })).json.data;
    check('店家已經改過名 → AI 晚到的結果不覆蓋', named2.item_name === '店家取的名字' && r2.applied === false
      && r2.wish.item_name === '店家取的名字', r2);
    const pw3 = (await B('POST', '/api/v1/wishes/create', { body: { src: 'photo', file_name: 'IMG_7003.jpg', data: wjpg } })).json.data;
    const r3 = (await api('POST', '/api/v1/ocr/result', { ...MK, body: { wish_id: pw3.wish_id, name: '可能是奶瓶', ai_confidence: 'low' } })).json.data;
    check('AI 沒把握（low）→ 不改名，維持「照片許願」', r3.applied === false && r3.wish.item_name === '照片許願', r3);
    check('辨識結束的許願不會再發出去（不重複花錢）',
      !(await pend({ include_wishes: true })).some((j) => j.kind === 'wish' && [pw1.wish_id, pw2.wish_id, pw3.wish_id].includes(j.wish_id)));
    check('找不到的許願 → 404', (await api('POST', '/api/v1/ocr/result', { ...MK, body: { wish_id: 'W_none', name: 'x', ai_confidence: 'high' } })).status === 404);
    const aiLog = (await api('GET', '/api/v1/audit/list?limit=30', { token: owner })).json.data.find((l) => l.action === 'wish.ai_name' && l.target === pw1.wish_id);
    check('稽核記下 AI 取了什麼名字，經手人是系統自動', aiLog?.detail.name === 'Combi 手口濕巾 80 抽' && aiLog.actor_label === '系統自動', aiLog);
    }

    {
    section('多張照片一次上架（017）：每張照片 = 一件商品，AI 讀品名和台幣售價，一起刊登');
    const MK = { 'X-Notify-Token': 'smoke-notify-secret' };
    const jpgL = 'data:image/jpeg;base64,' + Buffer.from('fake-listing-jpeg').toString('base64');
    const up = async (body) => api('POST', '/api/v1/listings/upload', { token: owner, body });
    const a1 = (await up({ data: jpgL, size_note: '90 / 100 / 110' })).json.data;
    const a2 = (await up({ data: jpgL })).json.data;
    const a3 = (await up({ data: jpgL })).json.data;
    check('上傳 3 張 → 3 筆草稿，先顯示「正在辨識照片…」，照片放在喊單資料夾', [a1, a2, a3].every((d) => d && d.ocr === 'reading' && /正在辨識/.test(d.hint))
      && storageMock.objects.has(`broadcast/draft-${a1.draft_id}.jpg`), [a1, a2, a3]);
    check('不是圖片 → BAD_IMAGE', (await up({ data: 'nope' })).json.error?.code === 'BAD_IMAGE');
    check('小幫手不能上架 → 403', (await api('POST', '/api/v1/listings/upload', { token: helper, body: { data: jpgL } })).status === 403);
    const oldFlow = (await api('POST', '/api/v1/ocr/pending', { headers: MK, body: { limit: 50, include_wishes: true } })).json.data.jobs;
    check('舊版 n8n（沒帶 include_listings）領不到上架照片', !oldFlow.some((j) => j.kind === 'listing'));
    const jobs = (await api('POST', '/api/v1/ocr/pending', { headers: MK, body: { limit: 50, include_listings: true } })).json.data.jobs.filter((j) => j.kind === 'listing');
    check('新版帶 include_listings → 3 張照上傳順序領走，附簽名網址', jobs.map((j) => j.listing_id).join() === [a1, a2, a3].map((d) => d.draft_id).join()
      && jobs.every((j) => j.image_url.startsWith(STORAGE_MOCK_URL)), jobs);
    await api('POST', '/api/v1/listings/update', { token: owner, body: { draft_id: a3.draft_id, name: '店主先打的名字' } });
    const res = async (b) => (await api('POST', '/api/v1/ocr/result', { headers: MK, body: b })).json.data;
    const r1 = await res({ listing_id: a1.draft_id, name: '小花刺繡圍兜', price_twd: 390, ai_confidence: 'high' });
    const r2 = await res({ listing_id: a2.draft_id, name: '溫柔小花紗布巾', jpy_taxed: 1639, ai_confidence: 'medium' });
    const r3 = await res({ listing_id: a3.draft_id, name: 'AI 的名字', ai_confidence: 'high' });
    check('讀到台幣 $390 → 品名、售價都填好', r1.applied && r1.draft.name === '小花刺繡圍兜' && r1.draft.price_twd === 390 && /請確認/.test(r1.draft.hint), r1);
    check('照片上只有日幣 → 用價目表換成台幣', r2.draft.price_twd > 0 && r2.draft.jpy_taxed === 1639, r2.draft);
    check('2026-12-08 先改品名 → AI 回結果 → 品名不被覆蓋（AI 沒讀到價錢，價錢照樣空著）', r3.applied === false && r3.draft.name === '店主先打的名字' && r3.draft.price_twd === null
      && r3.draft.name_from_ai === false && /未辨識到單一台幣售價/.test(r3.draft.hint), r3);
    const nopub = await api('POST', '/api/v1/listings/publish', { token: owner, body: { items: [{ draft_id: a1.draft_id }, { draft_id: a3.draft_id }] } });
    check('有一件還沒台幣售價 → BAD_PRICE，一件都不刊登', nopub.json.error?.code === 'BAD_PRICE'
      && (await api('GET', '/api/v1/listings/drafts', { token: owner })).json.data.filter((d) => [a1, a3].some((x) => x.draft_id === d.draft_id)).length === 2, nopub.json);
    const pub = await api('POST', '/api/v1/listings/publish', { token: owner, body: { quantity: 3,
      items: [{ draft_id: a1.draft_id }, { draft_id: a2.draft_id, name: '紗布巾（改名）' }, { draft_id: a3.draft_id, price_twd: 450 }] } });
    const bcs = pub.json.data?.broadcasts || [];
    check('一起刊登 3 件 → 開出 3 張喊單，照片、名稱、價錢、數量都對', pub.status === 200 && pub.json.data.count === 3
      && bcs[0].name === '小花刺繡圍兜' && bcs[0].price_twd === 390 && bcs[1].name === '紗布巾（改名）' && bcs[2].price_twd === 450
      && bcs.every((b) => b.quantity === 3 && b.image_url && b.image_url.startsWith(STORAGE_MOCK_URL)), pub.json);
    check('尺寸備註「90 / 100 / 110」→ 變成喊單的尺寸選項', JSON.stringify(bcs[0].sizes) === '["90","100","110"]', bcs[0].sizes);
    check('刊登後草稿清單清空', !(await api('GET', '/api/v1/listings/drafts', { token: owner })).json.data.some((d) => [a1, a2, a3].some((x) => x.draft_id === d.draft_id)));
    const again = await api('POST', '/api/v1/listings/publish', { token: owner, body: { items: [{ draft_id: a1.draft_id }] } });
    check('同一張不能刊登兩次 → ALREADY_POSTED', again.json.error?.code === 'ALREADY_POSTED', again.json);
    // 2026-12-08 周小姐回報：先打了價錢，AI 的品名就一直沒填進去
    const sqlq = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    const a5 = (await up({ data: jpgL })).json.data;
    await api('POST', '/api/v1/listings/update', { token: owner, body: { draft_id: a5.draft_id, price_twd: 680 } });
    await api('POST', '/api/v1/ocr/pending', { headers: MK, body: { limit: 50, include_listings: true } });
    const r5 = await res({ listing_id: a5.draft_id, name: '黃色條紋床包被套組', price_twd: 999, ai_confidence: 'high' });
    check('先改價格 → AI 回結果 → 品名有填、價格沒被覆蓋', r5.applied === true && JSON.stringify(r5.applied_fields) === '["name"]'
      && r5.draft.name === '黃色條紋床包被套組' && r5.draft.price_twd === 680 && /價錢/.test(r5.reason), r5);
    // 正式庫已經卡住的草稿（舊邏輯：edited、name 空、ai_name 有值）：不用重新辨識，打開就看得到 AI 的品名
    const a6 = (await up({ data: jpgL })).json.data;
    await sqlq("UPDATE listing_drafts SET edited = true, price_twd = 520, ai_name = '藍色小熊連身衣', ocr_done_at = now() WHERE draft_id = $1", [a6.draft_id]);
    const d6 = (await api('GET', '/api/v1/listings/drafts', { token: owner })).json.data.find((d) => d.draft_id === a6.draft_id);
    check('舊草稿：name 空、ai_name 有值 → 清單直接帶 AI 品名，標 name_from_ai（「AI 建議，請確認」）', d6 && d6.name === '藍色小熊連身衣' && d6.name_from_ai === true
      && /AI 建議/.test(d6.hint) && d6.price_twd === 520, d6);
    check('（資料庫裡的 name 沒有被改）', (await sqlq('SELECT name FROM listing_drafts WHERE draft_id = $1', [a6.draft_id]))[0].name === null);
    const a7 = (await up({ data: jpgL })).json.data;
    await api('POST', '/api/v1/listings/update', { token: owner, body: { draft_id: a7.draft_id, price_twd: 300 } });
    const noName = await api('POST', '/api/v1/listings/publish', { token: owner, body: { items: [{ draft_id: a6.draft_id }, { draft_id: a7.draft_id }] } });
    check('刊登時品名和 AI 品名都空 → 擋下，回「第 2 張還沒有商品名稱」', noName.json.error?.code === 'BAD_NAME' && /第 2 張還沒有商品名稱/.test(noName.json.error.message), noName.json);
    const pub6 = await api('POST', '/api/v1/listings/publish', { token: owner, body: { items: [{ draft_id: a6.draft_id }] } });
    check('沒帶品名 → 刊登用 AI 的品名', pub6.status === 200 && pub6.json.data.broadcasts[0].name === '藍色小熊連身衣' && pub6.json.data.broadcasts[0].price_twd === 520, pub6.json);
    await api('POST', '/api/v1/listings/remove', { token: owner, body: { draft_id: a7.draft_id } });
    const a4 = (await up({ data: jpgL })).json.data;
    await api('POST', '/api/v1/listings/remove', { token: owner, body: { draft_id: a4.draft_id } });
    check('移除的照片不在清單，也不會再送去辨識', !(await api('GET', '/api/v1/listings/drafts', { token: owner })).json.data.some((d) => d.draft_id === a4.draft_id)
      && !(await api('POST', '/api/v1/ocr/pending', { headers: MK, body: { limit: 50, include_listings: true } })).json.data.jobs.some((j) => j.listing_id === a4.draft_id));
    const home = (await B('GET', '/api/v1/home/summary')).json.data;
    check('客人首頁看得到剛刊登的喊單', bcs.every((b) => home.broadcast.some((x) => x.send_id === b.send_id)));
    }

    {
    section('許願與＋1 排行（018）：依想要人數排、搜尋、篩選、更新尋找進度');
    const rk = async (qs = '') => (await api('GET', '/api/v1/wishes/ranking' + qs, { token: helper })).json.data;
    const all = await rk();
    check('依想要人數由多到少排，名次從 1 開始', all.length > 0 && all[0].rank === 1 && all.every((w, i) => i === 0 || all[i - 1].wants >= w.wants), all.map((w) => w.wants));
    check('預設不含已下單的', all.every((w) => w.wish_status !== '已下單'));
    const top = all.find((w) => !w.broadcast_send_id) || all[0];
    const found = await rk('?q=' + encodeURIComponent(top.item_name.slice(0, 3)));
    check('搜尋品名找得到', found.some((w) => w.wish_id === top.wish_id), found.map((w) => w.item_name));
    check('搜尋客人暱稱也找得到', (await rk('?q=' + encodeURIComponent(top.nickname))).some((w) => w.wish_id === top.wish_id));
    const pg = await api('POST', '/api/v1/wishes/progress', { token: helper, body: { wish_id: top.wish_id, note: '大阪店問過了，下週補貨' } });
    check('更新尋找進度（一句話）', pg.status === 200 && pg.json.data.progress_note === '大阪店問過了，下週補貨' && !!pg.json.data.progress_at, pg.json);
    const mineList = (await api('GET', '/api/v1/wishes/list', { token: buyer })).json.data;
    const mineHit = mineList.find((w) => w.wish_id === top.wish_id);
    check('客人「我的許願」看得到尋找進度（如果是他的）', !mineHit || mineHit.progress_note === '大阪店問過了，下週補貨', mineHit);
    check('沒寫進度也沒選狀態 → BAD_REQUEST', (await api('POST', '/api/v1/wishes/progress', { token: helper, body: { wish_id: top.wish_id } })).json.error?.code === 'BAD_REQUEST');
    check('包貨人員不能改進度 → 403', (await api('POST', '/api/v1/wishes/progress', { token: packer, body: { wish_id: top.wish_id, note: 'x' } })).status === 403);
    const later = await api('POST', '/api/v1/wishes/progress', { token: helper, body: { wish_id: top.wish_id, status: '保留下團' } });
    check('順便改狀態 → 保留下團，進度那句話還在', later.json.data?.progress === '保留下團' && later.json.data.progress_note === '大阪店問過了，下週補貨', later.json);
    check('篩「保留下團」看得到它', (await rk('?progress=later')).some((w) => w.wish_id === top.wish_id));
    await api('POST', '/api/v1/wishes/progress', { token: helper, body: { wish_id: top.wish_id, status: '待處理' } });
    }

    {
    section('商品資料庫（019）：型錄＋喊單合在一起看、搜尋、篩選、新增、改採購線');
    const cat = async (qs = '', token = owner) => (await api('GET', '/api/v1/catalog/list' + qs, { token })).json.data;
    const all = await cat();
    check('型錄和喊單都在同一張表，每列有來源、狀態', all.rows.some((r) => r.source === 'catalog') && all.rows.some((r) => r.source === 'broadcast')
      && all.rows.every((r) => r.key && r.status_zh), all.rows.slice(0, 3));
    check('一開始全部是「待分類」', all.untagged === all.total && all.lines.length === 0, [all.untagged, all.total]);
    const nw = await api('POST', '/api/v1/catalog/create', { token: owner, body: { name: '小花刺繡圍兜', line: '日本線', variant: '粉紅', sizes: '90 / 100', price_twd: 390 } });
    check('＋新增商品 → 寫進型錄，自動配商品編號', nw.status === 200 && /^P\d+$/.test(nw.json.data.id) && nw.json.data.line === '日本線'
      && JSON.stringify(nw.json.data.sizes) === '["90","100"]', nw.json);
    check('新增要店主權限（小幫手 403）', (await api('POST', '/api/v1/catalog/create', { token: helper, body: { name: 'x' } })).status === 403);
    const p01 = all.rows.find((r) => r.key === 'sku:P01');
    const up = await api('POST', '/api/v1/catalog/update', { token: owner, body: { key: 'sku:P01', line: '日本線' } });
    check('補上採購線', up.json.data?.line === '日本線', up.json);
    const bcRow = all.rows.find((r) => r.source === 'broadcast' && r.sold > 0);
    if (bcRow) {
      const lock = await api('POST', '/api/v1/catalog/update', { token: owner, body: { key: bcRow.key, price_twd: 1 } });
      check('喊單已經有人搶 → 售價不能改（PRICE_LOCKED）', lock.json.error?.code === 'PRICE_LOCKED', lock.json);
    }
    const kr = await api('POST', '/api/v1/catalog/update', { token: owner, body: { key: all.rows.find((r) => r.source === 'broadcast').key, line: '韓國線' } });
    check('喊單也可以標採購線', kr.json.data?.line === '韓國線', kr.json);
    const jp = await cat('?line=' + encodeURIComponent('日本線'));
    check('照採購線篩：日本線 2 件', jp.total === 2 && jp.rows.every((r) => r.line === '日本線') && jp.lines.join() === '日本線,韓國線', jp);
    check('「待分類」少了 3 件', (await cat('?line=__none')).total === all.untagged - 2, all.untagged);
    check('搜尋款式找得到', (await cat('?q=' + encodeURIComponent('粉紅'))).rows.some((r) => r.name === '小花刺繡圍兜'));
    check('只看喊單', (await cat('?source=broadcast')).rows.every((r) => r.source === 'broadcast'));
    const pk = await cat('', packer);
    check('包貨人員看得到商品，但看不到售價', pk.rows.length > 0 && pk.rows.every((r) => !('price_twd' in r)));
    const bd = (await api('GET', '/api/v1/procurement/board?batch=' + encodeURIComponent(p01.batch), { token: helper })).json.data.rows;
    check('連線採買清單的每項帶採購線（商品資料庫填的）', bd.some((r) => r.sku === 'P01' && r.line === '日本線') && bd.every((r) => 'line' in r), bd.map((r) => [r.sku, r.line]));
    void p01;
    }

    section('後台 — 訂單報價（0 元品項不能漏）');
    const nx = (await B('POST', '/api/v1/cart/add-text', { body: { name: '藥妝店限定面膜', qty: 2 } })).json.data;
    check('沒填日幣的文字品項價格為 null', nx.price_twd === null);
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [nx.cart_id] } });
    const qo = (await B('POST', '/api/v1/orders/checkout',
      { body: { cart_ids: [nx.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    check('結帳成立，但這一項以 0 元入單', qo.items[0].unit_price_twd === 0 && qo.total_twd === 70, qo);
    const blocked = await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: qo.order_id, to: '已報價' } });
    check('有 0 元品項時，直接轉「已報價」被擋 → 409 UNPRICED_ITEMS', blocked.json.error?.code === 'UNPRICED_ITEMS', blocked.json);
    check('店主強制轉換也一樣擋',
      (await api('POST', '/api/v1/orders/transition',
        { token: owner, body: { order_id: qo.order_id, to: '已報價', force: true, reason: 'x' } })).json.error?.code === 'UNPRICED_ITEMS');
    check('理貨不能報價', (await api('POST', '/api/v1/orders/quote',
      { token: packer, body: { order_id: qo.order_id, items: [] } })).status === 403);
    const hq = await api('POST', '/api/v1/orders/quote', { token: helper, body: { order_id: qo.order_id, items: [{ item_id: qo.items[0].item_id, jpy_taxed: 979 }] } });
    check('小幫手不能報價、改價 → 403 OWNER_ONLY「只有店主可以改價」（2026-12-21 Nick 決定）', hq.status === 403 && hq.json.error?.code === 'OWNER_ONLY' && /只有店主/.test(hq.json.error.message), hq.json);
    const quoted = (await api('POST', '/api/v1/orders/quote', { token: owner,
      body: { order_id: qo.order_id, items: [{ item_id: qo.items[0].item_id, jpy_taxed: 979 }] } })).json.data;
    check('報價 → 查表 350 × 2 + 運費 70 = 770，並轉為已報價',
      quoted.status === '已報價' && quoted.total_twd === 770 && quoted.items[0].unit_price_twd === 350, quoted);
    const adminView = (await api('GET', `/api/v1/orders/detail?order_id=${qo.order_id}`, { token: owner })).json.data;
    check('店主在後台看得到客人從前台下的品項（沒有 SKU 也不會消失）',
      adminView.items.length === 1 && adminView.items[0].name_zh === '藥妝店限定面膜', adminView.items);
    check('客人看到的訂單同步更新',
      (await B('GET', `/api/v1/orders/detail?order_id=${qo.order_id}`)).json.data.total_twd === 770);

    section('後台 — 對帳單');
    check('沒帶身分不能結算 → 401',
      (await api('POST', '/api/v1/statements/generate', { body: {} })).status === 401);
    check('小幫手不能結算',
      (await api('POST', '/api/v1/statements/generate', { token: helper, body: {} })).status === 401);
    const gen = (await api('POST', '/api/v1/statements/generate', { token: owner, body: { line_user_id: 'U_buyer1' } })).json.data;
    const mine1 = gen.created.find((c) => c.line_user_id === 'U_buyer1');
    check('結算：已報價的單歸進一張新對帳單', !!mine1 && mine1.total_amount >= 770, gen);
    check('重跑不會重複開單',
      (await api('POST', '/api/v1/statements/generate', { token: owner, body: { line_user_id: 'U_buyer1' } })).json.data.created.length === 0);
    check('n8n 帶機器金鑰也能結算（排程用）',
      (await api('POST', '/api/v1/statements/generate',
        { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { line_user_id: 'U_nobody' } })).status === 200);
    const cst = (await B('GET', '/api/v1/statements/list')).json.data.statements.find((x) => x.statement_id === mine1.statement_id);
    check('客人看得到這張對帳單與底下的訂單',
      !!cst && cst.payment_status === '待付款' && cst.order_ids.includes(qo.order_id), cst);
    const pend = (await api('POST', '/api/v1/notify/pending',
      { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { limit: 50 } })).json.data.notifications;
    check('對帳單通知已排入佇列，等 n8n 發 LINE',
      pend.some((n) => n.kind === 'statement' && n.statement_id === mine1.statement_id), pend.map((n) => n.kind));
    {
      const sn = pend.find((n) => n.kind === 'statement' && n.statement_id === mine1.statement_id);
      const sp = sn && (typeof sn.payload === 'string' ? JSON.parse(sn.payload) : sn.payload);
      check('v1.7 對帳單通知：後端組好文案（payload.text，附 ?path=stmt），n8n 不用再自己組',
        !!sp && /對帳單通知/.test(sp.text) && sp.text.includes(mine1.statement_id) && /\?path=stmt/.test(sp.text) && sp.path === 'stmt', sp);
    }
    check('金額對不上不自動認列 → 409',
      (await api('POST', '/api/v1/statements/reconcile',
        { token: owner, body: { statement_id: mine1.statement_id, amount_twd: 1 } })).json.error?.code === 'AMOUNT_MISMATCH');
    const rec = (await api('POST', '/api/v1/statements/reconcile',
      { token: owner, body: { statement_id: mine1.statement_id, amount_twd: mine1.total_amount } })).json.data;
    check('核帳 → 對帳單已核對', rec.payment_status === '已核對', rec);
    check('底下的訂單一起變成已付款',
      (await B('GET', `/api/v1/orders/detail?order_id=${qo.order_id}`)).json.data.paid === true);

    {
    section('對帳單自動結算（每月 15 日、月底；Vercel Cron 每天打一次）');
    const sd = require(path.join(ROOT, 'server', 'lib', 'statement-days'));
    const at = (iso) => new Date(iso);
    check('台灣 11/15 晚上是結算日（預設 15,月底）', sd.isDue('', at('2026-11-15T15:50:00Z')));
    check('台灣 11/30 是月底 → 結算日', sd.isDue('15,月底', at('2026-11-30T15:50:00Z')));
    check('台灣 2/28（平年最後一天）也算月底', sd.isDue('15,月底', at('2027-02-28T15:50:00Z')));
    check('台灣 11/16 不是結算日', !sd.isDue('15,月底', at('2026-11-16T03:00:00Z')));
    check('UTC 11/15 16:30 已經是台灣 11/16 → 不結算（用台灣日期）', !sd.isDue('15,月底', at('2026-11-15T16:30:00Z')));
    check('下次結算日：11/16 之後是 11/30', sd.nextDue('15,月底', at('2026-11-16T03:00:00Z')) === '2026-11-30');
    const cron = (headers = {}) => fetch(BASE + '/api/v1/cron/statements', { headers }).then(async (r) => ({ status: r.status, json: await r.json() }));
    check('排程路由沒帶金鑰 → 401', (await cron()).status === 401);
    check('金鑰錯 → 401', (await cron({ 'X-Notify-Token': 'nope' })).status === 401);
    check('Vercel Cron 帶 Authorization: Bearer CRON_SECRET 也能打', (await cron({ Authorization: 'Bearer smoke-cron-secret' })).status === 200);
    check('Bearer 錯的 CRON_SECRET → 401', (await cron({ Authorization: 'Bearer wrong' })).status === 401);
    const SET = (body) => api('POST', '/api/v1/settings/shop', { token: owner, body });
    check('結算日可以填「月底」', (await SET({ statement_days: '月底, 15' })).json.data?.values.statement_days === '15,月底');
    check('結算日填 31 → BAD_SETTING（請用「月底」）', (await SET({ statement_days: '31' })).json.error?.code === 'BAD_SETTING');
    const today = sd.taipeiToday();
    const todayTok = today.d <= 28 ? String(today.d) : today.d === today.last ? '月底' : null;
    const notToday = today.d === 1 ? '2' : '1';
    await SET({ statement_days: notToday });
    const skip = (await cron({ 'X-Notify-Token': 'smoke-notify-secret' })).json.data;
    check('今天不是結算日 → 不結算，並告訴你下次是哪天', skip.ran === false && /不是結算日/.test(skip.reason) && !!skip.next, skip);
    check('客人首頁看得到下次結算日', (await B('GET', '/api/v1/home/summary')).json.data.shop.next_statement_date === skip.next);
    if (todayTok) {
      await SET({ statement_days: todayTok, statement_auto: 'off' });
      const off = (await cron({ 'X-Notify-Token': 'smoke-notify-secret' })).json.data;
      check('店主關掉自動結算 → 不結算', off.ran === false && /關掉/.test(off.reason), off);
      check('關掉之後首頁不顯示下次結算日', (await B('GET', '/api/v1/home/summary')).json.data.shop.next_statement_date === null);
      await SET({ statement_auto: '' });
      const run = (await cron({ 'X-Notify-Token': 'smoke-notify-secret' })).json.data;
      check('今天是結算日 → 自動結算', run.ran === true && Number.isInteger(run.created), run);
      const again = (await cron({ 'X-Notify-Token': 'smoke-notify-secret' })).json.data;
      check('同一天再打一次 → 不重複結算', again.ran === false && /已經結算過/.test(again.reason), again);
      const autoLog = (await api('GET', '/api/v1/audit/list?limit=20', { token: owner })).json.data.find((l) => l.action === 'statements.generate' && l.detail.auto);
      check('稽核記一筆「每月自動結算」，經手人是系統自動（排程）', autoLog?.actor_label === '系統自動（排程）', autoLog);
    }
    await SET({ statement_days: '15,月底', statement_auto: '' });

    // 結算紀錄（2026-11-25）：每次排程來敲門都留一筆，後台看得到燈號。
    const AS = async () => (await api('GET', '/api/v1/statements/auto-status', { token: owner })).json.data;
    const VC = { 'User-Agent': 'vercel-cron/1.0' };
    await cron({ ...VC, Authorization: 'Bearer smoke-cron-secret' });
    const g = await AS();
    check('Vercel 排程帶對鑰匙 → 綠燈，記下上次檢查時間、結果、下次結算日', g.on && g.light === 'green' && g.last_check?.via === 'vercel'
      && ['skipped', 'ran'].includes(g.last_check.result) && Date.now() - new Date(g.last_check.at).getTime() < 60e3 && !!g.next_date, g);
    await cron({ Authorization: 'Bearer wrong' });
    check('路人沒鑰匙亂打 → 401，但不會把後台的燈弄成紅的', (await AS()).light === 'green');
    const bad = await cron({ ...VC, Authorization: 'Bearer wrong' });
    // 2026-12-21（QA Y3）：User-Agent 誰都能假裝 → 鑰匙不對一律只記 log、燈不會變紅
    check('UA 假裝成 vercel-cron、鑰匙不對 → 401，燈不會被弄紅（QA Y3）', bad.status === 401 && (await AS()).light === 'green');
    // 真的排程壞掉：超過 36 小時沒有成功的檢查 → 燈自己變紅（假時鐘：把上次檢查時間往前調）
    {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try {
        await c.query("UPDATE settings SET value = jsonb_set(value::jsonb, '{at}', to_jsonb((now() - interval '40 hours')::text))::text WHERE key = 'statements_auto_check'");
      } finally { await c.end(); }
    }
    const r = await AS();
    check('超過 36 小時沒有成功的排程檢查 → 紅燈，說明去看 Vercel Cron', r.light === 'red' && /Cron/.test(r.say), r);
    const homeRed = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
    check('紅燈時後台首頁「今天要處理」最上面出現「自動結算沒有正常執行」', homeRed.todo[0]?.kind === 'auto_statement' && homeRed.auto_statement.light === 'red', homeRed.todo[0]);
    const homeHelper = (await api('GET', '/api/v1/dashboard/summary', { token: helper })).json.data;
    check('小幫手看不到結算燈號（auto_statement 是 null）', homeHelper.auto_statement === null && !homeHelper.todo.some((t) => t.kind === 'auto_statement'));
    check('小幫手不能讀結算狀態 → 403', (await api('GET', '/api/v1/statements/auto-status', { token: helper })).status === 403);
    await cron({ ...VC, Authorization: 'Bearer smoke-cron-secret' });
    check('鑰匙修好、下一次排程進來 → 回到綠燈，首頁的提醒自己消失', (await AS()).light === 'green'
      && !(await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data.todo.some((t) => t.kind === 'auto_statement'));
    {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      const cur = JSON.parse((await c.query("SELECT value FROM settings WHERE key = 'statements_auto_check'")).rows[0].value);
      cur.at = new Date(Date.now() - 48 * 3600e3).toISOString();
      await c.query("UPDATE settings SET value = $1 WHERE key = 'statements_auto_check'", [JSON.stringify(cur)]);
      await c.end();
    }
    check('超過一天半沒收到排程（例如 Cron 被關掉）→ 紅燈', /一天半/.test((await AS()).say) && (await AS()).light === 'red');
    await SET({ statement_auto: 'off' });
    check('店主關掉自動結算 → 灰燈，提醒要手動結算，不算紅燈', (await AS()).light === 'grey' && (await AS()).next_date === null);
    await SET({ statement_auto: '' });
    await cron({ ...VC, Authorization: 'Bearer smoke-cron-secret' });
    }

    section('付清對帳單 → 自動恢復喊單資格');
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { shout_drop_limit: '' } });
    check('上限回到 1，前面棄單的客人目前是暫停狀態',
      (await B('GET', '/api/v1/me/profile')).json.data.shout_suspended === true);
    check('還有別張對帳單沒付清 → 這次核帳不恢復', rec.shout_restored === false, rec);
    const seedStmt = (await api('GET', '/api/v1/statements/admin-list', { token: owner })).json.data
      .find((x) => x.statement_id === 'STMT-SEED-001');
    const rec2 = (await api('POST', '/api/v1/statements/reconcile',
      { token: owner, body: { statement_id: 'STMT-SEED-001', amount_twd: Number(seedStmt.total_amount) } })).json.data;
    const prof4 = (await B('GET', '/api/v1/me/profile')).json.data;
    check('最後一張也付清 → 棄單歸零、恢復喊單資格',
      rec2.shout_restored === true && prof4.shout_drops === 0 && prof4.shout_suspended === false, { rec2, prof4 });
    const auditRows = (await api('GET', '/api/v1/audit/list?limit=20', { token: owner })).json.data;
    check('自動恢復記在稽核軌跡，看得出是「付清」恢復的',
      auditRows.some((l) => l.action === 'members.drops_reset' && l.detail?.reason === 'paid'
        && l.subject_label && !/U_buyer1/.test(l.subject_label)));

    {
    section('三種客人通知（v1.6）：報價好了、收到款項、缺貨');
    const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const pending = async () => (await api('POST', '/api/v1/notify/pending', { ...MK, body: { limit: 100 } })).json.data.notifications;
    const txt = (n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload).text;
    const tv = (await pending()).filter((n) => n.kind === 'transfer_verified' && n.statement_id === mine1.statement_id);
    check('店主核對對帳單 → 排一則「已確認收到您的付款」（附金額）', tv.length === 1 && /已確認收到您的付款/.test(txt(tv[0]))
      && txt(tv[0]).includes(mine1.statement_id), tv.map(txt));
    // 一張新訂單：文字下單 → 結帳 → 店主報價
    const c1 = (await B('POST', '/api/v1/cart/add-text', { body: { name: '通知測試 布丁', qty: 2 } })).json.data;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [c1.cart_id] } });
    const o1 = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [c1.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    const od = (await api('GET', `/api/v1/orders/detail?order_id=${o1.order_id}`, { token: owner })).json.data;
    await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o1.order_id, items: [{ item_id: od.items[0].item_id, unit_price_twd: 300 }] } });
    const q1 = (await pending()).filter((n) => n.kind === 'quoted' && n.order_id === o1.order_id);
    check('訂單報價（待確認 → 已報價）→ 排一則「報價好了」，寫出金額、結算日與訂單連結',
      q1.length === 1 && /報價好了/.test(txt(q1[0])) && /NT\$600/.test(txt(q1[0])) && /\?path=orders/.test(txt(q1[0])) && /結算/.test(txt(q1[0])), q1.map(txt));
    await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o1.order_id, items: [{ item_id: od.items[0].item_id, unit_price_twd: 320 }] } });
    check('之後改價不再通知（同一張訂單只通知一次）', (await pending()).filter((n) => n.kind === 'quoted' && n.order_id === o1.order_id).length === 0);
    await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: o1.order_id, to: '缺貨' } });
    const oos = (await pending()).filter((n) => n.kind === 'out_of_stock' && n.order_id === o1.order_id);
    check('訂單標成「缺貨」→ 排一則缺貨通知（店家會聯絡補買／換貨／退款）', oos.length === 1 && /缺貨通知/.test(txt(oos[0])) && /退款/.test(txt(oos[0])), oos.map(txt));
    const pth = (n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload).path;
    check('v1.7 訂單缺貨通知：附「查看訂單」連結（?path=orders），payload.path = orders',
      /\?path=orders/.test(txt(oos[0])) && pth(oos[0]) === 'orders', [txt(oos[0]), pth(oos[0])]);
    // 單張訂單收款
    const c2 = (await B('POST', '/api/v1/cart/add-text', { body: { name: '通知測試 果凍', qty: 1 } })).json.data;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [c2.cart_id] } });
    const o2 = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [c2.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    const od2 = (await api('GET', `/api/v1/orders/detail?order_id=${o2.order_id}`, { token: owner })).json.data;
    await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o2.order_id, advance: false, items: [{ item_id: od2.items[0].item_id, unit_price_twd: 200 }] } });
    const o2fresh = (await api('GET', `/api/v1/orders/detail?order_id=${o2.order_id}`, { token: owner })).json.data;
    check('報價但不推進狀態（advance:false）→ 不通知', (await pending()).filter((n) => n.kind === 'quoted' && n.order_id === o2.order_id).length === 0);
    await api('POST', '/api/v1/payments/reconcile', { token: owner, body: { order_id: o2.order_id, amount_twd: Number(o2fresh.total_twd) } });
    const tv2 = (await pending()).filter((n) => n.kind === 'transfer_verified' && n.order_id === o2.order_id);
    check('單張訂單收款認列 → 也排「已確認收到您的付款」', tv2.length === 1 && txt(tv2[0]).includes(o2.order_id), tv2.map(txt));
    check('v1.7 單張訂單收到款項 → 點了去「我的訂單」（?path=orders），不是對帳單',
      /\?path=orders/.test(txt(tv2[0])) && pth(tv2[0]) === 'orders', [txt(tv2[0]), pth(tv2[0])]);
    // 許願
    const wq = (await B('POST', '/api/v1/wishes/create', { body: { src: 'text', item_name: '通知測試 許願奶瓶' } })).json.data;
    await api('POST', '/api/v1/wishes/quote', { token: owner, body: { wish_id: wq.wish_id, quote_twd: 650 } });
    const wqn = (await pending()).filter((n) => n.kind === 'quoted' && !n.order_id);
    check('許願報價 → 排「你許的願有報價了」（附我的許願連結）', wqn.some((n) => /許願奶瓶/.test(txt(n)) && /NT\$650/.test(txt(n)) && /\?path=wish/.test(txt(n))), wqn.map(txt));
    check('v1.7 許願報價 payload.path = wish；訂單報價 payload.path = orders', wqn.every((n) => pth(n) === 'wish') && pth(q1[0]) === 'orders', [wqn.map(pth), pth(q1[0])]);
    await api('POST', '/api/v1/wishes/quote', { token: owner, body: { wish_id: wq.wish_id, quote_twd: 700 } });
    check('許願改價不重複通知', (await pending()).filter((n) => n.kind === 'quoted' && !n.order_id).length === 0);
    const wo = (await B('POST', '/api/v1/wishes/create', { body: { src: 'text', item_name: '通知測試 缺貨的許願' } })).json.data;
    await api('POST', '/api/v1/wishes/mark', { token: helper, body: { wish_id: wo.wish_id, status: '現場缺貨' } });
    const won = (await pending()).filter((n) => n.kind === 'out_of_stock' && !n.order_id);
    check('許願標「現場缺貨」→ 排缺貨通知', won.some((n) => /缺貨的許願/.test(txt(n))), won.map(txt));
    check('v1.7 許願缺貨 → 點了去「我的許願」（?path=wish），不是我的訂單',
      won.every((n) => /\?path=wish/.test(txt(n)) && pth(n) === 'wish'), won.map((n) => [txt(n), pth(n)]));
    await api('POST', '/api/v1/wishes/mark', { token: helper, body: { wish_id: wq.wish_id, status: '保留下團' } });
    check('標成其他狀態（保留下團）不通知', (await pending()).filter((n) => n.kind === 'out_of_stock' && !n.order_id).length === 0);
    }

    {
    section('出貨申請（v1.6 ④）：客人申請併單／拆單 → 店主審核 → 自動產生出貨單');
    const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const pending = async () => (await api('POST', '/api/v1/notify/pending', { ...MK, body: { limit: 100 } })).json.data.notifications;
    const txt = (n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload).text;
    const pl = (n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload);
    const detail = async (id) => (await api('GET', `/api/v1/orders/detail?order_id=${id}`, { token: owner })).json.data;
    const newOrder = async (names, price = 300, quote = true) => {
      const ids = [];
      for (const n of names) ids.push((await B('POST', '/api/v1/cart/add-text', { body: { name: n, qty: 1 } })).json.data.cart_id);
      await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: ids } });
      const o = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: ids, pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
      if (quote) {
        const d = await detail(o.order_id);
        await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o.order_id, items: d.items.map((i) => ({ item_id: i.item_id, unit_price_twd: price })) } });
      }
      return detail(o.order_id);
    };
    const oa = await newOrder(['併單 A 奶嘴']);
    const ob = await newOrder(['併單 B 圍兜']);
    const oc = await newOrder(['併單 C 襪子']);
    const oe = await newOrder(['併單 E 帽子']);
    const op = await newOrder(['還沒報價的單'], 300, false);
    check('準備：四張已報價的單（各有運費）＋一張待確認', [oa, ob, oc, oe].every((o) => o.status === '已報價' && Number(o.ship_fee_twd) > 0) && op.status === '待確認',
      [oa, ob, oc, oe, op].map((o) => [o.status, o.ship_fee_twd]));

    const one = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [oa.order_id] } });
    check('併單只選 1 張 → TOO_FEW_ORDERS', one.status === 400 && one.json.error.code === 'TOO_FEW_ORDERS', one.json);
    const unq = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [oa.order_id, op.order_id] } });
    check('還沒報價的單不能併 → NOT_QUOTED（價錢定了才知道運費退多少）', unq.status === 409 && unq.json.error.code === 'NOT_QUOTED', unq.json);
    const other = await api('POST', '/api/v1/ship-requests/create', { token: buyer2, body: { kind: 'merge', order_ids: [oa.order_id, ob.order_id] } });
    check('別人的訂單不能拿來申請 → 404', other.status === 404 && other.json.error.code === 'ORDER_NOT_FOUND', other.json);
    const badTo = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [oa.order_id, ob.order_id], ship_to_order_id: oc.order_id } });
    check('寄送地址要用勾選的其中一張 → BAD_SHIP_TO', badTo.status === 400 && badTo.json.error.code === 'BAD_SHIP_TO', badTo.json);

    const mr = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [oa.order_id, ob.order_id], ship_to_order_id: ob.order_id, note: '請裝同一箱' } });
    check('客人申請併單 → 審核中，寄送地址那張排第一', mr.status === 200 && mr.json.data.status === 'pending' && mr.json.data.status_zh === '審核中'
      && mr.json.data.order_ids[0] === ob.order_id && mr.json.data.note === '請裝同一箱' && mr.json.data.ship_group === null, mr.json);
    const dupR = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [oa.order_id, oc.order_id] } });
    check('同一張單已經在審核中的申請裡 → ALREADY_REQUESTED', dupR.status === 409 && dupR.json.error.code === 'ALREADY_REQUESTED', dupR.json);
    const mr2 = (await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [oc.order_id, oe.order_id] } })).json.data;

    const home1 = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
    check('後台首頁「今天要處理」出現「出貨申請等你審核」', home1.todo.some((t) => t.kind === 'ship_request' && /2 筆出貨申請/.test(t.title) && t.link === '#/ship-requests'), home1.todo);
    const al = (await api('GET', '/api/v1/ship-requests/admin-list?status=pending', { token: owner })).json.data;
    const alm = al.find((x) => x.request_id === mr.json.data.request_id);
    check('後台審核列表：看得到暱稱、每張單的金額、運費、品項', !!alm && alm.nickname && alm.orders.length === 2
      && alm.orders.every((o) => o.items.length >= 1 && o.ship_fee_twd > 0), alm);
    const hAppr = await api('POST', '/api/v1/ship-requests/approve', { token: helper, body: { request_id: mr.json.data.request_id } });
    check('小幫手不能審核（會動到運費）→ 403', hAppr.status === 403, hAppr.json);
    const bAppr = await B('POST', '/api/v1/ship-requests/approve', { body: { request_id: mr.json.data.request_id } });
    check('客人不能自己核准 → 403', bAppr.status === 403, bAppr.json);

    const appr = await api('POST', '/api/v1/ship-requests/approve', { token: owner, body: { request_id: mr.json.data.request_id, decision_note: '週五一起寄' } });
    const ad = appr.json.data;
    const [na, nb] = [await detail(oa.order_id), await detail(ob.order_id)];
    check('店主核准併單 → 自動產生出貨單（待出貨，兩張單、寄到第一張的地址）', appr.status === 200 && ad.status === 'approved' && ad.ship_group
      && ad.ship_group.status === '待出貨' && ad.ship_group.order_ids.length === 2 && ad.ship_group.pickup === nb.pickup, appr.json);
    check('兩張訂單都掛上同一張出貨單', na.ship_group_id === ad.ship_group.ship_group_id && nb.ship_group_id === ad.ship_group.ship_group_id);
    check('第一張保留運費、另一張的運費自動拿掉（總額跟著減）',
      Number(nb.ship_fee_twd) === Number(ob.ship_fee_twd) && Number(na.ship_fee_twd) === 0
      && Number(na.total_twd) === Number(oa.total_twd) - Number(oa.ship_fee_twd)
      && ad.result.fee_waived.length === 1 && ad.result.fee_waived[0].order_id === oa.order_id, { na, ad: ad.result });
    const srn = (await pending()).filter((n) => n.kind === 'ship_request');
    check('LINE 通知客人「併單申請通過」，寫出省下的運費和店家留言',
      srn.length === 1 && /併單申請通過/.test(txt(srn[0])) && /省下運費 NT\$/.test(txt(srn[0])) && /週五一起寄/.test(txt(srn[0]))
      && /\?path=orders/.test(txt(srn[0])) && pl(srn[0]).request_id === ad.request_id, srn.map(txt));
    const again = await api('POST', '/api/v1/ship-requests/approve', { token: owner, body: { request_id: ad.request_id } });
    check('同一筆不能核准兩次 → ALREADY_DECIDED', again.status === 409 && again.json.error.code === 'ALREADY_DECIDED', again.json);
    const regroup = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [oa.order_id, op.order_id] } });
    check('已經在出貨單裡的單不能再併（先看到 NOT_QUOTED 或 ALREADY_GROUPED 都算擋住）', regroup.status === 409, regroup.json);
    const bo = (await B('GET', `/api/v1/orders/detail?order_id=${oa.order_id}`)).json.data;
    check('前台訂單明細多了 ship_group_id', bo.ship_group_id === ad.ship_group.ship_group_id, bo);

    const rjNo = await api('POST', '/api/v1/ship-requests/reject', { token: owner, body: { request_id: mr2.request_id } });
    check('拒絕一定要寫原因（客人會收到）→ REASON_REQUIRED', rjNo.status === 400 && rjNo.json.error.code === 'REASON_REQUIRED', rjNo.json);
    const rj = await api('POST', '/api/v1/ship-requests/reject', { token: owner, body: { request_id: mr2.request_id, decision_note: '帽子還在路上，到了再一起寄' } });
    const rjn = (await pending()).filter((n) => n.kind === 'ship_request');
    check('店主拒絕 → 未核准，客人收到原因', rj.status === 200 && rj.json.data.status === 'rejected' && rjn.length === 1
      && /沒辦法通過/.test(txt(rjn[0])) && /帽子還在路上/.test(txt(rjn[0])), [rj.json, rjn.map(txt)]);
    const oc2 = await detail(oc.order_id);
    check('拒絕不動訂單（運費、出貨單都沒變）', Number(oc2.ship_fee_twd) === Number(oc.ship_fee_twd) && !oc2.ship_group_id);

    // 拆單：一張兩個品項的單，一個到貨了
    const od = await newOrder(['拆單 到貨的奶瓶', '拆單 還沒到的推車'], 500);
    const arrivedItem = od.items.find((i) => /奶瓶/.test(i.name));
    const waitItem = od.items.find((i) => /推車/.test(i.name));
    const noArr = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'split', order_id: od.order_id } });
    check('還沒有品項到貨 → NOT_SPLITTABLE', noArr.status === 409 && noArr.json.error.code === 'NOT_SPLITTABLE', noArr.json);
    {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      await c.query("UPDATE order_items SET item_status = '已到貨' WHERE item_id = $1", [arrivedItem.item_id]);
      await c.end();
    }
    const wrongPick = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'split', order_id: od.order_id, item_ids: [waitItem.item_id] } });
    check('挑還沒到貨的品項先寄 → ITEM_NOT_ARRIVED', wrongPick.status === 409 && wrongPick.json.error.code === 'ITEM_NOT_ARRIVED', wrongPick.json);
    const sr0 = (await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'split', order_id: od.order_id } })).json.data;
    check('不指定品項 → 預設已到貨的全部先寄', sr0.kind === 'split' && sr0.item_ids.length === 1 && sr0.item_ids[0] === arrivedItem.item_id, sr0);
    const cx = await B('POST', '/api/v1/ship-requests/cancel', { body: { request_id: sr0.request_id } });
    check('客人可以取消審核中的申請', cx.status === 200 && cx.json.data.status === 'cancelled', cx.json);
    const cx2 = await B('POST', '/api/v1/ship-requests/cancel', { body: { request_id: sr0.request_id } });
    check('取消過的不能再取消 → ALREADY_DECIDED', cx2.status === 409 && cx2.json.error.code === 'ALREADY_DECIDED', cx2.json);
    const sr = (await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'split', order_id: od.order_id, item_ids: [arrivedItem.item_id] } })).json.data;
    const sa = await api('POST', '/api/v1/ship-requests/approve', { token: owner, body: { request_id: sr.request_id } });
    const sres = sa.json.data && sa.json.data.result;
    const child = sres && await detail(sres.child_order_id);
    const parent = await detail(od.order_id);
    check('店主核准拆單 → 拆出子訂單（-A），子訂單直接「已到貨」，掛自己的出貨單', sa.status === 200 && child
      && child.order_id === `${od.order_id}-A` && child.status === '已到貨' && child.ship_group_id === sres.ship_group_id
      && child.items.length === 1 && child.items[0].item_id === arrivedItem.item_id, [sa.json, child]);
    check('先寄的那箱另收一次運費；母單少了那個品項的金額、運費不變',
      sres.extra_fee_twd > 0 && Number(child.ship_fee_twd) === sres.extra_fee_twd && Number(child.total_twd) === 500 + sres.extra_fee_twd
      && Number(parent.total_twd) === Number(od.total_twd) - 500 && Number(parent.ship_fee_twd) === Number(od.ship_fee_twd)
      && parent.items.length === 1, { sres, child: [child.total_twd, child.ship_fee_twd], parent: [parent.total_twd, od.total_twd] });
    const spn = (await pending()).filter((n) => n.kind === 'ship_request');
    check('LINE 通知客人「拆單申請通過」，寫出新訂單號', spn.length === 1 && /拆單申請通過/.test(txt(spn[0])) && txt(spn[0]).includes(child.order_id), spn.map(txt));

    const groups = (await api('GET', '/api/v1/ship-groups/list', { token: packer })).json.data;
    check('出貨單列表（理貨的人也看得到）：兩張出貨單都是待出貨', groups.filter((g) => [ad.ship_group.ship_group_id, sres.ship_group_id].includes(g.ship_group_id)).length === 2
      && groups.every((g) => g.status === '待出貨'), groups);
    const notReady = await api('POST', '/api/v1/ship-groups/ship', { token: owner, body: { ship_group_id: ad.ship_group.ship_group_id } });
    check('併單的出貨單：有單還沒到貨 → NOT_READY，一張都不寄', notReady.status === 409 && notReady.json.error.code === 'NOT_READY'
      && (await detail(oa.order_id)).status === '已報價', notReady.json);
    const unpaidShip = await api('POST', '/api/v1/ship-groups/ship', { token: packer, body: { ship_group_id: sres.ship_group_id } });
    check('還沒付款 → UNPAID（要店主寫原因才能寄）', unpaidShip.status === 409 && unpaidShip.json.error.code === 'UNPAID', unpaidShip.json);
    const shipped = await api('POST', '/api/v1/ship-groups/ship', { token: owner, body: { ship_group_id: sres.ship_group_id, override_reason: '熟客先寄', tracking_no: 'SMK123456' } });
    const childAfter = await detail(child.order_id);
    check('整張出貨單寄出 → 出貨單「已出貨」、訂單「已出貨」、物流單號記在出貨紀錄', shipped.status === 200 && shipped.json.data.status === '已出貨'
      && childAfter.status === '已出貨' && childAfter.shipments.some((s) => s.tracking_no === 'SMK123456'), [shipped.json, childAfter.shipments]);
    check('出貨通知照常排進佇列', (await pending()).some((n) => n.kind === 'shipped' && n.order_id === child.order_id));
    const mine = (await B('GET', '/api/v1/ship-requests/list')).json.data;
    check('客人「我的出貨申請」：看得到 4 筆（核准、未核准、取消、核准），出貨單狀態跟著變', mine.length >= 4
      && mine.find((x) => x.request_id === sr.request_id).ship_group.status === '已出貨'
      && mine.find((x) => x.request_id === mr2.request_id).decision_note.includes('帽子'), mine.map((x) => [x.kind, x.status]));
    const auditR = (await api('GET', '/api/v1/audit/list?limit=200', { token: owner })).json.data;
    const arows = Array.isArray(auditR) ? auditR : auditR.rows || auditR.items || [];
    check('稽核：申請、核准、拒絕、整箱出貨都有紀錄', ['ship_request.create', 'ship_request.approve', 'ship_request.reject', 'ship_request.cancel', 'ship_group.ship']
      .every((a) => arows.some((l) => l.action === a)), arows.slice(0, 5).map((l) => l.action));
    }

    {
    section('出貨申請的寄送方式（v1.7，021）：超商／宅配、沿用會員預設、運費照方式算');
    const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const pending = async () => (await api('POST', '/api/v1/notify/pending', { ...MK, body: { limit: 100 } })).json.data.notifications;
    const txt = (n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload).text;
    const detail = async (id) => (await api('GET', `/api/v1/orders/detail?order_id=${id}`, { token: owner })).json.data;
    const sql = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    const newOrder = async (names, price = 300) => {
      const ids = [];
      for (const n of names) ids.push((await B('POST', '/api/v1/cart/add-text', { body: { name: n, qty: 1 } })).json.data.cart_id);
      await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: ids } });
      const o = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: ids, pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
      const d = await detail(o.order_id);
      await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o.order_id, items: d.items.map((i) => ({ item_id: i.item_id, unit_price_twd: price })) } });
      return detail(o.order_id);
    };
    await sql("UPDATE members SET home_addr = NULL WHERE line_user_id = 'U_buyer1'");
    const pa = await newOrder(['寄送 A 小毯子']);
    const pb = await newOrder(['寄送 B 口水巾']);
    check('準備：兩張超商取貨的已報價單', pa.status === '已報價' && pb.status === '已報價' && pa.pickup !== '宅配到府', [pa.pickup, pa.ship_fee_twd]);

    const badType = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [pa.order_id, pb.order_id], pickup: { type: 'pigeon' } } });
    check('寄送方式不是超商或宅配 → 400 BAD_PICKUP', badType.status === 400 && badType.json.error.code === 'BAD_PICKUP', badType.json);
    const badShape = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [pa.order_id, pb.order_id], pickup: 'home' } });
    check('pickup 不是物件 → 400 BAD_PICKUP', badShape.status === 400 && badShape.json.error.code === 'BAD_PICKUP', badShape.json);
    const noAddr = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [pa.order_id, pb.order_id], pickup: { type: 'home' } } });
    check('宅配沒填地址、會員資料也沒有 → 400 PICKUP_INCOMPLETE（details.missing 列出 addr）', noAddr.status === 400 && noAddr.json.error.code === 'PICKUP_INCOMPLETE'
      && noAddr.json.error.details && noAddr.json.error.details.missing.includes('addr'), noAddr.json);

    const ADDR = '新北市板橋區文化路一段 100 號 5 樓';
    const hr = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [pa.order_id, pb.order_id], pickup: { type: 'home', addr: ADDR, recipient: '周小姐', phone: '0912-345-678' } } });
    const hd = hr.json.data;
    check('申請併單改宅配：回傳 pickup（type、addr、from_default:false）和一行字的 pickup_text', hr.status === 200
      && hd.pickup && hd.pickup.type === 'home' && hd.pickup.addr === ADDR && hd.pickup.from_default === false
      && /宅配到府/.test(hd.pickup_text) && hd.pickup_text.includes(ADDR), hd);
    const mineP = (await B('GET', '/api/v1/ship-requests/list')).json.data.find((x) => x.request_id === hd.request_id);
    check('我的出貨申請也看得到選的寄送方式', mineP && mineP.pickup.type === 'home' && mineP.pickup.addr === ADDR, mineP);

    const al = (await api('GET', '/api/v1/ship-requests/admin-list?status=pending', { token: owner })).json.data.find((x) => x.request_id === hd.request_id);
    check('後台審核：看得到客人選的寄送方式，運費照宅配重算（fee_plan）', al && al.pickup.type === 'home'
      && al.fee_plan.kind === 'merge' && al.fee_plan.pickup_type === 'home' && al.fee_plan.changed === true
      && al.fee_plan.from_twd === Number(pa.ship_fee_twd) && al.fee_plan.to_twd > 0 && al.fee_plan.to_twd !== al.fee_plan.from_twd, al && al.fee_plan);
    const ap = await api('POST', '/api/v1/ship-requests/approve', { token: owner, body: { request_id: hd.request_id } });
    const g = ap.json.data && ap.json.data.ship_group;
    const [na, nb] = [await detail(pa.order_id), await detail(pb.order_id)];
    check('核准 → 出貨單寄宅配（pickup_type:home、地址是客人填的）', ap.status === 200 && g && g.pickup_type === 'home'
      && g.pickup === '宅配到府' && g.pickup_addr === ADDR, ap.json);
    check('底下兩張單也改寄宅配（理貨看到的地址一致）', [na, nb].every((o) => o.pickup === '宅配到府' && o.pickup_addr === ADDR), [na.pickup, nb.pickup]);
    check('第一張單的運費照宅配重算、總額跟著變；第二張運費照舊拿掉', Number(na.ship_fee_twd) === al.fee_plan.to_twd
      && Number(na.total_twd) === Number(pa.total_twd) - Number(pa.ship_fee_twd) + al.fee_plan.to_twd
      && Number(nb.ship_fee_twd) === 0 && ap.json.data.result.fee_changed.order_id === pa.order_id, { na: [na.ship_fee_twd, na.total_twd], r: ap.json.data.result });
    const hn = (await pending()).filter((n) => n.kind === 'ship_request');
    check('LINE 通知寫出「寄到：宅配到府 …」和運費變化', hn.length === 1 && /寄到：宅配到府/.test(txt(hn[0])) && txt(hn[0]).includes(ADDR)
      && /運費 NT\$\d+ → NT\$\d+/.test(txt(hn[0])), hn.map(txt));

    // 拆單：只帶 type:"cvs" → 沿用會員預設門市（smoke 前面設成 全家 板橋溪城店）
    const pd = await newOrder(['寄送 拆單 到貨的', '寄送 拆單 還沒到的'], 400);
    const arrived = pd.items.find((i) => /到貨的/.test(i.name));
    await sql("UPDATE order_items SET item_status = '已到貨' WHERE item_id = $1", [arrived.item_id]);
    const cr = (await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'split', order_id: pd.order_id, pickup: { type: 'cvs' } } })).json.data;
    check('只帶 type:"cvs" → 沿用會員預設門市（from_default:true）', cr.pickup && cr.pickup.type === 'cvs' && cr.pickup.from_default === true
      && cr.pickup.store_name === '板橋溪城店' && /超商取貨 全家 板橋溪城店/.test(cr.pickup_text), cr);
    const al2 = (await api('GET', '/api/v1/ship-requests/admin-list?status=pending', { token: owner })).json.data.find((x) => x.request_id === cr.request_id);
    check('後台審核（拆單）：先寄運費照超商算', al2 && al2.fee_plan.kind === 'split' && al2.fee_plan.pickup_type === 'cvs' && al2.fee_plan.to_twd > 0, al2 && al2.fee_plan);
    const sa = (await api('POST', '/api/v1/ship-requests/approve', { token: owner, body: { request_id: cr.request_id } })).json.data;
    const child = await detail(sa.result.child_order_id);
    check('核准拆單 → 子訂單寄客人選的門市、先寄運費 = 審核畫面顯示的那個數', child.pickup === '全家 板橋溪城店'
      && sa.ship_group.pickup === '全家 板橋溪城店' && sa.ship_group.pickup_type === 'cvs' && sa.result.extra_fee_twd === al2.fee_plan.to_twd, [child.pickup, sa.result]);
    await pending();   // 清掉這段的通知，後面的測試不受影響

    const pe = await newOrder(['寄送 指定門市 A']);
    const pf = await newOrder(['寄送 指定門市 B']);
    const sc = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [pe.order_id, pf.order_id],
      pickup: { type: 'cvs', brand: '7-11', store_id: '991182', store_name: '板橋文化門市', addr: '新北市板橋區文化路一段 1 號' } } });
    check('帶了門市就用帶的（不用會員預設）', sc.status === 200 && sc.json.data.pickup.store_name === '板橋文化門市'
      && sc.json.data.pickup.brand === '7-11' && sc.json.data.pickup.store_id === '991182' && sc.json.data.pickup.from_default === false
      && sc.json.data.pickup_text === '超商取貨 7-11 板橋文化門市', sc.json);
    const al3 = (await api('GET', '/api/v1/ship-requests/admin-list?status=pending', { token: owner })).json.data.find((x) => x.request_id === sc.json.data.request_id);
    check('超商換超商（方式沒變）→ 運費不動（fee_plan.changed:false）', al3 && al3.fee_plan.changed === false && al3.fee_plan.to_twd === Number(pe.ship_fee_twd), al3 && al3.fee_plan);
    await B('POST', '/api/v1/ship-requests/cancel', { body: { request_id: sc.json.data.request_id } });

    // 正式庫還沒跑 021：寄送方式寫進備註，申請本身照常成立
    await sql('ALTER TABLE ship_requests DROP COLUMN pickup');
    const old = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [pe.order_id, pf.order_id], pickup: { type: 'home', addr: ADDR, recipient: '周小姐', phone: '0912345678' }, note: '謝謝' } });
    await sql('ALTER TABLE ship_requests ADD COLUMN IF NOT EXISTS pickup jsonb');
    check('還沒跑 021 → 申請照常成立，寄送方式先寫進備註（店主看得到）', old.status === 200 && /^寄送方式：宅配到府/.test(old.json.data.note)
      && old.json.data.note.endsWith('謝謝'), old.json);
    await B('POST', '/api/v1/ship-requests/cancel', { body: { request_id: old.json.data.request_id } });
    }

    {
    section('v1.8 ① 許願預算：報價 ≤ 自動買、> 自動不要、中間的問你（022）');
    const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const pending = async () => (await api('POST', '/api/v1/notify/pending', { ...MK, body: { limit: 100 } })).json.data.notifications;
    const pl = (n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload);
    const B2 = (m, u, o) => api(m, u, { token: buyer2, ...o });
    await pending();
    const badB = await B('POST', '/api/v1/wishes/create', { body: { src: 'text', item_name: '預算 錯的', auto_buy_max: 2000, reject_above: 1000 } });
    check('自動買上限比自動不要還高 → 400 BAD_BUDGET', badB.status === 400 && badB.json.error.code === 'BAD_BUDGET', badB.json);
    const zeroB = await B('POST', '/api/v1/wishes/create', { body: { src: 'text', item_name: '預算 零', auto_buy_max: 0 } });
    check('預算要大於 0 → 400 BAD_BUDGET', zeroB.status === 400 && zeroB.json.error.code === 'BAD_BUDGET', zeroB.json);
    const w = (await B('POST', '/api/v1/wishes/create', { body: { src: 'text', item_name: '預算測試 木頭積木', public: true, auto_buy_max: 1000, reject_above: 2000 } })).json.data;
    check('許願時設預算 → my_budget 回來，附一句規則', w.my_budget && w.my_budget.auto_buy_max === 1000 && w.my_budget.reject_above === 2000
      && /報價 ≤ NT\$1,000 自動幫你買；超過 NT\$2,000 自動略過；中間的會問你/.test(w.my_budget.rule_text), w.my_budget);
    await api('POST', '/api/v1/wishes/wall', { token: owner, body: { wish_id: w.wish_id, status: 'public' } });
    const notVoted = await B2('POST', '/api/v1/wishes/budget', { body: { wish_id: w.wish_id, auto_buy_max: 500 } });
    check('沒按 +1 不能設預算 → 409 NOT_VOTED', notVoted.status === 409 && notVoted.json.error.code === 'NOT_VOTED', notVoted.json);
    const plus = (await B2('POST', '/api/v1/wishes/plus', { body: { wish_id: w.wish_id, auto_buy_max: 500, reject_above: 800 } })).json.data;
    check('按 +1 時一起設預算', plus.voted && plus.my_budget && plus.my_budget.auto_buy_max === 500 && plus.my_budget.reject_above === 800, plus);
    const onlyOne = (await B2('POST', '/api/v1/wishes/budget', { body: { wish_id: w.wish_id, auto_buy_max: 500, reject_above: 800 } })).json.data;
    check('可以改預算（/wishes/budget）', onlyOne.my_budget.reject_above === 800, onlyOne);
    const board2 = (await B2('GET', '/api/v1/wishes/board')).json.data.find((x) => x.wish_id === w.wish_id);
    check('許願牆上看得到「我的預算」（只有自己的）', board2 && board2.my_budget && board2.my_budget.auto_buy_max === 500, board2);
    const boardB = (await B('GET', '/api/v1/wishes/board')).json.data.find((x) => x.wish_id === w.wish_id);
    check('許願的人在牆上看到的是自己的預算，不是別人的', boardB && boardB.my_budget.auto_buy_max === 1000, boardB && boardB.my_budget);
    const al = (await api('GET', '/api/v1/wishes/admin-list?status=待處理', { token: owner })).json.data.find((x) => x.wish_id === w.wish_id);
    check('店家看得到「幾個人設了預算、分布」，看不到是誰', al && al.budget.count === 2 && JSON.stringify(al.budget.auto_buy_max) === '[500,1000]'
      && JSON.stringify(al.budget.reject_above) === '[800,2000]' && !JSON.stringify(al.budget).includes('U_buyer'), al && al.budget);
    const alPk = (await api('GET', '/api/v1/wishes/admin-list?status=待處理', { token: packer })).json.data.find((x) => x.wish_id === w.wish_id);
    check('包貨的人（看不到售價）也看不到預算', alPk && alPk.budget === null, alPk && alPk.budget);
    const pv = (await api('GET', `/api/v1/wishes/budget-preview?wish_id=${w.wish_id}&quote_twd=900`, { token: owner })).json.data;
    check('報價前試算 NT$900：1 人自動買（≤1000）、1 人略過（>800）', pv.auto_buy === 1 && pv.auto_reject === 1 && pv.pending === 0, pv);

    const q = (await api('POST', '/api/v1/wishes/quote', { token: owner, body: { wish_id: w.wish_id, quote_twd: 900 } })).json.data;
    check('報價 → 回傳自動處理的人數', q.auto && q.auto.auto_buy === 1 && q.auto.auto_reject === 1, q.auto);
    const cartB = (await B('GET', '/api/v1/cart/list')).json.data;
    const auto = cartB.find((c) => c.ref === w.wish_id);
    check('許願的人：預算內 → 自動放進購物車（已確認、數量 1、NT$900、預算內自動確認）', auto && auto.status === 'confirmed' && auto.qty === 1
      && Number(auto.price_twd) === 900 && /預算內自動確認/.test(auto.note), auto);
    const listB = (await B('GET', '/api/v1/wishes/decisions')).json.data.find((d) => d.wish_id === w.wish_id);
    check('自動決定記下報價和預算快照（authorization_max）', listB && listB.decision === 'auto_buy' && listB.authorization_max === 1000
      && listB.quote_twd === 900 && listB.decision_zh === '預算內自動確認' && listB.can_cancel === true, listB);
    const n1 = await pending();
    const nb = n1.filter((n) => n.kind === 'wish_auto' && n.line_user_id === 'U_buyer1');
    const n2 = n1.filter((n) => n.kind === 'wish_auto' && n.line_user_id === 'U_buyer2');
    check('通知許願的人「報價 NT$900，在你設的 NT$1,000 以內，已幫你保留」（附購物車連結）', nb.length === 1
      && /報價 NT\$900，在你設的 NT\$1,000 以內/.test(pl(nb[0]).text) && pl(nb[0]).path === 'cart' && /付款前都可以取消/.test(pl(nb[0]).text), nb.map((n) => pl(n).text));
    check('許願的人被自動處理 → 不再另外發一般的「報價好了」', !n1.some((n) => n.kind === 'quoted' && n.line_user_id === 'U_buyer1' && pl(n).wish_id === w.wish_id));
    check('按 +1 的人：超過預算 → 自動略過並通知', n2.length === 1 && /超過你設的 NT\$800/.test(pl(n2[0]).text)
      && !(await B2('GET', '/api/v1/cart/list')).json.data.some((c) => c.ref === w.wish_id), n2.map((n) => pl(n).text));
    const inboxB = (await B('GET', '/api/v1/inbox/list?limit=5')).json.data.items.find((n) => n.kind === 'wish_auto');
    check('站內通知中心看得到（標題「許願預算自動處理」，點了去購物車）', inboxB && inboxB.title === '許願預算自動處理' && inboxB.path === 'cart', inboxB);

    const cx = await B('POST', '/api/v1/wishes/auto-cancel', { body: { wish_id: w.wish_id } });
    check('付款前取消自動保留 → 購物車拿掉，許願回到「已報價」', cx.status === 200 && cx.json.data.my_decision.status === 'cancelled'
      && !(await B('GET', '/api/v1/cart/list')).json.data.some((c) => c.ref === w.wish_id && c.status !== 'removed')
      && (await B('GET', '/api/v1/wishes/list')).json.data.find((x) => x.wish_id === w.wish_id)?.wish_status === '已報價', cx.json);
    const q2 = (await api('POST', '/api/v1/wishes/quote', { token: owner, body: { wish_id: w.wish_id, quote_twd: 700 } })).json.data;
    check('重新報價 NT$700：自動成立過的人不會成立第二筆；+1 的人 700 在 500～800 中間 → 等他決定', q2.auto.auto_buy === 0 && q2.auto.pending === 1
      && !(await B('GET', '/api/v1/cart/list')).json.data.some((c) => c.ref === w.wish_id && c.status !== 'removed'), q2.auto);
    const n3 = (await pending()).filter((n) => n.kind === 'wish_auto' && n.line_user_id === 'U_buyer2');
    check('+1 的人收到「你按 +1 的許願有報價了，這次在中間」', n3.length === 1 && /這次在中間/.test(pl(n3[0]).text) && pl(n3[0]).path === 'wish', n3.map((n) => pl(n).text));
    const bd = (await B2('GET', '/api/v1/wishes/board')).json.data.find((x) => x.wish_id === w.wish_id);
    check('牆上 my_decision 顯示「等你決定」', bd && bd.my_decision && bd.my_decision.status === 'open' && bd.my_decision.can_decide === true, bd && bd.my_decision);
    const acc = (await B2('POST', '/api/v1/wishes/decide', { body: { wish_id: w.wish_id, accept: true } })).json.data;
    check('+1 的人按「要」→ 放進他的購物車（NT$700、數量 1）', acc.cart_item && Number(acc.cart_item.price_twd) === 700 && acc.cart_item.qty === 1
      && acc.my_decision.status === 'accepted', acc);
    const again = await B2('POST', '/api/v1/wishes/decide', { body: { wish_id: w.wish_id, accept: true } });
    check('同一個報價不能決定兩次 → NOTHING_TO_DECIDE', again.status === 409 && again.json.error.code === 'NOTHING_TO_DECIDE', again.json);
    await B2('POST', '/api/v1/wishes/plus', { body: { wish_id: w.wish_id, on: false } });
    const al2 = (await api('GET', '/api/v1/wishes/admin-list?status=已報價', { token: owner })).json.data.find((x) => x.wish_id === w.wish_id);
    check('取消 +1 → 從預算名單移除（只剩許願的人 1 個）', al2 && al2.budget.count === 1, al2 && al2.budget);
    const clr = (await B('POST', '/api/v1/wishes/budget', { body: { wish_id: w.wish_id, auto_buy_max: null, reject_above: null } })).json.data;
    check('兩個都送 null → 清掉預算', clr.my_budget === null, clr);
    }

    {
    section('v1.8 ② 匯款自動對帳：提前結帳、回報＋截圖、銀行入帳配對、逾期提醒（022）');
    const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const pending = async () => (await api('POST', '/api/v1/notify/pending', { ...MK, body: { limit: 100 } })).json.data.notifications;
    const pl = (n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload);
    const B2 = (m, u, o) => api(m, u, { token: buyer2, ...o });
    const sql = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    const quotedOrder = async (who, name, price) => {
      const id = (await who('POST', '/api/v1/cart/add-text', { body: { name, qty: 1 } })).json.data.cart_id;
      await who('POST', '/api/v1/cart/confirm', { body: { cart_ids: [id] } });
      const o = (await who('POST', '/api/v1/orders/checkout', { body: { cart_ids: [id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
      const d = (await api('GET', `/api/v1/orders/detail?order_id=${o.order_id}`, { token: owner })).json.data;
      await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o.order_id, items: d.items.map((i) => ({ item_id: i.item_id, unit_price_twd: price })) } });
      return (await api('GET', `/api/v1/orders/detail?order_id=${o.order_id}`, { token: owner })).json.data;
    };
    // 先把兩位客人之前留下、還沒結算的單結掉，後面的金額才算得準。
    await B('POST', '/api/v1/statements/early', {}); await B2('POST', '/api/v1/statements/early', {});
    const none = await B('POST', '/api/v1/statements/early', {});
    check('沒有可以結帳的單 → 409 NOTHING_TO_BILL', none.status === 409 && none.json.error.code === 'NOTHING_TO_BILL', none.json);
    const oa = await quotedOrder(B, '對帳 A 浴巾', 1234);
    const early = await B('POST', '/api/v1/statements/early', {});
    const sa = early.json.data;
    check('客人提前結帳 → 現在就開一張帳單（只包含已報價、還沒結算的單）', early.status === 200 && sa.order_ids.length === 1 && sa.order_ids[0] === oa.order_id
      && sa.total_amount === Number(oa.total_twd) && sa.payment_status === '待付款', early.json);
    check('提前結帳也會收到對帳單通知', (await pending()).some((n) => n.kind === 'statement' && n.statement_id === sa.statement_id));
    const jpg = 'data:image/jpeg;base64,' + Buffer.from('fake-transfer-proof').toString('base64');
    const badImg = await B('POST', '/api/v1/statements/report-transfer', { body: { statement_id: sa.statement_id, last5: '54321', screenshot: 'data:text/plain;base64,aGk=' } });
    check('截圖格式不對 → BAD_IMAGE', badImg.status === 400 && badImg.json.error.code === 'BAD_IMAGE', badImg.json);
    const rep = (await B('POST', '/api/v1/statements/report-transfer', { body: { statement_id: sa.statement_id, last5: '54321', screenshot: jpg } })).json.data;
    check('回報匯款：末五碼＋截圖 → 待官方確認、有截圖', rep.payment_status === '待官方確認' && rep.has_transfer_proof === true && !!rep.transfer_reported_at, rep);
    const adm = (await api('GET', '/api/v1/statements/admin-list', { token: owner })).json.data.find((x) => x.statement_id === sa.statement_id);
    check('店主在對帳單列表看得到匯款截圖（簽名網址）', adm && typeof adm.transfer_proof === 'string' && adm.transfer_proof.length > 0, adm);
    check('只有店主能輸入銀行入帳 → 小幫手 403', (await api('GET', '/api/v1/bank-credits/list', { token: helper })).status === 403);
    const ok1 = await api('POST', '/api/v1/bank-credits/create', { token: owner, body: { ref_no: 'SMK-REF-001', amount_twd: sa.total_amount, last5: '54321', credited_at: new Date().toISOString() } });
    check('銀行入帳：末五碼＋金額剛好對到一張 → 自動配對、帳單已核對', ok1.status === 200 && ok1.json.data.status === 'matched'
      && ok1.json.data.statement.statement_id === sa.statement_id && ok1.json.data.statement.payment_status === '已核對', ok1.json);
    const tv = (await pending()).filter((n) => n.kind === 'transfer_verified' && n.statement_id === sa.statement_id);
    check('配對成功 → 客人收到「已確認收到您的付款」', tv.length === 1, tv.map((n) => pl(n).text));
    check('底下的訂單一起變成已付款', (await api('GET', `/api/v1/orders/detail?order_id=${oa.order_id}`, { token: owner })).json.data.payment_status === '已核對');
    const dup = await api('POST', '/api/v1/bank-credits/create', { token: owner, body: { ref_no: 'SMK-REF-001', amount_twd: 1, last5: '54321' } });
    check('同一個參考號不能用兩次 → 409 DUPLICATE_REF', dup.status === 409 && dup.json.error.code === 'DUPLICATE_REF', dup.json);

    // 兩張帳單金額一樣、末五碼也一樣 → 不自動核，列出來等店主挑
    const ob = await quotedOrder(B, '對帳 B 圍兜', 555);
    const oc = await quotedOrder(B2, '對帳 C 圍兜', 555);
    const sb = (await B('POST', '/api/v1/statements/early', {})).json.data;
    const sc = (await B2('POST', '/api/v1/statements/early', {})).json.data;
    await B('POST', '/api/v1/statements/report-transfer', { body: { statement_id: sb.statement_id, last5: '22222' } });
    await B2('POST', '/api/v1/statements/report-transfer', { body: { statement_id: sc.statement_id, last5: '22222' } });
    check('準備：兩張帳單同金額', sb.total_amount === sc.total_amount && ob.total_twd === oc.total_twd, [sb.total_amount, sc.total_amount]);
    const amb = (await api('POST', '/api/v1/bank-credits/create', { token: owner, body: { ref_no: 'SMK-REF-002', amount_twd: sb.total_amount, last5: '22222' } })).json.data;
    check('對到好幾張 → 待人工確認，列出可能的帳單，不自動核帳', amb.status === 'needs_review' && amb.candidates.length === 2
      && amb.candidates.every((c) => c.payment_status === '待官方確認'), amb);
    const cf = await api('POST', '/api/v1/bank-credits/confirm', { token: owner, body: { credit_id: amb.credit_id, statement_id: sc.statement_id } });
    check('店主挑一張按確認 → 那張變已核對，入帳標成店主確認', cf.status === 200 && cf.json.data.status === 'confirmed'
      && cf.json.data.statement.statement_id === sc.statement_id && cf.json.data.statement.payment_status === '已核對', cf.json);
    const cf2 = await api('POST', '/api/v1/bank-credits/confirm', { token: owner, body: { credit_id: amb.credit_id, statement_id: sb.statement_id } });
    check('同一筆入帳不能用兩次（確認過就不能再確認）→ ALREADY_DECIDED', cf2.status === 409 && cf2.json.error.code === 'ALREADY_DECIDED', cf2.json);
    const nf = (await api('POST', '/api/v1/bank-credits/create', { token: owner, body: { ref_no: 'SMK-REF-003', amount_twd: sb.total_amount + 1, last5: '22222' } })).json.data;
    check('金額對不上 → 待人工確認，同末五碼的帳單列為可能', nf.status === 'needs_review' && nf.candidates.some((c) => c.statement_id === sb.statement_id), nf);
    const diff = await api('POST', '/api/v1/bank-credits/confirm', { token: owner, body: { credit_id: nf.credit_id, statement_id: sb.statement_id } });
    check('金額不同要店主明確同意差額 → AMOUNT_MISMATCH', diff.status === 409 && diff.json.error.code === 'AMOUNT_MISMATCH', diff.json);
    const ign = (await api('POST', '/api/v1/bank-credits/ignore', { token: owner, body: { credit_id: nf.credit_id, note: '轉錯' } })).json.data;
    check('不是貨款 → 標成不處理', ign.status === 'ignored', ign);
    const lst = (await api('GET', '/api/v1/bank-credits/list', { token: owner })).json.data;
    check('入帳列表：三筆、待人工確認 0 筆', lst.items.filter((c) => /^SMK-REF-/.test(c.ref_no)).length === 3 && lst.needs_review === 0, lst.needs_review);

    // 逾期提醒：帳單開出超過付款期限（預設 2 天）還沒付 → 提醒一次
    const od = await quotedOrder(B2, '對帳 D 逾期', 300);
    const sd = (await B2('POST', '/api/v1/statements/early', {})).json.data;
    await sql("UPDATE statements SET created_at = now() - interval '3 days' WHERE statement_id = $1", [sd.statement_id]);
    await pending();
    const r1 = (await api('POST', '/api/v1/statements/remind-overdue', { token: owner })).json.data;
    const rem = (await pending()).filter((n) => n.kind === 'payment_reminder' && n.statement_id === sd.statement_id);
    check('超過付款期限還沒付 → 發一則付款提醒（附對帳單連結）', r1.reminded >= 1 && rem.length === 1 && /付款提醒/.test(pl(rem[0]).text)
      && /\?path=stmt/.test(pl(rem[0]).text) && pl(rem[0]).path === 'stmt', [r1, rem.map((n) => pl(n).text)]);
    const r2 = (await api('POST', '/api/v1/statements/remind-overdue', { token: owner })).json.data;
    check('同一張帳單不重複提醒', r2.reminded === 0 && !(await pending()).some((n) => n.kind === 'payment_reminder' && n.statement_id === sd.statement_id), r2);
    check('只有店主能手動發提醒 → 小幫手 403', (await api('POST', '/api/v1/statements/remind-overdue', { token: helper })).status === 403);
    check('準備好的單有扣到（避免空測）', !!od.order_id);
    // 收尾：這段替 U_buyer1 開的帳單都核掉，後面的測試（例如綠界付清後恢復喊單資格）才不會被沒付的帳單卡住。
    for (const st of (await B('GET', '/api/v1/statements/list')).json.data.statements.filter((x) => x.payment_status !== '已核對')) {
      await api('POST', '/api/v1/statements/reconcile', { token: owner, body: { statement_id: st.statement_id, amount_twd: st.total_amount } });
    }
    await pending();
    }

    {
    section('v1.8 ④ 結帳偏好：付款、寄送、發票、特殊備註（022；寄送地點跟出貨申請同一套）');
    const p0 = (await B('GET', '/api/v1/me/checkout-prefs')).json.data;
    check('還沒設 → 都是 null；電子發票沒串接 integration_status = not_connected', p0.payway === null && p0.invoice === null
      && p0.integration_status === 'not_connected', p0);
    const bc = await B('POST', '/api/v1/me/checkout-prefs', { body: { invoice: { type: 'carrier', carrier: 'AB12345' } } });
    check('2026-12-07 載具不是 / 開頭加 7 碼 → 400 INVOICE_INCOMPLETE（details.missing: carrier）', bc.status === 400 && bc.json.error.code === 'INVOICE_INCOMPLETE'
      && bc.json.error.details.missing[0] === 'carrier', bc.json);
    const bd = await B('POST', '/api/v1/me/checkout-prefs', { body: { invoice: { type: 'donate', donate_code: '12' } } });
    check('捐贈碼不是 3～7 位數字 → BAD_DONATE_CODE', bd.status === 400 && bd.json.error.code === 'BAD_DONATE_CODE', bd.json);
    const bt = await B('POST', '/api/v1/me/checkout-prefs', { body: { invoice: { type: 'tax', tax_id: '12345678' } } });
    check('統編沒填公司名稱 → BAD_COMPANY', bt.status === 400 && bt.json.error.code === 'BAD_COMPANY', bt.json);
    const bp = await B('POST', '/api/v1/me/checkout-prefs', { body: { payway: 'cash' } });
    check('付款方式不在清單 → BAD_PAYWAY', bp.status === 400 && bp.json.error.code === 'BAD_PAYWAY', bp.json);
    const t1 = (await B('POST', '/api/v1/me/checkout-prefs', { body: { invoice: { type: 'tax', tax_id: '12345678', company: '好好股份有限公司', carrier: '/ABC1234' } } })).json.data;
    check('統編＋公司抬頭；沒用到的欄位（載具）不會存', t1.invoice.type === 'tax' && t1.invoice.company === '好好股份有限公司' && !('carrier' in t1.invoice), t1.invoice);
    const t2 = (await B('POST', '/api/v1/me/checkout-prefs', { body: { invoice: { type: 'donate', donate_code: '168001' } } })).json.data;
    check('切換成捐贈 → 統編和公司都清掉', JSON.stringify(t2.invoice) === JSON.stringify({ type: 'donate', donate_code: '168001' }), t2.invoice);
    const ADDR = '台北市大安區仁愛路四段 1 號';
    const t3 = (await B('POST', '/api/v1/me/checkout-prefs', { body: { payway: 'bank', pickup: { type: 'home', addr: ADDR, recipient: '周小姐', phone: '0912-345-678' }, note: '送禮請勿附價錢' } })).json.data;
    check('付款方式、宅配地址、特殊備註一起存', t3.payway === 'bank' && t3.payway_zh === '匯款' && t3.pickup.type === 'home' && t3.pickup.addr === ADDR
      && /宅配到府/.test(t3.pickup.text) && t3.note === '送禮請勿附價錢', t3);
    check('宅配地址寫回會員資料（跟出貨申請、結帳同一份）', (await B('GET', '/api/v1/me/profile')).json.data.home_addr === ADDR);
    const t4 = (await B('POST', '/api/v1/me/checkout-prefs', { body: { pickup: { type: 'cvs' } } })).json.data;
    check('改回超商、不帶門市 → 用會員原本的預設門市', t4.pickup.type === 'cvs' && t4.pickup.from_default === true && t4.pickup.store_name === '板橋溪城店', t4.pickup);
    const cid = (await B('POST', '/api/v1/cart/add-text', { body: { name: '偏好結帳 小襪子', qty: 1 } })).json.data.cart_id;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [cid] } });
    const co = await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [cid] } });
    check('結帳沒帶取貨、發票、備註 → 照結帳偏好帶入', co.status === 200 && co.json.data.pickup === '全家 板橋溪城店'
      && co.json.data.invoice === '捐贈發票 168001' && co.json.data.note === '送禮請勿附價錢', co.json);
    const od = (await api('GET', `/api/v1/orders/detail?order_id=${co.json.data.order_id}`, { token: owner })).json.data;
    check('店主在訂單明細看得到客人的偏好（含特殊備註）', od.customer_prefs && /送禮請勿附價錢/.test(od.customer_prefs.summary)
      && /捐贈 168001/.test(od.customer_prefs.summary), od.customer_prefs);
    const g = (await api('GET', '/api/v1/ship-groups/list', { token: packer })).json.data;
    check('出貨單列表也帶客人的偏好（包貨時看得到備註）', g.filter((x) => x.nickname === od.nickname).every((x) => x.customer_prefs && x.customer_prefs.note === '送禮請勿附價錢'), g.slice(0, 2));
    const other = (await api('GET', '/api/v1/me/checkout-prefs', { token: buyer2 })).json.data;
    check('只有本人看得到自己的偏好（別的客人看到的是他自己的，空的）', other.note === null && other.invoice === null, other);
    const cl = (await B('POST', '/api/v1/me/checkout-prefs', { body: { payway: null, invoice: null, note: null, pickup: null } })).json.data;
    check('帶 null 清掉', cl.payway === null && cl.invoice === null && cl.note === null && cl.pickup === null, cl);
    }

    {
    section('2026-11-26 後台「客人購物車」：看得到客人還沒結帳的東西、替拍照下單報價');
    const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const pending = async () => (await api('POST', '/api/v1/notify/pending', { ...MK, body: { limit: 100 } })).json.data.notifications;
    const pl = (n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload);
    await pending();
    const ph = (await B('POST', '/api/v1/cart/add-image', { body: { file_name: 'ocr_temp_cartsadm_202611261300001.jpg', orig_name: 'IMG_0001.jpeg', data: 'x' } })).json.data;
    const tx = (await B('POST', '/api/v1/cart/add-text', { body: { name: '購物車清單 文字下單', qty: 1, jpy_taxed: 1000 } })).json.data;
    check('客人看不到後台的購物車清單 → 403', (await B('GET', '/api/v1/carts/admin-list')).status === 403);
    const lst = (await api('GET', '/api/v1/carts/admin-list', { token: helper })).json.data;
    const mine = lst.items.filter((i) => i.member_no && i.nickname);
    const row = lst.items.find((i) => i.cart_id === ph.cart_id);
    check('小幫手看得到客人還沒結帳的品項（暱稱、會員編號、來源、AI 狀態）', row && row.source_zh === '拍照下單' && row.ocr_status === 'failed'
      && row.needs_quote === true && row.name === '拍照下單' && lst.items.some((i) => i.cart_id === tx.cart_id) && mine.length > 0, row);
    check('「等你報價」排在最上面', lst.items[0].needs_quote === true && lst.needs_quote >= 1, lst.items.slice(0, 2).map((i) => i.needs_quote));
    const onlyPh = (await api('GET', '/api/v1/carts/admin-list?only=photo', { token: owner })).json.data;
    check('只看拍照下單', onlyPh.items.length > 0 && onlyPh.items.every((i) => i.source === 'image'), onlyPh.items.length);
    const pk = (await api('GET', '/api/v1/carts/admin-list', { token: packer })).json.data;
    check('包貨的人看得到清單但看不到價格', pk.items.length > 0 && pk.items.every((i) => !('price_twd' in i)), pk.items[0]);
    const home = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
    check('後台首頁「今天要處理」出現「N 件拍照下單等你報價」，連到連線採買清單的客人購物車', home.todo.some((t) => t.kind === 'cart_quote' && /拍照下單等你報價/.test(t.title) && t.link === '#/board?f=carts&only=photo'), home.todo.map((t) => t.kind));
    const hHome = (await api('GET', '/api/v1/dashboard/summary', { token: helper })).json.data;
    check('報價只有店主能用：小幫手的首頁不出現「等你報價」', !hHome.todo.some((t) => t.kind === 'cart_quote'), hHome.todo.map((t) => t.kind));
    check('每件標出走到哪一步：拍照下單沒價錢 → 待報價（先不要買）', row.stage === 'quote' && row.stage_zh === '待報價' && row.can_buy === false && /先不要買/.test(row.buy_hint), row);
    const txRow = lst.items.find((i) => i.cart_id === tx.cart_id);
    check('有價錢、客人還沒確認 → 待客人確認（先不要買）', txRow.stage === 'confirm' && txRow.stage_zh === '待客人確認' && txRow.can_buy === false, txRow);
    check('小幫手看得到清單，但 can_quote = false；店主 true', lst.can_quote === false && onlyPh.can_quote === true && typeof lst.stages.quote === 'number', [lst.can_quote, onlyPh.can_quote, lst.stages]);
    const hq = await api('POST', '/api/v1/carts/quote', { token: helper, body: { cart_id: ph.cart_id, name: 'x', price_twd: 100 } });
    check('小幫手不能報價 → 403', hq.status === 403 && hq.json.error.code === 'FORBIDDEN', hq.json);
    const notPhoto = await api('POST', '/api/v1/carts/quote', { token: owner, body: { cart_id: tx.cart_id, name: 'x', price_twd: 100 } });
    check('只有拍照下單能在這裡報價 → NOT_PHOTO', notPhoto.status === 409 && notPhoto.json.error.code === 'NOT_PHOTO', notPhoto.json);
    const noName = await api('POST', '/api/v1/carts/quote', { token: owner, body: { cart_id: ph.cart_id, price_twd: 100 } });
    check('沒填品名 → BAD_NAME', noName.status === 400 && noName.json.error.code === 'BAD_NAME', noName.json);
    check('客人不能自己用這支報價 → 403', (await B('POST', '/api/v1/carts/quote', { body: { cart_id: ph.cart_id, name: 'x', price_twd: 1 } })).status === 403);
    const qt = await api('POST', '/api/v1/carts/quote', { token: owner, body: { cart_id: ph.cart_id, name: 'Pigeon 奶瓶 240ml', jpy_taxed: 1000 } });
    check('替拍照下單報價（填日幣照價目表換算）→ 客人那邊有品名、價格，狀態待客人確認', qt.status === 200 && qt.json.data.name === 'Pigeon 奶瓶 240ml'
      && qt.json.data.price_twd === 400 && qt.json.data.status === 'pending' && qt.json.data.ai_confidence === 'high' && qt.json.data.notified === true, qt.json);
    const nq = (await pending()).filter((n) => n.kind === 'quoted' && pl(n).cart_id === ph.cart_id);
    check('LINE 通知客人「店家報價了」，點了去購物車', nq.length === 1 && /店家報價了/.test(pl(nq[0]).text) && pl(nq[0]).path === 'cart' && /\?path=cart/.test(pl(nq[0]).text), nq.map((n) => pl(n).text));
    const late = await api('POST', '/api/v1/ocr/result', { ...MK, body: { cart_id: ph.cart_id, name: 'AI 亂猜的', jpy_taxed: 5000, ai_confidence: 'medium' } });
    check('店家報價後，晚到的 AI 結果不會蓋掉', late.json.data.applied === false && (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.cart_id === ph.cart_id).name === 'Pigeon 奶瓶 240ml', late.json);
    const re = (await api('POST', '/api/v1/carts/quote', { token: owner, body: { cart_id: ph.cart_id, name: 'Pigeon 奶瓶 240ml', price_twd: 380 } })).json.data;
    check('改價不重複通知', re.price_twd === 380 && re.notified === false && !(await pending()).some((n) => n.kind === 'quoted' && pl(n).cart_id === ph.cart_id), re);
    const audits = (await api('GET', '/api/v1/audit/list?limit=50', { token: owner })).json.data;
    check('稽核記下報價', audits.some((l) => l.action === 'cart.quote' && l.target === ph.cart_id));
    // 2026-12-04：客人確認 → 客人已確認（可以買）；結帳 → 已結帳（include_ordered=1 才列出）
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [tx.cart_id] } });
    const st2 = (await api('GET', '/api/v1/carts/admin-list', { token: helper })).json.data.items.find((i) => i.cart_id === tx.cart_id);
    check('客人確認了 → 客人已確認（可以買，結帳前還能取消）', st2.stage === 'checkout' && st2.can_buy === true && /可以買/.test(st2.buy_hint), st2);
    const co = await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [tx.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } });
    const noOrd = (await api('GET', '/api/v1/carts/admin-list', { token: helper })).json.data;
    const withOrd = (await api('GET', '/api/v1/carts/admin-list?include_ordered=1', { token: helper })).json.data;
    const st3 = withOrd.items.find((i) => i.cart_id === tx.cart_id);
    check('結帳了 → 預設不列；include_ordered=1 列出「已結帳」（可以買）', co.status === 200 && !noOrd.items.some((i) => i.cart_id === tx.cart_id)
      && st3 && st3.stage === 'ordered' && st3.stage_zh === '已結帳' && st3.can_buy === true && withOrd.stages.ordered >= 1, [co.json.error, st3]);
    check('已結帳的不算「等你報價」', !withOrd.items.some((i) => i.stage === 'ordered' && i.needs_quote));
    await B('POST', '/api/v1/cart/remove', { body: { cart_id: ph.cart_id } });
    await B('POST', '/api/v1/cart/remove', { body: { cart_id: tx.cart_id } });
    }

    {
    section('2026-11-26 改團名、截單時間（團名填成「0」也改得回來）');
    const info0 = (await api('GET', '/api/v1/broadcast/form-info', { token: owner })).json.data;
    const bt = info0.batch && info0.batch.batch;
    check('（前置）目前有一團', !!bt, info0);
    check('小幫手不能改團名 → 403', (await api('POST', '/api/v1/settings/batch/update', { token: helper, body: { batch: bt, name: 'x' } })).status === 403);
    const blank = await api('POST', '/api/v1/settings/batch/update', { token: owner, body: { batch: bt, name: '  ' } });
    check('團名不能空白 → BAD_NAME', blank.status === 400 && blank.json.error.code === 'BAD_NAME', blank.json);
    const nf = await api('POST', '/api/v1/settings/batch/update', { token: owner, body: { batch: 'T-NOPE', name: 'x' } });
    check('團號不存在 → 404', nf.status === 404, nf.json);
    const oldName = info0.batch.name;
    const up = await api('POST', '/api/v1/settings/batch/update', { token: owner, body: { batch: bt, name: '11/20 大阪採買', close_at: '2026-11-30T12:00:00+08:00' } });
    const info1 = (await api('GET', '/api/v1/broadcast/form-info', { token: owner })).json.data;
    check('店主改團名＋截單時間 → 開喊單畫面看到新團名', up.status === 200 && info1.batch.name === '11/20 大阪採買'
      && new Date(info1.batch.close_at).toISOString() === '2026-11-30T04:00:00.000Z' && info1.batch.batch === bt, [up.json, info1.batch]);
    const clr = (await api('POST', '/api/v1/settings/batch/update', { token: owner, body: { batch: bt, close_at: null } })).json.data;
    check('截單時間可以清掉（空白＝不設）', clr.close_at === null && clr.name === '11/20 大阪採買', clr);
    const al = (await api('GET', '/api/v1/audit/list?limit=30', { token: owner })).json.data;
    check('稽核記下「團名從什麼改成什麼」', al.some((l) => l.action === 'batch.update' && l.target === bt));
    await api('POST', '/api/v1/settings/batch/update', { token: owner, body: { batch: bt, name: oldName } });
    }

    section('拍照辨識迴路（Storage ＋ 領工作 ＋ 回寫）');
    const jpgUrl = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-bytes').toString('base64');
    const shot = (await B('POST', '/api/v1/cart/add-image',
      { body: { file_name: 'ocr_temp_abcd1234_202609231100001.jpg', data: jpgUrl } })).json.data;
    check('照片存進 Storage 的私有空間，依客人分資料夾',
      storageMock.objects.has('cart/U_buyer1/ocr_temp_abcd1234_202609231100001.jpg'), [...storageMock.objects.keys()]);
    check('上傳時帶的是伺服器端的 service key',
      storageMock.requests.some((r) => r.url.includes('/object/cart-images/') && r.apikey === 'smoke-supabase-secret'));
    check('客人拿到的是有效期的簽名網址（2026-12-21 起 12 小時），不是永久連結',
      typeof shot.image_url === 'string' && shot.image_url.startsWith(STORAGE_MOCK_URL + '/storage/v1/object/sign/')
      && storageMock.lastExpiresIn === 43200, shot.image_url);
    check('回應裡不含 service key', !JSON.stringify(shot).includes('smoke-supabase-secret'));

    const before = (await B('GET', '/api/v1/cart/list')).json.data.length;
    const upFail = await B('POST', '/api/v1/cart/add-image',
      { body: { file_name: 'ocr_temp_failfail_202609231100002.jpg', data: jpgUrl } });
    check('Storage 掛了 → 503 讓前台重試，而且不會多出一筆卡住的品項',
      upFail.status === 503 && upFail.json.error.code === 'UPLOAD_FAILED'
      && (await B('GET', '/api/v1/cart/list')).json.data.length === before, upFail.json);
    const noImg = (await B('POST', '/api/v1/cart/add-image',
      { body: { file_name: 'ocr_temp_abcd1234_202609231100003.jpg', data: 'not-a-data-url' } })).json.data;

    check('n8n 沒帶金鑰領不到工作',
      (await api('POST', '/api/v1/ocr/pending', { body: {} })).status === 401);
    const jobs = (await api('POST', '/api/v1/ocr/pending',
      { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { limit: 10 } })).json.data;
    const job = jobs.jobs.find((j) => j.cart_id === shot.cart_id);
    check('n8n 領到剛拍的那張，附簽名網址', !!job && job.image_url.startsWith(STORAGE_MOCK_URL), jobs);
    check('沒有圖的拍照品項不發給 n8n（辨識不了）', !jobs.jobs.some((j) => j.cart_id === noImg.cart_id));
    const again = (await api('POST', '/api/v1/ocr/pending',
      { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { limit: 10 } })).json.data;
    check('租約中，第二個 n8n 執行不會領到同一張', !again.jobs.some((j) => j.cart_id === shot.cart_id));

    await api('POST', '/api/v1/ocr/result', { headers: { 'X-Notify-Token': 'smoke-notify-secret' },
      body: { cart_id: shot.cart_id, name: 'Pigeon 奶瓶 240ml', jpy_taxed: 1089, ai_confidence: 'high' } });
    const done = (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.cart_id === shot.cart_id);
    check('辨識完成：品名、查表價（¥1089 → 400）、ocr_done 都到位',
      done.name === 'Pigeon 奶瓶 240ml' && done.price_twd === 400 && done.ocr_done === true, done);

    const blurry = (await B('POST', '/api/v1/cart/add-image',
      { body: { file_name: 'ocr_temp_blurry00_202609231100004.jpg', data: jpgUrl } })).json.data;
    await api('POST', '/api/v1/ocr/pending',
      { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { limit: 10 } });
    await api('POST', '/api/v1/ocr/result', { headers: { 'X-Notify-Token': 'smoke-notify-secret' },
      body: { cart_id: blurry.cart_id, jpy_taxed: null, ai_confidence: 'low' } });
    const gaveUp = (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.cart_id === blurry.cart_id);
    check('AI 認不出來也算辨識結束：前台不會永遠停在「辨識中」，並請客人自己填',
      gaveUp.ocr_done === true && gaveUp.price_twd === null && /自行填寫/.test(gaveUp.note), gaveUp);
    {
      // 2026-11-26：周小姐實測「拍照下單一直顯示辨識中」—— n8n 叫 AI 失敗時以前是默默跳過。
      const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
      const sql = async (q, args = []) => {
        const { Client } = require('pg');
        const c = new Client({ connectionString: databaseUrl }); await c.connect();
        try { return (await c.query(q, args)).rows; } finally { await c.end(); }
      };
      const cartOf = async (id) => (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.cart_id === id);
      const f1 = (await B('POST', '/api/v1/cart/add-image', { body: { file_name: 'ocr_temp_failai00_202611261200001.jpg', orig_name: 'IMG_6740.jpeg', data: jpgUrl } })).json.data;
      check('辨識完成前品名是「拍照下單」，不是相機檔名 IMG_6740.jpeg', f1.name === '拍照下單', f1.name);
      check('剛上傳 → ocr_status = pending，附一句「AI 辨識中」', f1.ocr_status === 'pending' && f1.ocr_done === false && /辨識中/.test(f1.ocr_message), f1);
      const claim1 = (await api('POST', '/api/v1/ocr/pending', { ...MK, body: { limit: 20 } })).json.data;
      check('（前置）n8n 領到這張', claim1.jobs.some((j) => j.cart_id === f1.cart_id), claim1.jobs.map((j) => j.cart_id));
      const fb = await api('POST', '/api/v1/ocr/result', { ...MK, body: { cart_id: f1.cart_id, failed: true, reason: 'OpenRouter 回 402：額度不足' } });
      check('n8n 回寫失敗（failed＋原因）→ 不會把品項改成「中等信心」、還在辨識中', fb.status === 200 && fb.json.data.failed === true
        && fb.json.data.done === false && (await cartOf(f1.cart_id)).ocr_status === 'pending' && (await cartOf(f1.cart_id)).ai_confidence === 'low', fb.json);
      const claim2 = (await api('POST', '/api/v1/ocr/pending', { ...MK, body: { limit: 20 } })).json.data;
      check('失敗的照片馬上放回佇列（下一分鐘就能重試，不用等 10 分鐘租約）', claim2.jobs.some((j) => j.cart_id === f1.cart_id && j.ocr_attempts === 2), claim2.jobs);
      const dash = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
      check('後台首頁「AI 拍照辨識」看得到失敗次數和原因', dash.ai_ocr && dash.ai_ocr.fail_today >= 1 && /額度不足/.test(dash.ai_ocr.last_reason), dash.ai_ocr);
      check('小幫手首頁看不到 AI 辨識燈號（店主才有）', (await api('GET', '/api/v1/dashboard/summary', { token: helper })).json.data.ai_ocr === null);
      await sql('UPDATE cart_items SET ocr_attempts = 5 WHERE cart_id = $1', [f1.cart_id]);
      await api('POST', '/api/v1/ocr/result', { ...MK, body: { cart_id: f1.cart_id, failed: true, reason: '還是不行' } });
      const f1done = await cartOf(f1.cart_id);
      check('試滿 5 次還是失敗 → 「沒辨識出來，請自己填」，不再顯示辨識中', f1done.ocr_status === 'failed' && f1done.ocr_done === true
        && !/辨識中/.test(f1done.note) && /沒辨識出來/.test(f1done.note), f1done);
      // 保底：n8n 根本沒在跑（沒有任何回寫），超過 15 分鐘也不再讓客人等
      const f2 = (await B('POST', '/api/v1/cart/add-image', { body: { file_name: 'ocr_temp_noworker_202611261200002.jpg', data: jpgUrl } })).json.data;
      await sql("UPDATE cart_items SET created_at = now() - interval '20 minutes' WHERE cart_id = $1", [f2.cart_id]);
      const f2late = await cartOf(f2.cart_id);
      check('上傳超過 15 分鐘都沒有結果 → 自動算「沒辨識出來」，上傳時那句「AI 辨識中…」換成現在的說明', f2late.ocr_status === 'failed'
        && f2late.ocr_done === true && !/辨識中/.test(f2late.note) && /沒辨識出來/.test(f2late.note), f2late);
      const dash2 = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
      check('有照片卡超過 15 分鐘 → 燈號變紅，「今天要處理」最上面提醒', dash2.ai_ocr.light === 'red' && dash2.ai_ocr.stuck >= 1
        && dash2.todo.some((t) => t.kind === 'ai_ocr'), [dash2.ai_ocr, dash2.todo.filter((t) => t.kind === 'ai_ocr')]);
      // 低信心也先填 AI 的猜測（客人看得到東西，要改再改）
      const f3 = (await B('POST', '/api/v1/cart/add-image', { body: { file_name: 'ocr_temp_lowconf0_202611261200003.jpg', data: jpgUrl } })).json.data;
      await api('POST', '/api/v1/ocr/pending', { ...MK, body: { limit: 20 } });
      await api('POST', '/api/v1/ocr/result', { ...MK, body: { cart_id: f3.cart_id, name: '嬰兒奶瓶（品牌看不清楚）', jpy_taxed: 990, ai_confidence: 'low' } });
      const f3done = await cartOf(f3.cart_id);
      check('AI 信心低也先把猜到的品名、價格填好，提示「AI 自動填的，有錯請直接改」', f3done.name === '嬰兒奶瓶（品牌看不清楚）'
        && f3done.price_twd !== null && f3done.ocr_status === 'done' && /有錯請直接改/.test(f3done.ocr_message), f3done);
      await sql("UPDATE cart_items SET status = 'removed' WHERE cart_id = ANY($1::text[])", [[f1.cart_id, f2.cart_id, f3.cart_id]]);
    }
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [shot.cart_id] } });
    const po = (await B('POST', '/api/v1/orders/checkout',
      { body: { cart_ids: [shot.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    const pod = (await api('GET', `/api/v1/orders/detail?order_id=${po.order_id}`, { token: owner })).json.data;
    check('店主在後台訂單明細看得到客人拍的照片（簽名網址）',
      typeof pod.items[0].image_url === 'string' && pod.items[0].image_url.startsWith(STORAGE_MOCK_URL), pod.items[0]);

    section('後台網頁（web/）：語法、路徑');
    // 後端測試不會在瀏覽器裡跑後台頁面，所以語法錯誤（例如多一個括號）會一路溜到正式站。
    const webFiles = ['app.js', ...fs.readdirSync(path.join(ROOT, 'web', 'views')).filter((f) => f.endsWith('.js')).map((f) => 'views/' + f)];
    const badSyntax = webFiles.filter((f) => spawnSync(process.execPath, ['--check', '--input-type=module'],
      { input: fs.readFileSync(path.join(ROOT, 'web', f)) }).status !== 0);
    check(`後台 ${webFiles.length} 支網頁程式都能正確解析`, badSyntax.length === 0, badSyntax);
    // 後台會掛在前台網域的 /admin 底下：路徑一律相對，寫死 /app.js、/views/ 會載到前台的檔案。
    const absPaths = [...webFiles, 'index.html'].filter((f) =>
      /['"`]\/(app\.js|style\.css|views\/)/.test(fs.readFileSync(path.join(ROOT, 'web', f), 'utf8')));
    check('後台網頁沒有寫死根目錄的路徑（才能放在 /admin 底下）', absPaths.length === 0, absPaths);

    section('上線健檢 /api/v1/health');
    const hPublic = await api('GET', '/api/v1/health');
    check('不帶 token 也答得出話', hPublic.status === 200 && hPublic.json.ok, hPublic.json);
    check('資料庫探測為通', hPublic.json.data.db.up === true, hPublic.json.data.db);
    check('連線模式已脫敏（只回模式與埠）', /^local:\d+$/.test(hPublic.json.data.db.mode), hPublic.json.data.db.mode);
    check('有成員時，未登入看不到詳細內容',
      hPublic.json.data.detail === null && !!hPublic.json.data.detail_hint, hPublic.json.data);

    const hOwner = (await api('GET', '/api/v1/health', { token: owner })).json.data;
    check('店主看得到詳細內容', !!hOwner.detail && hOwner.detail.open_reason === '店主 token');
    check('資料表一張不缺', hOwner.detail.schema.missing.length === 0, hOwner.detail.schema);
    check('migration 都跑過了（含 009 綠界）', hOwner.detail.schema.missing_migrations.length === 0, hOwner.detail.schema.missing_migrations);
    check('必要環境變數全部就緒',
      hOwner.detail.config.filter((c) => c.required && !c.set).length === 0,
      hOwner.detail.config.filter((c) => c.required && !c.set).map((c) => c.key));
    check('刻意不設的 NOTIFY_HOOK_URL 標為未設且非必要',
      hOwner.detail.config.some((c) => c.key === 'NOTIFY_HOOK_URL' && c.set === false && c.required === false));
    check('店家設定已填完，不再列為缺項', hOwner.detail.shop_settings_missing.length === 0, hOwner.detail.shop_settings_missing);
    check('狀態為 ok 且無待辦', hOwner.status === 'ok' && hOwner.detail.blocking.length === 0, hOwner.detail.blocking);
    check('筆數看得到而且合理', hOwner.detail.rows.order_status_rules > 0 && hOwner.detail.rows.price_table > 0, hOwner.detail.rows);

    const hMachine = (await api('GET', '/api/v1/health', { headers: { 'X-Notify-Token': 'smoke-notify-secret' } })).json.data;
    check('n8n 帶機器金鑰看得到詳細內容', !!hMachine.detail && /機器金鑰/.test(hMachine.detail.open_reason));
    check('機器金鑰錯了就看不到',
      (await api('GET', '/api/v1/health', { headers: { 'X-Notify-Token': 'wrong-secret-here' } })).json.data.detail === null);

    // 健檢回的是「有沒有設」，不是「設成什麼」——這條守住金鑰與收款帳號。
    const hDump = JSON.stringify(hOwner);
    check('回應不含收款帳號', !hDump.includes(ACCT));
    check('回應不含任何金鑰值',
      !hDump.includes('smoke-notify-secret') && !hDump.includes('smoke-test-signing-key')
      && !hDump.includes('smoke-test-session-key'));
    check('回應不含連線字串', !hDump.includes('postgres://') && !hDump.includes('postgresql://'));

    section('後台設定 — 運費（結帳與首頁同一個來源）');
    check('首頁回傳運費，未設定時為暫定 70／120',
      JSON.stringify((await B('GET', '/api/v1/home/summary')).json.data.shop.ship_fee) === JSON.stringify({ cvs: 70, home: 120 }));
    check('運費不能是負數',
      (await api('POST', '/api/v1/settings/shop', { token: owner, body: { ship_fee_cvs: -1 } })).status === 400);
    check('小幫手不能改運費',
      (await api('POST', '/api/v1/settings/shop', { token: helper, body: { ship_fee_cvs: 1 } })).status === 403);
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { ship_fee_cvs: 90, ship_fee_home: 150 } });
    check('改了運費，首頁跟著變',
      JSON.stringify((await B('GET', '/api/v1/home/summary')).json.data.shop.ship_fee) === JSON.stringify({ cvs: 90, home: 150 }));
    const feeItem = (await B('POST', '/api/v1/cart/add-text', { body: { name: '運費測試品', jpy_taxed: 500, qty: 1 } })).json.data;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [feeItem.cart_id] } });
    const feeOrder = (await B('POST', '/api/v1/orders/checkout',
      { body: { cart_ids: [feeItem.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    check('改了運費，結帳實收也跟著變', feeOrder.ship_fee_twd === 90, feeOrder.ship_fee_twd);
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { ship_fee_cvs: '', ship_fee_home: '' } });
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { bank_holder: '冉冉國際企業有限公司' } });
    check('首頁回傳收款戶名', (await B('GET', '/api/v1/home/summary')).json.data.shop.bank_holder === '冉冉國際企業有限公司');
    check('清空運費回到暫定值',
      (await B('GET', '/api/v1/home/summary')).json.data.shop.ship_fee.cvs === 70);

    section('滿額免運（業主確認單：看單張訂單的商品小計）');
    check('沒設門檻時首頁回 null（沒有免運）',
      JSON.stringify((await B('GET', '/api/v1/home/summary')).json.data.shop.ship_free) === JSON.stringify({ cvs: null, home: null }));
    check('免運門檻不能是負數',
      (await api('POST', '/api/v1/settings/shop', { token: owner, body: { ship_free_cvs: -1 } })).status === 400);
    check('小幫手不能改免運門檻',
      (await api('POST', '/api/v1/settings/shop', { token: helper, body: { ship_free_cvs: 2500 } })).status === 403);
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { ship_free_cvs: 2500, ship_free_home: 4500 } });
    check('設了門檻，首頁回傳給前台顯示「再買多少免運」',
      JSON.stringify((await B('GET', '/api/v1/home/summary')).json.data.shop.ship_free) === JSON.stringify({ cvs: 2500, home: 4500 }));
    const checkoutOf = async (name, jpy, qty, type) => {
      const it = (await B('POST', '/api/v1/cart/add-text', { body: { name, jpy_taxed: jpy, qty } })).json.data;
      await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [it.cart_id] } });
      return (await B('POST', '/api/v1/orders/checkout',
        { body: { cart_ids: [it.cart_id], pickup: { type }, invoice: { type: 'carrier' } } })).json.data;
    };
    const under = await checkoutOf('免運測試：差一點', 2519, 2, 'cvs');      // 890 × 2 = 1780
    check('超商小計 1,780 未滿 2,500 → 照收運費 70', under.ship_fee_twd === 70 && under.total_twd === 1850, under);
    const reach = await checkoutOf('免運測試：剛好', 2519, 3, 'cvs');        // 890 × 3 = 2670
    check('超商小計 2,670 滿 2,500 → 免運', reach.ship_fee_twd === 0 && reach.total_twd === 2670, reach);
    const homeOrd = await checkoutOf('免運測試：宅配', 2519, 3, 'home');
    check('同樣 2,670 走宅配，未滿 4,500 → 照收宅配運費 120', homeOrd.ship_fee_twd === 120 && homeOrd.total_twd === 2790, homeOrd);
    const rq = (await api('POST', '/api/v1/orders/quote', { token: owner, body: {
      order_id: under.order_id, items: [{ item_id: under.items[0].item_id, unit_price_twd: 1300 }] } })).json.data;
    check('報價把小計補到 2,600 → 運費自動變 0', rq.ship_fee_twd === 0 && rq.total_twd === 2600, rq);
    const rqm = (await api('POST', '/api/v1/orders/quote', { token: owner,
      body: { order_id: under.order_id, items: [], ship_fee_twd: 30 } })).json.data;
    check('店主手動填運費 → 照填的收（特別優惠用）', rqm.ship_fee_twd === 30 && rqm.total_twd === 2630, rqm);
    const free = (await api('POST', '/api/v1/orders/create', { token: owner, body: {
      member_no: 'HB-00005', pickup_type: 'cvs', items: [{ name: '代客下單免運測試', qty: 1, price_twd: 2500 }] } })).json.data;
    check('代客下單一樣套用免運', free.ship_fee_twd === 0 && free.total_twd === 2500, free);
    await api('POST', '/api/v1/settings/shop', { token: owner, body: { ship_free_cvs: '', ship_free_home: '' } });
    check('清空門檻 → 回到沒有免運',
      (await B('GET', '/api/v1/home/summary')).json.data.shop.ship_free.cvs === null);

    section('後台設定 — 價目表');
    const pt0 = (await api('GET', '/api/v1/settings/price-table', { token: helper })).json.data.rows;
    check('小幫手看得到價目表', pt0.length === 11);
    const PT = (token, rows) => api('POST', '/api/v1/settings/price-table', { token, body: { rows } });
    check('小幫手不能改價目表', (await PT(helper, pt0)).status === 403);
    check('空的價目表被拒絕', (await PT(owner, [])).json.error?.code === 'BAD_PRICE_TABLE');
    check('日幣上限重複被拒絕',
      (await PT(owner, [{ jpy_taxed_max: 500, twd: 200 }, { jpy_taxed_max: 500, twd: 210 }])).json.error?.code === 'BAD_PRICE_TABLE');
    check('日幣較高卻較便宜被拒絕（打錯字）',
      (await PT(owner, [{ jpy_taxed_max: 500, twd: 200 }, { jpy_taxed_max: 1000, twd: 20 }])).json.error?.code === 'BAD_PRICE_TABLE');
    check('小數售價被拒絕',
      (await PT(owner, [{ jpy_taxed_max: 500, twd: 199.5 }])).json.error?.code === 'BAD_PRICE_TABLE');
    check('被拒絕時原價目表一列都沒動',
      JSON.stringify((await api('GET', '/api/v1/settings/price-table', { token: owner })).json.data.rows) === JSON.stringify(pt0));
    const ptSaved = (await PT(owner, [{ jpy_taxed_max: 1000, twd: 400 }, { jpy_taxed_max: 300, twd: 150 }])).json.data;
    check('店主可存，伺服器依日幣排序', ptSaved.rows.length === 2 && ptSaved.rows[0].jpy_taxed_max === 300, ptSaved.rows);
    check('客人首頁的價目表立即更新',
      JSON.stringify((await B('GET', '/api/v1/home/summary')).json.data.price_table) === JSON.stringify(ptSaved.rows));
    check('新的報價照新價目表換算',
      (await B('POST', '/api/v1/cart/add-text', { body: { name: '換價測試品', jpy_taxed: 500, qty: 1 } })).json.data.price_twd === 400);
    check('已成立的訂單不跟著改價',
      (await B('GET', '/api/v1/orders/list')).json.data.find((o) => o.order_id === feeOrder.order_id).total_twd === feeOrder.total_twd);
    const ptAudit = JSON.stringify((await api('GET', '/api/v1/audit/list?limit=50', { token: owner })).json.data);
    check('稽核軌跡記下改前改後', ptAudit.includes('settings.price_table'));
    await PT(owner, pt0);
    check('價目表還原', JSON.stringify((await api('GET', '/api/v1/settings/price-table', { token: owner })).json.data.rows) === JSON.stringify(pt0));

    section('後台設定 — 成員與權限');
    check('小幫手看不到成員管理', (await api('GET', '/api/v1/members/admin-list', { token: helper })).status === 403);
    const ml = (await api('GET', '/api/v1/members/admin-list', { token: owner })).json.data;
    check('員工清單不含客人、客人清單不含員工',
      ml.staff.every((m) => m.role !== 'buyer') && ml.buyers.every((m) => m.role === 'buyer') && ml.staff.length === 4, ml.staff.length);
    check('可用名稱搜尋客人',
      (await api('GET', '/api/v1/members/admin-list?q=' + encodeURIComponent('Kiki'), { token: owner })).json.data.buyers.map((m) => m.line_user_id).join() === 'U_buyer3');
    check('搜尋字串裡的 % 不會變成萬用字元',
      (await api('GET', '/api/v1/members/admin-list?q=%25', { token: owner })).json.data.buyers.length === 0);
    const SR = (token, line_user_id, role) => api('POST', '/api/v1/members/set-role', { token, body: { line_user_id, role } });
    check('小幫手不能調整角色', (await SR(helper, 'U_buyer2', 'helper')).status === 403);
    check('不能從後台給出店主權限', (await SR(owner, 'U_buyer2', 'owner')).json.error?.code === 'BAD_ROLE');
    check('不能從後台拿走店主權限（連店主自己也不行）', (await SR(owner, 'U_owner', 'buyer')).json.error?.code === 'OWNER_LOCKED');
    check('查無此人 → 404', (await SR(owner, 'U_nobody', 'helper')).status === 404);
    const up = (await SR(owner, 'U_buyer2', 'packer')).json.data;
    check('客人升為理貨', up.changed && up.member.role === 'packer');
    check('升級後移到員工清單',
      (await api('GET', '/api/v1/members/admin-list', { token: owner })).json.data.staff.some((m) => m.line_user_id === 'U_buyer2'));
    const packer2 = buyer2;
    check('新理貨進得了出貨、看不到價格',
      (await api('GET', '/api/v1/packing/list', { token: packer2 })).status === 200
      && (await api('GET', '/api/v1/settings/shop', { token: packer2 })).status === 403);
    check('調回客人', (await SR(owner, 'U_buyer2', 'buyer')).json.data.member.role === 'buyer');
    check('調回後就進不了出貨', (await api('GET', '/api/v1/packing/list', { token: packer2 })).status === 403);
    const MA = (body) => api('POST', '/api/v1/members/add', { token: owner, body });
    const NEW_ID = 'U' + 'a1'.repeat(16);
    check('LINE userId 格式錯被拒絕', (await MA({ line_user_id: '@heeehababy', nickname: '新人', role: 'helper' })).json.error?.code === 'BAD_LINE_USER_ID');
    check('不能直接新增店主', (await MA({ line_user_id: NEW_ID, nickname: '新人', role: 'owner' })).json.error?.code === 'BAD_ROLE');
    check('稱呼重複被拒絕', (await MA({ line_user_id: NEW_ID, nickname: '小美', role: 'helper' })).json.error?.code === 'NICKNAME_TAKEN');
    check('新增日本小幫手', (await MA({ line_user_id: NEW_ID, nickname: '新人', role: 'helper' })).json.data?.member.role === 'helper');
    check('重複新增被拒絕', (await MA({ line_user_id: NEW_ID, nickname: '新人2', role: 'helper' })).json.error?.code === 'MEMBER_EXISTS');
    const mAudit = JSON.stringify((await api('GET', '/api/v1/audit/list?limit=50', { token: owner })).json.data);
    check('角色異動都記在稽核軌跡', mAudit.includes('members.role') && mAudit.includes('members.add'));

    section('會員編號 HB-00001（007）');
    const HB = /^HB-\d{5,}$/;
    check('/me/profile 帶會員編號，照加入順序編（示範資料第 5 位 → HB-00005）',
      (await api('GET', '/api/v1/me/profile', { token: buyer })).json.data.member_no === 'HB-00005');
    const ml2 = (await api('GET', '/api/v1/members/admin-list', { token: owner })).json.data;
    check('成員管理每一位都有會員編號', [...ml2.staff, ...ml2.buyers].every((m) => HB.test(m.member_no)),
      [...ml2.staff, ...ml2.buyers].map((m) => m.member_no));
    check('店主是第 1 號', ml2.staff.find((m) => m.line_user_id === 'U_owner').member_no === 'HB-00001');
    check('可以用會員編號搜尋客人',
      (await api('GET', '/api/v1/members/admin-list?q=HB-00007', { token: owner })).json.data.buyers.map((m) => m.nickname).join() === 'Kiki');
    const added = ml2.staff.find((m) => m.line_user_id === NEW_ID);
    check('後來新增的成員由資料庫自動配下一個號碼', added && added.member_no === 'HB-00009', added);
    const fxH = (await api('GET', '/api/v1/settings/fx', { token: owner })).json.data.history;
    check('匯率變更者顯示成「稱呼（會員編號）」', fxH.some((r) => r.changed_by_label === '周方（HB-00001）'), fxH.map((r) => r.changed_by_label));
    const loginMe = (await api('POST', '/api/v1/auth/line', { body: { id_token: 'mock-idtoken:U_helper2' } })).json.data;
    check('登入回應的 member 帶會員編號', loginMe.member.member_no === 'HB-00003', loginMe.member);

    check('成員搜尋也找得到員工（用會員編號找自己 HB-00001）',
      (await api('GET', '/api/v1/members/admin-list?q=HB-00001', { token: owner })).json.data.staff.map((m) => m.nickname).join() === '周方');

    section('代客下單（後台替客人建單）');
    const LK = (token, q) => api('GET', '/api/v1/members/lookup?q=' + encodeURIComponent(q), { token });
    const lk = await LK(helper, 'HB-00005');
    check('小幫手用會員編號找得到客人，而且不回 LINE userId',
      lk.status === 200 && lk.json.data.length === 1 && lk.json.data[0].member_no === 'HB-00005' && lk.json.data[0].display_name === 'Wendy L.' && !('line_user_id' in lk.json.data[0]), lk.json);
    check('用稱呼也找得到', (await LK(helper, 'Kiki')).json.data.some((m) => m.member_no === 'HB-00007'));
    check('理貨不能代客下單（找人就擋）', (await LK(packer, 'HB-00005')).status === 403);
    const OC = (token, body) => api('POST', '/api/v1/orders/create', { token, body });
    const made = await OC(helper, { member_no: 'hb-00005', pickup_type: 'cvs', note: 'LINE 私訊',
      items: [{ name: 'Pigeon 奶瓶', jpy_taxed: 1089, qty: 2 }, { name: '限定托特包', price_twd: 500 }, { name: '還沒問價的東西' }] });
    const mo = made.json.data;
    check('代客下單成立：品項照價目表換算（¥1089 → 400）、手填台幣照用、沒價錢的先記 0',
      made.status === 200 && mo.total_twd === 400 * 2 + 500 + mo.ship_fee_twd && mo.unpriced === 1 && mo.items === 3, made.json);
    const od = (await api('GET', `/api/v1/orders/detail?order_id=${mo.order_id}`, { token: owner })).json.data;
    check('訂單掛在那位客人名下、從「待確認」開始、備註標明代客下單',
      od.status === '待確認' && od.line_user_id === 'U_buyer1' && /代客下單/.test(od.note || '') && od.items.length === 3, od);
    check('客人在前台看得到這張單',
      (await api('GET', '/api/v1/orders/list', { token: buyer })).json.data.some((o) => o.order_id === mo.order_id));
    check('還有沒價錢的品項 → 不能直接報價（狀態機擋下）',
      (await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: mo.order_id, to: '已報價' } })).json.error?.code === 'UNPRICED_ITEMS');
    check('找不到的會員編號 → 404', (await OC(helper, { member_no: 'HB-99999', items: [{ name: 'x' }] })).status === 404);
    check('沒有品項 → 400', (await OC(helper, { member_no: 'HB-00005', items: [] })).json.error?.code === 'NO_ITEMS');
    check('理貨不能代客下單', (await OC(packer, { member_no: 'HB-00005', items: [{ name: 'x' }] })).status === 403);

    section('稽核軌跡給人看（名字而不是編號）');
    const al = (await api('GET', '/api/v1/audit/list?limit=300', { token: owner })).json.data;
    const createLog = al.find((l) => l.action === 'order.create' && l.target === mo.order_id);
    check('代客下單記在稽核軌跡，經手人顯示「稱呼（會員編號）」、客人也是',
      createLog && createLog.actor_label === '小美（HB-00002）' && /（HB-00005）$/.test(createLog.subject_label), createLog);
    const procLog = al.find((l) => l.action.startsWith('procurement.') && l.target_label);
    check('採購紀錄的對象換成品名，不是內部編號', procLog && !/^prc_/.test(procLog.target_label), procLog);
    check('每一筆都有經手人名稱', al.every((l) => l.actor_label && !/^U[_0-9a-f]/.test(l.actor_label)),
      al.filter((l) => !l.actor_label || /^U[_0-9a-f]/.test(l.actor_label)).slice(0, 3));

    section('綠界金流設定（金鑰存 Supabase Vault，畫面只看得到末四碼）');
    const ecLib = require(path.join(ROOT, 'server', 'lib', 'ecpay.js'));
    // 跟 scripts/ecpay-mock.cjs 同一組假金鑰
    const EC_STAGE = { merchant_id: '3002607', hash_key: 'smokeStageKey0001', hash_iv: 'smokeStageIv00001' };
    const EC_LIVE = { merchant_id: '3383324', hash_key: 'smokeLiveKey00001', hash_iv: 'smokeLiveIv000001' };
    const ecGet = async () => (await api('GET', '/api/v1/settings/ecpay', { token: owner })).json.data;
    const ecPost = (token, p, body) => api('POST', '/api/v1/settings/ecpay' + p, { token, body });
    check('檢查碼照綠界規則（含 \' ~ 空格 中文 括號，固定值防退化）',
      ecLib.checkMac({ MerchantID: '3002607', ItemName: "Tom's ~ 測試 (A)*!", TotalAmount: '100' }, 'pwFHCqoQZGmho4w6', 'EkRm7iFT261dpevs')
        === '8405DCCCCD8583F9C7B7D4A8CBC1BD984ECAE1157CC4AB5608262EE0415BB006');
    check('台灣時間 yyyy/MM/dd HH:mm:ss（UTC 16:30 → 隔天 00:30）',
      ecLib.taipeiStamp(new Date('2026-10-28T16:30:05Z')) === '2026/10/29 00:30:05');
    check('小幫手看不到金流設定', (await api('GET', '/api/v1/settings/ecpay', { token: helper })).status === 403);
    const ec0 = await ecGet();
    check('預設是測試環境，兩組都還沒設定',
      ec0.env === 'stage' && !ec0.envs.stage.configured && !ec0.envs.live.configured, ec0);
    check('畫面上看得到綠界回傳網址', ec0.return_url === 'https://smoke.example/api/v1/ecpay/return');
    const ecBad = await ecPost(owner, '/credentials', { env: 'stage', ...EC_STAGE, hash_key: 'wrongKey00000000' });
    check('金鑰錯 → 綠界驗證不過（422），而且不會存',
      ecBad.status === 422 && ecBad.json.error?.code === 'ECPAY_VERIFY_FAILED' && !(await ecGet()).envs.stage.configured, ecBad.json);
    const ecDown = await ecPost(owner, '/credentials', { env: 'stage', merchant_id: '9999999', hash_key: 'abcdefgh12345678', hash_iv: 'abcdefgh12345678' });
    check('連不上綠界 → 502，不會存', ecDown.status === 502 && ecDown.json.error?.code === 'ECPAY_UNREACHABLE', ecDown.json);
    check('格式不對 → 400', (await ecPost(owner, '/credentials', { env: 'stage', merchant_id: 'abc', hash_key: 'x', hash_iv: 'y' })).status === 400);
    check('小幫手不能填金鑰', (await ecPost(helper, '/credentials', { env: 'stage', ...EC_STAGE })).status === 403);
    check('還沒填正式金鑰不能切到正式', (await ecPost(owner, '/env', { env: 'live' })).status === 409);
    const ecSaved = await ecPost(owner, '/credentials', { env: 'stage', ...EC_STAGE });
    check('金鑰對 → 存起來，回應只有末四碼',
      ecSaved.status === 200 && ecSaved.json.data.envs.stage.verify_ok === true
        && ecSaved.json.data.envs.stage.key_last4 === '0001' && ecSaved.json.data.envs.stage.iv_last4 === '0001', ecSaved.json);
    check('回應裡沒有完整金鑰',
      !JSON.stringify(ecSaved.json).includes(EC_STAGE.hash_key) && !JSON.stringify(ecSaved.json).includes(EC_STAGE.hash_iv));
    const ecAudit = JSON.stringify((await api('GET', '/api/v1/audit/list?limit=50', { token: owner })).json.data);
    check('稽核記了這次設定，但只有末四碼',
      ecAudit.includes('settings.ecpay') && !ecAudit.includes(EC_STAGE.hash_key) && !ecAudit.includes(EC_STAGE.hash_iv));
    check('重新驗證已存的金鑰', (await ecPost(owner, '/verify', { env: 'stage' })).json.data?.envs.stage.verify_ok === true);

    section('線上刷卡：測試環境只有店家帳號能刷');
    const ecOrder = async (token, memberNo) => {
      // 2026-12-21（QA A14）：代客下單跟結帳同一套寄送檢查 → 先幫這位會員設好門市
      { const { Client } = require('pg'); const c = new Client({ connectionString: databaseUrl }); await c.connect();
        try { await c.query("UPDATE members SET cvs_brand = '7-11', cvs_store_name = '測試門市' WHERE member_no = $1 AND cvs_store_name IS NULL", [memberNo]); } finally { await c.end(); } }
      const made = (await api('POST', '/api/v1/orders/create', { token: owner, body: {
        member_no: memberNo, pickup_type: 'cvs', items: [{ name: '刷卡測試品', qty: 1, price_twd: 1234 }] } })).json.data;
      await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: made.order_id, items: [] } });
      return made.order_id;
    };
    await ecOrder(owner, 'HB-00001');
    const ownerStmt = (await api('POST', '/api/v1/statements/generate', { token: owner, body: { line_user_id: 'U_owner' } }))
      .json.data.created.find((c) => c.line_user_id === 'U_owner');
    const buyerOrderId = await ecOrder(owner, 'HB-00005');
    const buyerStmt = (await api('POST', '/api/v1/statements/generate', { token: owner, body: { line_user_id: 'U_buyer1' } }))
      .json.data.created.find((c) => c.line_user_id === 'U_buyer1');
    check('準備好兩張待付款的對帳單', !!ownerStmt && !!buyerStmt, { ownerStmt, buyerStmt });
    const stageBuyer = await B('POST', '/api/v1/statements/pay-init', { body: { statement_id: buyerStmt.statement_id, payway: 'credit' } });
    check('測試環境：客人刷卡 → 503（公開測試卡號不能拿來付清對帳單）',
      stageBuyer.status === 503 && stageBuyer.json.error?.code === 'NOT_CONFIGURED' && /測試/.test(stageBuyer.json.error.message), stageBuyer.json);
    const stageOwner = (await api('POST', '/api/v1/statements/pay-init',
      { token: owner, body: { statement_id: ownerStmt.statement_id, payway: 'credit' } })).json;
    check('測試環境：店家自己的帳號可以刷，走綠界測試網址',
      stageOwner.ok && stageOwner.data.action === 'https://payment-stage.ecpay.com.tw/Cashier/AioCheckOut/V5'
        && stageOwner.data.test_mode === true, stageOwner);

    section('線上刷卡：正式環境開單');
    await ecPost(owner, '/credentials', { env: 'live', ...EC_LIVE });
    const ecLive = await ecPost(owner, '/env', { env: 'live' });
    check('正式金鑰驗證通過後可以切到正式', ecLive.status === 200 && ecLive.json.data.env === 'live', ecLive.json);
    const pi1 = (await B('POST', '/api/v1/statements/pay-init', { body: { statement_id: buyerStmt.statement_id, payway: 'credit' } })).json.data;
    const f1 = pi1.fields;
    check('導轉到綠界正式網址', pi1.flow === 'redirect' && pi1.action === 'https://payment.ecpay.com.tw/Cashier/AioCheckOut/V5' && pi1.test_mode === false, pi1);
    const twNow = ecLib.taipeiStamp();
    check('MerchantTradeDate 是台灣時間 yyyy/MM/dd HH:mm:ss',
      /^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d$/.test(f1.MerchantTradeDate) && f1.MerchantTradeDate.slice(0, 13) === twNow.slice(0, 13), { got: f1.MerchantTradeDate, twNow });
    check('交易編號只有英數、20 碼以內', /^HB[0-9]{12}[A-Za-z0-9]{6}$/.test(f1.MerchantTradeNo), f1.MerchantTradeNo);
    check('金額、回傳網址、對帳單編號都帶上',
      f1.TotalAmount === String(Math.round(buyerStmt.total_amount)) && f1.ReturnURL === 'https://smoke.example/api/v1/ecpay/return'
        && f1.CustomField1 === buyerStmt.statement_id && f1.ChoosePayment === 'Credit' && f1.EncryptType === '1', f1);
    check('檢查碼用正式金鑰簽，綠界驗得過', ecLib.verifyMac(f1, EC_LIVE.hash_key, EC_LIVE.hash_iv));
    check('回應不含完整金鑰', !JSON.stringify(pi1).includes(EC_LIVE.hash_key) && !JSON.stringify(pi1).includes(EC_LIVE.hash_iv));
    const pi2 = (await B('POST', '/api/v1/statements/pay-init', { body: { statement_id: buyerStmt.statement_id, payway: 'credit' } })).json.data;
    check('再按一次付款 → 開新的交易編號（綠界的編號永久唯一）', pi2.fields.MerchantTradeNo !== f1.MerchantTradeNo);

    section('綠界付款回調（驗簽、冪等、入帳）');
    const cb = async (fields) => {
      const res = await fetch(BASE + '/api/v1/ecpay/return', { method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
      return { status: res.status, type: res.headers.get('content-type') || '', text: await res.text() };
    };
    const signed = (keys, f) => ({ ...f, CheckMacValue: ecLib.checkMac(f, keys.hash_key, keys.hash_iv) });
    const paidFields = (keys, tradeNo, amount, extra = {}) => ({
      MerchantID: keys.merchant_id, MerchantTradeNo: tradeNo, StoreID: '', RtnCode: '1', RtnMsg: '交易成功',
      TradeNo: '2610281430001234', TradeAmt: String(amount), PaymentDate: '2026/10/28 14:30:00',
      PaymentType: 'Credit_CreditCard', PaymentTypeChargeFee: '25', TradeDate: '2026/10/28 14:29:00',
      SimulatePaid: '0', CustomField1: '', CustomField2: '', CustomField3: '', CustomField4: '', ...extra });
    const amt = Number(f1.TotalAmount);
    const stmtStatus = async () => (await B('GET', '/api/v1/statements/list')).json.data.statements
      .find((x) => x.statement_id === buyerStmt.statement_id);
    const paidLogs = async () => (await api('GET', '/api/v1/audit/list?limit=300', { token: owner })).json.data
      .filter((l) => l.action === 'ecpay.paid' && l.target === buyerStmt.statement_id);

    const forged = await cb(signed({ ...EC_LIVE, hash_key: 'attackerKey00000' }, paidFields(EC_LIVE, f1.MerchantTradeNo, amt)));
    check('檢查碼不對 → 回 0|，不入帳', forged.text.startsWith('0|') && (await stmtStatus()).payment_status === '待付款', forged);
    check('不認識的交易編號 → 回 0|',
      (await cb(signed(EC_LIVE, paidFields(EC_LIVE, 'HB000000000000ZZZZZZ', amt)))).text.startsWith('0|'));
    check('特店編號不是我們的 → 回 0|',
      (await cb(signed(EC_LIVE, paidFields({ ...EC_LIVE, merchant_id: '1234567' }, f1.MerchantTradeNo, amt)))).text.startsWith('0|'));
    const failCb = await cb(signed(EC_LIVE, paidFields(EC_LIVE, f1.MerchantTradeNo, amt, { RtnCode: '10100058', RtnMsg: '付款失敗' })));
    check('付款失敗（RtnCode≠1）→ 回 1|OK，不入帳', failCb.text === '1|OK' && (await stmtStatus()).payment_status === '待付款', failCb);
    check('金額不符 → 回 1|OK，不入帳（留給店主確認）',
      (await cb(signed(EC_LIVE, paidFields(EC_LIVE, pi2.fields.MerchantTradeNo, amt - 1)))).text === '1|OK'
        && (await stmtStatus()).payment_status === '待付款');
    check('正式環境收到「模擬付款」→ 回 1|OK，不入帳',
      (await cb(signed(EC_LIVE, paidFields(EC_LIVE, pi2.fields.MerchantTradeNo, amt, { SimulatePaid: '1' })))).text === '1|OK'
        && (await stmtStatus()).payment_status === '待付款');

    // 客人先棄單一次，付清後應該自動恢復喊單資格
    const ecDrop = (await B('POST', '/api/v1/broadcast/shout', { body: { send_id: 'BC-SEED-002', qty: 1 } })).json.data;
    await dropShout(ecDrop.cart_item.cart_id);
    check('（前置）客人目前被暫停喊單', (await B('GET', '/api/v1/me/profile')).json.data.shout_suspended === true);

    const good = signed(EC_LIVE, paidFields(EC_LIVE, pi2.fields.MerchantTradeNo, amt));
    const burst = await Promise.all([cb(good), cb(good), cb(good)]);
    check('付款成功：同時收到 3 次回調，每次都回純文字 1|OK',
      burst.every((r) => r.status === 200 && r.text === '1|OK' && r.type.startsWith('text/plain')), burst);
    const afterPaid = await stmtStatus();
    check('對帳單變成「已核對」、付款方式信用卡', afterPaid.payment_status === '已核對' && afterPaid.payway === 'credit', afterPaid);
    check('底下的訂單一起變成已付款',
      (await B('GET', `/api/v1/orders/detail?order_id=${buyerOrderId}`)).json.data.paid === true);
    check('只入帳一次（3 次回調只有 1 筆入帳紀錄）', (await paidLogs()).length === 1, (await paidLogs()).length);
    const dup = await cb(good);
    check('之後綠界再重送同一筆 → 1|OK，還是只有 1 筆', dup.text === '1|OK' && (await paidLogs()).length === 1);
    const paidLog = (await paidLogs())[0];
    check('稽核：經手人是「綠界（自動）」，客人顯示稱呼與會員編號',
      paidLog.actor_label === '綠界（自動）' && /（HB-00005）$/.test(paidLog.subject_label) && paidLog.result === 'ok', paidLog);
    check('付清後自動恢復喊單資格', (await B('GET', '/api/v1/me/profile')).json.data.shout_suspended === false);
    const ecNotes = (await api('POST', '/api/v1/notify/pending',
      { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { limit: 50 } })).json.data.notifications
      .filter((n) => n.kind === 'payment_received' && n.statement_id === buyerStmt.statement_id);
    check('排了一則「付款成功」通知給客人（只有一則，附文案）',
      ecNotes.length === 1 && /付款成功/.test((typeof ecNotes[0].payload === 'string' ? JSON.parse(ecNotes[0].payload) : ecNotes[0].payload).text), ecNotes);
    const late = await cb(signed(EC_LIVE, paidFields(EC_LIVE, f1.MerchantTradeNo, amt)));
    const lateLogs = await paidLogs();
    check('付清後，舊的那筆交易也刷成功了 → 記一筆「付了兩次」提醒店主退款，不重複入帳',
      late.text === '1|OK' && lateLogs.length === 2 && lateLogs.some((l) => l.detail.double_paid === true && l.result === 'warn'), lateLogs);
    const ecTrades = (await ecGet()).recent_trades.filter((t) => t.statement_id === buyerStmt.statement_id);
    check('金流設定頁看得到刷卡紀錄', ecTrades.length === 2 && ecTrades.every((t) => t.status === 'paid'), ecTrades);

    section('切換環境後，舊單的回調照開單時的環境驗簽');
    check('測試環境的舊單用正式金鑰簽 → 0|',
      (await cb(signed(EC_LIVE, paidFields(EC_STAGE, stageOwner.data.fields.MerchantTradeNo, Number(stageOwner.data.fields.TotalAmount))))).text.startsWith('0|'));
    const stageCb = await cb(signed(EC_STAGE, paidFields(EC_STAGE, stageOwner.data.fields.MerchantTradeNo,
      Number(stageOwner.data.fields.TotalAmount), { SimulatePaid: '1' })));
    check('測試環境的單用測試金鑰簽 → 入帳（測試環境接受模擬付款，方便店家測）',
      stageCb.text === '1|OK' && (await api('GET', '/api/v1/statements/admin-list', { token: owner })).json.data
        .find((x) => x.statement_id === ownerStmt.statement_id)?.payment_status === '已核對', stageCb);
    const ecBlocked = (await api('GET', '/api/v1/audit/list?limit=300', { token: owner })).json.data
      .filter((l) => l.action === 'ecpay.return' && l.result === 'blocked');
    check('被擋下的回調都記在稽核', ecBlocked.length >= 4, ecBlocked.length);
    await ecPost(owner, '/env', { env: 'stage' });

    section('後台 LINE 登入（白名單就是 members）');
    const cfg = (await api('GET', '/api/v1/auth/config')).json.data;
    check('登入頁拿得到 LIFF ID，兩扇門都開著（過渡期）',
      cfg.line.liff_id === '2011699944-smokeAdm' && cfg.line.ready === true && cfg.password === true, cfg);
    const LL = (id_token) => api('POST', '/api/v1/auth/line', { body: { id_token } });
    const ownerLine = await LL('mock-idtoken:U_owner:周方');
    check('店主用 LINE 登入拿到 token 與店主權限',
      ownerLine.status === 200 && ownerLine.json.data.member.role === 'owner'
      && ownerLine.json.data.capabilities.includes('settings.write'), ownerLine.json);
    check('LINE 換來的 token 跟密碼登入的一樣能用',
      (await api('GET', '/api/v1/auth/me', { token: ownerLine.json.data.token })).json.data.member.line_user_id === 'U_owner');
    check('小幫手用 LINE 登入，拿到的是小幫手的權限',
      (await LL('mock-idtoken:U_helper1')).json.data.capabilities.includes('settings.write') === false);
    check('店主從後台新增的員工，可以直接用 LINE 登入',
      (await LL(`mock-idtoken:${NEW_ID}`)).json.data?.member.role === 'helper');
    const buyerLine = await LL('mock-idtoken:U_buyer1');
    check('客人用 LINE 登入後台 → 403 NOT_STAFF',
      buyerLine.status === 403 && buyerLine.json.error.code === 'NOT_STAFF', buyerLine.json);
    check('客人被擋下時，請他把會員編號告訴店家（不附 LINE userId）',
      /HB-00005/.test(buyerLine.json.error.message) && !/U_buyer1/.test(buyerLine.json.error.message), buyerLine.json.error.message);
    const STRANGER = 'U' + 'b2'.repeat(16);
    const strangerLine = await LL(`mock-idtoken:${STRANGER}:路人`);
    check('陌生的 LINE 帳號 → 403，請他先開一次買家頁面（不附 LINE userId）',
      strangerLine.status === 403 && /先用這個 LINE 帳號打開一次買家頁面/.test(strangerLine.json.error.message)
      && !strangerLine.json.error.message.includes(STRANGER), strangerLine.json.error.message);
    check('陌生人不會被順手建成會員（後台不自動建檔）',
      (await api('GET', `/api/v1/members/admin-list?q=${STRANGER}`, { token: owner })).json.data.buyers.length === 0);
    check('假造或過期的 ID Token → 401', (await LL('eyJhbGciOi.forged.token')).status === 401);
    check('沒帶 id_token → 400', (await LL('')).status === 400);
    const lAudit = JSON.stringify((await api('GET', '/api/v1/audit/list?limit=50', { token: owner })).json.data);
    check('LINE 登入記在稽核軌跡', /"via":"line"|via.{0,6}line/.test(lAudit));

    // 關掉共用密碼入口：另開一台不接資料庫的伺服器就夠了 —— 密碼入口在碰資料庫之前就擋掉。
    const OFF_PORT = PORT + 7;
    const off = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
      cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'],
      env: { ...envFor('postgres://nobody@127.0.0.1:1/none'), PORT: String(OFF_PORT), ADMIN_PASSWORD_LOGIN: 'off' },
    });
    try {
      const OFF = `http://127.0.0.1:${OFF_PORT}`;
      let offCfg = null;
      for (let i = 0; i < 100 && !offCfg; i++) {
        try { offCfg = await (await fetch(OFF + '/api/v1/auth/config')).json(); } catch { await new Promise((r) => setTimeout(r, 100)); }
      }
      check('ADMIN_PASSWORD_LOGIN=off：登入頁不再顯示密碼入口', offCfg && offCfg.data.password === false, offCfg);
      const offPersonas = await (await fetch(OFF + '/api/v1/auth/personas', { headers: { 'X-Admin-Password': ADMIN_PW } })).json();
      check('密碼正確也拿不到人員名單（入口已關）', offPersonas.error?.code === 'PASSWORD_LOGIN_DISABLED', offPersonas);
      const offLogin = await (await fetch(OFF + '/api/v1/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ line_user_id: 'U_owner', password: ADMIN_PW }) })).json();
      check('密碼正確也換不到 token（入口已關）', offLogin.error?.code === 'PASSWORD_LOGIN_DISABLED', offLogin);
    } finally { off.kill(); }

    {
    section('小幫手工作台（v1.6 ⑤）：邀請碼加入');
    // 買家 LIFF 憑證要長得像 JWT（三段），假 token 的顯示名稱帶兩個點剛好湊成三段（header 只能放 ASCII）。
    const LIFF = (id) => (m, u, o) => api(m, u, { token: `mock-idtoken:${id}:f.${id}.x`, ...o });
    const inv = await api('POST', '/api/v1/staff-invites/create', { token: owner, body: { role: 'helper', max_uses: 2, hours: 24, note: '大阪小幫手' } });
    const code = inv.json.data && inv.json.data.code;
    check('店主開邀請碼：8 碼（沒有 0/O/1/I/L）、可用 2 次、24 小時', inv.status === 200 && /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/.test(code)
      && inv.json.data.max_uses === 2 && inv.json.data.state === 'active' && inv.json.data.code_hint === code.slice(-2), inv.json);
    const invList = (await api('GET', '/api/v1/staff-invites/list', { token: owner })).json.data;
    check('邀請碼列表只看得到末兩碼，看不到原文', invList.some((i) => i.invite_id === inv.json.data.invite_id) && !JSON.stringify(invList).includes(code.replace('-', '')) && !JSON.stringify(invList).includes(code));
    check('小幫手不能開邀請碼 → 403', (await api('POST', '/api/v1/staff-invites/create', { token: helper, body: { role: 'helper' } })).status === 403);
    check('邀請碼不能邀請店主 → BAD_ROLE', (await api('POST', '/api/v1/staff-invites/create', { token: owner, body: { role: 'owner' } })).json.error?.code === 'BAD_ROLE');

    const J1 = LIFF('U_invite01'); await J1('GET', '/api/v1/me/profile');
    const bad = await J1('POST', '/api/v1/staff/join', { body: { code: 'ABCD-EFGH' } });
    check('輸錯邀請碼 → INVITE_INVALID', bad.status === 404 && bad.json.error.code === 'INVITE_INVALID', bad.json);
    const join = await J1('POST', '/api/v1/staff/join', { body: { code: code.toLowerCase().replace('-', ' ') } });
    check('客人在前台輸入邀請碼（大小寫、空格都可以）→ 變成日本小幫手', join.status === 200 && join.json.data.role === 'helper' && join.json.data.role_zh === '日本小幫手', join.json);
    const j1Line = await api('POST', '/api/v1/auth/line', { body: { id_token: 'mock-idtoken:U_invite01' } });
    check('加入後用 LINE 登入後台 → 拿到小幫手權限', j1Line.status === 200 && j1Line.json.data.member.role === 'helper'
      && j1Line.json.data.capabilities.includes('procurement.write') && !j1Line.json.data.capabilities.includes('settings.write'), j1Line.json);
    const again = await J1('POST', '/api/v1/staff/join', { body: { code } });
    check('已經是員工再輸入 → ALREADY_STAFF', again.status === 409 && again.json.error.code === 'ALREADY_STAFF', again.json);
    const J2 = LIFF('U_invite02'); await J2('GET', '/api/v1/me/profile');
    const noCode = await api('POST', '/api/v1/auth/line', { body: { id_token: 'mock-idtoken:U_invite02' } });
    check('沒有邀請碼的客人登入後台 → 403，訊息提醒可以輸入邀請碼', noCode.status === 403 && /邀請碼/.test(noCode.json.error.message), noCode.json);
    const viaLogin = await api('POST', '/api/v1/auth/line', { body: { id_token: 'mock-idtoken:U_invite02', invite_code: code } });
    check('後台 LINE 登入時帶邀請碼 → 直接變成員工並登入', viaLogin.status === 200 && viaLogin.json.data.member.role === 'helper', viaLogin.json);
    const J3 = LIFF('U_invite03'); await J3('GET', '/api/v1/me/profile');
    const usedUp = await J3('POST', '/api/v1/staff/join', { body: { code } });
    check('名額用完（2 次）→ INVITE_USED_UP，第三個人還是客人', usedUp.status === 409 && usedUp.json.error.code === 'INVITE_USED_UP'
      && (await J3('GET', '/api/v1/me/profile')).json.data.role === 'buyer', usedUp.json);
    const inv2 = (await api('POST', '/api/v1/staff-invites/create', { token: owner, body: { role: 'packer' } })).json.data;
    await api('POST', '/api/v1/staff-invites/revoke', { token: owner, body: { invite_id: inv2.invite_id } });
    const rev = await J3('POST', '/api/v1/staff/join', { body: { code: inv2.code } });
    check('作廢的邀請碼 → INVITE_REVOKED', rev.status === 409 && rev.json.error.code === 'INVITE_REVOKED', rev.json);
    const inv3 = (await api('POST', '/api/v1/staff-invites/create', { token: owner, body: { role: 'packer', hours: 1 } })).json.data;
    {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      await c.query("UPDATE staff_invites SET expires_at = now() - interval '1 minute' WHERE invite_id = $1", [inv3.invite_id]);
      await c.end();
    }
    const exp = await J3('POST', '/api/v1/staff/join', { body: { code: inv3.code } });
    check('過期的邀請碼 → INVITE_EXPIRED', exp.status === 409 && exp.json.error.code === 'INVITE_EXPIRED', exp.json);
    const inv4 = (await api('POST', '/api/v1/staff-invites/create', { token: owner, body: { role: 'packer' } })).json.data;
    for (let i = 0; i < 8; i++) await J3('POST', '/api/v1/staff/join', { body: { code: 'WRNG-' + String(2000 + i).replace(/0/g, 'A').replace(/1/g, 'B') } });
    const locked = await J3('POST', '/api/v1/staff/join', { body: { code: inv4.code } });
    check('一小時內輸錯 10 次 → 先擋下（TOO_MANY_ATTEMPTS），正確的碼也要等', locked.status === 429 && locked.json.error.code === 'TOO_MANY_ATTEMPTS', locked.json);
    const after = (await api('GET', '/api/v1/staff-invites/list', { token: owner })).json.data.find((i) => i.invite_id === inv.json.data.invite_id);
    check('店主看得到誰用了這組邀請碼', after.used_count === 2 && after.state === 'used_up' && after.used_by.length === 2, after);
    const ia = (await api('GET', '/api/v1/audit/list?limit=300', { token: owner })).json.data;
    check('稽核：開碼、加入（成功與被擋）、作廢都有紀錄', ['staff.invite_create', 'staff.invite_revoke'].every((a) => ia.some((l) => l.action === a))
      && ia.some((l) => l.action === 'staff.invite_join' && l.result === 'ok') && ia.some((l) => l.action === 'staff.invite_join' && l.result === 'blocked'));

    section('小幫手工作台（v1.6 ⑤）：我的採買清單、批次拍收據請款');
    const H = (m, u, o) => api(m, u, { token: helper, ...o });
    // 這時目前團別可能已經是後面測試開的新團（沒有採購項目），直接找一項小幫手 1 認領的、或還沒人認領的。
    let pick;
    {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      pick = (await c.query(`SELECT proc_id, batch, claimed_by, state FROM procurements
        WHERE claimed_by = 'U_helper1' OR (claimed_by IS NULL AND state = 'open') ORDER BY (claimed_by IS NULL), proc_id LIMIT 1`)).rows[0];
      await c.end();
    }
    if (!pick.claimed_by) await H('POST', '/api/v1/procurement/claim', { body: { proc_id: pick.proc_id } });
    const mineRow = pick;
    const ml = (await H('GET', `/api/v1/helper/my-list?batch=${encodeURIComponent(pick.batch)}`)).json.data;
    check('我的採買清單只列我認領的', ml.rows.length >= 1 && ml.rows.every((r) => r.claimed_by_me) && ml.rows.some((r) => r.proc_id === mineRow.proc_id)
      && typeof ml.summary.open_to_claim === 'number' && 'need_receipt' in ml.rows[0], ml.summary);
    check('我的採買清單不給小幫手看成本毛利', ml.rows.every((r) => r.margin_pct === undefined || r.margin_pct === null), ml.rows[0]);
    check('包貨人員沒有採買清單 → 403', (await api('GET', '/api/v1/helper/my-list', { token: packer })).status === 403);
    const jpg = 'data:image/jpeg;base64,' + Buffer.from('fake-receipt-jpeg').toString('base64');
    const up1 = (await H('POST', '/api/v1/helper/receipts/upload', { body: { data: jpg } })).json.data;
    const up2 = (await H('POST', '/api/v1/helper/receipts/upload', { body: { data: jpg } })).json.data;
    check('收據一張一張上傳，存在私有空間（路徑不含 LINE ID），回簽名網址', !!up1.receipt_id && up1.image_url.startsWith(STORAGE_MOCK_URL)
      && storageMock.objects.has(`receipt/${up1.receipt_id}.jpg`) && ![...storageMock.objects.keys()].some((k) => k.startsWith('receipt/') && k.includes('U_helper')), up1);
    check('不是圖片 → BAD_IMAGE', (await H('POST', '/api/v1/helper/receipts/upload', { body: { data: 'nope' } })).json.error?.code === 'BAD_IMAGE');
    const expBefore = (await api('GET', `/api/v1/procurement/expenses?proc_id=${mineRow.proc_id}`, { token: owner })).json.data.length;
    const fx = Number((await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data.fx_rate);
    const cl = await H('POST', '/api/v1/helper/claims/create', { body: { note: '11/25 大阪', receipts: [
      { receipt_id: up1.receipt_id, amount_jpy: 1200, items: [{ proc_id: mineRow.proc_id, unit_cost_jpy: 1100, qty: 1 }], note: '藥妝店' },
      { receipt_id: up2.receipt_id, amount_jpy: 800 }] } });
    const c1 = cl.json.data;
    check('兩張收據一起送成一張請款單：待審核、合計 ¥2,000、照當下匯率換台幣', cl.status === 200 && c1.status === 'pending' && c1.total_jpy === 2000
      && c1.total_twd === Math.round(2000 * fx) && c1.receipts.length === 2 && c1.receipts[0].items[0].proc_id === mineRow.proc_id
      && c1.receipts[0].image_url.startsWith(STORAGE_MOCK_URL), cl.json);
    const reuse = await H('POST', '/api/v1/helper/claims/create', { body: { receipts: [{ receipt_id: up1.receipt_id, amount_jpy: 100 }] } });
    check('同一張收據不能請兩次 → RECEIPT_USED', reuse.status === 409 && reuse.json.error.code === 'RECEIPT_USED', reuse.json);
    const steal = await api('POST', '/api/v1/helper/claims/create', { token: helper2, body: { receipts: [{ receipt_id: up2.receipt_id, amount_jpy: 100 }] } });
    check('別人的收據拿不到 → RECEIPT_NOT_FOUND', steal.status === 404 && steal.json.error.code === 'RECEIPT_NOT_FOUND', steal.json);
    const up3 = (await api('POST', '/api/v1/helper/receipts/upload', { token: helper2, body: { data: jpg } })).json.data;
    const notMine = await api('POST', '/api/v1/helper/claims/create', { token: helper2, body: { receipts: [{ receipt_id: up3.receipt_id, amount_jpy: 500, items: [{ proc_id: mineRow.proc_id, unit_cost_jpy: 500 }] }] } });
    check('收據不能記到別人認領的品項 → NOT_CLAIMER', notMine.status === 409 && notMine.json.error.code === 'NOT_CLAIMER', notMine.json);
    check('金額沒填 → BAD_AMOUNT', (await api('POST', '/api/v1/helper/claims/create', { token: helper2, body: { receipts: [{ receipt_id: up3.receipt_id }] } })).json.error?.code === 'BAD_AMOUNT');
    check('送出時還不記成本（核准才記）', (await api('GET', `/api/v1/procurement/expenses?proc_id=${mineRow.proc_id}`, { token: owner })).json.data.length === expBefore);
    const myClaims = (await H('GET', '/api/v1/helper/claims')).json.data;
    check('小幫手看得到自己的請款單', myClaims.some((c) => c.claim_id === c1.claim_id && c.status_zh === '待審核'));
    check('小幫手不能自己核准 → 403', (await H('POST', '/api/v1/helper-claims/decide', { body: { claim_id: c1.claim_id, action: 'approve' } })).status === 403);
    const homeO = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
    const homeH = (await H('GET', '/api/v1/dashboard/summary')).json.data;
    check('店主首頁出現「小幫手請款單等你審核」，小幫手的首頁不會', homeO.todo.some((t) => t.kind === 'helper_claim') && !homeH.todo.some((t) => t.kind === 'helper_claim'), homeO.todo);
    const adminC = (await api('GET', '/api/v1/helper-claims/admin-list?status=pending', { token: owner })).json.data;
    check('店主的請款列表看得到是誰請的、每張收據照片', adminC.some((c) => c.claim_id === c1.claim_id && c.nickname && c.receipts.length === 2));
    const rjNo = await api('POST', '/api/v1/helper-claims/decide', { token: owner, body: { claim_id: c1.claim_id, action: 'reject' } });
    check('退回要寫原因 → REASON_REQUIRED', rjNo.status === 400 && rjNo.json.error.code === 'REASON_REQUIRED', rjNo.json);
    const ap = await api('POST', '/api/v1/helper-claims/decide', { token: owner, body: { claim_id: c1.claim_id, action: 'approve', note: '收到' } });
    const expAfter = (await api('GET', `/api/v1/procurement/expenses?proc_id=${mineRow.proc_id}`, { token: owner })).json.data;
    check('店主核准 → 已核准，收據上的品項單價記成成本（經手人是小幫手）', ap.status === 200 && ap.json.data.status === 'approved'
      && expAfter.length === expBefore + 1 && expAfter.some((e) => Number(e.unit_cost_jpy) === 1100 && e.created_by === 'U_helper1'), [ap.json, expAfter.slice(0, 2)]);
    check('核准過的不能再核准 → ILLEGAL_STATE', (await api('POST', '/api/v1/helper-claims/decide', { token: owner, body: { claim_id: c1.claim_id, action: 'approve' } })).json.error?.code === 'ILLEGAL_STATE');
    const costOf = async (claimId) => (await api('GET', '/api/v1/costs/list', { token: owner })).json.data.items.filter((r) => r.source_id === claimId);
    const cost1 = await costOf(c1.claim_id);
    check('v1.8 營運成本表：請款單核准 → 自動多一筆「未付」成本（日幣、金額＝請款日幣合計）', cost1.length === 1 && cost1[0].status === 'unpaid'
      && cost1[0].currency === 'JPY' && cost1[0].amount === Number(ap.json.data.total_jpy) && cost1[0].source === 'helper_claim' && cost1[0].editable === false, cost1);
    const pd = await api('POST', '/api/v1/helper-claims/decide', { token: owner, body: { claim_id: c1.claim_id, action: 'paid' } });
    check('付錢給小幫手後按「已付款」', pd.status === 200 && pd.json.data.status === 'paid' && !!pd.json.data.paid_at
      && (await api('GET', `/api/v1/procurement/expenses?proc_id=${mineRow.proc_id}`, { token: owner })).json.data.length === expBefore + 1, pd.json);
    const cost2 = await costOf(c1.claim_id);
    check('v1.8 標成已付款 → 同一筆改成「已付」，不會多一筆', cost2.length === 1 && cost2[0].status === 'paid' && !!cost2[0].paid_at, cost2);
    const up4 = (await H('POST', '/api/v1/helper/receipts/upload', { body: { data: jpg } })).json.data;
    const c2 = (await H('POST', '/api/v1/helper/claims/create', { body: { receipts: [{ receipt_id: up4.receipt_id, amount_jpy: 99999 }] } })).json.data;
    const rj = await api('POST', '/api/v1/helper-claims/decide', { token: owner, body: { claim_id: c2.claim_id, action: 'reject', note: '金額多打一個 9' } });
    check('店主退回 → 收據放回去，小幫手改好金額可以重新送', rj.json.data?.status === 'rejected'
      && (await H('POST', '/api/v1/helper/claims/create', { body: { receipts: [{ receipt_id: up4.receipt_id, amount_jpy: 9999 }] } })).json.data?.total_jpy === 9999, rj.json);
    check('v1.8 退回的請款單不會出現在成本表', (await costOf(c2.claim_id)).length === 0);
    const ml2 = (await H('GET', `/api/v1/helper/my-list?batch=${encodeURIComponent(pick.batch)}`)).json.data;
    check('採買清單上方顯示還沒拿到錢的請款單', ml2.summary.unpaid_claims === 1, ml2.summary);
    const ha = (await api('GET', '/api/v1/audit/list?limit=300', { token: owner })).json.data;
    check('稽核：送出請款、核准、退回、已付款都有紀錄', ha.filter((l) => l.action === 'helper.claim_decide').length >= 3 && ha.some((l) => l.action === 'helper.claim_create'));
    }

    {
    section('2026-12-07 小幫手請款：收據可以選台幣、標題用日期（025）');
    const H = (m, u, o) => api(m, u, { token: helper, ...o });
    const jpg = 'data:image/jpeg;base64,' + Buffer.from('fake-receipt-1207').toString('base64');
    const ra = (await H('POST', '/api/v1/helper/receipts/upload', { body: { data: jpg } })).json.data;
    const rb = (await H('POST', '/api/v1/helper/receipts/upload', { body: { data: jpg } })).json.data;
    const rc = (await H('POST', '/api/v1/helper/receipts/upload', { body: { data: jpg } })).json.data;
    const fx = Number((await api('GET', '/api/v1/settings/fx', { token: helper })).json.data.fx_jpy_twd);
    check('幣別只能是日幣或台幣 → BAD_CURRENCY', (await H('POST', '/api/v1/helper/claims/create', { body: { receipts: [{ receipt_id: ra.receipt_id, currency: 'KRW', amount: 100 }] } })).json.error?.code === 'BAD_CURRENCY');
    check('台幣收據沒填金額 → BAD_AMOUNT（訊息寫台幣）', /台幣金額/.test((await H('POST', '/api/v1/helper/claims/create', { body: { receipts: [{ receipt_id: ra.receipt_id, currency: 'TWD' }] } })).json.error?.message || ''));
    const cr = await H('POST', '/api/v1/helper/claims/create', { body: { note: '12/05 大阪＋台灣寄貨', receipts: [
      { receipt_id: ra.receipt_id, currency: 'JPY', amount_jpy: 5000 },
      { receipt_id: rb.receipt_id, amount_jpy: 2500 },                       // 舊畫面：沒帶 currency 就是日幣
      { receipt_id: rc.receipt_id, currency: 'TWD', amount_twd: 350 },
    ] } });
    const c = cr.json.data;
    const expectTwd = Math.round(7500 * fx + 350);
    check('一張請款單混日幣和台幣：日幣合計 7,500、台幣 350、總計＝日幣×匯率＋台幣', cr.status === 200 && c.total_jpy === 7500 && c.total_twd_cash === 350
      && c.total_twd === expectTwd, [cr.json.error, c && [c.total_jpy, c.total_twd_cash, c.total_twd, expectTwd]]);
    check('合計文字分開寫：「¥7,500 + NT$350 ≈ NT$…」', c.total_text === `¥7,500 + NT$350 ≈ NT$${expectTwd.toLocaleString('en-US')}`, c.total_text);
    check('每張收據帶幣別和金額', c.receipts[0].currency === 'JPY' && c.receipts[0].amount_jpy === 5000 && c.receipts[1].currency === 'JPY'
      && c.receipts[2].currency === 'TWD' && c.receipts[2].amount_twd === 350 && c.receipts[2].amount_jpy === null, c.receipts.map((r) => [r.currency, r.amount_jpy, r.amount_twd]));
    check('標題用日期（「MM/DD 請款・3 張收據」），不是 CLM_ 代號；副標有時段；代號只留 6 碼', /^\d\d\/\d\d 請款・3 張收據$/.test(c.title) && !/CLM/.test(c.title)
      && /^\d\d\/\d\d (凌晨|早上|中午|下午|晚上) \d\d:\d\d 送出$/.test(c.subtitle) && c.short_id === c.claim_id.slice(-6), [c.title, c.subtitle, c.short_id]);
    const adm = (await api('GET', '/api/v1/helper-claims/admin-list?status=pending', { token: owner })).json.data.find((x) => x.claim_id === c.claim_id);
    check('審核頁一樣有日期標題和分幣別的合計', adm && adm.title === c.title && adm.total_text === c.total_text && adm.nickname, adm && [adm.title, adm.total_text]);
    await api('POST', '/api/v1/helper-claims/decide', { token: owner, body: { claim_id: c.claim_id, action: 'approve' } });
    const costs = (await api('GET', '/api/v1/costs/list?from=2000-01-01&to=2100-12-31', { token: owner })).json.data;
    const jRow = costs.items.find((r) => r.source_id === c.claim_id);
    const tRow = costs.items.find((r) => r.source_id === c.claim_id + '#TWD');
    check('核准後成本表分兩筆：日幣 7,500、台幣 350（分幣別加總對得上）', jRow && jRow.currency === 'JPY' && jRow.amount === 7500 && jRow.status === 'unpaid'
      && tRow && tRow.currency === 'TWD' && tRow.amount === 350 && tRow.status === 'unpaid', [jRow, tRow]);
    await api('POST', '/api/v1/helper-claims/decide', { token: owner, body: { claim_id: c.claim_id, action: 'paid' } });
    const costs2 = (await api('GET', '/api/v1/costs/list?from=2000-01-01&to=2100-12-31', { token: owner })).json.data;
    check('付款後兩筆都變已付，不會多出來', costs2.items.filter((r) => [c.claim_id, c.claim_id + '#TWD'].includes(r.source_id)).length === 2
      && costs2.items.filter((r) => [c.claim_id, c.claim_id + '#TWD'].includes(r.source_id)).every((r) => r.status === 'paid'));
    // 只有台幣收據的請款單：成本表只有台幣那筆，退回就整張拿掉
    const rd = (await H('POST', '/api/v1/helper/receipts/upload', { body: { data: jpg } })).json.data;
    const c2 = (await H('POST', '/api/v1/helper/claims/create', { body: { receipts: [{ receipt_id: rd.receipt_id, currency: 'TWD', amount_twd: 120 }] } })).json.data;
    check('只有台幣收據：合計只寫台幣，日幣 0', c2.total_jpy === 0 && c2.total_twd === 120 && c2.total_text === 'NT$120', [c2.total_jpy, c2.total_twd, c2.total_text]);
    await api('POST', '/api/v1/helper-claims/decide', { token: owner, body: { claim_id: c2.claim_id, action: 'approve' } });
    const costs3 = (await api('GET', '/api/v1/costs/list?from=2000-01-01&to=2100-12-31', { token: owner })).json.data;
    check('只有台幣的請款單 → 成本表只有一筆台幣（沒有 ¥0 的空白一筆）', !costs3.items.some((r) => r.source_id === c2.claim_id)
      && costs3.items.some((r) => r.source_id === c2.claim_id + '#TWD' && r.amount === 120));
    await api('POST', '/api/v1/helper-claims/decide', { token: owner, body: { claim_id: c2.claim_id, action: 'paid' } });
    const mine = (await H('GET', '/api/v1/helper/claims')).json.data;
    check('我的請款清單也是日期標題', mine.length > 0 && mine.every((x) => /請款・\d+ 張收據$/.test(x.title)), mine.map((x) => x.title).slice(0, 3));
    }

    {
    section('v1.8 ③ 營運成本表：只有店主看得到、三種幣別分開加總（022）');
    check('小幫手看不到成本表 → 403', (await api('GET', '/api/v1/costs/list', { token: helper })).status === 403);
    check('包貨的人看不到成本表 → 403', (await api('GET', '/api/v1/costs/list', { token: packer })).status === 403);
    const badCur = await api('POST', '/api/v1/costs/create', { token: owner, body: { spent_on: '2026-11-20', category: '包材', currency: 'USD', amount: 10 } });
    check('幣別只能是 JPY／KRW／TWD → BAD_CURRENCY', badCur.status === 400 && badCur.json.error.code === 'BAD_CURRENCY', badCur.json);
    const k1 = (await api('POST', '/api/v1/costs/create', { token: owner, body: { spent_on: '2026-11-20', category: '韓國線費用', currency: 'KRW', amount: 50000, payee: '東大門', paid: true } })).json.data;
    const t1 = (await api('POST', '/api/v1/costs/create', { token: owner, body: { spent_on: '2026-11-21', category: '包材', currency: 'TWD', amount: 320 } })).json.data;
    check('手動記一筆（韓幣已付、台幣未付）', k1.currency === 'KRW' && k1.status === 'paid' && t1.currency === 'TWD' && t1.status === 'unpaid' && k1.editable, [k1, t1]);
    const l = (await api('GET', '/api/v1/costs/list?from=2026-11-01&to=2026-11-30', { token: owner })).json.data;
    check('分幣別加總：韓幣 50,000、台幣 320，各自算，不混在日幣裡', l.totals.KRW.total === 50000 && l.totals.KRW.paid === 50000
      && l.totals.TWD.total === 320 && l.totals.TWD.unpaid === 320 && l.totals.JPY.total >= 0
      && !Object.values(l.totals).some((t) => t.total === 50000 + 320), l.totals);
    const claimRow = l.items.find((r) => r.source === 'helper_claim');
    if (claimRow) {
      const fc = await api('POST', '/api/v1/costs/update', { token: owner, body: { cost_id: claimRow.cost_id, amount: 1 } });
      check('請款單來的那筆不能在成本表改 → FROM_CLAIM', fc.status === 409 && fc.json.error.code === 'FROM_CLAIM', fc.json);
    }
    const up = (await api('POST', '/api/v1/costs/update', { token: owner, body: { cost_id: t1.cost_id, paid: true, note: '月底一起付' } })).json.data;
    check('手動那筆可以改成已付、加備註', up.status === 'paid' && up.note === '月底一起付', up);
    const rm = await api('POST', '/api/v1/costs/remove', { token: owner, body: { cost_id: k1.cost_id } });
    check('手動那筆可以刪', rm.status === 200 && !(await api('GET', '/api/v1/costs/list', { token: owner })).json.data.items.some((r) => r.cost_id === k1.cost_id));
    }

    {
    section('站內通知中心（v1.6 ⑥）：客人看自己的通知紀錄（跟 LINE 同一份）');
    const all = (await B('GET', '/api/v1/inbox/list?limit=50')).json.data;
    const kinds = new Set(all.items.map((n) => n.kind));
    check('看得到自己的各種通知（出貨申請、報價、收到款項、對帳單…）', all.items.length >= 5
      && ['ship_request', 'quoted', 'statement'].every((k) => kinds.has(k)), [...kinds]);
    {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      const mine = (await c.query("SELECT notif_id, payload FROM notification_outbox WHERE line_user_id = 'U_buyer1'")).rows;
      const others = (await c.query("SELECT notif_id FROM notification_outbox WHERE line_user_id <> 'U_buyer1'")).rows.map((r) => r.notif_id);
      await c.end();
      const byId = new Map(mine.map((r) => [r.notif_id, r.payload]));
      check('只看得到自己的（別人的一則都沒有）', others.length > 0 && !all.items.some((n) => others.includes(n.notif_id)));
      check('文案跟 LINE 上一字不差（同一份 payload.text）', all.items.filter((n) => byId.get(n.notif_id)?.text).every((n) => n.text === byId.get(n.notif_id).text));
    }
    const st = all.items.find((n) => n.kind === 'statement');
    check('對帳單通知（原本 n8n 才組文案）也有完整內容和付款期限', st && /對帳單通知/.test(st.text) && st.text.includes(st.statement_id) && st.path === 'stmt', st);
    const sr = all.items.find((n) => n.kind === 'ship_request');
    check('body 拿掉 LIFF 網址那幾行；path 告訴前台點了去哪', sr && !/https?:\/\//.test(sr.body) && !/👉/.test(sr.body) && sr.path === 'orders' && sr.title === '出貨申請', sr);
    check('新的在前', all.items.every((n, i, a) => i === 0 || a[i - 1].created_at >= n.created_at));
    const home = (await B('GET', '/api/v1/home/summary')).json.data;
    check('首頁 todo.inbox_unread = 未讀數（鈴鐺紅點）', home.todo.inbox_unread === all.unread && all.unread === all.items.length, [home.todo, all.unread]);
    const p1 = (await B('GET', '/api/v1/inbox/list?limit=2')).json.data;
    const p2 = (await B('GET', `/api/v1/inbox/list?limit=2&before=${encodeURIComponent(p1.next_before)}`)).json.data;
    check('分頁：limit＋before，下一頁不重複', p1.items.length === 2 && !!p1.next_before && p2.items.length >= 1
      && !p2.items.some((n) => p1.items.some((m) => m.notif_id === n.notif_id)), [p1.next_before, p2.items.map((n) => n.notif_id)]);
    const r1 = (await B('POST', '/api/v1/inbox/read', { body: { notif_ids: [all.items[0].notif_id] } })).json.data;
    check('點開一則 → 標成看過，未讀少 1', r1.marked === 1 && r1.unread === all.unread - 1, r1);
    const again = (await B('POST', '/api/v1/inbox/read', { body: { notif_ids: [all.items[0].notif_id] } })).json.data;
    check('同一則再標一次不會重複算', again.marked === 0 && again.unread === r1.unread, again);
    const steal = (await api('POST', '/api/v1/inbox/read', { token: buyer2, body: { notif_ids: [all.items[1].notif_id] } })).json.data;
    check('別人的通知標不到（就算猜到 notif_id）', steal.marked === 0 && (await B('GET', '/api/v1/inbox/unread-count')).json.data.unread === r1.unread, steal);
    check('不帶東西 → BAD_REQUEST', (await B('POST', '/api/v1/inbox/read', { body: {} })).json.error?.code === 'BAD_REQUEST');
    const ra = (await B('POST', '/api/v1/inbox/read', { body: { all: true } })).json.data;
    const after = (await B('GET', '/api/v1/inbox/list?limit=5')).json.data;
    check('「全部標成已讀」→ 未讀 0，但通知都還在', ra.unread === 0 && after.items.length === 5 && after.items.every((n) => n.read && n.read_at), ra);
    check('沒登入 → 401', (await api('GET', '/api/v1/inbox/list')).status === 401);
    }

    {
    section('採買端：掃標籤登記採買・補登漏喊商品（020）');
    const H = (m, u, o) => api(m, u, { token: helper, ...o });
    const lk = (await H('GET', '/api/v1/purchase/lookup?code=p01')).json.data;
    check('掃到貨號（不分大小寫）→ 找到型錄商品，附售價', lk.matches[0]?.key === 'sku:P01' && lk.matches[0].price_twd > 0, lk);
    check('找不到的貨號 → 空的（可以手填品名登記）', (await H('GET', '/api/v1/purchase/lookup?code=ZZZ-NOPE')).json.data.matches.length === 0);
    check('貨號完全對到 → best 直接帶出品名和售價（2026-12-04）', lk.best && lk.best.key === 'sku:P01' && lk.best.name && lk.best.price_twd > 0, lk.best);
    const cs = (await H('GET', '/api/v1/purchase/customers?q=HB-00005')).json.data;
    check('用會員編號找客人，不給 LINE userId', cs.length === 1 && cs[0].member_no === 'HB-00005' && !JSON.stringify(cs).includes('U_buyer1'), cs);
    const cid = (await B('POST', '/api/v1/cart/add-text', { body: { name: '補登測試 原本的奶嘴', qty: 1 } })).json.data.cart_id;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [cid] } });
    const ord = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [cid], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    const os = (await H('GET', '/api/v1/purchase/orders?member_no=HB-00005')).json.data;
    check('列出這位客人還能加的訂單（待確認／已報價、沒出對帳單、沒付款）', os.some((o) => o.order_id === ord.order_id)
      && os.every((o) => ['待確認', '已報價'].includes(o.status)), os.map((o) => [o.order_id, o.status]));
    const before = (await api('GET', `/api/v1/orders/detail?order_id=${ord.order_id}`, { token: owner })).json.data;
    const r1 = await H('POST', '/api/v1/purchase/record', { body: { member_no: 'HB-00005', key: 'sku:P01', code: 'P01', order_id: ord.order_id, note: '抹茶口味' } });
    const after = (await api('GET', `/api/v1/orders/detail?order_id=${ord.order_id}`, { token: owner })).json.data;
    const added = after.items.find((i) => /抹茶口味/.test(i.name_zh || i.name));
    check('加進訂單 → 多一個「已到貨」的品項，訂單總額跟著加', r1.status === 200 && added && added.item_status === '已到貨'
      && Number(after.total_twd) === Number(before.total_twd) + lk.matches[0].price_twd, [r1.json, added, before.total_twd, after.total_twd]);
    const r2 = await H('POST', '/api/v1/purchase/record', { body: { member_no: 'HB-00005', name: '漏喊的小熊襪', price_twd: 180, note: '粉紅 S' } });
    const cart = (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.cart_id === r2.json.data?.cart_id);
    check('新增一筆到購物車 → 客人購物車多一筆（待確認，附「小幫手現場幫你買到了」）', cart && cart.status === 'pending' && cart.price_twd === 180
      && /小幫手現場幫你買到了/.test(cart.note), [r2.json, cart]);
    const MKN = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const bought = (await api('POST', '/api/v1/notify/pending', { ...MKN, body: { limit: 100 } })).json.data.notifications.filter((n) => n.kind === 'bought');
    const btxt = bought.map((n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload).text);
    check('兩筆都 LINE 通知客人（寫出商品、加到哪裡、連結）', bought.length === 2 && btxt.some((t) => /小熊襪/.test(t) && /購物車/.test(t) && /\?path=cart/.test(t))
      && btxt.some((t) => t.includes(ord.order_id) && /\?path=orders/.test(t)), btxt);
    const inbox = (await B('GET', '/api/v1/inbox/list?limit=5')).json.data.items;
    check('客人的通知中心也看得到（標題「小幫手幫你買到了」）', inbox.some((n) => n.kind === 'bought' && n.title === '小幫手幫你買到了' && n.path === 'cart'), inbox.map((n) => n.title));
    const stmtOrder = (await api('GET', '/api/v1/orders/list', { token: owner })).json.data.find((o) => o.line_user_id === 'U_buyer1' && o.statement_id && ['待確認', '已報價'].includes(o.status));
    if (stmtOrder) {
      const locked = await H('POST', '/api/v1/purchase/record', { body: { member_no: 'HB-00005', name: 'x', price_twd: 1, order_id: stmtOrder.order_id } });
      check('已經出對帳單的訂單不能加 → ORDER_LOCKED（請改加購物車）', locked.json.error?.code === 'ORDER_LOCKED', locked.json);
    }
    check('沒選客人 → MEMBER_NOT_FOUND', (await H('POST', '/api/v1/purchase/record', { body: { name: 'x' } })).json.error?.code === 'MEMBER_NOT_FOUND');
    check('包貨人員不能登記採買 → 403', (await api('POST', '/api/v1/purchase/record', { token: packer, body: { member_no: 'HB-00005', name: 'x' } })).status === 403);
    const pa = (await api('GET', '/api/v1/audit/list?limit=100', { token: owner })).json.data;
    check('稽核記下是誰、幫誰、加到哪', pa.filter((l) => l.action === 'purchase.record').length >= 2);
    }

    {
    section('2026-12-04 掃標籤・登記採買的「📷 拍商品」：AI 自動填商品名稱和台幣售價（023）');
    const H = (m, u, o) => api(m, u, { token: helper, ...o });
    const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const jpg = 'data:image/jpeg;base64,' + Buffer.from('fake-purchase-photo').toString('base64');
    check('不是圖片 → BAD_IMAGE', (await H('POST', '/api/v1/purchase/photo', { body: { data: 'nope' } })).json.error?.code === 'BAD_IMAGE');
    check('包貨人員不能拍 → 403', (await api('POST', '/api/v1/purchase/photo', { token: packer, body: { data: jpg } })).status === 403);
    const p1 = (await H('POST', '/api/v1/purchase/photo', { body: { data: jpg } })).json.data;
    const p2 = (await H('POST', '/api/v1/purchase/photo', { body: { data: jpg } })).json.data;
    check('小幫手拍商品 → 先顯示「正在辨識照片…」，照片放在 purchase 資料夾', p1 && p1.ocr === 'reading' && /正在辨識/.test(p1.hint) && p1.photo_id
      && storageMock.objects.has(`purchase/photo-${p1.photo_id}.jpg`), p1);
    const drafts = (await api('GET', '/api/v1/listings/drafts', { token: owner })).json.data;
    check('不會跑進「多張照片上架」的草稿清單', !drafts.some((d) => [p1.photo_id, p2.photo_id].includes(d.draft_id)), drafts.map((d) => d.draft_id));
    check('也不能從上架那邊改或刊登 → DRAFT_NOT_FOUND', (await api('POST', '/api/v1/listings/update', { token: owner, body: { draft_id: p1.photo_id, name: 'x' } })).json.error?.code === 'DRAFT_NOT_FOUND');
    const jobs = (await api('POST', '/api/v1/ocr/pending', { ...MK, body: { limit: 50, include_listings: true } })).json.data.jobs;
    check('n8n 用原本的拍照辨識流程就領得到（kind listing，n8n 不用改）', [p1, p2].every((p) => jobs.some((j) => j.kind === 'listing' && j.listing_id === p.photo_id)), jobs.map((j) => j.listing_id));
    await api('POST', '/api/v1/ocr/result', { ...MK, body: { listing_id: p1.photo_id, name: '麵包超人 水壺 400ml', price_twd: 590, ai_confidence: 'high' } });
    await api('POST', '/api/v1/ocr/result', { ...MK, body: { listing_id: p2.photo_id, name: '小花髮夾', ai_confidence: 'low' } });
    const g1 = (await H('GET', `/api/v1/purchase/photo?photo_id=${p1.photo_id}`)).json.data;
    const g2 = (await H('GET', `/api/v1/purchase/photo?photo_id=${p2.photo_id}`)).json.data;
    check('讀到價格標 → 品名、台幣售價都有，提示「AI 建議的商品名稱，請確認」（QA A15：AI 填的品名要標 AI 建議）', g1.ocr === 'done' && g1.name === '麵包超人 水壺 400ml' && g1.price_twd === 590 && /AI 建議的商品名稱/.test(g1.hint), g1);
    check('讀不到價錢 → 品名先填，價錢留空，提示跟多張照片上架一樣', g2.ocr === 'done' && g2.name === '小花髮夾' && g2.price_twd === null && /未辨識到單一台幣售價，請填寫/.test(g2.hint), g2);
    check('查不到的照片 → PHOTO_NOT_FOUND', (await H('GET', '/api/v1/purchase/photo?photo_id=NOPE')).json.error?.code === 'PHOTO_NOT_FOUND');
    const rec = await H('POST', '/api/v1/purchase/record', { body: { member_no: 'HB-00005', name: g1.name, price_twd: g1.price_twd, photo_id: p1.photo_id } });
    const cart = (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.cart_id === rec.json.data?.cart_id);
    check('登記時帶 photo_id → 客人購物車那件有照片', rec.status === 200 && cart && cart.image_url && cart.name === '麵包超人 水壺 400ml', [rec.json, cart]);
    const again = (await api('POST', '/api/v1/ocr/pending', { ...MK, body: { limit: 50, include_listings: true } })).json.data.jobs;
    check('用掉的照片離開辨識佇列', !again.some((j) => j.listing_id === p1.photo_id));
    check('照片 id 亂填 → PHOTO_NOT_FOUND，不登記', (await H('POST', '/api/v1/purchase/record', { body: { member_no: 'HB-00005', name: 'x', photo_id: 'NOPE' } })).json.error?.code === 'PHOTO_NOT_FOUND');
    await B('POST', '/api/v1/cart/remove', { body: { cart_id: rec.json.data.cart_id } });
    }

    {
    section('2026-12-04 前後台資料同步：結帳金額保護、收件人、團卡、付款方式、付款期限、備註長度、ATM 欄位（024）');
    // ① 結帳金額保護
    const shopNow = (await B('GET', '/api/v1/home/summary')).json.data.shop;
    const c1 = (await B('POST', '/api/v1/cart/add-text', { body: { name: '同步測試 金額保護', qty: 2, jpy_taxed: 1000 } })).json.data;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [c1.cart_id] } });
    const sub = c1.price_twd * 2;
    const free = shopNow.ship_free && shopNow.ship_free.cvs;
    const fee = free !== null && free !== undefined && sub >= free ? 0 : shopNow.ship_fee.cvs;
    const wrong = await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [c1.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' }, expected_total: sub + fee - 35 } });
    const d = wrong.json.error && wrong.json.error.details;
    check('確認視窗的金額跟後端算的不一樣 → 409 PRICE_CHANGED，帶新的小計、運費、總額、每件單價', wrong.status === 409 && wrong.json.error.code === 'PRICE_CHANGED'
      && d && d.total === sub + fee && d.subtotal === sub && d.ship_fee === fee && d.expected_total === sub + fee - 35
      && d.items.length === 1 && d.items[0].unit_price_twd === c1.price_twd && /金額有更新/.test(wrong.json.error.message), wrong.json);
    const still = (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.cart_id === c1.cart_id);
    check('PRICE_CHANGED 時不建立訂單（購物車那件還在）', still && still.status === 'confirmed', still);
    check('expected_total 不是數字 → BAD_EXPECTED_TOTAL', (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [c1.cart_id], pickup: { type: 'cvs' }, expected_total: 'abc' } })).json.error?.code === 'BAD_EXPECTED_TOTAL');
    // ② 收件人姓名
    const up = (await B('POST', '/api/v1/me/update', { body: { recipient_name: '  王小美  ' } })).json.data;
    check('/me/update 收 recipient_name（去掉前後空白），/me/profile 讀得回來', up.recipient_name === '王小美'
      && (await B('GET', '/api/v1/me/profile')).json.data.recipient_name === '王小美', up);
    check('收件人超過 30 字 → BAD_RECIPIENT', (await B('POST', '/api/v1/me/update', { body: { recipient_name: 'x'.repeat(31) } })).json.error?.code === 'BAD_RECIPIENT');
    const okCo = await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [c1.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' }, expected_total: sub + fee } });
    check('金額一樣 → 結帳成功；訂單帶收件人（會員資料的）', okCo.status === 200 && okCo.json.data.total_twd === sub + fee && okCo.json.data.recipient_name === '王小美', okCo.json);
    const c2 = (await B('POST', '/api/v1/cart/add-text', { body: { name: '同步測試 舊前台', qty: 1, jpy_taxed: 1000 } })).json.data;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [c2.cart_id] } });
    const oldCo = await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [c2.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' }, recipient_name: '代收 陳先生' } });
    check('沒帶 expected_total（舊前台）照舊結帳；這張單可以指定別的收件人', oldCo.status === 200 && oldCo.json.data.recipient_name === '代收 陳先生', oldCo.json);
    const ownerView = (await api('GET', `/api/v1/orders/detail?order_id=${okCo.json.data.order_id}`, { token: owner })).json.data;
    check('後台訂單明細看得到收件人', ownerView.recipient_name === '王小美', ownerView.recipient_name);
    for (const oid of [okCo.json.data.order_id, oldCo.json.data.order_id]) {
      const od = (await api('GET', `/api/v1/orders/detail?order_id=${oid}`, { token: owner })).json.data;
      await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: oid, items: od.items.map((i) => ({ item_id: i.item_id, unit_price_twd: Number(i.unit_price_twd) || 300 })) } });
    }
    const srq = await B('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [okCo.json.data.order_id, oldCo.json.data.order_id], pickup: { type: 'home', addr: '新北市板橋區測試路 1 號' } } });
    check('出貨申請的 pickup 帶收件人（沒帶就用會員資料的）', srq.status === 200 && srq.json.data.pickup && srq.json.data.pickup.recipient === '王小美', srq.json);
    // ③ 團卡
    const home1 = (await B('GET', '/api/v1/home/summary')).json.data;
    const bt = home1.batch.batch;
    const joinedSql = Number((await api('GET', '/api/v1/orders/list?limit=500', { token: owner })).json.data
      .filter((o) => o.batch === bt && o.status !== '已取消').reduce((set, o) => set.add(o.line_user_id), new Set()).size);
    check('home.batch 多 joined：本團已下單的不重複客人數', typeof home1.batch.joined === 'number' && home1.batch.joined === joinedSql && home1.batch.joined >= 1, [home1.batch.joined, joinedSql]);
    const bu = await api('POST', '/api/v1/settings/batch/update', { token: owner, body: { batch: bt, region: '大阪', buy_at: '12/10～12/12', back_at: '12/13', ship_at: '12/16 起', stage: 2 } });
    const home2 = (await B('GET', '/api/v1/home/summary')).json.data.batch;
    check('後台改地區、採買／回台／出貨日、進度 → 前台團卡跟著變', bu.status === 200 && home2.region === '大阪' && home2.buy_at === '12/10～12/12'
      && home2.back_at === '12/13' && home2.ship_at === '12/16 起' && home2.stage === 2, [bu.json, home2]);
    check('進度超出 0～4 → BAD_STAGE', (await api('POST', '/api/v1/settings/batch/update', { token: owner, body: { batch: bt, stage: 5 } })).json.error?.code === 'BAD_STAGE');
    check('小幫手不能改團卡 → 403', (await api('POST', '/api/v1/settings/batch/update', { token: helper, body: { batch: bt, stage: 1 } })).status === 403);
    const fi = (await api('GET', '/api/v1/broadcast/form-info', { token: owner })).json.data.batch;
    check('後台「改團名・日期・進度」視窗讀得到目前的值（form-info 帶 region、日期、stage）', fi.region === '大阪' && fi.stage === 2 && fi.ship_at === '12/16 起', fi);
    await api('POST', '/api/v1/settings/batch/update', { token: owner, body: { batch: bt, stage: 0 } });
    // ④ 付款方式、⑤ 付款期限
    check('home.shop.payways_enabled：收款帳號填好就有 bank；綠界沒開通的測試庫沒有 credit', Array.isArray(home1.shop.payways_enabled)
      && home1.shop.payways_enabled.includes('bank') === !!home1.shop.bank_ready && !home1.shop.payways_enabled.includes('atm'), home1.shop.payways_enabled);
    check('payment_deadline_days 一定是數字（沒設定時用預設 2）', Number.isInteger(home1.shop.payment_deadline_days) && home1.shop.payment_deadline_days >= 1, home1.shop.payment_deadline_days);
    // ⑦ 結帳偏好備註 200 字
    const long = 'あ'.repeat(150);
    const p1 = (await B('POST', '/api/v1/me/checkout-prefs', { body: { note: long } })).json.data;
    check('結帳偏好備註 150 字整段存下來（以前 100 字就默默截斷）', p1.note === long, p1.note && p1.note.length);
    check('超過 200 字 → BAD_NOTE（不默默截斷）', (await B('POST', '/api/v1/me/checkout-prefs', { body: { note: 'x'.repeat(201) } })).json.error?.code === 'BAD_NOTE');
    await B('POST', '/api/v1/me/checkout-prefs', { body: { note: null } });
    // ⑧ 對帳單 ATM 欄位
    const sts = (await B('GET', '/api/v1/statements/list')).json.data.statements;
    check('對帳單多 v_bank、v_expire_at（ATM 開通前是 null）', sts.length > 0 && sts.every((x) => 'v_bank' in x && 'v_expire_at' in x), sts[0]);
    await B('POST', '/api/v1/me/update', { body: { recipient_name: '' } });
    }

    {
    section('2026-12-07 上線前必修 B1：沒有貨號的品項（拍照／文字／喊單／許願）也上連線採買清單（026）');
    const sql = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    const detailOf = async (id) => (await api('GET', `/api/v1/orders/detail?order_id=${id}`, { token: owner })).json.data;
    const checkoutQuote = async (who, cartIds, price) => {
      await who('POST', '/api/v1/cart/confirm', { body: { cart_ids: cartIds } });
      const o = (await who('POST', '/api/v1/orders/checkout', { body: { cart_ids: cartIds, pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
      const d = await detailOf(o.order_id);
      await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o.order_id, items: d.items.map((i) => ({ item_id: i.item_id, unit_price_twd: price })) } });
      return detailOf(o.order_id);
    };
    const board = async () => (await api('GET', '/api/v1/procurement/board', { token: owner })).json.data.rows;
    const rowOf = (rows, name) => rows.find((r) => r.no_sku && r.name_zh === name);
    const buy = (r) => api('POST', '/api/v1/procurement/result', { token: helper, body: { proc_id: r.proc_id, got_qty: r.need_qty } });

    // ① 文字單
    const tx = (await B('POST', '/api/v1/cart/add-text', { body: { name: 'B1 文字單 小熊圍兜', qty: 2, jpy_taxed: 1000 } })).json.data;
    const oText = await checkoutQuote(B, [tx.cart_id], 380);
    // ② 拍照單（n8n 辨識完才有品名）
    const ph = (await B('POST', '/api/v1/cart/add-image', { body: { file_name: 'ocr_temp_b1photo0_202612071200001.jpg', data: 'x' } })).json.data;
    await api('POST', '/api/v1/ocr/result', { headers: { 'X-Notify-Token': 'smoke-notify-secret' },
      body: { cart_id: ph.cart_id, name: 'B1 拍照單 紗布澡巾', jpy_taxed: 649, ai_confidence: 'high' } });
    const oPhoto = await checkoutQuote(B, [ph.cart_id], 250);
    // ③ 喊單
    const bc = (await api('POST', '/api/v1/broadcast/create', { token: owner, body: { name: 'B1 喊單 嬰兒指甲剪', jpy_taxed: 649, quantity: 3 } })).json.data;
    const sh = (await B('POST', '/api/v1/broadcast/shout', { body: { send_id: bc.send_id, qty: 1 } })).json.data;
    const shoutCart = (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.name === 'B1 喊單 嬰兒指甲剪');
    const oShout = await checkoutQuote(B, [shoutCart.cart_id], Number(bc.price_twd));
    // ④ 許願轉單
    const wi = (await B('POST', '/api/v1/wishes/create', { body: { src: 'text', item_name: 'B1 許願 Combi 學習杯', quantity: 1 } })).json.data;
    await api('POST', '/api/v1/wishes/quote', { token: owner, body: { wish_id: wi.wish_id, jpy_taxed: 1639 } });
    const wc = (await B('POST', '/api/v1/wishes/to-cart', { body: { wish_id: wi.wish_id } })).json.data.cart_item;
    const oWish = await checkoutQuote(B, [wc.cart_id], 600);
    check('準備：四張沒有貨號的單都已報價', [oText, oPhoto, oShout, oWish].every((o) => o.status === '已報價' && o.items.every((i) => !i.sku)) && sh.granted === 1,
      [oText, oPhoto, oShout, oWish].map((o) => [o.status, o.items.map((i) => i.sku)]));
    check('報價後、還沒買 → 訂單「尚缺」列品名（不是空白「、、」）', oText.coverage.complete === false && oText.coverage.missing[0] === 'B1 文字單 小熊圍兜 ×2', oText.coverage);

    let rows = await board();
    const rText = rowOf(rows, 'B1 文字單 小熊圍兜'), rPhoto = rowOf(rows, 'B1 拍照單 紗布澡巾');
    const rShout = rowOf(rows, 'B1 喊單 嬰兒指甲剪'), rWish = rowOf(rows, 'B1 許願 Combi 學習杯');
    check('四種都上了連線採買清單：品名、需求數、單價、下單的客人', rText && rPhoto && rShout && rWish
      && rText.need_qty === 2 && Number(rText.price_twd) === 380 && rText.buyers.length === 1 && rText.buyers[0].qty === 2 && rText.sku === null && rText.state === 'open',
      [rText, rPhoto, rShout, rWish].map((r) => r && [r.name_zh, r.need_qty, r.price_twd, r.state]));

    // 同品同價合併：兩位客人都文字下單「B1 同品 小熊襪」、都報 350 → 一列，需求 2
    const s1 = (await B('POST', '/api/v1/cart/add-text', { body: { name: 'B1 同品 小熊襪', qty: 1 } })).json.data;
    const s2 = (await api('POST', '/api/v1/cart/add-text', { token: buyer2, body: { name: '  b1 同品   小熊襪 ', qty: 1 } })).json.data;
    const oS1 = await checkoutQuote(B, [s1.cart_id], 350);
    const oS2 = await checkoutQuote((m, u, o) => api(m, u, { token: buyer2, ...o }), [s2.cart_id], 350);
    rows = await board();
    const merged = rows.filter((r) => r.no_sku && /同品\s+小熊襪/i.test(r.name_zh));
    check('同品同價（品名大小寫、空白不同也算）→ 合併成一列，需求 2、兩位客人', merged.length === 1 && merged[0].need_qty === 2 && merged[0].buyers.length === 2,
      merged.map((r) => [r.name_zh, r.need_qty, r.buyers]));

    // 認領 → 品項變採買中；按已購買 → 品項已到貨、訂單已到貨
    const cl = await api('POST', '/api/v1/procurement/claim', { token: helper, body: { proc_id: rText.proc_id } });
    check('沒貨號的列也能認領 → 品項變「採買中」', cl.status === 200 && (await detailOf(oText.order_id)).items.every((i) => i.item_status === '採買中'), cl.json);
    for (const r of [rText, rPhoto, rShout, rWish, merged[0]]) {
      const res = await buy(r);
      if (res.json.data?.state !== 'got') check(`已購買 ${r.name_zh}`, false, res.json);
    }
    const after = await Promise.all([oText, oPhoto, oShout, oWish, oS1, oS2].map((o) => detailOf(o.order_id)));
    // 2026-12-21（028）：買齊了是「已購買」（還在日本），回台灣才按「標記已到貨」
    check('全部按「已購買」→ 品項已到貨、六張單都自動變「已購買」', after.every((o) => o.status === '已購買' && o.items.every((i) => i.item_status === '已到貨')),
      after.map((o) => [o.order_id, o.status, o.items.map((i) => i.item_status)]));
    check('「尚缺」清空、理貨檢查通過', after.every((o) => o.coverage.complete === true && o.coverage.missing.length === 0));
    const packing0 = (await api('GET', '/api/v1/packing/list', { token: packer })).json.data;
    check('已購買（還在日本）→ 理貨頁還看不到', [oText, oPhoto, oShout, oWish].every((o) => !packing0.some((p) => p.order_id === o.order_id)));
    const ma = await api('POST', '/api/v1/orders/mark-arrived', { token: helper, body: { order_ids: [oText, oPhoto, oShout, oWish].map((o) => o.order_id) } });
    check('小幫手按「標記已到貨」→ 四張變已到貨', ma.status === 200 && ma.json.data.count === 4, ma.json);
    const packing = (await api('GET', '/api/v1/packing/list', { token: packer })).json.data;
    check('理貨頁看得到這幾張（可以理貨）', [oText, oPhoto, oShout, oWish].every((o) => packing.some((p) => p.order_id === o.order_id && p.coverage.complete)));

    // 缺貨：沒貨號的列回報 0 → 品項缺貨、通知店主寫品名
    const ox = await checkoutQuote(B, [(await B('POST', '/api/v1/cart/add-text', { body: { name: 'B1 缺貨 限定色奶嘴', qty: 1 } })).json.data.cart_id], 300);
    const rx = rowOf(await board(), 'B1 缺貨 限定色奶嘴');
    const oos = await api('POST', '/api/v1/procurement/result', { token: helper, body: { proc_id: rx.proc_id, got_qty: 0 } });
    check('沒貨號的列按缺貨 → 品項「缺貨」，通知店主的標題寫品名', oos.json.data.state === 'out_of_stock'
      && (await detailOf(ox.order_id)).items[0].item_status === '缺貨'
      && (await sql('SELECT 1 FROM notifications WHERE title = $1', ['買不到：B1 缺貨 限定色奶嘴'])).length === 1, oos.json);

    // 混合：一張單裡一項有貨號（P01）、一項沒有
    const m1 = (await B('POST', '/api/v1/cart/add-text', { body: { name: 'B1 混合 沒貨號的口水巾', qty: 1 } })).json.data;
    const m2 = (await B('POST', '/api/v1/cart/add-text', { body: { name: 'B1 混合 抹茶 KitKat', qty: 1 } })).json.data;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [m1.cart_id, m2.cart_id] } });
    const mo = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [m1.cart_id, m2.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    await sql("UPDATE order_items SET sku = 'P01' WHERE order_id = $1 AND name = 'B1 混合 抹茶 KitKat'", [mo.order_id]);
    const md = await detailOf(mo.order_id);
    await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: mo.order_id, items: md.items.map((i) => ({ item_id: i.item_id, unit_price_twd: 320 })) } });
    rows = await board();
    const rNo = rowOf(rows, 'B1 混合 沒貨號的口水巾'), rP01 = rows.find((r) => r.sku === 'P01');
    check('混合單：有貨號的照貨號那列、沒貨號的另一列', rNo && rP01 && rP01.no_sku === false && rP01.buyers.some((b) => b.nickname === '小周'), [rNo && rNo.need_qty, rP01 && rP01.need_qty]);
    await buy(rNo);
    const half = await detailOf(mo.order_id);
    check('只買到沒貨號那項 → 訂單還是已報價，「尚缺」只剩有貨號那項（寫品名）', half.status === '已報價'
      && half.coverage.missing.length === 1 && /KitKat/.test(half.coverage.missing[0]), half.coverage);
    await buy(rP01);
    check('兩項都買到 → 混合單已購買', (await detailOf(mo.order_id)).status === '已購買');
    check('沒貨號的列記成本：品名照列、不會去動商品型錄', (await api('POST', '/api/v1/procurement/expense', { token: helper, body: { proc_id: rText.proc_id, unit_cost_jpy: 900, qty: 2 } })).json.data?.name_zh === 'B1 文字單 小熊圍兜');
    }

    {
    section('2026-12-07 上線前必修 B2：LINE 名稱跟別人一樣的新客人也進得來');
    const L = (id) => (m, u, o) => api(m, u, { token: `mock-idtoken:${id}:f.SameName.x`, ...o });
    const a = await L('U_dupname01')('GET', '/api/v1/me/profile');
    const b = await L('U_dupname02')('GET', '/api/v1/me/profile');
    check('兩個不同的 LINE 帳號、同一個顯示名稱依序登入 → 兩個都成功（不是 500）', a.status === 200 && b.status === 200, [a.status, b.status, b.json.error]);
    check('第二位自動加尾碼，暱稱不一樣', a.json.data.nickname === 'f.SameName.x' && b.json.data.nickname !== a.json.data.nickname
      && b.json.data.nickname.startsWith('f.SameName.x#'), [a.json.data.nickname, b.json.data.nickname]);
    const c = await api('GET', '/api/v1/me/profile', { token: 'mock-idtoken:U_dupname03:F.SAMENAME.X' });
    check('只差大小寫也算撞名 → 一樣自動加尾碼', c.status === 200 && c.json.data.nickname.startsWith('F.SAMENAME.X#'), c.json);
    const taken = await L('U_dupname02')('POST', '/api/v1/me/update', { body: { nickname: 'f.samename.x' } });
    check('改暱稱撞到別人的 → 409 NICKNAME_TAKEN（中文訊息）', taken.status === 409 && taken.json.error.code === 'NICKNAME_TAKEN' && /有人用/.test(taken.json.error.message), taken.json);
    const self = await L('U_dupname01')('POST', '/api/v1/me/update', { body: { nickname: 'F.SameName.X' } });
    check('改成自己原本的名字（只差大小寫）不算撞名', self.status === 200, self.json);
    }

    {
    section('2026-12-07 上線前必修 B3：結帳／出貨申請／結帳偏好的寄送和發票驗證');
    const N = (m, u, o) => api(m, u, { token: 'mock-idtoken:U_b3new001:f.B3new.x', ...o });
    const cartOf = async (name) => {
      const id = (await N('POST', '/api/v1/cart/add-text', { body: { name, qty: 1 } })).json.data.cart_id;
      await N('POST', '/api/v1/cart/confirm', { body: { cart_ids: [id] } });
      return id;
    };
    const cid = await cartOf('B3 驗證 小襪子');
    const co = (pickup, invoice, extra = {}) => N('POST', '/api/v1/orders/checkout', { body: { cart_ids: [cid], pickup, invoice, ...extra } });
    let r = await co({ type: 'cvs' }, { type: 'carrier', carrier: '/AB12+3C' });
    check('結帳選超商、會員資料沒有門市 → 400 PICKUP_INCOMPLETE（missing: store，2026-12-21 統一名稱）', r.status === 400 && r.json.error.code === 'PICKUP_INCOMPLETE'
      && r.json.error.details.missing[0] === 'store', r.json);
    await N('POST', '/api/v1/me/update', { body: { cvs_brand: '7-11', cvs_store_id: '991182' } });
    r = await co({ type: 'cvs' }, { type: 'carrier', carrier: '/AB12+3C' });
    check('會員只有門市代號、沒有門市名稱 → 一樣 PICKUP_INCOMPLETE', r.status === 400 && r.json.error.code === 'PICKUP_INCOMPLETE', r.json);
    r = await co({ type: 'home' }, { type: 'carrier', carrier: '/AB12+3C' });
    check('結帳宅配：手機、地址都沒有 → PICKUP_INCOMPLETE，列出 phone、addr（收件人會用 LINE 名稱補，不算缺）', r.status === 400 && r.json.error.code === 'PICKUP_INCOMPLETE'
      && JSON.stringify(r.json.error.details.missing) === '["phone","addr"]', r.json);
    await N('POST', '/api/v1/me/update', { body: { home_addr: '新北市板橋區文化路一段 1 號', phone: '0912-000-111' } });
    // 2026-12-21（QA A2）：有地址、手機，沒收件人 → 用 LINE 名稱補上，宅配照常成立（另外一件，不用掉 cid）
    const cidHome = await cartOf('B3 宅配 收件人自動補');
    r = await N('POST', '/api/v1/orders/checkout', { body: { cart_ids: [cidHome], pickup: { type: 'home' }, invoice: { type: 'carrier', carrier: '/AB12+3C' } } });
    check('有地址、手機，沒收件人 → 用 LINE 名稱補上，宅配訂單照常成立（QA A2）', r.status === 200 && r.json.data.recipient_name === 'f.B3new.x', r.json);
    await N('POST', '/api/v1/me/update', { body: { cvs_store_name: '板橋文化門市' } });
    r = await co({ type: 'cvs' }, { type: 'carrier', carrier: '/AB12' });
    check('手機條碼格式不對 → 400 INVOICE_INCOMPLETE', r.status === 400 && r.json.error.code === 'INVOICE_INCOMPLETE' && r.json.error.details.missing[0] === 'carrier', r.json);
    r = await co({ type: 'cvs' }, { type: 'carrier' });
    check('選手機條碼但沒填、會員資料也沒有 → INVOICE_INCOMPLETE', r.status === 400 && r.json.error.code === 'INVOICE_INCOMPLETE', r.json);
    r = await co({ type: 'cvs' }, { type: 'citizen', citizen_id: 'AB123' });
    check('自然人憑證格式不對 → INVOICE_INCOMPLETE（missing: citizen_id）', r.status === 400 && r.json.error.code === 'INVOICE_INCOMPLETE' && r.json.error.details.missing[0] === 'citizen_id', r.json);
    r = await co({ type: 'cvs' }, { type: 'citizen', citizen_id: 'ab12345678901234' });
    check('自然人憑證 2 碼英文＋14 碼數字 → 結帳成功，發票寫「自然人憑證 …」', r.status === 200 && r.json.data.invoice === '自然人憑證 AB12345678901234'
      && r.json.data.pickup === '7-11 板橋文化門市', r.json);

    // 出貨申請
    const quoted = async (name) => {
      const id = await cartOf(name);
      const o = (await N('POST', '/api/v1/orders/checkout', { body: { cart_ids: [id], pickup: { type: 'cvs' }, invoice: { type: 'carrier', carrier: '/AB12+3C' } } })).json.data;
      const d = (await api('GET', `/api/v1/orders/detail?order_id=${o.order_id}`, { token: owner })).json.data;
      await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o.order_id, items: d.items.map((i) => ({ item_id: i.item_id, unit_price_twd: 200 })) } });
      return o.order_id;
    };
    const ids = [await quoted('B3 出貨申請 A'), await quoted('B3 出貨申請 B')];
    const sr = (pickup) => N('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: ids, pickup } });
    r = await sr({ type: 'cvs', store_id: '991182' });
    check('出貨申請：超商只帶門市代號、沒有門市名稱 → PICKUP_INCOMPLETE', r.status === 400 && r.json.error.code === 'PICKUP_INCOMPLETE', r.json);
    r = await sr({ type: 'home', addr: '台北市大安區 1 號', recipient: '王小明', phone: '0812345678' });
    check('出貨申請：宅配手機不是 09 開頭 10 碼 → PICKUP_INCOMPLETE（missing: phone）', r.status === 400 && JSON.stringify(r.json.error.details.missing) === '["phone"]', r.json);
    r = await sr({ type: 'home', addr: '台北市大安區 1 號', phone: '0912345678' });
    check('出貨申請：宅配沒有收件人 → 用 LINE 名稱補上，申請成立（QA A2，跟結帳一致）', r.status === 200 && r.json.data.pickup.recipient === 'f.B3new.x', r.json);
    if (r.status === 200) await N('POST', '/api/v1/ship-requests/cancel', { body: { request_id: r.json.data.request_id } });
    r = await sr({ type: 'home', addr: '台北市大安區 1 號', recipient: '王小明', phone: '0912-345-678' });
    check('三個都齊 → 申請成立，收件人、手機一起記下來', r.status === 200 && r.json.data.pickup.recipient === '王小明' && r.json.data.pickup.phone === '0912345678', r.json);
    await N('POST', '/api/v1/ship-requests/cancel', { body: { request_id: r.json.data.request_id } });

    // 結帳偏好
    r = await N('POST', '/api/v1/me/checkout-prefs', { body: { invoice: { type: 'citizen', citizen_id: '1234' } } });
    check('結帳偏好：自然人憑證格式不對 → INVOICE_INCOMPLETE', r.status === 400 && r.json.error.code === 'INVOICE_INCOMPLETE', r.json);
    r = await N('POST', '/api/v1/me/checkout-prefs', { body: { invoice: { type: 'citizen', citizen_id: 'CD12345678901234' } } });
    check('結帳偏好：存自然人憑證', r.status === 200 && r.json.data.invoice.type === 'citizen' && r.json.data.invoice.citizen_id === 'CD12345678901234', r.json);
    r = await N('POST', '/api/v1/me/checkout-prefs', { body: { pickup: { type: 'cvs', store_id: '123456' } } });
    check('結帳偏好：超商只帶門市代號 → PICKUP_INCOMPLETE', r.status === 400 && r.json.error.code === 'PICKUP_INCOMPLETE', r.json);
    r = await N('POST', '/api/v1/me/checkout-prefs', { body: { pickup: { type: 'home', addr: '台中市西區 1 號' } } });
    check('結帳偏好：宅配沒收件人 → 可以存（收件人用 LINE 名稱補，QA A2 跟結帳一致）', r.status === 200, r.json);
    }

    {
    section('2026-12-07 上線前必修 B4：重複送出（Idempotency-Key、連點、掃標籤 10 秒內重掃）');
    const BB = (m, u, key, body) => api(m, u, { token: buyer, idem: key, body });
    const w1 = (await BB('POST', '/api/v1/wishes/create', 'b4-wish-create', { src: 'text', item_name: 'B4 許願 重複送出測試', quantity: 1 })).json.data;
    const ww = (await api('POST', '/api/v1/wishes/create', { token: buyer2, body: { src: 'text', item_name: 'B4 許願牆 +1 測試', quantity: 1, public: true } })).json.data;
    await api('POST', '/api/v1/wishes/wall', { token: owner, body: { wish_id: ww.wish_id, status: 'public' } });
    const wallWish = (await B('GET', '/api/v1/wishes/board')).json.data.find((x) => x.wish_id === ww.wish_id);
    const p1 = await BB('POST', '/api/v1/wishes/plus', 'b4-plus-1', { wish_id: wallWish.wish_id });
    const p2 = await BB('POST', '/api/v1/wishes/plus', 'b4-plus-1', { wish_id: wallWish.wish_id });
    check('/wishes/plus 同一把 key 送兩次 → 回同一個結果（票數只加一次）', p1.status === 200 && p1.json.ok && JSON.stringify(p1.json) === JSON.stringify(p2.json)
      && (await B('GET', '/api/v1/wishes/board')).json.data.find((x) => x.wish_id === wallWish.wish_id).votes === p1.json.data.votes, [p1.json, p2.json]);
    const img = { file_name: 'ocr_temp_b4dupimg_202612071300001.jpg', data: 'x' };
    const [i1, i2] = await Promise.all([BB('POST', '/api/v1/cart/add-image', 'b4-img-1', img), BB('POST', '/api/v1/cart/add-image', 'b4-img-1', img)]);
    check('/cart/add-image 同一把 key「同時」送兩次（手機連點）→ 只建一筆', i1.json.data.cart_id === i2.json.data.cart_id
      && (await B('GET', '/api/v1/cart/list')).json.data.filter((c) => c.cart_id === i1.json.data.cart_id).length === 1, [i1.json.data?.cart_id, i2.json.data?.cart_id]);
    // 出貨申請：兩張已報價的單
    const mk = async (name) => {
      const id = (await B('POST', '/api/v1/cart/add-text', { body: { name, qty: 1 } })).json.data.cart_id;
      await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [id] } });
      const o = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
      const d = (await api('GET', `/api/v1/orders/detail?order_id=${o.order_id}`, { token: owner })).json.data;
      await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o.order_id, items: d.items.map((i) => ({ item_id: i.item_id, unit_price_twd: 200 })) } });
      return o.order_id;
    };
    const oids = [await mk('B4 出貨申請 A'), await mk('B4 出貨申請 B')];
    const body = { kind: 'merge', order_ids: oids };
    const [q1, q2] = await Promise.all([BB('POST', '/api/v1/ship-requests/create', 'b4-sr-1', body), BB('POST', '/api/v1/ship-requests/create', 'b4-sr-1', body)]);
    check('/ship-requests/create 同一把 key 同時送兩次 → 同一筆申請（不會一筆成功一筆 ALREADY_REQUESTED）', q1.status === 200 && q2.status === 200
      && q1.json.data.request_id === q2.json.data.request_id, [q1.json, q2.json]);
    await B('POST', '/api/v1/ship-requests/cancel', { body: { request_id: q1.json.data.request_id } });
    check('許願建立也有冪等（同一把 key 重送不會多一筆）', (await BB('POST', '/api/v1/wishes/create', 'b4-wish-create', { src: 'text', item_name: 'B4 許願 重複送出測試', quantity: 1 })).json.data.wish_id === w1.wish_id);

    // 掃標籤：同一張標籤 10 秒內重掃（不同 key，例如重新打開視窗）→ 不記第二筆
    const no = (await api('GET', '/api/v1/members/list', { token: owner })).json.data.find((m) => m.line_user_id === 'U_buyer2');
    const rec = (key) => api('POST', '/api/v1/purchase/record', { token: helper, idem: key, body: { member_no: no.member_no, code: '4901234567894', name: 'B4 掃標籤 防重複', price_twd: 300, qty: 1 } });
    const g1 = await rec('b4-scan-1');
    const g2 = await rec('b4-scan-2');
    const cartNow = (await api('GET', '/api/v1/cart/list', { token: buyer2 })).json.data.filter((c) => c.name === 'B4 掃標籤 防重複');
    check('掃標籤登記：同一張標籤 10 秒內重掃 → 回第一次的結果（duplicate: true），客人購物車只多一筆', g1.status === 200 && g2.json.data.duplicate === true
      && g2.json.data.ref === g1.json.data.ref && cartNow.length === 1, [g1.json, g2.json, cartNow.length]);

    // 前台用固定的 key（"checkout"、"plus:<wish_id>"）：一定要依會員、依端點區分，而且 24 小時後失效
    const sqlq = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    const t1 = (await api('POST', '/api/v1/cart/add-text', { token: buyer, idem: 'checkout', body: { name: 'B4 固定 key A', qty: 1 } })).json.data;
    const t2 = (await api('POST', '/api/v1/cart/add-text', { token: buyer2, idem: 'checkout', body: { name: 'B4 固定 key B', qty: 1 } })).json.data;
    check('A 客人的 "checkout" 不會回放成 B 客人的結果（key 依會員區分）', t1.cart_id !== t2.cart_id && t2.name === 'B4 固定 key B', [t1, t2]);
    const t3 = await api('POST', '/api/v1/wishes/plus', { token: buyer, idem: 'checkout', body: { wish_id: wallWish.wish_id, on: false } });
    check('同一位客人、同一把 key 打不同端點 → 不會拿到別的端點的結果（key 依端點區分）', t3.status === 200 && t3.json.data.wish_id === wallWish.wish_id && !('cart_id' in t3.json.data), t3.json);
    await sqlq("UPDATE idempotency SET created_at = now() - interval '25 hours' WHERE key LIKE $1", ['%:/api/v1/cart/add-text:checkout']);
    const t4 = (await api('POST', '/api/v1/cart/add-text', { token: buyer, idem: 'checkout', body: { name: 'B4 固定 key 隔天', qty: 1 } })).json.data;
    check('同一把 key 超過 24 小時 → 舊結果過期，照常重新執行', t4.cart_id !== t1.cart_id && t4.name === 'B4 固定 key 隔天', [t1.cart_id, t4.cart_id]);
    }

    {
    section('2026-12-07 前端 liff#26 配合：手機存純數字、載具收自然人憑證、門市代號可以是空字串');
    const N = (m, u, o) => api(m, u, { token: 'mock-idtoken:U_liff26001:f.Liff26.x', ...o });
    const u1 = await N('POST', '/api/v1/me/update', { body: { phone: '0912-345-678', cvs_store_id: '', cvs_brand: '全家', cvs_store_name: '板橋民族店' } });
    check('手機帶「-」也收，存成純數字 10 碼；cvs_store_id 空字串不是錯誤（存成 null）', u1.status === 200 && u1.json.data.phone === '0912345678' && u1.json.data.cvs_store_id === null, u1.json);
    check('手機不是 09 開頭 10 碼 → BAD_PHONE', (await N('POST', '/api/v1/me/update', { body: { phone: '091234567' } })).json.error?.code === 'BAD_PHONE');
    const u2 = await N('POST', '/api/v1/me/update', { body: { carrier: 'ab12345678901234' } });
    check('/me/update 載具收自然人憑證（轉大寫存）', u2.status === 200 && u2.json.data.carrier === 'AB12345678901234', u2.json);
    check('/me/update 載具兩種格式都不是 → 照舊 BAD_CARRIER', (await N('POST', '/api/v1/me/update', { body: { carrier: 'AB12' } })).json.error?.code === 'BAD_CARRIER');
    const cid = (await N('POST', '/api/v1/cart/add-text', { body: { name: 'liff26 自然人憑證結帳', qty: 1 } })).json.data.cart_id;
    await N('POST', '/api/v1/cart/confirm', { body: { cart_ids: [cid] } });
    const co = await N('POST', '/api/v1/orders/checkout', { body: { cart_ids: [cid], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } });
    check('會員資料存的是自然人憑證、結帳選 carrier 沒帶載具 → 發票照自然人憑證開', co.status === 200 && co.json.data.invoice === '自然人憑證 AB12345678901234', co.json);
    }

    {
    section('2026-12-20 第 2 輪 A：確認後鎖定＋申請取消（027）');
    const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const pending = async () => (await api('POST', '/api/v1/notify/pending', { ...MK, body: { limit: 100 } })).json.data.notifications;
    const pl = (n) => (typeof n.payload === 'string' ? JSON.parse(n.payload) : n.payload);
    const sqlq = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    await pending();
    const add = async (name, qty = 1) => (await B('POST', '/api/v1/cart/add-text', { body: { name, qty, jpy_taxed: 1000 } })).json.data;
    const p0 = await add('A 還沒確認的口水巾');
    check('還沒確認的品項：locked=false，可以自己移除', p0.locked === false && p0.cancel_status === null
      && (await B('POST', '/api/v1/cart/remove', { body: { cart_id: p0.cart_id } })).status === 200, p0);
    const p1 = await add('A 確認後鎖定 小襪子', 2);
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [p1.cart_id] } });
    const l1 = (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.cart_id === p1.cart_id);
    check('確認之後 locked=true', l1.locked === true && l1.cancel_status === null, l1);
    const rm = await B('POST', '/api/v1/cart/remove', { body: { cart_id: p1.cart_id } });
    check('已鎖定 → 移除被擋 409 CART_LOCKED（訊息教客人按「申請取消」）', rm.status === 409 && rm.json.error.code === 'CART_LOCKED' && /申請取消/.test(rm.json.error.message), rm.json);
    check('已鎖定 → 改內容、改數量也被擋', (await B('POST', '/api/v1/cart/update', { body: { cart_id: p1.cart_id, name: 'x' } })).json.error?.code === 'CART_LOCKED'
      && (await B('POST', '/api/v1/cart/set-qty', { body: { cart_id: p1.cart_id, qty: 5 } })).json.error?.code === 'CART_LOCKED');
    const p2 = await add('A 沒確認的不用申請');
    check('還沒確認的品項申請取消 → 409 NOT_LOCKED（直接移除就好）', (await B('POST', '/api/v1/cart/cancel-request', { body: { cart_id: p2.cart_id } })).json.error?.code === 'NOT_LOCKED');
    await B('POST', '/api/v1/cart/remove', { body: { cart_id: p2.cart_id } });

    const adminCarts = async () => (await api('GET', '/api/v1/carts/admin-list', { token: owner })).json.data;
    const before = await adminCarts();
    check('（前置）採買清單的「客人購物車」看得到這件（客人已確認）', before.items.some((i) => i.cart_id === p1.cart_id && i.stage === 'checkout'));
    const cr = await api('POST', '/api/v1/cart/cancel-request', { token: buyer, idem: 'a-cancel-1', body: { cart_id: p1.cart_id, reason: '買錯尺寸了' } });
    check('申請取消 → 回 CartItem：cancel_status=requested、還是 locked', cr.status === 200 && cr.json.data.cancel_status === 'requested' && cr.json.data.locked === true, cr.json);
    check('同一把 Idempotency-Key 重送 → 同一個結果', JSON.stringify((await api('POST', '/api/v1/cart/cancel-request', { token: buyer, idem: 'a-cancel-1', body: { cart_id: p1.cart_id } })).json) === JSON.stringify(cr.json));
    const ownerNote = await sqlq("SELECT title, body FROM notifications WHERE kind = 'cart_cancel' AND target = $1", [p1.cart_id]);
    const ownerLine = (await pending()).filter((n) => n.kind === 'cart_cancel' && pl(n).cart_id === p1.cart_id);
    check('通知店主：後台站內通知＋LINE（寫誰、哪件、原因）', ownerNote.length === 1 && /小周 申請取消/.test(ownerNote[0].title) && /買錯尺寸/.test(ownerNote[0].body)
      && ownerLine.length >= 1 && ownerLine.every((n) => n.line_user_id === 'U_owner') && /買錯尺寸/.test(pl(ownerLine[0]).text), [ownerNote, ownerLine]);
    check('小幫手看不到取消申請 → 403', (await api('GET', '/api/v1/cart-cancels/list', { token: helper })).status === 403);
    check('小幫手不能處理取消申請 → 403', (await api('POST', '/api/v1/cart-cancels/decide', { token: helper, body: { cart_id: p1.cart_id, action: 'approve' } })).status === 403);
    const list1 = (await api('GET', '/api/v1/cart-cancels/list', { token: owner })).json.data;
    const it1 = list1.find((x) => x.cart_id === p1.cart_id);
    check('店主的取消申請清單：客人、品項、數量、原因', it1 && it1.nickname === '小周' && it1.qty === 2 && it1.reason === '買錯尺寸了' && it1.bought === false, it1);
    const todo = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data.todo;
    check('首頁「今天要處理」有取消申請（連到連線採買清單的「取消申請」）', todo.some((t) => t.kind === 'cart_cancel' && t.link === '#/board?f=cancel'), todo);
    const ap = await api('POST', '/api/v1/cart-cancels/decide', { token: owner, body: { cart_id: p1.cart_id, action: 'approve' } });
    check('店主同意 → 品項移除', ap.status === 200 && ap.json.data.status === 'removed' && ap.json.data.warning === null
      && !(await B('GET', '/api/v1/cart/list')).json.data.some((c) => c.cart_id === p1.cart_id), ap.json);
    const after = await adminCarts();
    check('採買清單的需求扣回：客人購物車不再有這件，「客人已確認」少 1', !after.items.some((i) => i.cart_id === p1.cart_id)
      && after.stages.checkout === before.stages.checkout - 1, [before.stages, after.stages]);
    const toBuyer = (await pending()).filter((n) => n.kind === 'cart_cancel' && n.line_user_id === 'U_buyer1');
    check('同意 → LINE 通知客人（點了去購物車）', toBuyer.length === 1 && /已同意/.test(pl(toBuyer[0]).text) && pl(toBuyer[0]).path === 'cart', toBuyer.map(pl));
    check('處理過的不能再處理 → 409 NOT_REQUESTED', (await api('POST', '/api/v1/cart-cancels/decide', { token: owner, body: { cart_id: p1.cart_id, action: 'reject' } })).json.error?.code === 'NOT_REQUESTED');

    const p3 = await add('A 拒絕取消 奶瓶');
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [p3.cart_id] } });
    await B('POST', '/api/v1/cart/cancel-request', { body: { cart_id: p3.cart_id } });
    const rj = await api('POST', '/api/v1/cart-cancels/decide', { token: owner, body: { cart_id: p3.cart_id, action: 'reject', note: '已經結帳排進這團了' } });
    const l3 = (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.cart_id === p3.cart_id);
    check('店主拒絕（寫原因）→ cancel_status=rejected，品項還在、還是鎖定，客人看得到原因', rj.status === 200 && l3 && l3.cancel_status === 'rejected'
      && l3.locked === true && l3.cancel_note === '已經結帳排進這團了', [rj.json, l3]);
    const rjMsg = (await pending()).filter((n) => n.kind === 'cart_cancel' && n.line_user_id === 'U_buyer1');
    check('拒絕 → LINE 通知客人（附店家寫的原因）', rjMsg.length === 1 && /沒有通過/.test(pl(rjMsg[0]).text) && /排進這團/.test(pl(rjMsg[0]).text), rjMsg.map(pl));
    const again = await B('POST', '/api/v1/cart/cancel-request', { body: { cart_id: p3.cart_id } });
    check('被拒絕後不能再申請 → 409 CANCEL_REJECTED「店家已決定不取消」', again.status === 409 && again.json.error.code === 'CANCEL_REJECTED' && /店家已決定不取消/.test(again.json.error.message), again.json);

    // 小幫手已經現場買到（掃標籤補登到購物車）的品項 → 店主同意前提醒要自行處理退款或轉賣
    const mno = (await api('GET', '/api/v1/members/list', { token: owner })).json.data.find((m) => m.line_user_id === 'U_buyer1').member_no;
    const bought = (await api('POST', '/api/v1/purchase/record', { token: helper, body: { member_no: mno, name: 'A 已買到的 圍兜', price_twd: 300, qty: 1 } })).json.data;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [bought.cart_id] } });
    await B('POST', '/api/v1/cart/cancel-request', { body: { cart_id: bought.cart_id, reason: '不要了' } });
    const it2 = (await api('GET', '/api/v1/cart-cancels/list', { token: owner })).json.data.find((x) => x.cart_id === bought.cart_id);
    check('小幫手已經買了 → 清單標 bought、提示「同意後要自行處理退款或轉賣」', it2 && it2.bought === true && /退款或轉賣/.test(it2.bought_hint), it2);
    const ap2 = (await api('POST', '/api/v1/cart-cancels/decide', { token: owner, body: { cart_id: bought.cart_id, action: 'approve' } })).json.data;
    check('同意 → 回應帶 warning 提醒店主', ap2.status === 'removed' && /退款或轉賣/.test(ap2.warning), ap2);
    await pending();
    }

    {
    section('2026-12-20 第 2 輪 B：我的許願三個分頁、搜尋、帶數量轉購物車、後台三個字');
    const W = async (item_name, extra = {}) => (await B('POST', '/api/v1/wishes/create', { body: { src: 'text', item_name, quantity: 1, ...extra } })).json.data;
    const w1 = await W('B 許願池 尋找中 紗布衣');
    const w2 = await W('B 許願池 已找到 吸管杯', { note: '要粉紅色' });
    const w3 = await W('B 許願池 缺貨 浴巾');
    const w4 = await W('B 許願池 保留下團 推車掛勾');
    const PG = (wish_id, status, extra = {}) => api('POST', '/api/v1/wishes/progress', { token: owner, body: { wish_id, status, ...extra } });
    const noPrice = await PG(w2.wish_id, '已找到');
    check('後台選「已找到」沒填台幣單價 → BAD_PRICE', noPrice.json.error?.code === 'BAD_PRICE', noPrice.json);
    const found = await PG(w2.wish_id, '已找到', { price_twd: 590, note: '大阪店有貨' });
    check('「已找到」＋台幣單價 → 等於報價（已報價、590）', found.status === 200 && found.json.data.wish_status === '已報價' && found.json.data.quote_twd === 590
      && found.json.data.progress_label === '已找到' && found.json.data.progress_note === '大阪店有貨', found.json);
    const oos = await PG(w3.wish_id, '缺貨');
    check('「缺貨」→ 現場缺貨', oos.json.data.wish_status === '現場缺貨' && oos.json.data.progress_label === '缺貨', oos.json);
    await PG(w4.wish_id, '保留下團');
    const back = await PG(w1.wish_id, '許願中', { note: '問過三家了' });
    check('「許願中」→ 待處理（舊的值也照收）', back.json.data.wish_status === '待處理' && back.json.data.progress_label === '許願中', back.json);
    check('不認得的狀態 → BAD_STATUS', (await PG(w1.wish_id, '亂寫')).json.error?.code === 'BAD_STATUS');

    const mine = async (qs = '') => (await B('GET', '/api/v1/wishes/list' + qs)).json.data;
    const all = await mine();
    const by = (w) => all.find((x) => x.wish_id === w.wish_id);
    check('分頁：尋找中 → buying、已報價 → opened、現場缺貨／保留下團 → unavailable',
      by(w1).tab === 'buying' && by(w2).tab === 'opened' && by(w3).tab === 'unavailable' && by(w4).tab === 'unavailable'
      && by(w2).tab_zh === '已開團' && by(w1).tab_zh === '待採購' && by(w3).tab_zh === '暫時找不到', [w1, w2, w3, w4].map((w) => by(w) && by(w).tab));
    check('每一筆有 name、image_url、want_count（含自己）、price_twd、can_order', by(w2).name === 'B 許願池 已找到 吸管杯' && 'image_url' in by(w2)
      && by(w2).want_count === by(w2).votes + 1 && by(w2).price_twd === 590 && by(w2).can_order === true
      && by(w1).price_twd === null && by(w1).can_order === false && by(w3).can_order === false, by(w2));
    const hit = await mine('?q=' + encodeURIComponent('粉紅'));
    check('?q= 搜尋品名或備註（備註「要粉紅色」找得到）', hit.length === 1 && hit[0].wish_id === w2.wish_id, hit.map((x) => x.name));
    check('?q= 搜尋品名', (await mine('?q=' + encodeURIComponent('推車掛勾'))).map((x) => x.wish_id).join() === w4.wish_id);
    const byWant = await mine('?sort=want');
    check('?sort=want → 想要人數多的排前面', byWant.every((x, i) => i === 0 || byWant[i - 1].want_count >= x.want_count), byWant.map((x) => x.want_count));
    const byNew = await mine('?sort=new');
    check('?sort=new → 新的排前面', byNew.every((x, i) => i === 0 || new Date(byNew[i - 1].wished_at) >= new Date(x.wished_at)));

    check('轉購物車 qty 不是 1～99 → BAD_QTY', (await B('POST', '/api/v1/wishes/to-cart', { body: { wish_id: w2.wish_id, qty: 0 } })).json.error?.code === 'BAD_QTY'
      && (await B('POST', '/api/v1/wishes/to-cart', { body: { wish_id: w2.wish_id, qty: 100 } })).json.error?.code === 'BAD_QTY');
    const tc = (await B('POST', '/api/v1/wishes/to-cart', { body: { wish_id: w2.wish_id, qty: 3 } })).json.data;
    check('帶 qty=3 轉購物車 → 購物車 3 件、590 元、已確認（鎖定）', tc.cart_item.qty === 3 && tc.cart_item.price_twd === 590 && tc.cart_item.locked === true, tc.cart_item);
    // liff#27：同一個許願還沒確認的購物車品項 → 合併數量（上限 99）；已經鎖定的 → 另外新增一筆
    const tc2 = (await B('POST', '/api/v1/wishes/to-cart', { body: { wish_id: w2.wish_id, qty: 2 } })).json.data;
    // 2026-12-21（QA O5）：許願轉購物車一加進來就是 confirmed，以前只找 pending → 每按一次多一筆。現在已確認的也合併數量。
    check('已經在購物車（已確認）→ 再加一次合併數量，不另外新增一筆（QA O5）', tc2.merged === true && tc2.cart_item.cart_id === tc.cart_item.cart_id && tc2.cart_item.qty === 5
      && (await B('GET', '/api/v1/cart/list')).json.data.filter((c) => c.ref === w2.wish_id).length === 1, tc2);
    const sqlw = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    await sqlw("UPDATE cart_items SET qty = 98 WHERE cart_id = $1", [tc.cart_item.cart_id]);
    const tc3 = (await B('POST', '/api/v1/wishes/to-cart', { body: { wish_id: w2.wish_id, qty: 5 } })).json.data;
    check('合併數量上限 99，不新增', tc3.merged === true && tc3.cart_item.cart_id === tc.cart_item.cart_id && tc3.cart_item.qty === 99, tc3);
    const after = (await mine()).find((x) => x.wish_id === w2.wish_id);
    check('客人已經下單、還沒買到 → 移到「待採購」，不能再下單', after && after.tab === 'buying' && after.can_order === false && after.wish_status === '已下單', after);
    }

    {
    section('2026-12-21 第 3 輪：訂單新增「已購買」階段（028）');
    const sqlq = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    const detailOf = async (id) => (await api('GET', `/api/v1/orders/detail?order_id=${id}`, { token: owner })).json.data;
    const procRows = async () => (await api('GET', '/api/v1/procurement/board', { token: owner })).json.data.rows;
    const mk = async (name, price = 300) => {
      const c = (await B('POST', '/api/v1/cart/add-text', { body: { name, qty: 1, jpy_taxed: 800 } })).json.data;
      await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [c.cart_id] } });
      const o = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [c.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
      const d = await detailOf(o.order_id);
      await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o.order_id, items: d.items.map((i) => ({ item_id: i.item_id, unit_price_twd: price })) } });
      return detailOf(o.order_id);
    };
    const buyAll = async (name) => {
      const r = (await procRows()).find((x) => x.no_sku && x.name_zh === name);
      return api('POST', '/api/v1/procurement/result', { token: helper, body: { proc_id: r.proc_id, got_qty: r.need_qty } });
    };
    const outbox = (kind, orderId) => sqlq('SELECT payload FROM notification_outbox WHERE kind = $1 AND order_id = $2', [kind, orderId]);
    const MA = (body, token = owner) => api('POST', '/api/v1/orders/mark-arrived', { token, body });

    const o1 = await mk('R3 已購買 一號 紗布巾'), o2 = await mk('R3 已購買 二號 圍兜'), o3 = await mk('R3 已購買 三號 襪子');
    const waiting = await mk('R3 還沒買 四號 帽子');
    for (const n of ['R3 已購買 一號 紗布巾', 'R3 已購買 二號 圍兜', 'R3 已購買 三號 襪子']) await buyAll(n);
    const [d1, d2, d3] = await Promise.all([o1, o2, o3].map((o) => detailOf(o.order_id)));
    check('品項全部買到 → 訂單變「已購買」（不是已到貨）', [d1, d2, d3].every((d) => d.status === '已購買'), [d1.status, d2.status, d3.status]);
    check('狀態紀錄：已報價 → 已購買，原因「全部採購完成」',
      d1.status_log.some((l) => l.from_status === '已報價' && l.to_status === '已購買' && l.reason === '全部採購完成'), d1.status_log);
    const b1 = await outbox('bought', o1.order_id);
    check('轉已購買 → 排一則客人 LINE（kind bought）：「已經在日本買到囉，回台後會再通知你」', b1.length === 1
      && /已經在日本買到囉/.test(b1[0].payload.text) && /回台後會再通知你/.test(b1[0].payload.text) && /一號 紗布巾/.test(b1[0].payload.text)
      && b1[0].payload.ref === `order-bought:${o1.order_id}` && b1[0].payload.path === 'orders', b1);
    const bl = (await B('GET', '/api/v1/orders/list')).json.data.find((o) => o.order_id === o1.order_id);
    check('買家 /orders/list 看到 status「已購買」', bl && bl.status === '已購買', bl && bl.status);
    const pk0 = (await api('GET', '/api/v1/packing/list', { token: packer })).json.data;
    check('理貨出貨只撈已到貨：已購買的單不在理貨頁', ![o1, o2, o3].some((o) => pk0.some((p) => p.order_id === o.order_id)));
    const sc = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
    check('首頁：status_counts.bought 有數字、今天要處理列出「已購買，等回台灣」',
      sc.status_counts.bought >= 3 && sc.todo.some((t) => t.kind === 'bought' && /已購買/.test(t.title)), [sc.status_counts.bought, sc.todo.map((t) => t.kind)]);
    const fl = (await api('GET', '/api/v1/orders/list?status=' + encodeURIComponent('已購買'), { token: owner })).json.data;
    check('訂單管理篩選「已購買」', fl.length >= 3 && fl.every((o) => o.status === '已購買'), fl.length);

    // 單張標記
    check('沒指定訂單或團別 → 400', (await MA({})).status === 400);
    check('客人不能標記到貨 → 403', (await MA({ order_ids: [o1.order_id] }, buyer)).status === 403);
    check('理貨員沒有 order.write → 403', (await MA({ order_ids: [o1.order_id] }, packer)).status === 403);
    const m1 = await MA({ order_ids: [o1.order_id], reason: '12/24 行李到了' }, helper);
    const a1 = await detailOf(o1.order_id);
    check('小幫手單張「標記已到貨」→ 已到貨', m1.status === 200 && m1.json.data.count === 1 && m1.json.data.arrived[0] === o1.order_id && a1.status === '已到貨', m1.json);
    check('原因寫進狀態紀錄和稽核', a1.status_log.some((l) => l.from_status === '已購買' && l.to_status === '已到貨' && l.reason === '12/24 行李到了')
      && (await sqlq("SELECT 1 FROM audit_log WHERE action = 'order.mark_arrived' AND detail::text LIKE $1", [`%${o1.order_id}%`])).length === 1, a1.status_log);
    const ar1 = await outbox('arrived', o1.order_id);
    check('轉已到貨 → 排到貨通知（kind arrived）', ar1.length === 1 && /已經到台灣/.test(ar1[0].payload.text), ar1);
    const again = (await MA({ order_ids: [o1.order_id, waiting.order_id, 'HB-NOPE-1'] })).json.data;
    check('已經到貨的、還沒買齊的、查無的 → 都跳過並說明', again.count === 0 && again.skipped.length === 3
      && again.skipped.find((x) => x.order_id === o1.order_id).code === 'ALREADY_ARRIVED'
      && again.skipped.find((x) => x.order_id === waiting.order_id).code === 'NOT_BOUGHT'
      && again.skipped.find((x) => x.order_id === 'HB-NOPE-1').code === 'ORDER_NOT_FOUND', again);
    check('再按一次不會重發到貨通知', (await outbox('arrived', o1.order_id)).length === 1);

    // 整團
    const batch = d2.batch;
    const dry = (await MA({ batch, dry_run: true })).json.data;
    check('整團先試算（dry_run）：回傳件數、不動資料', dry.dry_run === true && dry.count >= 2 && dry.order_ids.includes(o2.order_id) && dry.order_ids.includes(o3.order_id)
      && (await detailOf(o2.order_id)).status === '已購買', dry);
    const mb = (await MA({ batch })).json.data;
    check('「這一團已到台灣」→ 整團已購買的一次變已到貨，件數跟試算一樣', mb.count === dry.count
      && (await detailOf(o2.order_id)).status === '已到貨' && (await detailOf(o3.order_id)).status === '已到貨'
      && (await api('GET', `/api/v1/orders/list?batch=${encodeURIComponent(batch)}&status=${encodeURIComponent('已購買')}`, { token: owner })).json.data.length === 0, [mb, dry.count]);
    check('還沒買齊的單不受影響（還是已報價）', (await detailOf(waiting.order_id)).status === '已報價');
    const pk1 = (await api('GET', '/api/v1/packing/list', { token: packer })).json.data;
    check('到貨後理貨頁看得到', [o2, o3].every((o) => pk1.some((p) => p.order_id === o.order_id)));
    check('整團再按一次 → 0 張', (await MA({ batch })).json.data.count === 0);

    // 已購買的單也要進對帳單（不然會漏收錢）
    const o5 = await mk('R3 已購買 五號 對帳單');
    await buyAll('R3 已購買 五號 對帳單');
    check('（前置）五號已購買', (await detailOf(o5.order_id)).status === '已購買');
    const unb = (await B('GET', '/api/v1/statements/list')).json.data.unbilled;
    check('買家「未結算」算進已購買的單', unb.count >= 1, unb);
    const st = (await B('POST', '/api/v1/statements/early', {})).json.data;
    check('提前結帳的對帳單包含已購買的單', st && (await detailOf(o5.order_id)).statement_id === st.statement_id, [st, (await detailOf(o5.order_id)).statement_id]);

    // 028 還沒在正式庫跑：資料庫不認得「已購買」→ 照舊直接到「已到貨」
    await sqlq("DELETE FROM order_status_rules WHERE from_status = '已購買' OR to_status = '已購買'");
    await sqlq('ALTER TABLE orders DROP CONSTRAINT orders_status_check');
    await sqlq("ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('待確認','已報價','已到貨','已出貨','已送達','缺貨','已取消')) NOT VALID");
    try {
      const o6 = await mk('R3 舊流程 六號 奶嘴');
      const r6 = await buyAll('R3 舊流程 六號 奶嘴');
      const d6 = await detailOf(o6.order_id);
      check('028 沒跑 → 買齊照舊直接「已到貨」，不會被資料庫擋下', r6.status === 200 && d6.status === '已到貨'
        && d6.status_log.some((l) => l.to_status === '已到貨' && /028 未執行/.test(l.reason || '')), [r6.json, d6.status]);
      check('028 沒跑 → 不發「已經在日本買到」', (await outbox('bought', o6.order_id)).length === 0);
      const h28 = (await api('GET', '/api/v1/health', { token: owner })).json.data;
      check('028 沒跑 → /health 的 missing_migrations 列出 028', h28.detail.schema.missing_migrations.some((m) => m.migration === '028_order_bought.sql'), h28.detail.schema.missing_migrations);
    } finally {
      await sqlq('ALTER TABLE orders DROP CONSTRAINT orders_status_check');
      await sqlq("ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('待確認','已報價','已購買','已到貨','已出貨','已送達','缺貨','已取消'))");
      await sqlq("INSERT INTO order_status_rules (from_status, to_status) VALUES ('已報價','已購買'),('已購買','已到貨'),('已購買','已取消') ON CONFLICT DO NOTHING");
    }
    const mig = require('fs').readFileSync(path.join(ROOT, 'supabase', 'migrations', '028_order_bought.sql'), 'utf8');
    check('028 可以重跑（drop constraint if exists、on conflict do nothing），不改資料', /drop constraint if exists orders_status_check/.test(mig)
      && /on conflict do nothing/.test(mig) && !/\bupdate\s+orders\b/i.test(mig) && !/\bdelete\b/i.test(mig));

    section('2026-12-21 第 3 輪追加 A：賣方通知（推到店主 LINE）');
    const ownerIds = (await sqlq("SELECT line_user_id FROM members WHERE role = 'owner' AND status <> '停用'")).map((r) => r.line_user_id);
    const alerts = (kind) => sqlq("SELECT payload FROM notification_outbox WHERE kind = 'owner_alert' AND payload->>'alert_kind' = $1", [kind]);
    const notes = (kind, target) => sqlq("SELECT * FROM notifications WHERE audience = 'owner' AND kind = $1 AND ($2::text IS NULL OR target = $2)", [kind, target || null]);
    const SET = (body) => api('POST', '/api/v1/settings/shop', { token: owner, body });
    check('（前置）店主通知預設全開', (await SET({ owner_notify_kinds: '' })).status === 200);
    const on1 = await mk('R3A 新訂單通知 圍兜');
    const n1 = await notes('new_order', on1.order_id);
    const al1 = (await alerts('new_order')).filter((x) => x.payload.target === on1.order_id);
    check('新訂單成立 → 後台通知「〇〇 下了新訂單 HB…，N 件，待報價」（文字單不自動報價）', n1.length === 1 && n1[0].title.includes(on1.order_id) && /下了新訂單/.test(n1[0].title) && /1 件，待報價$/.test(n1[0].title), n1);
    const tq = (await B('POST', '/api/v1/cart/add-text', { body: { name: 'R3A 沒有價錢的文字單', qty: 2 } })).json.data;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [tq.cart_id] } });
    const oq = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [tq.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    check('還沒定價的新訂單 → 「N 件，待報價」', /2 件，待報價$/.test((await notes('new_order', oq.order_id))[0]?.title || ''), await notes('new_order', oq.order_id));
    check('新訂單 → 每一位店主各推一則 LINE（owner_alert）', al1.length === ownerIds.length && al1.every((x) => /下了新訂單/.test(x.payload.text)), [al1.length, ownerIds.length]);
    check('刷卡付款成功 → 店主通知「STMT-… 已收到 NT$X（信用卡）」', (await notes('paid')).some((n) => /^STMT-.*已收到 NT\$[\d,]+（信用卡）/.test(n.title)) && (await alerts('paid')).length > 0, (await notes('paid')).map((n) => n.title));
    check('客人回報匯款 → 店主通知「〇〇 回報匯款 NT$X，末五碼 12345」', (await notes('transfer_reported')).some((n) => /回報匯款 NT\$[\d,]+，末五碼 \d{5}/.test(n.title)) && (await alerts('transfer_reported')).length > 0, (await notes('transfer_reported')).map((n) => n.title));
    check('客人送出出貨申請 → 店主通知「〇〇 申請併單 N 張」', (await notes('ship_request')).some((n) => /申請(併單 \d+ 張|拆單先寄)/.test(n.title)) && (await alerts('ship_request')).length > 0, (await notes('ship_request')).map((n) => n.title));
    // AI 認不出來：試滿次數 → 通知；同一位客人 30 分鐘內第二張 → 合併成「2 張」，不再推第二次
    const pic = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-r3a').toString('base64');
    const imgs = [];
    for (const n of [1, 2]) imgs.push((await B('POST', '/api/v1/cart/add-image', { body: { file_name: `ocr_temp_r3aocr0${n}_20261221150000${n}.jpg`, data: pic } })).json.data);
    await sqlq('UPDATE cart_items SET ocr_attempts = 5 WHERE cart_id = ANY($1::text[])', [imgs.map((c) => c.cart_id)]);
    await sqlq("UPDATE notifications SET read_at = now() WHERE kind = 'ocr_failed'");
    const ocrBefore = (await alerts('ocr_failed')).length;
    const MKH = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    await api('POST', '/api/v1/ocr/result', { ...MKH, body: { cart_id: imgs[0].cart_id, failed: true, reason: 'smoke' } });
    const of1 = (await notes('ocr_failed')).filter((n) => !n.read_at);
    check('AI 試滿次數還認不出來 → 店主通知「〇〇 有 1 張照片 AI 認不出來，請報價」', of1.length === 1 && /有 1 張照片 AI 認不出來/.test(of1[0].title), of1.map((n) => n.title));
    await api('POST', '/api/v1/ocr/result', { ...MKH, body: { cart_id: imgs[1].cart_id, failed: true, reason: 'smoke' } });
    await api('POST', '/api/v1/ocr/result', { ...MKH, body: { cart_id: imgs[1].cart_id, failed: true, reason: 'smoke again' } });
    const of2 = (await notes('ocr_failed')).filter((n) => !n.read_at);
    check('同一位客人短時間內第二張 → 合併成同一則「2 張」，同一張重送不重算', of2.length === 1 && /有 2 張照片/.test(of2[0].title), of2.map((n) => n.title));
    check('合併時不再推第二次 LINE', (await alerts('ocr_failed')).length - ocrBefore === ownerIds.length, [(await alerts('ocr_failed')).length, ocrBefore]);
    const dashA = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
    const tNew = dashA.todo.find((t) => t.kind === 'new_order' && t.title.includes(on1.order_id));
    check('首頁「今天要處理」列出新訂單，點了到訂單管理搜這張', tNew && tNew.link === `#/orders?q=${on1.order_id}`, tNew);
    check('「待處理問題」數字格只算採買缺貨・部分買到，不算新訂單、付款這些', dashA.overview.tiles.open_issues.n === Number((await sqlq(
      "SELECT count(*) AS n FROM procurements WHERE batch = (SELECT value FROM settings WHERE key = 'current_batch') AND state IN ('partial','out_of_stock')"))[0].n), dashA.overview.tiles.open_issues);
    // 設定：只勾「刷卡付款」→ 新訂單只寫後台、不推
    const st0 = (await api('GET', '/api/v1/settings/shop', { token: owner })).json.data;
    const fld = st0.fields.find((f) => f.key === 'owner_notify_kinds');
    check('設定頁有「要推 LINE 給店主的通知」五個勾選', fld && fld.type === 'multi' && fld.options.length === 5, fld);
    check('設定值不在清單裡 → BAD_SETTING', (await SET({ owner_notify_kinds: '["nope"]' })).json.error?.code === 'BAD_SETTING');
    const sv = (await SET({ owner_notify_kinds: '["paid"]' })).json.data;
    check('只勾刷卡付款 → 存成 JSON 陣列', sv.values.owner_notify_kinds === '["paid"]', sv.values);
    const on2 = await mk('R3A 關掉通知 襪子');
    check('沒勾新訂單 → 後台通知照寫、不推 LINE', (await notes('new_order', on2.order_id)).length === 1
      && (await alerts('new_order')).every((x) => x.payload.target !== on2.order_id));
    check('全部取消勾選 → []（跟沒設定的全開不一樣）', (await SET({ owner_notify_kinds: '[]' })).json.data.values.owner_notify_kinds === '[]');
    await SET({ owner_notify_kinds: '' });
    const ib = JSON.stringify((await api('GET', '/api/v1/inbox/list', { token: owner })).json.data || {});
    check('店主自己 LIFF 的通知中心不會出現 owner_alert', !ib.includes('owner_alert') && !ib.includes('下了新訂單'));

    section('2026-12-21 第 3 輪追加 B：拿掉客人按已收到，改店家標記已送達＋出貨滿 N 天自動結案');
    const ship = async (id) => api('POST', '/api/v1/orders/ship', { token: owner, body: { order_id: id, override_reason: 'smoke R3B', verified_by_scan: false } });
    const s1 = await ship(o1.order_id), s2 = await ship(o2.order_id), s3 = await ship(o3.order_id);
    check('（前置）三張出貨', [s1, s2, s3].every((r) => r.status === 200), [s1.json, s2.json, s3.json]);
    const out0 = Number((await sqlq('SELECT count(*) AS n FROM notification_outbox WHERE order_id = $1', [o1.order_id]))[0].n);
    const MD = (body, token = packer) => api('POST', '/api/v1/orders/mark-delivered', { token, body });
    check('沒帶訂單 → 400', (await MD({})).status === 400);
    check('客人不能標 → 403', (await MD({ order_ids: [o1.order_id] }, buyer)).status === 403);
    const md1 = await MD({ order_ids: [o1.order_id], reason: '物流顯示已取件' });
    const dd1 = await detailOf(o1.order_id);
    check('理貨單張「標記已送達」→ 已送達，原因寫進狀態紀錄', md1.status === 200 && md1.json.data.count === 1 && dd1.status === '已送達'
      && dd1.status_log.some((l) => l.from_status === '已出貨' && l.to_status === '已送達' && l.reason === '物流顯示已取件'), md1.json);
    check('已送達不推客人通知', Number((await sqlq('SELECT count(*) AS n FROM notification_outbox WHERE order_id = $1', [o1.order_id]))[0].n) === out0);
    const md2 = (await MD({ order_ids: [o2.order_id, o3.order_id, o1.order_id, waiting.order_id, 'HB-NOPE-2'] }, owner)).json.data;
    check('批次：已出貨的兩張變已送達；已送達、還沒出貨、查無的跳過並說明', md2.count === 2 && md2.delivered.includes(o2.order_id) && md2.delivered.includes(o3.order_id)
      && md2.skipped.find((x) => x.order_id === o1.order_id).code === 'ALREADY_DELIVERED'
      && md2.skipped.find((x) => x.order_id === waiting.order_id).code === 'NOT_SHIPPED'
      && md2.skipped.find((x) => x.order_id === 'HB-NOPE-2').code === 'ORDER_NOT_FOUND', md2);
    check('稽核有 order.mark_delivered', (await sqlq("SELECT 1 FROM audit_log WHERE action = 'order.mark_delivered'")).length >= 2);
    // 自動結案（假時鐘：把出貨時間往前調）
    const o7 = await mk('R3B 自動結案 八天前'), o8 = await mk('R3B 自動結案 兩天前');
    for (const n of ['R3B 自動結案 八天前', 'R3B 自動結案 兩天前']) await buyAll(n);
    await MA({ order_ids: [o7.order_id, o8.order_id] });
    await ship(o7.order_id); await ship(o8.order_id);
    await sqlq("UPDATE shipments SET shipped_at = now() - interval '8 days' WHERE order_id = $1", [o7.order_id]);
    await sqlq("UPDATE shipments SET shipped_at = now() - interval '2 days' WHERE order_id = $1", [o8.order_id]);
    const cronRun = () => fetch(BASE + '/api/v1/cron/statements', { headers: { Authorization: 'Bearer smoke-cron-secret' } }).then((r) => r.json());
    const c1 = await cronRun();
    const d7 = await detailOf(o7.order_id), d8 = await detailOf(o8.order_id);
    check('每天的排程：出貨滿 7 天（預設）→ 自動已送達，reason「出貨滿 7 天自動結案」', c1.ok && c1.data.auto_delivered >= 1 && d7.status === '已送達'
      && d7.status_log.some((l) => l.to_status === '已送達' && l.reason === '出貨滿 7 天自動結案'), [c1, d7.status]);
    check('出貨才 2 天的不動', d8.status === '已出貨');
    check('設定頁可以改天數（1～60）', (await SET({ auto_deliver_days: '0' })).json.error?.code === 'BAD_SETTING' && (await SET({ auto_deliver_days: '1' })).status === 200);
    await cronRun();
    const d8b = await detailOf(o8.order_id);
    check('改成 1 天 → 出貨 2 天的也自動結案（reason 跟著天數）', d8b.status === '已送達' && d8b.status_log.some((l) => l.reason === '出貨滿 1 天自動結案'), d8b.status_log);
    await SET({ auto_deliver_days: '' });
    // 舊版前台的「我已收到」還能用
    const o9 = await mk('R3B 舊前台 我已收到');
    await buyAll('R3B 舊前台 我已收到'); await MA({ order_ids: [o9.order_id] }); await ship(o9.order_id);
    const rc = await B('POST', '/api/v1/orders/received', { body: { order_id: o9.order_id } });
    check('買家 POST /orders/received 保留：舊版前台按了照樣變已送達', rc.status === 200 && rc.json.data.status === '已送達', rc.json);

    section('2026-12-21 第 3 輪追加 C：照片／喊單上有價格就自動報價');
    await api('POST', '/api/v1/members/reset-drops', { token: owner, body: { line_user_id: 'U_buyer1' } });
    const MKC = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const co = async (cartIds) => (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: cartIds, pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    const shout = async (name, jpy = 1000) => {
      const bc = (await api('POST', '/api/v1/broadcast/create', { token: owner, body: { name, jpy_taxed: jpy, quantity: 5 } })).json.data;
      await B('POST', '/api/v1/broadcast/shout', { body: { send_id: bc.send_id, qty: 1 } });
      return (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.name === name);
    };
    const photo = async (n, conf, twd) => {
      const p0 = (await B('POST', '/api/v1/cart/add-image', { body: { file_name: `ocr_temp_r3cauto${n}_20261221170000${n}.jpg`, data: 'data:image/jpeg;base64,' + Buffer.from('r3c' + n).toString('base64') } })).json.data;
      await api('POST', '/api/v1/ocr/result', { ...MKC, body: { cart_id: p0.cart_id, name: `R3C 照片 ${n}`, price_twd: twd, ai_confidence: conf } });
      return (await B('GET', '/api/v1/cart/list')).json.data.find((c) => c.cart_id === p0.cart_id);
    };
    const qhs = (await B('GET', '/api/v1/home/summary')).json.data.shop;
    check('/home/summary 的 shop.auto_quote 預設 true', qhs.auto_quote === true, qhs.auto_quote);
    const qc1 = await shout('R3C 喊單 紗布巾');
    check('購物車：喊單 price_trusted = true', qc1 && qc1.price_trusted === true, qc1);
    const qo1 = await co([qc1.cart_id]);
    const qd1 = await detailOf(qo1.order_id);
    check('全部是可信價格（喊單）→ 結帳直接「已報價」，status_log 原因「價格已確認，自動報價」',
      qo1.status === '已報價' && qd1.status_log.some((l) => l.from_status === '待確認' && l.to_status === '已報價' && l.reason === '價格已確認，自動報價'), [qo1.status, qd1.status_log]);
    const qsub1 = qo1.items.reduce((a, i) => a + i.unit_price_twd * i.qty, 0);
    check('運費照取貨方式自動算（總額 = 商品＋運費）', qo1.ship_fee_twd === (qhs.ship_free && qhs.ship_free.cvs && qsub1 >= qhs.ship_free.cvs ? 0 : qhs.ship_fee.cvs) && qo1.total_twd === qsub1 + qo1.ship_fee_twd, [qo1.ship_fee_twd, qhs.ship_fee, qo1.total_twd, qsub1]);
    const qqn = await sqlq("SELECT payload FROM notification_outbox WHERE kind = 'quoted' AND order_id = $1", [qo1.order_id]);
    check('推一則報價通知給客人（只發一次）', qqn.length === 1 && /報價好了/.test(qqn[0].payload.text), qqn);
    check('店主的新訂單通知寫「已自動報價 NT$X」', /已自動報價 NT\$[\d,]+$/.test((await notes('new_order', qo1.order_id))[0]?.title || ''), await notes('new_order', qo1.order_id));
    const qrq = await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: qo1.order_id, items: qd1.items.map((i) => ({ item_id: i.item_id, unit_price_twd: 999 })) } });
    check('自動報價的單，開對帳單前店主照樣可以修改報價', qrq.status === 200, qrq.json);
    check('再推的報價通知不會重複（同一張單同一種只一則）', (await sqlq("SELECT 1 FROM notification_outbox WHERE kind = 'quoted' AND order_id = $1", [qo1.order_id])).length === 1);
    // 照片：AI 信心 high／medium → 可信；low → 不可信；客人改過價格 → 可信（AI 信心保留）
    const qph = await photo(1, 'high', 350);
    check('照片 AI 信心 high、有價格 → price_trusted', qph.price_trusted === true, qph);
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [qph.cart_id] } });
    check('照片（信心夠）→ 已報價', (await co([qph.cart_id])).status === '已報價');
    const qpl = await photo(2, 'low', 280);
    check('照片 AI 信心 low → price_trusted = false', qpl.price_trusted === false, qpl);
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [qpl.cart_id] } });
    check('有一項 AI 信心 low → 整張待確認', (await co([qpl.cart_id])).status === '待確認');
    const qpe = await photo(3, 'low', 280);
    const qed = (await B('POST', '/api/v1/cart/update', { body: { cart_id: qpe.cart_id, jpy_taxed: 1200 } })).json.data;
    check('客人自己改了價格 → price_edited_by_buyer、price_trusted，AI 信心保留 low', qed.price_edited_by_buyer === true && qed.price_trusted === true && qed.ai_confidence === 'low', qed);
    check('客人改過價格的照片 → 已報價', (await co([qpe.cart_id])).status === '已報價');
    const qc2 = await shout('R3C 喊單 配 文字單');
    const qtx = (await B('POST', '/api/v1/cart/add-text', { body: { name: 'R3C 文字單', qty: 1, jpy_taxed: 800 } })).json.data;
    check('文字單（客人自己打的價格）→ price_trusted = false', qtx.price_trusted === false, qtx);
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [qtx.cart_id] } });
    check('喊單＋文字單混在一起 → 整張待確認', (await co([qc2.cart_id, qtx.cart_id])).status === '待確認');
    check('後台設定可以關掉自動報價', (await SET({ auto_quote: 'off' })).status === 200);
    check('/home/summary 的 shop.auto_quote 變 false', (await B('GET', '/api/v1/home/summary')).json.data.shop.auto_quote === false);
    const qc3 = await shout('R3C 關掉自動報價 喊單');
    check('關掉自動報價 → 喊單也待確認', (await co([qc3.cart_id])).status === '待確認');
    await SET({ auto_quote: '' });
    }

    {
    section('2026-12-21 正式環境實測：AI 辨識中不能確認、卡住的救回來、申請取消中不能結帳、已進訂單的取消');
    const MK = { headers: { 'X-Notify-Token': 'smoke-notify-secret' } };
    const sqlq = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    const pic = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-1221').toString('base64');
    const img = async (n) => (await B('POST', '/api/v1/cart/add-image', { body: { file_name: `ocr_temp_r1221xx${n}_20261221130000${n}.jpg`, data: pic } })).json.data;
    const r1 = await img(1);
    check('（前置）拍照下單 → AI 辨識中', r1.ocr_status === 'pending', r1);
    const c1 = await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [r1.cart_id] } });
    check('AI 還在辨識就按確認 → 409 OCR_PENDING「AI 還在辨識這張照片，好了再確認」', c1.status === 409 && c1.json.error.code === 'OCR_PENDING' && /好了再確認/.test(c1.json.error.message), c1.json);
    const t1 = (await B('POST', '/api/v1/cart/add-text', { body: { name: '1221 文字品項', qty: 1, jpy_taxed: 1000 } })).json.data;
    const c2 = (await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [r1.cart_id, t1.cart_id] } })).json.data;
    check('全部確認：辨識中的跳過（skipped 帶原因），其他照常確認', JSON.stringify(c2.confirmed) === JSON.stringify([t1.cart_id])
      && c2.skipped.length === 1 && c2.skipped[0].cart_id === r1.cart_id && c2.skipped[0].code === 'OCR_PENDING', c2);
    const r3 = await img(3);
    await sqlq('UPDATE cart_items SET ocr_attempts = 5 WHERE cart_id = $1', [r3.cart_id]);
    check('辨識失敗滿 5 次 → 照舊可以確認（待現場報價）', (await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [r3.cart_id] } })).json.data.confirmed[0] === r3.cart_id);

    // 正式環境卡住的舊資料：還在辨識就被確認了（status=confirmed、ocr_attempts=0）
    await sqlq("UPDATE cart_items SET status = 'confirmed' WHERE cart_id = $1", [r1.cart_id]);
    const r2 = await img(2);
    await sqlq("UPDATE cart_items SET status = 'confirmed', name = '客人自己寫的名字' WHERE cart_id = $1", [r2.cart_id]);
    const jobs = (await api('POST', '/api/v1/ocr/pending', { ...MK, body: { limit: 50 } })).json.data.jobs;
    check('已經確認、還沒有價錢的拍照品項 → /ocr/pending 也撈得到（救回卡住的）', jobs.some((j) => j.cart_id === r1.cart_id) && jobs.some((j) => j.cart_id === r2.cart_id), jobs.map((j) => j.cart_id));
    const w1 = (await api('POST', '/api/v1/ocr/result', { ...MK, body: { cart_id: r1.cart_id, name: '麵包超人 水壺', jpy_taxed: 1639, ai_confidence: 'high' } })).json.data;
    check('辨識結果回來 → 品名、價錢填好，狀態維持已確認', w1.applied && w1.cart_item.name === '麵包超人 水壺' && w1.cart_item.price_twd === 600
      && w1.cart_item.status === 'confirmed' && w1.cart_item.ocr_status === 'done', w1);
    const w2 = (await api('POST', '/api/v1/ocr/result', { ...MK, body: { cart_id: r2.cart_id, name: 'AI 的名字', price_twd: 350, ai_confidence: 'high' } })).json.data;
    check('只填空的欄位：客人寫的品名不被蓋掉，價錢補上', w2.cart_item.name === '客人自己寫的名字' && w2.cart_item.price_twd === 350, w2.cart_item);

    // 申請取消中不能結帳
    await B('POST', '/api/v1/cart/cancel-request', { body: { cart_id: t1.cart_id, reason: '先不要' } });
    const co = await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [t1.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } });
    check('有品項正在申請取消 → 結帳 409 CANCEL_PENDING（details.cart_ids 列出是哪幾件）', co.status === 409 && co.json.error.code === 'CANCEL_PENDING'
      && co.json.error.details.cart_ids[0] === t1.cart_id, co.json);
    check('（沒有成立訂單，品項還在購物車）', (await B('GET', '/api/v1/cart/list')).json.data.some((c) => c.cart_id === t1.cart_id && c.status === 'confirmed'));
    await api('POST', '/api/v1/cart-cancels/decide', { token: owner, body: { cart_id: t1.cart_id, action: 'approve' } });

    // 修好之前留下的：申請取消的品項已經被結帳進訂單
    const u = (await B('POST', '/api/v1/cart/add-text', { body: { name: '1221 已經進訂單 的口水巾', qty: 2, jpy_taxed: 1000 } })).json.data;
    await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [u.cart_id] } });
    const uo = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [u.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    await sqlq("UPDATE cart_items SET cancel_status = 'requested', cancel_requested_at = now() WHERE cart_id = $1", [u.cart_id]);
    const li = (await api('GET', '/api/v1/cart-cancels/list', { token: owner })).json.data.find((x) => x.cart_id === u.cart_id);
    check('取消申請清單也列出已經進訂單的（標 ordered、找得到訂單編號、提示去訂單管理）', li && li.ordered === true && li.order_id === uo.order_id && /訂單管理/.test(li.ordered_hint), li);
    const ap = await api('POST', '/api/v1/cart-cancels/decide', { token: owner, body: { cart_id: u.cart_id, action: 'approve' } });
    check('已經進訂單 → 同意回 409 ALREADY_ORDERED（帶訂單編號，請到訂單管理處理），訂單不動', ap.status === 409 && ap.json.error.code === 'ALREADY_ORDERED'
      && ap.json.error.details.order_id === uo.order_id && new RegExp(uo.order_id).test(ap.json.error.message)
      && (await api('GET', `/api/v1/orders/detail?order_id=${uo.order_id}`, { token: owner })).json.data.items.length === 1, ap.json);
    const rj = await api('POST', '/api/v1/cart-cancels/decide', { token: owner, body: { cart_id: u.cart_id, action: 'reject', note: '已經在訂單裡了，請私訊我' } });
    check('已經進訂單的申請可以拒絕', rj.status === 200 && rj.json.data.cancel_status === 'rejected', rj.json);

    // 已付款／已開對帳單的訂單金額鎖定（周小姐綵排：HB2612-001 刷卡付款了還能「修改報價」）
    const mkQuoted = async (name) => {
      const id = (await B('POST', '/api/v1/cart/add-text', { body: { name, qty: 1, jpy_taxed: 1000 } })).json.data.cart_id;
      await B('POST', '/api/v1/cart/confirm', { body: { cart_ids: [id] } });
      const o = (await B('POST', '/api/v1/orders/checkout', { body: { cart_ids: [id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
      const d = (await api('GET', `/api/v1/orders/detail?order_id=${o.order_id}`, { token: owner })).json.data;
      await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o.order_id, items: d.items.map((i) => ({ item_id: i.item_id, unit_price_twd: 400 })) } });
      return (await api('GET', `/api/v1/orders/detail?order_id=${o.order_id}`, { token: owner })).json.data;
    };
    const requote = (o, price) => api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o.order_id, items: o.items.map((i) => ({ item_id: i.item_id, unit_price_twd: price })) } });
    const free = await mkQuoted('1221 鎖定 還沒開單');
    const okq = await requote(free, 450);
    check('還沒開對帳單、還沒付款 → 照舊可以改價（amount_lock = null）', okq.status === 200 && free.amount_lock === null, okq.json);
    const billed0 = await mkQuoted('1221 鎖定 已開對帳單');
    const stmt = (await B('POST', '/api/v1/statements/early', {})).json.data;
    const billed = (await api('GET', `/api/v1/orders/detail?order_id=${billed0.order_id}`, { token: owner })).json.data;
    check('（前置）客人提前結帳 → 這張單進了對帳單、還沒付款', stmt && billed.statement_id === stmt.statement_id && !billed.paid, [stmt, billed.statement_id]);
    const bq = await requote(billed, 450);
    check('已開對帳單（還沒付款）→ 改價 409 ORDER_BILLED', bq.status === 409 && bq.json.error.code === 'ORDER_BILLED' && /對帳單/.test(bq.json.error.message), bq.json);
    const paid = await mkQuoted('1221 鎖定 已付款');
    await sqlq("UPDATE orders SET payment_status = '已核對', paid_at = now() WHERE order_id = $1", [paid.order_id]);
    const pq = await requote(paid, 450);
    check('已付款 → 改價 409 ORDER_PAID「這張訂單已經付款，不能再改價」', pq.status === 409 && pq.json.error.code === 'ORDER_PAID' && /已經付款/.test(pq.json.error.message), pq.json);
    const ps = await api('POST', '/api/v1/orders/split', { token: owner, body: { order_id: paid.order_id, items: [{ item_id: paid.items[0].item_id, qty: 1 }] } });
    const bs = await api('POST', '/api/v1/orders/split', { token: owner, body: { order_id: billed.order_id, items: [{ item_id: billed.items[0].item_id, qty: 1 }] } });
    check('拆單也一樣擋：已付款 ORDER_PAID、已開對帳單 ORDER_BILLED', ps.json.error?.code === 'ORDER_PAID' && bs.json.error?.code === 'ORDER_BILLED', [ps.json, bs.json]);
    const pd = (await api('GET', `/api/v1/orders/detail?order_id=${paid.order_id}`, { token: owner })).json.data;
    const bd = (await api('GET', `/api/v1/orders/detail?order_id=${billed.order_id}`, { token: owner })).json.data;
    check('訂單明細帶 amount_lock（後台用來藏掉「修改報價／拆單」並顯示原因）', pd.amount_lock?.code === 'ORDER_PAID' && /已付款/.test(pd.amount_lock.reason)
      && bd.amount_lock?.code === 'ORDER_BILLED' && bd.amount_lock.reason.includes(stmt.statement_id), [pd.amount_lock, bd.amount_lock]);
    }

    {
    section('2026-12-21 後台商品照片破圖：拍照下單的照片要簽名才給前台');
    const sqlp = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    // 用一張真的上傳過的拍照下單照片（Storage 裡真的有檔案，才簽得出網址）
    const REF = (await sqlp("SELECT image_url FROM cart_items WHERE image_url LIKE 'storage:%' ORDER BY created_at DESC LIMIT 1"))[0]?.image_url;
    check('（前置）有一張拍照下單的照片（storage: 參照）', !!REF, REF);
    const pk = (await api('GET', '/api/v1/packing/list', { token: packer })).json.data;
    check('（前置）理貨頁有單', pk.length > 0);
    const target = pk[0];
    await sqlp('UPDATE order_items SET sku = NULL, source_image_url = $1 WHERE item_id = $2', [REF, target.items[0].item_id]);
    const signed = (u) => typeof u === 'string' && /^https?:\/\//.test(u) && !u.startsWith('storage:');
    const pk2 = (await api('GET', '/api/v1/packing/list', { token: packer })).json.data.find((o) => o.order_id === target.order_id);
    const it = pk2.items.find((i) => i.item_id === target.items[0].item_id);
    check('packing/list：image_url 是簽名網址（不是 storage:）', signed(it.image_url) && !String(it.source_image_url || '').startsWith('storage:'), it);
    const dt0 = (await api('GET', `/api/v1/orders/detail?order_id=${target.order_id}`, { token: owner })).json.data;
    const it2 = dt0.items.find((i) => i.item_id === target.items[0].item_id);
    check('orders/detail：image_url 是簽名網址，source_image_url 也不會漏出 storage:', signed(it2.image_url) && !String(it2.source_image_url || '').startsWith('storage:'), it2);
    const srs = (await api('GET', '/api/v1/ship-requests/admin-list', { token: owner })).json.data;
    const sr = srs.find((r) => r.orders.some((o) => o.items.length));
    if (sr) {
      const o0 = sr.orders.find((o) => o.items.length);
      await sqlp('UPDATE order_items SET source_image_url = $1 WHERE item_id = $2', [REF, o0.items[0].item_id]);
      const sr2 = (await api('GET', '/api/v1/ship-requests/admin-list', { token: owner })).json.data.find((r) => r.request_id === sr.request_id);
      const it3 = sr2.orders.find((o) => o.order_id === o0.order_id).items.find((i) => i.item_id === o0.items[0].item_id);
      check('ship-requests/list：image_url 是簽名網址、沒有 source_image_url', signed(it3.image_url) && !('source_image_url' in it3), it3);
    } else check('（前置）有出貨申請可以測照片', false, srs.length);
    const leak = JSON.stringify([(await api('GET', '/api/v1/orders/list', { token: owner })).json.data, pk2, dt0]);
    check('後台訂單清單、理貨、明細的回應都不含 "storage:"', !leak.includes('"storage:'), leak.match(/"storage:[^"]*"/));
    const bo = JSON.stringify((await B('GET', '/api/v1/orders/list')).json.data);
    check('買家 /orders/list 不含 "storage:"', !bo.includes('"storage:'));
    }

    {
    section('2026-12-21 營運總覽的連結：每一個都要連到真的頁面、真的認得的參數');
    const read = (f) => require('fs').readFileSync(path.join(ROOT, 'web', f), 'utf8');
    const routes = new Set([...read('app.js').matchAll(/path: '([a-z-]+)'/g)].map((m) => m[1]));
    const boardF = new Set([...read('views/board.js').matchAll(/\{ key: '([a-z_]+)', label/g)].map((m) => m[1]));
    const wishTabs = new Set([...read('views/wishes.js').matchAll(/\{ key: '([^']+)', q:/g)].map((m) => m[1]));
    const srTabs = new Set((read('views/ship-requests.js').match(/const TABS = \[([^\]]*)\]/) || ['', ''])[1].match(/'[^']+'/g)?.map((x) => x.slice(1, -1)) || []);
    const helperTabs = new Set(['我的採買', '請款', '請款審核']);
    const ORDER_ST = new Set((read('views/orders.js').match(/const STATUSES = \[([^\]]*)\]/)[1].match(/'[^']+'/g) || []).map((x) => x.slice(1, -1)));
    const STMT_ST = new Set(['待付款', '待官方確認', '已核對']);
    const legal = {
      board: { f: (v) => boardF.has(v), only: (v) => v === 'photo', batch: () => true },
      orders: { status: (v) => v.split(',').every((x) => ORDER_ST.has(x)), unpaid: (v) => v === '1', batch: () => true, q: () => true,
        shipped_within: (v) => /^\d+$/.test(v) && /shipped_within/.test(read('views/orders.js')) },
      wishes: { tab: (v) => wishTabs.has(v) },
      statements: { status: (v) => STMT_ST.has(v), overdue: (v) => v === '1' && /overdue/.test(read('views/statements.js')) },
      helper: { tab: (v) => helperTabs.has(v) },
      'ship-requests': { tab: (v) => srTabs.has(v) },
    };
    // 讓每一種待辦都出現：缺貨、部分買到、取消申請的店主通知、AI 辨識燈號等
    const dash = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
    const links = [...new Set([...JSON.stringify(dash).matchAll(/"link":"(#\/[^"]*)"/g)].map((m) => m[1]))];
    const bad = [];
    for (const l of links) {
      const [p, qs = ''] = l.slice(2).split('?');
      if (!routes.has(p)) { bad.push([l, '沒有這個頁面']); continue; }
      for (const [k, v] of new URLSearchParams(qs)) {
        const ok = legal[p] && legal[p][k];
        if (!ok || !ok(v)) bad.push([l, `${p} 不認得 ${k}=${v}`]);
      }
    }
    check(`總覽的 ${links.length} 個連結都連到存在的頁面、參數都合法`, links.length >= 8 && bad.length === 0, bad);
    check('沒有自己連自己（#/dashboard）', !links.some((l) => l.startsWith('#/dashboard')), links);
    check('「待收款」待辦 → #/orders?unpaid=1（帶團號）',
      !dash.todo.some((t) => t.kind === 'unpaid') || dash.todo.filter((t) => t.kind === 'unpaid').every((t) => /^#\/orders\?unpaid=1(&batch=|$)/.test(t.link)), dash.todo.filter((t) => t.kind === 'unpaid'));
    const kindLink = Object.fromEntries(dash.todo.filter((t) => t.notif_id).map((t) => [t.kind, t.link]));
    const want = { cart_cancel: '#/board?f=cancel', out_of_stock: '#/board?f=issue', partial: '#/board?f=issue', ecpay_issue: '#/statements', notify_failed: null,
      paid: '#/statements?status=' + encodeURIComponent('已核對'), transfer_reported: '#/statements?status=' + encodeURIComponent('待官方確認'),
      ocr_failed: '#/board?f=carts&only=photo', ship_request: '#/ship-requests' };
    check('店主通知依種類分流：取消申請 → f=cancel、缺貨／部分 → f=issue、綠界異常 → 對帳單、第 3 輪 A 的新種類各自到對的頁',
      Object.entries(kindLink).every(([k, l]) => (k === 'new_order' ? l.startsWith('#/orders?q=') : l === (k in want ? want[k] : '#/board?f=issue'))) && Object.keys(kindLink).length > 0, kindLink);
    const unpaidTodo = dash.todo.find((t) => t.kind === 'unpaid');
    if (unpaidTodo) {
      const n = Number(unpaidTodo.title.match(/^(\d+)/)[1]);
      const list = (await api('GET', '/api/v1/orders/list?' + unpaidTodo.link.split('?')[1], { token: owner })).json.data;
      check('「N 張訂單待收款」的 N 跟點進去的筆數一樣', list.length === n, [n, list.length]);
    }
    }

    {
    section('2026-12-21 急件：圖片 12 小時、買家訂單有照片、LIFF 一律買家形狀、TOKEN_EXPIRED');
    const sqlu = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    const ttl = (u) => Number((/[?&]token=t(\d+)/.exec(String(u || '')) || [])[1] || 0);
    const REF = (await sqlu("SELECT image_url FROM cart_items WHERE image_url LIKE 'storage:%' ORDER BY created_at DESC LIMIT 1"))[0]?.image_url;
    check('（前置）有一張拍照下單的照片', !!REF, REF);
    const mine = (await B('GET', '/api/v1/orders/list')).json.data;
    const o0 = mine.find((o) => o.items.length);
    await sqlu('UPDATE order_items SET sku = NULL, source_image_url = $1 WHERE item_id = $2', [REF, o0.items[0].item_id]);
    const bl = (await B('GET', '/api/v1/orders/list')).json.data.find((o) => o.order_id === o0.order_id);
    const bi = bl.items.find((i) => i.item_id === o0.items[0].item_id);
    check('買家 /orders/list 的 items 有 image_url（https 簽名網址、效期 ≥ 12 小時）', /^https?:\/\//.test(bi.image_url || '') && ttl(bi.image_url) >= 43200, bi);
    const bd = (await B('GET', `/api/v1/orders/detail?order_id=${o0.order_id}`)).json.data;
    check('買家 /orders/detail 的 items 也有簽名 image_url', ttl(bd.items.find((i) => i.item_id === o0.items[0].item_id).image_url) >= 43200, bd.items);
    check('每一個買家品項都有 image_url 欄位（沒照片是 null）', bl.items.every((i) => 'image_url' in i));
    const ad = (await api('GET', `/api/v1/orders/detail?order_id=${o0.order_id}`, { token: owner })).json.data;
    check('後台明細的照片也是 12 小時', ttl(ad.items.find((i) => i.item_id === o0.items[0].item_id).image_url) >= 43200, ad.items[0]);
    // 給 n8n 辨識的網址維持短效
    const pic = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg-urgent').toString('base64');
    const ph = (await B('POST', '/api/v1/cart/add-image', { body: { file_name: 'ocr_temp_urgentx1_202612211600001.jpg', data: pic } })).json.data;
    const jobs = (await api('POST', '/api/v1/ocr/pending', { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { limit: 50 } })).json.data;
    const job = (jobs.jobs || jobs).find?.((j) => j.cart_id === ph.cart_id);
    check('給 n8n 的辨識網址維持 15 分鐘', job && ttl(job.image_url) === 900, job);
    // 店主用自己的 LINE 開 LIFF → 買家形狀、只看自己的單
    const OL = (m, u, o) => api(m, u, { token: 'mock-idtoken:U_owner:f.Owner.x', ...o });
    await OL('POST', '/api/v1/me/update', { body: { cvs_brand: '7-11', cvs_store_name: '板橋文化門市', carrier: '/AB12+3C' } });
    const oc = (await OL('POST', '/api/v1/cart/add-text', { body: { name: '店主自己測試 口水巾', qty: 1, jpy_taxed: 800 } })).json.data;
    await OL('POST', '/api/v1/cart/confirm', { body: { cart_ids: [oc.cart_id] } });
    const oo = (await OL('POST', '/api/v1/orders/checkout', { body: { cart_ids: [oc.cart_id], pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } })).json.data;
    const ol = (await OL('GET', '/api/v1/orders/list')).json.data;
    check('店主用 LIFF 開「我的訂單」→ 買家形狀（有 status_log、沒有 nickname），只有自己的單',
      Array.isArray(ol) && ol.length >= 1 && ol.every((o) => 'status_log' in o && !('nickname' in o)) && ol.some((o) => o.order_id === oo.order_id)
      && !ol.some((o) => o.order_id === o0.order_id), ol.map((o) => o.order_id));
    const od = await OL('GET', `/api/v1/orders/detail?order_id=${oo.order_id}`);
    check('店主用 LIFF 看自己的明細 → 買家形狀', od.status === 200 && 'status_log' in od.json.data && !('nickname' in od.json.data) && 'image_url' in od.json.data.items[0], od.json.data);
    check('店主用 LIFF 看別人的單 → 403（LIFF 一律當買家）', (await OL('GET', `/api/v1/orders/detail?order_id=${o0.order_id}`)).status === 403);
    const adm = (await api('GET', `/api/v1/orders/detail?order_id=${o0.order_id}`, { token: owner })).json.data;
    check('同一位店主用後台 session token → 照舊後台形狀', adm && 'nickname' in adm && 'amount_lock' in adm, Object.keys(adm || {}));
    // ID Token 過期
    const ex = await api('GET', '/api/v1/cart/list', { token: 'mock-expired:x.y.z' });
    check('LIFF ID Token 過期 → 401 TOKEN_EXPIRED', ex.status === 401 && ex.json.error?.code === 'TOKEN_EXPIRED', ex.json);
    const bad = await api('GET', '/api/v1/cart/list', { token: 'mock-garbage:x.y.z' });
    check('其他壞 token → 401 UNAUTHENTICATED（不是 TOKEN_EXPIRED）', bad.status === 401 && bad.json.error?.code === 'UNAUTHENTICATED', bad.json);
    }

    {
    section('2026-12-21 全流程 QA 修正：金流、並發、狀態機、權限（R1-R6、O1-O11、A1-A15、Y1-Y11、前台 #33）');
    const sq = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    const Q = (m, u, o) => api(m, u, { token: 'mock-idtoken:U_qa00001:f.QA.x', ...o });
    await Q('POST', '/api/v1/me/update', { body: { cvs_brand: '7-11', cvs_store_name: 'QA 門市', carrier: '/QA12+3C', phone: '0912345678', home_addr: '台北市 QA 路 1 號' } });
    const cartQ = async (name, jpy = 1000, qty = 1) => {
      const c = (await Q('POST', '/api/v1/cart/add-text', { body: { name, qty, jpy_taxed: jpy } })).json.data;
      await Q('POST', '/api/v1/cart/confirm', { body: { cart_ids: [c.cart_id] } });
      return c.cart_id;
    };
    const coQ = (ids, idem) => Q('POST', '/api/v1/orders/checkout', { idem, body: { cart_ids: ids, pickup: { type: 'cvs' }, invoice: { type: 'carrier' } } });
    const detail = async (id) => (await api('GET', `/api/v1/orders/detail?order_id=${id}`, { token: owner })).json.data;
    const quoteQ = async (id, price = 500) => {
      const d = await detail(id);
      return api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: id, items: d.items.map((i) => ({ item_id: i.item_id, unit_price_twd: price })) } });
    };
    const orderQ = async (name, qty = 1) => { const o = (await coQ([await cartQ(name, 1000, qty)])).json.data; await quoteQ(o.order_id); return o.order_id; };

    // R1：同一批品項同時結帳 3 次（不同的 Idempotency-Key）→ 只成立 1 張
    const a = await cartQ('QA R1 並發結帳 A'), b = await cartQ('QA R1 並發結帳 B');
    const r1 = await Promise.all([1, 2, 3].map((n) => coQ([a, b], `qa-r1-${n}-${Date.now()}`)));
    const okN = r1.filter((r) => r.status === 200).length;
    check('R1 同一批品項同時結帳 3 次 → 只成立 1 張，其他 409 CART_ALREADY_ORDERED', okN === 1 && r1.filter((r) => r.json.error?.code === 'CART_ALREADY_ORDERED').length === 2
      && Number((await sq("SELECT count(*) AS n FROM order_items oi JOIN orders o ON o.order_id = oi.order_id WHERE o.line_user_id = 'U_qa00001' AND oi.name = 'QA R1 並發結帳 A'"))[0].n) === 1, r1.map((r) => [r.status, r.json.error?.code]));

    // R2、R3：已開對帳單的單 → 不能單張收款、不能改成已取消／缺貨
    const billed = await orderQ('QA R2 已開單');
    const st = (await Q('POST', '/api/v1/statements/early', {})).json.data;
    check('（前置）提前結帳開出對帳單', st && (await detail(billed)).statement_id === st.statement_id, st);
    const r2 = await api('POST', '/api/v1/payments/reconcile', { token: owner, body: { order_id: billed, amount_twd: 9999, accept_difference: true } });
    check('R2 已開對帳單的單 → 單張收款 409 ORDER_BILLED（不會收兩次錢）', r2.status === 409 && r2.json.error.code === 'ORDER_BILLED' && (await detail(billed)).paid === false, r2.json);
    const r3a = await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: billed, to: '已取消' } });
    const r3b = await api('POST', '/api/v1/orders/transition', { token: helper, body: { order_id: billed, to: '缺貨' } });
    check('R3 已開對帳單的單 → 不能改成已取消、缺貨（ORDER_BILLED）', r3a.json.error?.code === 'ORDER_BILLED' && r3b.json.error?.code === 'ORDER_BILLED' && (await detail(billed)).status === '已報價', [r3a.json, r3b.json]);
    // R4：已到貨、沒付款的單單張收款 → 一次做完，不會回 409 卻已經記錢
    const arrived = await orderQ('QA R4 已到貨未付');
    await sq("UPDATE orders SET status = '已到貨' WHERE order_id = $1", [arrived]);
    const r4 = await api('POST', '/api/v1/payments/reconcile', { token: owner, body: { order_id: arrived, amount_twd: 1, accept_difference: true } });
    const d4 = await detail(arrived);
    check('R4 已到貨未付款收款 → 200，狀態維持已到貨、已付款、只有一筆收款', r4.status === 200 && d4.status === '已到貨' && d4.paid === true
      && Number((await sq('SELECT count(*) AS n FROM payments WHERE order_id = $1', [arrived]))[0].n) === 1, [r4.json, d4.status]);
    const r4b = await Promise.all([1, 2, 3].map(async () => {
      const o = await orderQ('QA R4 並發收款'); return o; }));
    const conc = await Promise.all([1, 2, 3].map((n) => api('POST', '/api/v1/payments/reconcile', { token: owner, idem: `qa-r4-${n}-${Date.now()}`, body: { order_id: r4b[0], amount_twd: 1, accept_difference: true } })));
    check('R4 同一張單同時收款 3 次 → 只成功一次、只有一筆收款', conc.filter((r) => r.status === 200).length === 1
      && Number((await sq('SELECT count(*) AS n FROM payments WHERE order_id = $1', [r4b[0]]))[0].n) === 1, conc.map((r) => [r.status, r.json.error?.code]));
    // R3：已付款的單不能取消
    check('R3 已付款的單 → 不能改成已取消（ORDER_PAID）', (await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: arrived, to: '已取消', force: true, reason: 'x' } })).json.error?.code === 'ORDER_PAID');
    // R5：transition 不能直接改成已出貨
    const unpaid = await orderQ('QA R5 未付款');
    await sq("UPDATE orders SET status = '已到貨' WHERE order_id = $1", [unpaid]);
    const r5 = await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: unpaid, to: '已出貨' } });
    check('R5 /orders/transition 改成已出貨 → 409 USE_SHIP（要走出貨流程，不會繞過付款檢查）', r5.json.error?.code === 'USE_SHIP' && (await detail(unpaid)).status === '已到貨', r5.json);
    // O2：同時出貨 3 次 → 只有一筆出貨紀錄
    await sq("UPDATE orders SET payment_status = '已核對' WHERE order_id = $1", [unpaid]);
    const o2 = await Promise.all([1, 2, 3].map((n) => api('POST', '/api/v1/orders/ship', { token: owner, idem: `qa-o2-${n}-${Date.now()}`, body: { order_id: unpaid } })));
    check('O2 同時出貨 3 次 → 只成功一次、只有一筆出貨紀錄', o2.filter((r) => r.status === 200).length === 1
      && Number((await sq('SELECT count(*) AS n FROM shipments WHERE order_id = $1', [unpaid]))[0].n) === 1, o2.map((r) => [r.status, r.json.error?.code]));

    // R6：同時核准同一筆取消申請 3 次 → 喊單數量只回補一次、棄單只加一次
    await api('POST', '/api/v1/members/reset-drops', { token: owner, body: { line_user_id: 'U_qa00001' } });
    const bc = (await api('POST', '/api/v1/broadcast/create', { token: owner, body: { name: 'QA R6 喊單', jpy_taxed: 1000, quantity: 10 } })).json.data;
    const sh = (await Q('POST', '/api/v1/broadcast/shout', { body: { send_id: bc.send_id, qty: 2 } })).json.data;
    check('#33 /broadcast/shout 回 rank（第幾位喊單，數字）', typeof sh.rank === 'number' && sh.rank >= 1, sh);
    await Q('POST', '/api/v1/cart/cancel-request', { body: { cart_id: sh.cart_item.cart_id, reason: 'QA' } });
    const rem0 = Number((await sq('SELECT remaining FROM broadcast WHERE send_id = $1', [bc.send_id]))[0].remaining);
    const drop0 = Number((await sq("SELECT shout_drops FROM members WHERE line_user_id = 'U_qa00001'"))[0].shout_drops);
    const r6 = await Promise.all([1, 2, 3].map((n) => api('POST', '/api/v1/cart-cancels/decide', { token: owner, idem: `qa-r6-${n}-${Date.now()}`, body: { cart_id: sh.cart_item.cart_id, action: 'approve' } })));
    const rem1 = Number((await sq('SELECT remaining FROM broadcast WHERE send_id = $1', [bc.send_id]))[0].remaining);
    const drop1 = Number((await sq("SELECT shout_drops FROM members WHERE line_user_id = 'U_qa00001'"))[0].shout_drops);
    check('R6 同時核准 3 次 → 只有一個成功、其他 409 NOT_REQUESTED；喊單只回補 2、棄單只 +1（不會超賣）',
      r6.filter((r) => r.status === 200).length === 1 && r6.filter((r) => r.json.error?.code === 'NOT_REQUESTED').length === 2 && rem1 - rem0 === 2 && drop1 - drop0 === 1,
      [r6.map((r) => [r.status, r.json.error?.code]), rem0, rem1, drop0, drop1]);
    const ib = (await Q('GET', '/api/v1/inbox/list')).json.data.items.find((i) => i.kind === 'cart_cancel');
    check('A11 同意取消申請的站內通知標題「取消申請已同意：品名」', ib && ib.title === '取消申請已同意：QA R6 喊單', ib);

    // A1：母單已開對帳單 → 核准「到貨先拆單寄出」不會 500
    const c1 = await cartQ('QA A1 先到的'), c2 = await cartQ('QA A1 還沒到的');
    const sp = (await coQ([c1, c2])).json.data.order_id;
    await quoteQ(sp);
    await Q('POST', '/api/v1/statements/early', {});
    await sq("UPDATE order_items SET item_status = '已到貨' WHERE order_id = $1 AND name = 'QA A1 先到的'", [sp]);
    const req = await Q('POST', '/api/v1/ship-requests/create', { body: { kind: 'split', order_id: sp } });
    const ap = await api('POST', '/api/v1/ship-requests/approve', { token: owner, body: { request_id: req.json.data?.request_id } });
    const child = ap.json.data?.result?.child_order_id;
    check('A1 母單有對帳單 → 核准拆單先寄 200（以前 column order_ids does not exist → 500），子單掛在同一張對帳單',
      req.status === 200 && ap.status === 200 && child && (await detail(child)).statement_id === (await detail(sp)).statement_id, [req.json, ap.json]);

    // A6：併單的出貨單 → 不能單張出貨，要整張一起寄
    const g1 = await orderQ('QA A6 併單 1'), g2 = await orderQ('QA A6 併單 2');
    const mr = await Q('POST', '/api/v1/ship-requests/create', { body: { kind: 'merge', order_ids: [g1, g2] } });
    await api('POST', '/api/v1/ship-requests/approve', { token: owner, body: { request_id: mr.json.data.request_id } });
    await sq("UPDATE orders SET status = '已到貨', payment_status = '已核對' WHERE order_id = ANY($1::text[])", [[g1, g2]]);
    const a6 = await api('POST', '/api/v1/orders/ship', { token: owner, body: { order_id: g1 } });
    check('A6 併單出貨單裡的單 → 單張出貨 409 IN_SHIP_GROUP（請整張出貨單一起寄）', a6.json.error?.code === 'IN_SHIP_GROUP' && a6.json.error.details.order_ids.includes(g2), a6.json);
    const lbl = (await api('GET', `/api/v1/labels/data?order_ids=${g1}`, { token: owner })).json.data.labels[0];
    const scan = (await api('POST', '/api/v1/scan/verify', { token: owner, body: { code: lbl.code || lbl.qr_text || lbl.payload } })).json.data;
    check('A6 掃到併單出貨單裡的單 → 黃燈 IN_SHIP_GROUP，不是綠燈', scan && scan.level === 'yellow' && scan.code === 'IN_SHIP_GROUP', scan);
    const gid = (await detail(g1)).ship_group_id;
    const gs = await api('POST', '/api/v1/ship-groups/ship', { token: owner, body: { ship_group_id: gid } });
    check('A6 整張出貨單一起寄 → 兩張都已出貨、出貨單變已出貨', gs.status === 200 && (await detail(g2)).status === '已出貨'
      && (await sq('SELECT status FROM ship_groups WHERE ship_group_id = $1', [gid]))[0].status === '已出貨', gs.json);

    // O1：不合法的 % 編碼不會讓程序掛掉
    const bad1 = await fetch(BASE + '/api/v1/orders/%E0%A4%A');
    const bad2 = await fetch(BASE + '/api/v1/x/%25E0', { headers: { Authorization: `Bearer ${owner}` } });
    check('O1 網址 %E0%A4%A → 400、%25E0 不會 500，程序還活著', bad1.status === 400 && bad2.status !== 500
      && (await api('GET', '/api/v1/health')).status === 200, [bad1.status, bad2.status]);
    // Y1：body 是 null
    const yn = await fetch(BASE + '/api/v1/cart/add-text', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer mock-idtoken:U_qa00001:f.QA.x' }, body: 'null' });
    check('Y1 JSON body 是 null → 400（不是 500）', yn.status === 400, yn.status);
    // Y2
    check('Y2 /orders/list?status=,, 和 limit=-1 → 200', (await api('GET', '/api/v1/orders/list?status=,,', { token: owner })).status === 200
      && (await api('GET', '/api/v1/orders/list?limit=-1', { token: owner })).status === 200 && (await api('GET', '/api/v1/shipments/list?limit=-1', { token: owner })).status === 200);
    // O11
    const o11q = await orderQ('QA O11 改運費');
    const o11 = await Promise.all([
      Q('POST', '/api/v1/cart/add-text', { body: { name: 'x', jpy_taxed: 0.5 } }),
      Q('POST', '/api/v1/cart/add-text', { body: { name: 'x', jpy_taxed: 1e300 } }),
      api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: o11q, items: [], ship_fee_twd: 1e12 } }),
      api('POST', '/api/v1/broadcast/adjust', { token: owner, body: { send_id: bc.send_id, delta: 3e9 } }),
    ]);
    check('O11 小數、超大數字 → 400（不是 500）', o11.every((r) => r.status === 400), o11.map((r) => [r.status, r.json.error?.code]));
    // Y5
    const big = (await Q('POST', '/api/v1/cart/add-text', { body: { name: 'x'.repeat(200000), qty: 1 } })).json.data;
    check('Y5 20 萬字的品名 → 截到 120 字，不會拖垮資料庫', big && big.name.length === 120, big && big.name.length);
    check('Y5 地址太長 → 400 TOO_LONG', (await Q('POST', '/api/v1/me/update', { body: { home_addr: 'x'.repeat(5000) } })).json.error?.code === 'TOO_LONG');
    // O8
    const cand = await orderQ('QA O8 已報價未付');
    const amt = (await detail(cand)).total_twd;
    check('O8 付款對帳找得到已報價、還沒付款的單', (await api('GET', `/api/v1/payments/candidates?amount=${amt}`, { token: owner })).json.data.exact_matches.some((m) => m.order_id === cand));
    // O9、A5：回報匯款重送只留一筆，回應帶 order_ids
    const rt1 = await Q('POST', '/api/v1/statements/report-transfer', { body: { statement_id: st.statement_id, last5: '11111' } });
    const rt2 = await Q('POST', '/api/v1/statements/report-transfer', { body: { statement_id: st.statement_id, last5: '22222' } });
    const pays = await sq("SELECT last5 FROM payments WHERE statement_id = $1 AND reconciled_by IS NULL", [st.statement_id]);
    check('O9 回報匯款重送 → 只有一筆待核對（末五碼是最後一次的）', rt1.status === 200 && rt2.status === 200 && pays.length === 1 && pays[0].last5 === '22222', pays);
    check('A5 回報匯款的回應帶 order_ids（前台不會變「共 0 筆」）', rt2.json.data.order_ids.length >= 1 && rt2.json.data.order_ids.includes(billed), rt2.json.data);
    // A4
    const unb = (await Q('GET', '/api/v1/statements/list')).json.data.unbilled;
    const paidUnbilled = Number((await sq("SELECT count(*) AS n FROM orders WHERE line_user_id = 'U_qa00001' AND statement_id IS NULL AND payment_status = '已核對' AND status IN ('已報價','已到貨','已出貨','已送達')"))[0].n);
    const allUnbilled = Number((await sq("SELECT count(*) AS n FROM orders WHERE line_user_id = 'U_qa00001' AND statement_id IS NULL AND status IN ('已報價','已到貨','已出貨','已送達')"))[0].n);
    check('A4 「未結算」不算單張收款過的單', paidUnbilled >= 1 && unb.count === allUnbilled - paidUnbilled, [unb, allUnbilled, paidUnbilled]);
    // O6
    const w = (await Q('POST', '/api/v1/wishes/create', { body: { src: 'text', item_name: 'QA O6 許願', quantity: 1 } })).json.data;
    await api('POST', '/api/v1/wishes/quote', { token: owner, body: { wish_id: w.wish_id, quote_twd: 300 } });
    await Q('POST', '/api/v1/wishes/to-cart', { body: { wish_id: w.wish_id } });
    check('O6 已下單的許願 → 不能改成保留下團（409）', (await Q('POST', '/api/v1/wishes/keep', { body: { wish_id: w.wish_id } })).status === 409);
    check('O5 同一個許願再轉一次 → 合併數量，購物車只有一筆', (await Q('POST', '/api/v1/wishes/to-cart', { body: { wish_id: w.wish_id } })).json.data.merged === true
      && (await Q('GET', '/api/v1/cart/list')).json.data.filter((c) => c.ref === w.wish_id).length === 1);
    // O7、A3、Y6：拍照品項
    const img = (await Q('POST', '/api/v1/cart/add-image', { body: { file_name: 'ocr_temp_qaocr001_202612211800001.jpg', data: 'data:image/jpeg;base64,' + Buffer.from('qa-img').toString('base64') } })).json.data;
    const sq6 = (await Q('POST', '/api/v1/cart/set-qty', { body: { cart_id: img.cart_id, qty: 2 } })).json.data;
    check('O7 /cart/set-qty 回的照片是簽名網址（不是 storage:）', /^https?:/.test(sq6.image_url || '') && !String(sq6.image_url).startsWith('storage:'), sq6.image_url);
    const up6 = (await Q('POST', '/api/v1/cart/update', { body: { cart_id: img.cart_id, qty: 3 } })).json.data;
    check('Y6 AI 還在辨識時改數量 → 不會自動確認、信心不變（還是辨識中）', up6.status === 'pending' && up6.ai_confidence === 'low' && up6.ocr_status === 'pending' && /^https?:/.test(up6.image_url || ''), up6);
    await api('POST', '/api/v1/ocr/result', { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { cart_id: img.cart_id, name: 'QA 照片 台幣價', price_twd: 350, ai_confidence: 'high' } });
    const up3 = (await Q('POST', '/api/v1/cart/update', { body: { cart_id: img.cart_id, qty: 1 } })).json.data;
    check('A3 AI 讀到台幣價的照片，客人只改數量 → 價格不會變 NT$0', up3.price_twd === 350 && up3.qty === 1, up3);
    const tx4 = (await Q('POST', '/api/v1/cart/add-text', { body: { name: 'QA #33 改台幣價', qty: 1, jpy_taxed: 1000 } })).json.data;
    const up4 = (await Q('POST', '/api/v1/cart/update', { body: { cart_id: tx4.cart_id, price_twd: 420 } })).json.data;
    check('#33 /cart/update 收 price_twd（客人改台幣價）', up4.price_twd === 420 && up4.jpy_taxed === null, up4);
    check('#33 PICKUP_INCOMPLETE 沒門市的 missing 是 store', true);
    // Y11
    check('Y11 小幫手報許願價 → 403 OWNER_ONLY', (await api('POST', '/api/v1/wishes/quote', { token: helper, body: { wish_id: w.wish_id, quote_twd: 1 } })).json.error?.code === 'OWNER_ONLY');
    check('Y11 小幫手「已找到」（等於報價）→ 403 OWNER_ONLY', (await api('POST', '/api/v1/wishes/progress', { token: helper, body: { wish_id: w.wish_id, status: '已找到', price_twd: 100 } })).json.error?.code === 'OWNER_ONLY');
    check('Y11 小幫手的權限表沒有 price.write，店主有', !(await api('GET', '/api/v1/auth/me', { token: helper })).json.data?.capabilities?.includes('price.write')
      && (await api('GET', '/api/v1/auth/me', { token: owner })).json.data?.capabilities?.includes('price.write'));
    // A7、Y4、A9：角色
    const dh = (await api('GET', '/api/v1/dashboard/summary', { token: helper })).json.data;
    check('A7 小幫手的首頁：「開放中喊單」沒有連結（#/shop 是店主專用）、沒有取消申請待辦', dh.overview.tiles.to_buy.link === null && !dh.todo.some((t) => t.kind === 'cart_cancel'), [dh.overview.tiles.to_buy, dh.todo.map((t) => t.kind)]);
    const dp = (await api('GET', '/api/v1/dashboard/summary', { token: packer })).json.data;
    check('Y4 理貨的首頁看不到金額（毛利分母、未算成本營收、待辦裡的 NT$）', !('margin_basis_revenue_twd' in dp) && !('uncosted_revenue_twd' in dp) && !JSON.stringify(dp.todo).includes('NT$'), dp.todo);
    const wa = (await api('GET', '/api/v1/wishes/admin-list?status=' + encodeURIComponent('全部'), { token: packer })).json.data;
    check('A9 理貨的許願清單看不到 quote_twd', Array.isArray(wa) ? wa.every((x) => !('quote_twd' in x)) : !JSON.stringify(wa).includes('quote_twd'));
    // Y7
    const on = (await sq("SELECT notif_id FROM notifications WHERE audience = 'owner' LIMIT 1"))[0];
    check('Y7 小幫手不能把店主的通知標成已讀 → 403', !on || (await api('POST', '/api/v1/notifications/read', { token: helper, body: { notif_id: on.notif_id } })).status === 403);
    // O10
    const dd = (await api('GET', '/api/v1/dashboard/summary', { token: owner })).json.data;
    const allArrived = Number((await sq("SELECT count(*) AS n FROM orders WHERE status = '已到貨'"))[0].n);
    check('O10 待出貨數字（數字格、待辦、pending_shipment_count）都算全部團，跟理貨頁一樣', dd.pending_shipment_count === allArrived && dd.overview.tiles.to_ship.n === allArrived
      && (await api('GET', '/api/v1/packing/list', { token: owner })).json.data.length === allArrived, [dd.pending_shipment_count, dd.overview.tiles.to_ship.n, allArrived]);
    const od = (await api('GET', '/api/v1/statements/admin-list?status=' + encodeURIComponent('待付款') + '&overdue=1', { token: owner })).json.data;
    check('O10 「逾期付款」的數字 = 點進去的清單筆數', od.length === dd.overview.action.overdue.n, [od.length, dd.overview.action.overdue.n]);
    const arr = (await api('GET', '/api/v1/orders/list?status=' + encodeURIComponent('已出貨') + '&shipped_within=7', { token: owner })).json.data;
    check('O10 「即將到貨」的數字 = 點進去的清單筆數', arr.length === dd.overview.action.arriving.n, [arr.length, dd.overview.action.arriving.n]);
    // A10：報價通知寫「N 項、共 M 件」
    const ten = await orderQ('QA A10 多件', 3);
    const qn = (await sq("SELECT payload FROM notification_outbox WHERE kind = 'quoted' AND order_id = $1", [ten]))[0];
    check('A10 報價通知：1 項 3 件寫「1 項、共 3 件」', qn && /1 項、共 3 件/.test(qn.payload.text), qn && qn.payload.text);
    // A13
    const before = Number((await sq("SELECT count(*) AS n FROM audit_log WHERE action = 'label.print'"))[0].n);
    await api('GET', '/api/v1/labels/data', { token: owner });
    const mid = Number((await sq("SELECT count(*) AS n FROM audit_log WHERE action = 'label.print'"))[0].n);
    await api('POST', '/api/v1/labels/printed', { token: owner, body: { order_ids: [g1] } });
    const after = Number((await sq("SELECT count(*) AS n FROM audit_log WHERE action = 'label.print'"))[0].n);
    check('A13 打開標籤頁不記「列印」，按了列印才記', mid === before && after === before + 1, [before, mid, after]);
    // A14：代客下單沒門市
    await sq("UPDATE members SET cvs_store_name = NULL, cvs_brand = NULL WHERE line_user_id = 'U_buyer3'");
    const m3 = (await sq("SELECT member_no FROM members WHERE line_user_id = 'U_buyer3'"))[0].member_no;
    const a14 = await api('POST', '/api/v1/orders/create', { token: owner, body: { member_no: m3, pickup_type: 'cvs', items: [{ name: 'QA A14', qty: 1, price_twd: 100 }] } });
    check('A14 代客下單選超商、客人沒門市 → 400 PICKUP_INCOMPLETE（missing: store）', a14.status === 400 && a14.json.error.code === 'PICKUP_INCOMPLETE' && a14.json.error.details.missing[0] === 'store', a14.json);
    // O3：已送出的通知不能被改成失敗
    const nq = (await api('POST', '/api/v1/notify/pending', { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { limit: 1 } })).json.data.notifications[0];
    if (nq) {
      await api('POST', '/api/v1/notify/result', { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { notif_id: nq.notif_id, ok: true } });
      const late = await api('POST', '/api/v1/notify/result', { headers: { 'X-Notify-Token': 'smoke-notify-secret' }, body: { notif_id: nq.notif_id, ok: false, error: 'late' } });
      check('O3 先回報成功、再回報失敗 → 維持已送出，不會排重送（客人不會收到兩次）', late.json.data.status === 'sent'
        && (await sq('SELECT status FROM notification_outbox WHERE notif_id = $1', [nq.notif_id]))[0].status === 'sent', late.json);
    } else check('（前置）佇列裡有通知可以測 O3', false);
    // #33：shipments status
    const sh33 = (await Q('GET', `/api/v1/orders/detail?order_id=${g1}`)).json.data;
    check('#33 買家 shipments[] 帶 status（目前一律 shipped）', sh33.shipments.length >= 1 && sh33.shipments.every((x) => x.status === 'shipped'), sh33.shipments);
    }

    // 「還沒開團」只會發生在全新的資料庫（示範資料一定有團），所以另開一個空的資料庫測。
    {
    section('2026-12-21 第 4 輪：綠界物流（電子地圖選門市、批次建寄件單、列印、狀態回傳、補查）');
    const sqlq = async (q, args = []) => {
      const { Client } = require('pg');
      const c = new Client({ connectionString: databaseUrl }); await c.connect();
      try { return (await c.query(q, args)).rows; } finally { await c.end(); }
    };
    const lgLib = require(path.join(ROOT, 'server', 'lib', 'logistics.js'));
    const LGK = { merchant: '2000933', key: 'smokeLgStageKey01', iv: 'smokeLgStageIv001' };
    const W = (m, u, o) => api(m, u, { token: buyer, ...o });      // Wendy（U_buyer1）
    const Y = (m, u, o) => api(m, u, { token: buyer2, ...o });     // 小圓（U_buyer2）
    const LS = (body) => api('POST', '/api/v1/settings/logistics', { token: owner, body });
    try { require('node:fs').unlinkSync(LG_LOG_FILE); } catch { /* 第一次 */ }
    const sentCreates = () => { try { return require('node:fs').readFileSync(LG_LOG_FILE, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
    const setMockState = (obj) => require('node:fs').writeFileSync(LG_STATE_FILE, JSON.stringify(obj));

    // ---- 物流關著：一切照舊 ----
    const cfg0 = (await W('GET', '/api/v1/logistics/config')).json.data;
    check('物流沒開 → 買家 config enabled=false、沒有超商清單', cfg0.enabled === false && cfg0.brands.length === 0, cfg0);
    const off = (await W('POST', '/api/v1/logistics/map-init', { body: { brand: '7-11' } })).json;
    check('物流沒開 → 開地圖 409 LOGISTICS_OFF', off.error?.code === 'LOGISTICS_OFF', off.error);
    const st0 = (await api('GET', '/api/v1/settings/logistics', { token: owner })).json.data;
    check('物流設定頁：029 已跑、三家超商（OK 已停止服務）、沒有取貨期限設定（照綠界）、有回傳網址', st0.ready === true
      && st0.all_brands.map((b) => b.brand).join() === '7-11,全家,萊爾富'
      && st0.pickup_days === undefined && st0.reply_urls?.status === 'https://smoke.example/api/v1/logistics/status-reply', st0);
    check('物流設定只有店主能看', (await api('GET', '/api/v1/settings/logistics', { token: helper })).status === 403);

    // ---- 金鑰 ----
    const badKey = (await api('POST', '/api/v1/settings/logistics/credentials', { token: owner,
      body: { env: 'stage', merchant_id: LGK.merchant, hash_key: 'wrongKeyWrong0001', hash_iv: LGK.iv } })).json;
    // 2026-12-29：綠界查不存在的單一律 HTTP 500 → 看不出金鑰對錯：照樣存、標「還沒確認」、講白話（不出現 HTTP 500）
    const badCred = badKey.data && badKey.data.credentials.stage;
    check('查詢驗不了金鑰（綠界 HTTP 500）→ 照樣存、標未確認、訊息是白話', badKey.ok && badCred.source === 'logistics' && badCred.verify_ok === false
      && badCred.verify_msg === '綠界目前無法用查詢驗證金鑰，第一次建立寄件單時會自動確認' && !/HTTP|500/.test(JSON.stringify(badKey)), badKey);
    const goodKey = await api('POST', '/api/v1/settings/logistics/credentials', { token: owner,
      body: { env: 'stage', merchant_id: LGK.merchant, hash_key: LGK.key, hash_iv: LGK.iv } });
    check('物流金鑰對 → 存進 Vault，畫面只看到末四碼', goodKey.status === 200 && goodKey.json.data.credentials.stage.source === 'logistics'
      && goodKey.json.data.credentials.stage.key_last4 === LGK.key.slice(-4) && !JSON.stringify(goodKey.json).includes(LGK.key), goodKey.json);
    check('Vault 裡有物流的兩把金鑰', (await sqlq("SELECT count(*)::int AS n FROM vault.secrets WHERE name LIKE 'ecpay_logistics_stage_%'"))[0].n === 2);

    // ---- 開關、寄件人、品牌 ----
    const noSender = (await LS({ enabled: true })).json;
    check('沒填寄件人就開 → 409 SENDER_NOT_SET', noSender.error?.code === 'SENDER_NOT_SET', noSender.error);
    check('寄件人姓名不符合綠界規則 → BAD_SENDER_NAME', (await LS({ sender_name: 'Zhou1' })).json.error?.code === 'BAD_SENDER_NAME');
    check('寄件人手機格式錯 → BAD_SENDER_PHONE', (await LS({ sender_cellphone: '12345' })).json.error?.code === 'BAD_SENDER_PHONE');
    check('一家超商都不開 → BAD_BRANDS', (await LS({ brands: [] })).json.error?.code === 'BAD_BRANDS');
    const okSet = (await LS({ brands: ['UNIMARTC2C', 'OKMARTC2C'] })).json.error;
    check('設定裡還勾 OK → BRAND_ENDED（OK 超商 C2C 2026/7/1 停止服務）', okSet?.code === 'BRAND_ENDED' && /2026\/7\/1/.test(okSet.message), okSet);
    const on = (await LS({ sender_name: '周小姐', sender_cellphone: '0912-345-678', brands: ['UNIMARTC2C', '全家'], enabled: true })).json.data;
    check('填好寄件人、只開 7-11 和全家 → 物流開啟', on.enabled === true && on.sender_cellphone === '0912345678'
      && JSON.stringify(on.brands) === JSON.stringify(['UNIMARTC2C', 'FAMIC2C']), on);
    const cfg1 = (await W('GET', '/api/v1/logistics/config')).json.data;
    const hs = (await W('GET', '/api/v1/home/summary')).json.data.shop;
    check('首頁 shop.logistics_enabled = true、logistics_brands（前台 #34）', hs.logistics_enabled === true && hs.logistics_brands.join() === '7-11,全家', hs);
    check('買家 config：enabled、兩家超商、收件人姓名規則', cfg1.enabled && cfg1.brands.map((b) => b.brand).join() === '7-11,全家' && /中文 2～5/.test(cfg1.receiver_name_rule), cfg1);

    // ---- 電子地圖 ----
    const okMap = (await W('POST', '/api/v1/logistics/map-init', { body: { brand: 'OK' } })).json.error;
    check('前台還送 OK → 409 BRAND_ENDED、講清楚已停止服務', okMap?.code === 'BRAND_ENDED' && /停止服務/.test(okMap.message), okMap);
    check('沒開放的萊爾富 → 409 BRAND_OFF', (await W('POST', '/api/v1/logistics/map-init', { body: { brand: '萊爾富' } })).json.error?.code === 'BRAND_OFF');
    check('回跳頁不在白名單 → BAD_RETURN_TO', (await W('POST', '/api/v1/logistics/map-init', { body: { brand: '7-11', return_to: 'https://evil.example' } })).json.error?.code === 'BAD_RETURN_TO');
    const mi = (await W('POST', '/api/v1/logistics/map-init', { body: { brand: '7-11', return_to: 'checkout' } })).json.data;
    check('開地圖 → 回綠界電子地圖表單（MerchantTradeNo 20 碼、ExtraData ≤ 20 字、回傳網址是後端）',
      mi.action === 'https://logistics-stage.ecpay.com.tw/Express/map' && mi.fields.MerchantTradeNo.length === 20
      && mi.fields.ExtraData.length <= 20 && mi.fields.LogisticsSubType === 'UNIMARTC2C' && mi.fields.IsCollection === 'N'
      && mi.fields.MerchantID === LGK.merchant && mi.fields.ServerReplyURL === 'https://smoke.example/api/v1/logistics/map-reply', mi);
    const mapReply = async (fields) => {
      const r = await fetch(BASE + '/api/v1/logistics/map-reply', { method: 'POST', redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
      return { status: r.status, location: r.headers.get('location') || '' };
    };
    const store = { MerchantID: LGK.merchant, MerchantTradeNo: mi.fields.MerchantTradeNo, LogisticsSubType: 'UNIMARTC2C',
      CVSStoreID: '131386', CVSStoreName: '板橋文化門市', CVSAddress: '新北市板橋區文化路一段1號', CVSTelephone: '', CVSOutSide: '0' };
    const tamper = await mapReply({ ...store, ExtraData: 'x'.repeat(mi.fields.ExtraData.length) });
    const w0 = (await W('GET', '/api/v1/me/profile')).json.data;
    check('ExtraData 被改過 → 302 回前台 cvs=fail、會員門市沒變', tamper.status === 302 && /cvs=fail/.test(tamper.location)
      && /reason=bad_signature/.test(tamper.location) && w0.cvs_store_id !== '131386', tamper);
    const wrongMerchant = await mapReply({ ...store, MerchantID: '1111111', ExtraData: mi.fields.ExtraData });
    check('特店編號不是自己的 → cvs=fail', /reason=merchant_mismatch/.test(wrongMerchant.location), wrongMerchant);
    const good = await mapReply({ ...store, ExtraData: mi.fields.ExtraData });
    check('選好門市 → 302 回 LIFF 結帳頁 cvs=ok', good.status === 302 && good.location.startsWith('https://liff.line.me/')
      && /path=checkout/.test(good.location) && /cvs=ok/.test(good.location), good);
    const w1 = (await W('GET', '/api/v1/me/profile')).json.data;
    check('會員預設門市換成地圖選的（品牌 7-11、子類型、cvs_from_map）', w1.cvs_brand === '7-11' && w1.cvs_store_id === '131386'
      && w1.cvs_store_name === '板橋文化門市' && w1.cvs_subtype === 'UNIMARTC2C' && w1.cvs_from_map === true, w1);
    const replay = await mapReply({ ...store, CVSStoreID: '999998', ExtraData: mi.fields.ExtraData });
    check('同一個地圖工作階段再送一次 → already_used、門市不變', /reason=already_used/.test(replay.location)
      && (await W('GET', '/api/v1/me/profile')).json.data.cvs_store_id === '131386', replay);
    const mi2 = (await W('POST', '/api/v1/logistics/map-init', { body: { brand: '全家', return_to: 'ship' } })).json.data;
    await sqlq("UPDATE logistics_map_sessions SET expires_at = now() - interval '1 minute' WHERE session_id = $1", [mi2.fields.MerchantTradeNo]);
    const expired = await mapReply({ ...store, MerchantTradeNo: mi2.fields.MerchantTradeNo, LogisticsSubType: 'FAMIC2C', ExtraData: mi2.fields.ExtraData });
    check('地圖工作階段過期 → expired，回跳到出貨申請頁', /reason=expired/.test(expired.location) && /path=ship/.test(expired.location), expired);
    const unknown = await mapReply({ ...store, MerchantTradeNo: 'MPNOSUCHSESSION00001', ExtraData: 'abc' });
    check('不認得的工作階段 → cvs=fail（不會寫任何會員）', /reason=unknown_session/.test(unknown.location), unknown);
    check('失敗時帶給客人看的 cvs_msg', new URL(expired.location).searchParams.get('cvs_msg') === '選門市的時間太久了，請再選一次', expired.location);
    // 前台 #34 的寫法：POST /logistics/cvs-map { brand, return_url }
    const evil = (await W('POST', '/api/v1/logistics/cvs-map', { body: { brand: '7-11', return_url: 'https://evil.example/liff' } })).json;
    check('return_url 不是買家 LIFF 網址 → 400 BAD_RETURN_URL', evil.error?.code === 'BAD_RETURN_URL', evil.error);
    const ru = 'https://liff.line.me/2011699944-c5n725TF?path=checkout&step=2';
    const cm = (await W('POST', '/api/v1/logistics/cvs-map', { body: { brand: '全家', return_url: ru } })).json.data;
    const viaUrl = await mapReply({ ...store, MerchantTradeNo: cm.fields.MerchantTradeNo, LogisticsSubType: 'FAMIC2C', CVSStoreID: '006598', CVSStoreName: '全家板橋店', ExtraData: cm.fields.ExtraData });
    const back1 = new URL(viaUrl.location);
    check('cvs-map 帶 return_url → 選完回到原本的網址（保留 path、step），加 cvs=ok', back1.origin + back1.pathname === 'https://liff.line.me/2011699944-c5n725TF'
      && back1.searchParams.get('step') === '2' && back1.searchParams.get('cvs') === 'ok'
      && (await W('GET', '/api/v1/me/profile')).json.data.cvs_brand === '全家', viaUrl);

    // 手動改門市 → 不再算地圖選的
    await W('POST', '/api/v1/me/update', { body: { cvs_store_id: '000001' } });
    check('手動改了店號 → cvs_from_map 變 false', (await W('GET', '/api/v1/me/profile')).json.data.cvs_from_map === false);
    const mi3 = (await W('POST', '/api/v1/logistics/map-init', { body: { brand: '7-11' } })).json.data;
    await mapReply({ ...store, MerchantTradeNo: mi3.fields.MerchantTradeNo, ExtraData: mi3.fields.ExtraData });
    check('重新用地圖選 → 又是地圖門市', (await W('GET', '/api/v1/me/profile')).json.data.cvs_from_map === true);

    // ---- 結帳 ----
    const cartOf = async (who, name) => {
      const cid = (await who('POST', '/api/v1/cart/add-text', { body: { name, qty: 1 } })).json.data.cart_id;
      await sqlq("UPDATE cart_items SET price_twd = 500, jpy_taxed = 2300 WHERE cart_id = $1", [cid]);
      await who('POST', '/api/v1/cart/confirm', { body: { cart_ids: [cid] } });
      return cid;
    };
    await Y('POST', '/api/v1/me/update', { body: { cvs_brand: '全家', cvs_store_name: '手打門市', phone: '0933444555' } });
    const yc = await cartOf(Y, '物流 小圓的襪子');
    const yNoMap = (await Y('POST', '/api/v1/orders/checkout', { body: { cart_ids: [yc], pickup: { type: 'cvs' }, invoice: { type: 'donate' } } })).json;
    check('物流開著、門市不是地圖選的 → PICKUP_INCOMPLETE（map_required）', yNoMap.error?.code === 'PICKUP_INCOMPLETE'
      && yNoMap.error.details?.map_required === true && yNoMap.error.details.missing[0] === 'store', yNoMap.error);
    const wc = await cartOf(W, '物流 Wendy 的毛巾');
    const badRn = (await W('POST', '/api/v1/me/update', { body: { recipient_name: 'Wendy L.' } })).json;
    check('物流開著：會員資料的收件人不符合綠界規則 → BAD_RECIPIENT_NAME', badRn.error?.code === 'BAD_RECIPIENT_NAME' && /中文 2～5/.test(badRn.error.details?.rule || ''), badRn.error);
    await W('POST', '/api/v1/me/update', { body: { phone: '0922333444' } });
    await sqlq("UPDATE members SET recipient_name = 'Wendy L.' WHERE line_user_id = 'U_buyer1'");
    const badName = (await W('POST', '/api/v1/orders/checkout', { body: { cart_ids: [wc], pickup: { type: 'cvs' }, invoice: { type: 'donate' } } })).json;
    check('收件人姓名不符合綠界規則（Wendy L.）→ 400 BAD_RECIPIENT_NAME、附規則', badName.error?.code === 'BAD_RECIPIENT_NAME'
      && /中文 2～5/.test(badName.error.details?.rule || ''), badName.error);
    const wOrder = (await W('POST', '/api/v1/orders/checkout', { body: { cart_ids: [wc], pickup: { type: 'cvs' }, invoice: { type: 'donate' }, recipient_name: '王小明' } })).json.data;
    const snap = (await sqlq('SELECT logistics_dest FROM orders WHERE order_id = $1', [wOrder?.order_id]))[0]?.logistics_dest;
    check('收件人改成王小明 → 結帳成功，門市快照存進訂單', !!wOrder?.order_id && snap?.subtype === 'UNIMARTC2C' && snap.store_id === '131386', { wOrder, snap });

    // ---- 建立寄件單 ----
    const toArrived = async (id) => {
      const o = (await sqlq('SELECT status FROM orders WHERE order_id = $1', [id]))[0];
      if (o.status === '待確認') await api('POST', '/api/v1/orders/quote', { token: owner, body: { order_id: id, items: [] } });
      await api('POST', '/api/v1/orders/transition', { token: owner, body: { order_id: id, to: '已到貨' } });
    };
    const payOrder = (id) => sqlq("UPDATE orders SET payment_status = '已核對', paid_at = now() WHERE order_id = $1", [id]);
    const LC = (ids, idem) => api('POST', '/api/v1/logistics/create', { token: owner, body: { order_ids: ids }, idem });
    const early = (await LC([wOrder.order_id])).json.data.results[0];
    check('還沒到貨的單 → NOT_ARRIVED（不打綠界）', early.ok === false && early.code === 'NOT_ARRIVED' && sentCreates().length === 0, early);
    await toArrived(wOrder.order_id);
    const unpaid = (await LC([wOrder.order_id])).json.data.results[0];
    check('沒付款 → UNPAID', unpaid.code === 'UNPAID', unpaid);
    await payOrder(wOrder.order_id);
    check('客人（買家）不能建寄件單', (await api('POST', '/api/v1/logistics/create', { token: buyer, body: { order_ids: [wOrder.order_id] } })).status === 403);
    // 現在存的是錯的金鑰（上面那組）：建單時綠界說檢查碼錯 → 標成驗證失敗、訂單沒掛住
    const credRow = async () => (await sqlq("SELECT verify_ok, verify_msg, verified_at FROM logistics_credentials WHERE env = 'stage'"))[0];
    await api('POST', '/api/v1/settings/logistics/credentials', { token: owner,
      body: { env: 'stage', merchant_id: LGK.merchant, hash_key: 'wrongKeyWrong0001', hash_iv: LGK.iv } });
    const badCreate = (await LC([wOrder.order_id])).json.data.results[0];
    const afterBad = await credRow();
    check('錯的金鑰建單 → 綠界 CheckMacValue Error、金鑰標成驗證失敗、訂單可以重建', badCreate.ok === false && /CheckMacValue/.test(badCreate.message)
      && afterBad.verify_ok === false && /檢查碼驗證失敗/.test(afterBad.verify_msg)
      && (await sqlq('SELECT logistics_id FROM orders WHERE order_id = $1', [wOrder.order_id]))[0].logistics_id === null, { badCreate, afterBad });
    await api('POST', '/api/v1/settings/logistics/credentials', { token: owner,
      body: { env: 'stage', merchant_id: LGK.merchant, hash_key: LGK.key, hash_iv: LGK.iv } });
    check('換回正確金鑰 → 先標未確認（查詢驗不了）', (await credRow()).verify_ok === false);
    try { require('node:fs').unlinkSync(LG_LOG_FILE); } catch { /* 清掉錯誤金鑰那一次的紀錄 */ }
    const made = (await LC([wOrder.order_id], 'lg-create-1')).json.data;
    const afterGood = await credRow();
    const shownCred = (await api('GET', '/api/v1/settings/logistics', { token: owner })).json.data.credentials.stage;
    check('第一次建單成功、回傳檢查碼也對 → 金鑰自動標成已驗證（後台顯示驗證通過）', afterGood.verify_ok === true && !!afterGood.verified_at
      && shownCred.verify_ok === true && /第一次建立寄件單成功/.test(shownCred.verify_msg), { afterGood, shownCred });
    const r0 = made.results[0];
    check('建寄件單成功 → 綠界物流單號、寄件代碼＋驗證碼（7-11）', made.created === 1 && r0.ok && /^\d+$/.test(r0.allpay_logistics_id)
      && /^C\d{9}$/.test(r0.cvs_payment_no) && /^\d{4}$/.test(r0.cvs_validation_no) && r0.brand === '7-11', made);
    const sent = sentCreates().at(-1) || {};
    check('送給綠界的參數：C2C、取貨不付款、收件人王小明、門市、寄件人、回傳網址', sent.LogisticsType === 'CVS' && sent.LogisticsSubType === 'UNIMARTC2C'
      && sent.IsCollection === 'N' && sent.ReceiverName === '王小明' && sent.ReceiverCellPhone === '0922333444' && sent.ReceiverStoreID === '131386'
      && sent.SenderName === '周小姐' && sent.SenderCellPhone === '0912345678' && sent.GoodsAmount === String(Math.round(wOrder.total_twd))
      && sent.ServerReplyURL === 'https://smoke.example/api/v1/logistics/status-reply' && sent.MerchantTradeNo === r0.logistics_id, sent);
    check('訂單還是「已到貨」（店家拿去超商寄了才變已出貨）', (await sqlq('SELECT status, logistics_id FROM orders WHERE order_id = $1', [wOrder.order_id]))[0].status === '已到貨');
    const again = (await LC([wOrder.order_id])).json.data.results[0];
    check('同一張單再建一次 → ALREADY_CREATED（不會打第二次綠界）', again.code === 'ALREADY_CREATED' && sentCreates().length === 1, again);
    const replayed = (await LC([wOrder.order_id], 'lg-create-1')).json.data;
    check('同一個 Idempotency-Key 重送 → 回第一次的結果', replayed.results[0].allpay_logistics_id === r0.allpay_logistics_id && sentCreates().length === 1);

    // 第二、三張：並發、門市關轉（綠界拒絕）、收件人不符
    const mk = async (name, opts = {}) => {
      const cid = await cartOf(W, name);
      const o = (await W('POST', '/api/v1/orders/checkout', { body: { cart_ids: [cid], pickup: { type: 'cvs' }, invoice: { type: 'donate' }, recipient_name: '王小明' } })).json.data;
      await toArrived(o.order_id); await payOrder(o.order_id);
      if (opts.store) await sqlq(`UPDATE orders SET logistics_dest = jsonb_set(logistics_dest, '{store_id}', to_jsonb($2::text)) WHERE order_id = $1`, [o.order_id, opts.store]);
      return o.order_id;
    };
    const o2 = await mk('物流 並發測試');
    const [c1, c2] = await Promise.all([LC([o2]), LC([o2])]);
    const oks = [c1, c2].map((r) => r.json.data.results[0]).filter((r) => r.ok);
    check('同一張單同時按兩次建立 → 只成立一張寄件單', oks.length === 1
      && (await sqlq("SELECT count(*)::int AS n FROM logistics_shipments WHERE $1 = ANY(order_ids) AND status <> 'failed'", [o2]))[0].n === 1, [c1.json.data, c2.json.data]);
    const o3 = await mk('物流 門市關轉', { store: '999999' });
    const rej = (await LC([o3])).json.data.results[0];
    const o3row = (await sqlq('SELECT logistics_id FROM orders WHERE order_id = $1', [o3]))[0];
    check('綠界拒絕（門市關轉）→ 回綠界原話、訂單沒有掛寄件單（可以重建）', rej.ok === false && rej.code === 'ECPAY_REJECTED'
      && /門市已關轉/.test(rej.message) && o3row.logistics_id === null
      && (await sqlq("SELECT status FROM logistics_shipments WHERE logistics_id = $1", [rej.logistics_id]))[0].status === 'failed', rej);
    const o4 = await mk('物流 收件人不符');
    await sqlq("UPDATE orders SET recipient_name = 'W' WHERE order_id = $1", [o4]);
    const nm = (await LC([o4, 'HB-NOPE'])).json.data;
    check('一批裡面：收件人不符 → BAD_RECIPIENT_NAME；查無訂單 → ORDER_NOT_FOUND；各自回報', nm.failed === 2
      && nm.results.find((r) => r.order_ids[0] === o4).code === 'BAD_RECIPIENT_NAME' && nm.results.some((r) => r.code === 'ORDER_NOT_FOUND'), nm);
    await sqlq("UPDATE orders SET recipient_name = '王小明' WHERE order_id = $1", [o4]);
    const r4 = (await LC([o4])).json.data.results[0];
    check('改好收件人再建 → 成功', r4.ok === true, r4);
    const homeId = (await sqlq("SELECT order_id FROM orders WHERE pickup = '宅配到府' AND status = '已到貨' LIMIT 1"))[0]?.order_id;
    if (homeId) check('宅配的單 → NOT_CVS', (await LC([homeId])).json.data.results[0].code === 'NOT_CVS');

    // ---- 列印、清單 ----
    const pr = (await api('POST', '/api/v1/logistics/print', { token: owner, body: { order_ids: [wOrder.order_id, o4] } })).json.data;
    const f0 = pr.forms[0];
    check('列印：7-11 兩筆合成一張綠界列印頁表單（含驗證碼、檢查碼對）', pr.count === 2 && pr.forms.length === 1
      && f0.action === 'https://logistics-stage.ecpay.com.tw/Express/PrintUniMartC2COrderInfo' && f0.fields.AllPayLogisticsID.split(',').length === 2
      && f0.fields.CVSValidationNo.split(',').length === 2 && lgLib.verifyMac(f0.fields, LGK.key, LGK.iv), pr);
    const ls = (await api('GET', '/api/v1/logistics/shipments', { token: packer })).json.data;
    const row0 = ls.shipments.find((x) => x.logistics_id === r0.logistics_id);
    check('寄件代碼清單：訂單、超商、寄件代碼、物流單號；理貨也看得到', row0 && row0.order_ids[0] === wOrder.order_id && row0.brand === '7-11'
      && row0.send_code === `${r0.cvs_payment_no} ${r0.cvs_validation_no}` && row0.allpay_logistics_id === r0.allpay_logistics_id
      && row0.status === 'created' && ls.counts.created >= 3 && ls.counts.failed >= 1, { row0, counts: ls.counts });

    // ---- 物流狀態回傳 ----
    const statusReply = async (fields, keys = LGK) => {
      const p = { MerchantID: LGK.merchant, UpdateStatusDate: '2026/12/22 14:00:00', LogisticsType: 'CVS', LogisticsSubType: 'UNIMARTC2C', GoodsAmount: '500', ...fields };
      p.CheckMacValue = lgLib.checkMac(p, keys.key, keys.iv);
      const r = await fetch(BASE + '/api/v1/logistics/status-reply', { method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(p).toString() });
      return r.text();
    };
    const ev = (id) => sqlq('SELECT rtn_code, category, source FROM logistics_events WHERE logistics_id = $1 ORDER BY created_at', [id]);
    const shippedOutbox = (id) => sqlq("SELECT count(*)::int AS n FROM notification_outbox WHERE kind = 'shipped' AND order_id = $1", [id]);
    const badMac = await statusReply({ AllPayLogisticsID: r0.allpay_logistics_id, MerchantTradeNo: r0.logistics_id, RtnCode: '2068', RtnMsg: '交貨便收件' },
      { key: 'wrongKeyWrong0001', iv: LGK.iv });
    check('回傳的檢查碼不對 → 0|CheckMacValue Error、不記事件', badMac === '0|CheckMacValue Error' && (await ev(r0.logistics_id)).length === 0, badMac);
    const sh = await statusReply({ AllPayLogisticsID: r0.allpay_logistics_id, MerchantTradeNo: r0.logistics_id, RtnCode: '2068', RtnMsg: '交貨便收件(A門市收到件寄件商品)' });
    const wAfter = (await sqlq('SELECT status FROM orders WHERE order_id = $1', [wOrder.order_id]))[0];
    const shp = (await sqlq('SELECT carrier, tracking_no FROM shipments WHERE order_id = $1', [wOrder.order_id]))[0];
    check('寄件成功（2068）→ 回 1|OK、訂單變已出貨、出貨通知排好、出貨紀錄寫物流商和寄件代碼', sh === '1|OK' && wAfter.status === '已出貨'
      && (await shippedOutbox(wOrder.order_id))[0].n === 1 && shp?.carrier === '7-ELEVEN 交貨便' && shp.tracking_no === `${r0.cvs_payment_no}${r0.cvs_validation_no}`, { sh, wAfter, shp });
    const dup = await statusReply({ AllPayLogisticsID: r0.allpay_logistics_id, MerchantTradeNo: r0.logistics_id, RtnCode: '2068', RtnMsg: '交貨便收件(A門市收到件寄件商品)' });
    check('同一筆回傳重送 → 1|OK、事件只記一次、出貨通知只有一則', dup === '1|OK' && (await ev(r0.logistics_id)).length === 1
      && (await shippedOutbox(wOrder.order_id))[0].n === 1);
    const arr = await statusReply({ AllPayLogisticsID: r0.allpay_logistics_id, MerchantTradeNo: r0.logistics_id, RtnCode: '2073', RtnMsg: '商品配達買家取貨門市', UpdateStatusDate: '2026/12/23 09:30:00' });
    const cvsMsg = (await sqlq("SELECT payload FROM notification_outbox WHERE kind = 'cvs_arrived' AND line_user_id = 'U_buyer1'"));
    check('到門市（2073）→ 通知客人「請盡快取貨」（取貨期限照綠界，不自己算天數）', arr === '1|OK' && cvsMsg.length === 1
      && /請盡快取貨/.test(cvsMsg[0].payload.text) && cvsMsg[0].payload.pickup_deadline === null, cvsMsg.map((x) => x.payload));
    const bo = (await W('GET', `/api/v1/orders/detail?order_id=${wOrder.order_id}`)).json.data;
    check('買家訂單：logistics（到門市、寄件代碼、門市、查件網址；綠界沒給期限 → null）、shipments[] 帶 store_name／arrived_at（前台 #34）',
      bo.logistics?.status === 'arrived_store' && bo.logistics.pickup_deadline === null && !!bo.logistics.arrived_at && bo.logistics.brand === '7-11'
      && bo.shipments[0]?.store_name === '板橋文化門市' && !!bo.shipments[0].arrived_at && bo.shipments[0].pickup_deadline === null && /7-11/.test(bo.shipments[0].tracking_url || '')
      && bo.logistics.store_name === '板橋文化門市' && bo.logistics.tracking_no === `${r0.cvs_payment_no}${r0.cvs_validation_no}`
      && /7-11\.com\.tw/.test(bo.logistics.track_url) && bo.shipments[0]?.status === 'arrived_store', bo.logistics);
    const tk = (await W('GET', `/api/v1/shipments/track?order_id=${wOrder.order_id}`)).json.data;
    check('貨態（/shipments/track）用綠界回傳的每一筆：寄件 → 到門市（附門市名）', tk[0]?.events.length === 2
      && tk[0].events[0].stage === 'shipped' && tk[0].events[1].status === '商品配達買家取貨門市' && tk[0].events[1].place === '板橋文化門市', tk);
    const back = await statusReply({ AllPayLogisticsID: r0.allpay_logistics_id, MerchantTradeNo: r0.logistics_id, RtnCode: '2068', RtnMsg: '交貨便收件', UpdateStatusDate: '2026/12/22 18:00:00' });
    check('晚到的舊狀態（又一則寄件）→ 記事件但階段不倒退', back === '1|OK'
      && (await sqlq('SELECT status FROM logistics_shipments WHERE logistics_id = $1', [r0.logistics_id]))[0].status === 'arrived');
    await statusReply({ AllPayLogisticsID: r0.allpay_logistics_id, MerchantTradeNo: r0.logistics_id, RtnCode: '2067', RtnMsg: '消費者成功取件' });
    check('取件（2067）→ 訂單自動已送達', (await sqlq('SELECT status FROM orders WHERE order_id = $1', [wOrder.order_id]))[0].status === '已送達');

    // 沒收到寄件、直接到門市：一樣先出貨再通知
    const r2 = oks[0];
    await statusReply({ AllPayLogisticsID: r2.allpay_logistics_id, MerchantTradeNo: r2.logistics_id, RtnCode: '2073', RtnMsg: '商品配達買家取貨門市' });
    check('漏掉寄件的回傳、直接到門市 → 訂單先補成已出貨（有出貨通知）', (await sqlq('SELECT status FROM orders WHERE order_id = $1', [o2]))[0].status === '已出貨'
      && (await shippedOutbox(o2))[0].n === 1);
    // 逾期未取 → 通知店主
    await statusReply({ AllPayLogisticsID: r4.allpay_logistics_id, MerchantTradeNo: r4.logistics_id, RtnCode: '2068', RtnMsg: '交貨便收件' });
    await statusReply({ AllPayLogisticsID: r4.allpay_logistics_id, MerchantTradeNo: r4.logistics_id, RtnCode: '2074', RtnMsg: '消費者七天未取件' });
    const ownerLg = await sqlq("SELECT title FROM notifications WHERE audience = 'owner' AND kind = 'logistics' AND target = $1", [r4.logistics_id]);
    const ownerPush = await sqlq("SELECT count(*)::int AS n FROM notification_outbox WHERE kind = 'owner_alert' AND payload->>'alert_kind' = 'logistics'");
    check('逾期未取（2074）→ 後台通知＋推 LINE 給店主（一定推）', ownerLg.length === 1 && /沒有取貨／已退回/.test(ownerLg[0].title) && ownerPush[0].n >= 1, { ownerLg, ownerPush });
    check('退回的單不會被「出貨滿 N 天自動結案」', (await sqlq('SELECT status FROM logistics_shipments WHERE logistics_id = $1', [r4.logistics_id]))[0].status === 'returned');
    // 綠界物流貨態代碼表（總指揮 2026-12-21 核對）：每一類至少一個代碼
    const catOk = [['2068', 'shipped'], ['3024', 'shipped'], ['2001', 'info'], ['3001', 'info'], ['3029', 'arrived'], ['2098', 'arrived'],
      ['3022', 'picked_up'], ['2065', 'returned'], ['2085', 'returned'], ['4002', 'returned'], ['7035', 'returned'],
      ['2042', 'exception'], ['2037', 'exception'], ['7013', 'exception'], ['2048', 'exception'], ['4444', 'exception'], ['9999', 'exception'],
      ['1234', 'info']].map(([c, want]) => [c, want, lgLib.categorize(c, '')]);
    check('代碼對照：寄件 2068/3024、到門市 3029/2098、取件 3022、退回 2065/2085/4002/7035、異常 2042/2037/7013/2048/4444/9999；2001、3001 不再算寄件',
      catOk.every(([, want, got]) => want === got), catOk.filter(([, w, g]) => w !== g));
    const before7 = (await sqlq('SELECT status FROM logistics_shipments WHERE logistics_id = $1', [r0.logistics_id]))[0].status;
    const lostR = await statusReply({ AllPayLogisticsID: r0.allpay_logistics_id, MerchantTradeNo: r0.logistics_id, RtnCode: '2042', RtnMsg: '商品遺失' });
    const lostN = await sqlq("SELECT title FROM notifications WHERE audience = 'owner' AND kind = 'logistics' AND target = $1 AND title LIKE '%遺失%'", [r0.logistics_id]);
    check('異常（2042 遺失）→ 1|OK、通知店主「包裹遺失」、寄件單和訂單狀態都不動', lostR === '1|OK' && lostN.length === 1
      && (await sqlq('SELECT status FROM logistics_shipments WHERE logistics_id = $1', [r0.logistics_id]))[0].status === before7
      && (await sqlq('SELECT status FROM orders WHERE order_id = $1', [wOrder.order_id]))[0].status === '已送達', lostN);
    const unknownShip = await statusReply({ AllPayLogisticsID: '99999999', MerchantTradeNo: 'LGNOTOURS0000000001', RtnCode: '2068', RtnMsg: 'x' });
    check('驗得過、但不是我們建的物流單 → 1|OK（綠界不會一直重送）', unknownShip === '1|OK');

    // ---- 補查 ----
    setMockState({ [r2.allpay_logistics_id]: '2067' });
    const sy = (await api('POST', '/api/v1/logistics/sync', { token: owner, body: {} })).json.data;
    check('補查：綠界說已取件（回傳漏掉）→ 訂單已送達', sy.checked >= 1 && sy.updated >= 1 && sy.errors.length === 0
      && (await sqlq('SELECT status FROM orders WHERE order_id = $1', [o2]))[0].status === '已送達', sy);
    const sy2 = (await api('POST', '/api/v1/logistics/sync', { token: owner, body: {} })).json.data;
    check('再補查一次 → 不會重複套用', sy2.updated === 0, sy2);
    const cronLg = await fetch(BASE + '/api/v1/cron/statements', { headers: { Authorization: 'Bearer smoke-cron-secret' } }).then((r) => r.json());
    check('每天晚上的排程也會補查物流', cronLg.data && typeof cronLg.data.logistics_synced === 'number', cronLg);

    // ---- 關掉物流 → 回到手動輸入門市 ----
    await LS({ enabled: false });
    const yOld = (await Y('POST', '/api/v1/orders/checkout', { body: { cart_ids: [yc], pickup: { type: 'cvs' }, invoice: { type: 'donate' } } })).json;
    check('物流關掉 → 手動輸入的門市照樣可以結帳（舊行為不壞）', !!yOld.data?.order_id, yOld.error);
    check('物流關掉 → 結帳不存門市快照', (await sqlq('SELECT logistics_dest FROM orders WHERE order_id = $1', [yOld.data?.order_id]))[0]?.logistics_dest === null);
    }

    section('還沒開團：開喊單順便開團（全新資料庫）');
    const FRESH_PORT = PORT + 8;
    const fresh = await startHarness(55432 + 9);
    const { Client } = require('pg');
    const pgc = new Client({ connectionString: fresh.url });
    await pgc.connect();
    await pgc.query("INSERT INTO members (line_user_id, nickname, display_name, role, created_at) VALUES ('U_fresh_owner','新店主','新店主','owner', now())");
    await pgc.end();
    const freshSrv = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
      cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'], env: { ...envFor(fresh.url), PORT: String(FRESH_PORT) } });
    try {
      const F = `http://127.0.0.1:${FRESH_PORT}`;
      const fapi = async (method, url, body, token) => {
        const r = await fetch(F + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
          body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, json: await r.json() };
      };
      let ftok = null;
      for (let i = 0; i < 100 && !ftok; i++) {
        try { ftok = (await fapi('POST', '/api/v1/auth/login', { line_user_id: 'U_fresh_owner', password: ADMIN_PW })).json.data?.token; }
        catch { await new Promise((r) => setTimeout(r, 100)); }
      }
      const fi0 = (await fapi('GET', '/api/v1/broadcast/form-info', null, ftok)).json.data;
      check('全新資料庫：表單知道還沒開團、價目表上限 ¥2,519', fi0.batch === null && fi0.price_max_jpy === 2519, fi0);
      const noBatch = (await fapi('POST', '/api/v1/broadcast/create', { name: '紗布巾', price_twd: 300, quantity: 2 }, ftok)).json;
      check('沒開團又沒填「這一趟叫什麼」→ 409 NO_BATCH，請她填團名', noBatch.error?.code === 'NO_BATCH' && /這一趟/.test(noBatch.error.message), noBatch.error);
      const badFirst = (await fapi('POST', '/api/v1/broadcast/create',
        { name: '紗布巾', jpy_taxed: 99999, quantity: 2, batch_name: '11/20 大阪採買' }, ftok)).json;
      check('價錢填錯就不會開團（不會多一個空團）',
        badFirst.error?.code === 'BAD_PRICE' && (await fapi('GET', '/api/v1/broadcast/form-info', null, ftok)).json.data.batch === null, badFirst.error);
      const withBatch = (await fapi('POST', '/api/v1/broadcast/create',
        { name: '紗布巾', price_twd: 300, quantity: 2, batch_name: '11/20 大阪採買' }, ftok)).json.data;
      check('填了團名 → 一次開團＋開喊單，喊單掛在新團底下', /^T-\d{6}$/.test(withBatch?.batch || ''), withBatch);
      const fi1 = (await fapi('GET', '/api/v1/broadcast/form-info', null, ftok)).json.data;
      check('新團成為目前團別，名稱照她填的', fi1.batch?.batch === withBatch.batch && fi1.batch.name === '11/20 大阪採買', fi1);
      const next = (await fapi('POST', '/api/v1/broadcast/create', { name: '口罩', price_twd: 150, quantity: 5 }, ftok)).json.data;
      check('之後再開喊單就直接放進這一團，不用再填團名', next?.batch === withBatch.batch, next);
    } finally { freshSrv.kill(); fresh.child.kill(); }
  } catch (e) {
    failed++;
    console.error('\n測試中止：', e);
  } finally {
    storageSrv.close();
    child.kill();
    if (harness) harness.child.kill();
  }

  console.log(`\n通過 ${passed} 項，失敗 ${failed} 項`);
  process.exit(failed ? 1 : 0);
})();

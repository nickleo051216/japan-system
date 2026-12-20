'use strict';
/**
 * npm run test:n8n —— 把 n8n/ 底下的兩條流程，照節點順序在本機真的跑一遍。
 *
 * 不是檢查 JSON 長得像不像，而是：
 *   - Code 節點的 JavaScript 真的執行（跟 n8n 一樣拿到 $json、$('節點名')）
 *   - 打後端的節點真的打到本機的後端程式＋ PGlite（跟 Supabase 同一套 migration）
 *   - LINE 與 OpenRouter 換成假的伺服器，記下收到什麼、照劇本回應
 *
 * 所以流程裡任何一個欄位名對不上後端（data.notifications、cart_id、ok…），
 * 這裡就會失敗，而不是等到 Nick 匯入 n8n 才發現。
 *
 * 只模擬這兩條流程用到的節點種類；新增其他種類的節點要在 run() 裡補上。
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const PORT = 3996;
const ADMIN_PW = 'n8n-test-admin-password-012345';
const MACHINE = 'n8n-test-notify-secret';

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); } else {
    failed++; console.log(`  ✗ ${name}`);
    if (detail !== undefined) console.log('    ', JSON.stringify(detail).slice(0, 600));
  }
}
const section = (t) => console.log(`\n${t}`);

// ---- 假的外部服務：Supabase Storage、LINE、OpenRouter ------------------------------

const mock = { objects: new Map(), line: [], lineScript: [], claude: [], claudeScript: [] };
function startMock() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        const send = (code, obj, headers = {}) => {
          res.writeHead(code, { 'Content-Type': 'application/json', ...headers });
          res.end(JSON.stringify(obj));
        };
        const up = /^\/storage\/v1\/object\/cart-images\/(.+)$/.exec(req.url);
        if (req.method === 'POST' && req.url === '/storage/v1/object/sign/cart-images') {
          const { expiresIn, paths } = JSON.parse(raw.toString() || '{}');
          return send(200, paths.map((p) => ({ path: p, signedURL: `/object/sign/cart-images/${p}?token=t${expiresIn}`, error: null })));
        }
        if (req.method === 'POST' && up) {
          mock.objects.set(decodeURIComponent(up[1]), raw);
          return send(200, { Key: `cart-images/${up[1]}` });
        }
        if (req.url === '/v2/bot/message/push') {
          mock.line.push({ headers: req.headers, body: JSON.parse(raw.toString()) });
          const next = mock.lineScript.shift() || { status: 200, body: { sentMessages: [{ id: '1' }] } };
          return send(next.status, next.body, next.headers);
        }
        if (req.url === '/api/v1/chat/completions') {
          mock.claude.push({ headers: req.headers, body: JSON.parse(raw.toString()) });
          const next = mock.claudeScript.shift();
          return send(next.status, next.body);
        }
        send(404, { error: 'not found' });
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

// OpenRouter 的回應是 OpenAI 相容格式（choices[0].message.content）。
const claudeSays = (obj) => ({ status: 200, body: {
  id: 'gen-test', object: 'chat.completion', model: 'anthropic/claude-sonnet-5',
  choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(obj) } }],
} });

// ---- 迷你 n8n：只做這兩條流程用得到的節點 ------------------------------------

/** 每個節點選哪一把憑證 —— 跟 n8n/README.md 教 Nick 選的一致。 */
function credentialHeaders(node) {
  if (node.name === 'LINE 推播') return { Authorization: 'Bearer test-line-token' };
  if (node.name === 'Claude 辨識') return { Authorization: 'Bearer test-openrouter-key' };
  return { 'X-Notify-Token': MACHINE };
}

function evaluate(value, item) {
  if (typeof value !== 'string' || !value.startsWith('=')) return value;
  const tpl = value.slice(1);
  const run = (expr) => new Function('$json', '$', `return (${expr});`)(item.json, lookup(item));
  const whole = /^\{\{([\s\S]*)\}\}$/.exec(tpl.trim());
  if (whole && !whole[1].includes('}}')) return run(whole[1]);
  return tpl.replace(/\{\{([\s\S]*?)\}\}/g, (_, e) => String(run(e)));
}

/** $('節點名') —— 沿著這個項目的來源鏈找到那個節點當時的輸出。 */
const lookup = (item) => (name) => {
  if (!(name in item.lineage)) throw new Error(`$('${name}') 在這個項目的來源裡找不到`);
  const json = item.lineage[name];
  return { item: { json }, first: () => ({ json }) };
};

async function runCode(node, item) {
  const ctx = vm.createContext({ $json: item.json, $: lookup(item), console, JSON, Math, Date, Number, String, parseInt });
  const fn = vm.runInContext(`(async () => {\n${node.parameters.jsCode}\n})`, ctx);
  const out = await fn();
  return out && out.json ? out.json : out;
}

function rewrite(url) {
  return url.replace('https://api.line.me', mock.base).replace('https://openrouter.ai', mock.base);
}

async function runHttp(node, item) {
  const p = node.parameters;
  const headers = { 'Content-Type': 'application/json', ...credentialHeaders(node) };
  for (const h of (p.headerParameters && p.headerParameters.parameters) || []) headers[h.name] = evaluate(h.value, item);
  const url = rewrite(evaluate(p.url, item));
  const body = evaluate(p.jsonBody, item);
  const full = !!(p.options.response && p.options.response.response.fullResponse);
  try {
    const res = await fetch(url, { method: p.method, headers, body });
    const text = await res.text();
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    if (full) {
      return { statusCode: res.status, headers: Object.fromEntries(res.headers.entries()), body: parsed };
    }
    if (res.status >= 400) throw new Error(`${node.name} 回 ${res.status}：${text.slice(0, 200)}`);
    return parsed;
  } catch (e) {
    if (node.onError === 'continueRegularOutput') return { error: { message: e.message } };
    throw e;
  }
}

function ifPasses(node, item) {
  const c = node.parameters.conditions.conditions[0];
  const left = evaluate(c.leftValue, item);
  const { type, operation } = c.operator;
  if (type === 'number' && operation === 'gt') return Number(left) > Number(c.rightValue);
  if (type === 'boolean' && operation === 'true') return left === true;
  throw new Error(`IF 條件 ${type}.${operation} 還沒模擬`);
}

/** 從觸發節點開始跑整條流程，回傳每個節點的輸出（name → json[]）。 */
async function run(wf, triggerName) {
  const byName = Object.fromEntries(wf.nodes.map((n) => [n.name, n]));
  const outputs = {};
  const queue = [{ name: triggerName, items: [{ json: {}, lineage: {} }] }];
  while (queue.length) {
    const { name, items } = queue.shift();
    const node = byName[name];
    const branches = [[]];
    for (const item of items) {
      const emit = (json, branch = 0) => {
        while (branches.length <= branch) branches.push([]);
        branches[branch].push({ json, lineage: { ...item.lineage, [name]: json } });
      };
      switch (node.type) {
        case 'n8n-nodes-base.scheduleTrigger':
        case 'n8n-nodes-base.webhook':
          emit({}); break;
        case 'n8n-nodes-base.set':
          emit(Object.fromEntries(node.parameters.assignments.assignments.map((a) => [a.name, a.value]))); break;
        case 'n8n-nodes-base.httpRequest':
          emit(await runHttp(node, item)); break;
        case 'n8n-nodes-base.splitOut': {
          const list = node.parameters.fieldToSplitOut.split('.').reduce((o, k) => (o == null ? o : o[k]), item.json);
          if (!Array.isArray(list)) throw new Error(`${name}：${node.parameters.fieldToSplitOut} 不是陣列`);
          for (const el of list) emit(el);
          break;
        }
        case 'n8n-nodes-base.code':
          emit(await runCode(node, item)); break;
        case 'n8n-nodes-base.if':
          emit(item.json, ifPasses(node, item) ? 0 : 1); break;
        default:
          throw new Error(`節點種類 ${node.type} 還沒模擬`);
      }
    }
    outputs[name] = (outputs[name] || []).concat(branches.flat().map((i) => i.json));
    const conns = (wf.connections[name] && wf.connections[name].main) || [];
    conns.forEach((targets, b) => {
      const out = branches[b] || [];
      if (!out.length) return;
      for (const t of targets || []) queue.push({ name: t.node, items: out });
    });
  }
  return outputs;
}

// ---- 後端 ----------------------------------------------------------------------

function startHarness() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'pg-harness.mjs')],
      { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const timer = setTimeout(() => reject(new Error('harness 啟動逾時')), 120000);
    child.stdout.on('data', (d) => {
      buf += d.toString();
      const m = /DATABASE_URL=(\S+)/.exec(buf);
      if (m) { clearTimeout(timer); resolve({ child, url: m[1] }); }
    });
    child.stderr.on('data', (d) => process.stderr.write(d));
  });
}

(async () => {
  if (process.env.DATABASE_URL) {
    console.error('請不要帶 DATABASE_URL 執行 —— 這支測試會寫入假資料，只能對本機 harness 跑。');
    process.exit(2);
  }
  const notifyWf = JSON.parse(fs.readFileSync(path.join(ROOT, 'n8n', 'notify-collector.json'), 'utf8'));
  const ocrWf = JSON.parse(fs.readFileSync(path.join(ROOT, 'n8n', 'ocr-worker.json'), 'utf8'));

  const mockSrv = await startMock();
  mock.base = `http://127.0.0.1:${mockSrv.address().port}`;
  const harness = await startHarness();
  let server = null;
  try {
    process.env.DATABASE_URL = harness.url;
    process.env.DB_POOL_MAX = '1';
    const db = require('../server/lib/db');
    await require('../server/lib/seed').reset();
    await db.close();

    server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
      cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'],
      env: {
        ...process.env, PORT: String(PORT), DATABASE_URL: harness.url, DB_POOL_MAX: '1',
        QR_SIGNING_KEY: 'n8n-qr', SESSION_SIGNING_KEY: 'n8n-session', ADMIN_LOGIN_PASSWORD: ADMIN_PW,
        NOTIFY_SHARED_SECRET: MACHINE, SUPABASE_URL: mock.base, SUPABASE_SERVICE_KEY: 'n8n-test-supabase',
      },
    });
    server.stderr.on('data', (d) => { const s = d.toString(); if (/Error/.test(s)) process.stderr.write(s); });
    const base = `http://127.0.0.1:${PORT}`;
    for (let i = 0; i < 300; i++) {
      try { await fetch(base + '/api/v1/health'); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
    // 流程裡寫死的是正式站網址；測試時換成本機後端。
    for (const wf of [notifyWf, ocrWf]) {
      const s = wf.nodes.find((n) => n.name === '設定');
      s.parameters.assignments.assignments.find((a) => a.name === 'api_base').value = base;
    }
    const api = async (method, p, { token, body } = {}) => {
      const res = await fetch(base + p, { method, headers: {
        'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined });
      return res.json();
    };
    const login = async (id) => (await api('POST', '/api/v1/auth/login',
      { body: { line_user_id: id, password: ADMIN_PW } })).data.token;
    const owner = await login('U_owner');
    const buyer = await login('U_buyer1');

    section('通知收集器：出貨＋對帳單 → LINE 推播 → 回報');
    const shipped = await api('POST', '/api/v1/orders/ship', { token: owner, body: { order_id: 'HB2608-004' } });
    check('後端出貨成功（排進通知佇列）', shipped.ok, shipped);
    const gen = await fetch(base + '/api/v1/statements/generate', { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Notify-Token': MACHINE }, body: '{}' }).then((r) => r.json());
    check('產生對帳單（也排進通知佇列）', gen.ok && gen.data.created.length > 0, gen);

    let out = await run(notifyWf, '每分鐘');
    const pushes = mock.line.splice(0);
    const shipPush = pushes.find((p) => /出貨通知/.test(p.body.messages[0].text));
    const stmtPush = pushes.find((p) => /對帳單通知/.test(p.body.messages[0].text));
    check('出貨通知推給下單的客人，用後端寫好的文案',
      shipPush && shipPush.body.to === 'U_buyer1' && /HB2608-004/.test(shipPush.body.messages[0].text), pushes.map((p) => p.body));
    check('對帳單通知有單號、金額、付款期限',
      stmtPush && /STMT-\d{8}-\d{4}/.test(stmtPush.body.messages[0].text)
      && /NT\$[\d,]+/.test(stmtPush.body.messages[0].text) && /前完成付款/.test(stmtPush.body.messages[0].text),
      stmtPush && stmtPush.body);
    check('v1.7 對帳單通知用後端寫好的文案，連結直接跳對帳單頁（?path=stmt）',
      stmtPush && /\?path=stmt/.test(stmtPush.body.messages[0].text), stmtPush && stmtPush.body);
    check('v1.7 出貨通知附「查看訂單」連結（?path=orders）',
      shipPush && /\?path=orders/.test(shipPush.body.messages[0].text), shipPush && shipPush.body);
    check('LINE 收到的是 Bearer 憑證', pushes.every((p) => p.headers.authorization === 'Bearer test-line-token'));
    check('每則推播都帶 UUID 格式的 X-Line-Retry-Key',
      pushes.every((p) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(p.headers['x-line-retry-key'])),
      pushes.map((p) => p.headers['x-line-retry-key']));
    check('不同通知的 retry key 不同', new Set(pushes.map((p) => p.headers['x-line-retry-key'])).size === pushes.length);
    check('每一則都回報給後端，後端記為已送出',
      out['回報結果'].length === pushes.length && out['回報結果'].every((r) => r.ok && r.data.status === 'sent'), out['回報結果']);

    out = await run(notifyWf, '後端叫醒');
    check('已送出的不會再送一次（Webhook 叫醒也一樣）', mock.line.length === 0 && !out['組訊息'], mock.line);

    section('通知收集器：LINE 失敗與重複');
    await api('POST', '/api/v1/orders/ship', { token: owner,
      body: { order_id: 'HB2608-007', override_reason: '熟客，到貨付現' } });
    mock.lineScript.push({ status: 429, body: { message: 'You have reached your monthly limit.' } });
    out = await run(notifyWf, '每分鐘');
    const failedReport = out['回報結果'] && out['回報結果'][0];
    check('LINE 額度用完 → 回報失敗，後端排入退避重試',
      failedReport && failedReport.ok && failedReport.data.status === 'failed' && failedReport.data.gave_up === false, out['回報結果']);
    check('失敗原因帶著 LINE 的原話', /429/.test(out['整理結果'][0].error)
      && /monthly limit/.test(JSON.stringify(out['整理結果'][0].line_response)), out['整理結果']);

    const build = notifyWf.nodes.find((n) => n.name === '組訊息');
    const sample = { notif_id: 'ntfq_same', kind: 'shipped', line_user_id: 'U_x', payload: { text: 'hi' } };
    const lineage = { 設定: { liff_url: '' } };
    const k1 = (await runCode(build, { json: sample, lineage })).retry_key;
    const k2 = (await runCode(build, { json: sample, lineage })).retry_key;
    check('同一則通知每次重試都用同一把 retry key（LINE 據此擋重複）', k1 === k2);

    const tidy = notifyWf.nodes.find((n) => n.name === '整理結果');
    const dup = await runCode(tidy, { json: { statusCode: 409, headers: { 'x-line-accepted-request-id': 'abc' }, body: {} },
      lineage: { 組訊息: { notif_id: 'ntfq_same' } } });
    check('LINE 回 409＋已受理編號 = 之前送成功過，算成功', dup.ok === true && dup.error === null, dup);
    const down = await runCode(tidy, { json: { error: { message: 'ETIMEDOUT' } }, lineage: { 組訊息: { notif_id: 'ntfq_same' } } });
    check('連不上 LINE → 回報失敗並寫明原因', down.ok === false && /ETIMEDOUT/.test(down.error), down);
    const oldStmt = await runCode(build, { json: { notif_id: 'n0', kind: 'statement', line_user_id: 'U_x',
      payload: { statement_id: 'STMT-20261101-0001', total_amount: 1200, order_ids: ['HB1'], pay_by: '2026-11-08T00:00:00Z' } },
      lineage: { 設定: { liff_url: 'https://liff.example/x' } } });
    check('舊的對帳單通知（payload 沒有 text）→ 照範本自己組，不會推空訊息', oldStmt.messages.length === 1
      && /STMT-20261101-0001/.test(oldStmt.messages[0].text) && /NT\$1,200/.test(oldStmt.messages[0].text), oldStmt);
    const odd = await runCode(build, { json: { notif_id: 'n1', kind: 'arrived', line_user_id: 'U_x', payload: {} }, lineage });
    check('沒有文案的通知種類不會推空訊息', odd.messages.length === 0, odd);

    section('拍照辨識：照片 → OpenRouter（Claude）→ 回寫 → 後端查表定價');
    const jpg = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg').toString('base64');
    const add = async (name) => (await api('POST', '/api/v1/cart/add-image',
      { token: buyer, body: { file_name: name, data: jpg } })).data;
    const cartItem = async (id) => (await api('GET', '/api/v1/cart/list', { token: buyer })).data.find((c) => c.cart_id === id);

    const a = await add('ocr_temp_n8ntest1_202609240900001.jpg');
    mock.claudeScript.push(claudeSays({ name: 'Pigeon 母乳實感奶瓶 240ml', name_ja: '母乳実感 哺乳びん 240ml', jpy_taxed: 1089, confidence: 'high' }));
    out = await run(ocrWf, '每分鐘');
    const call = mock.claude.shift();
    check('OpenRouter 收到 Bearer 憑證', call && call.headers.authorization === 'Bearer test-openrouter-key', call && call.headers);
    const user = call.body.messages.find((m) => m.role === 'user');
    const img = user && user.content.find((c) => c.type === 'image_url');
    check('圖片用後端給的短效簽名網址，不是永久連結',
      img && img.image_url.url.startsWith(mock.base + '/storage/v1/object/sign/'), img);
    check('模型取自「設定」節點、結構化輸出、只派給支援參數的供應商',
      call.body.model === 'anthropic/claude-sonnet-5' && call.body.response_format.type === 'json_schema'
      && call.body.provider.require_parameters === true, call.body);
    // 正式環境踩過的雷：Claude Sonnet 5 不接受自訂取樣參數，配上 require_parameters
    // 會讓 OpenRouter 找不到任何供應商，整條辨識靜靜地全數失敗。
    check('請求不帶 temperature／top_p／top_k',
      !['temperature', 'top_p', 'top_k'].some((k) => k in call.body), Object.keys(call.body));
    const got = await cartItem(a.cart_id);
    check('回寫成功：品名、日文名、¥1089 → 後端查表 NT$400、辨識完成',
      got.name === 'Pigeon 母乳實感奶瓶 240ml' && got.name_ja === '母乳実感 哺乳びん 240ml'
      && got.price_twd === 400 && got.ocr_done === true, got);

    const b = await add('ocr_temp_n8ntest2_202609240900002.jpg');
    mock.claudeScript.push({ status: 404, body: { error: { code: 404, message: 'No endpoints found that can handle the requested parameters.' } } });
    out = await run(ocrWf, '每分鐘');
    const failedBack = out['回寫辨識結果'] && out['回寫辨識結果'][0];
    check('2026-11-26 OpenRouter 回錯誤 → 也回寫（failed＋原因），照片放回佇列、客人那邊還是「辨識中」',
      out['解析結果'][0].failed === true && failedBack && failedBack.ok && failedBack.data.failed === true
      && (await cartItem(b.cart_id)).ocr_status === 'pending', [out['解析結果'], failedBack]);
    const dash = await api('GET', '/api/v1/dashboard/summary', { token: owner });
    check('後台首頁的「AI 拍照辨識」燈號記下失敗原因（不再默默失敗）',
      dash.data.ai_ocr && dash.data.ai_ocr.fail_today >= 1 && /404/.test(dash.data.ai_ocr.last_reason || ''), dash.data.ai_ocr);
    mock.claudeScript.push(claudeSays({ name: 'Combi 學習杯', name_ja: null, jpy_taxed: 1500, confidence: 'high' }));
    await run(ocrWf, '每分鐘');
    const retried = await cartItem(b.cart_id);
    check('失敗的照片下一分鐘馬上重試（不用等 10 分鐘租約），這次成功就填好', retried.ocr_status === 'done' && retried.name === 'Combi 學習杯', retried);

    const c = await add('ocr_temp_n8ntest3_202609240900003.jpg');
    mock.claudeScript.push(claudeSays({ name: '', name_ja: null, jpy_taxed: null, confidence: 'low' }));
    await run(ocrWf, '每分鐘');
    const blurry = await cartItem(c.cart_id);
    check('AI 認不出來 → 仍算辨識結束，請客人自己填，不會卡在「辨識中」',
      blurry.ocr_done === true && blurry.price_twd === null && /自行填寫/.test(blurry.note), blurry);

    // 2026-12-20 周小姐實測：客人轉傳店家貼了台幣價格標「$350」的照片，以前被當成「税込 ¥350」換成 NT$180
    const t1 = await add('ocr_temp_n8ntwd01_202612200900001.jpg');
    mock.claude.length = 0;
    mock.claudeScript.push(claudeSays({ name: '麵包超人 湯匙', name_ja: null, jpy_taxed: null, price_twd: 350, confidence: 'high' }));
    await run(ocrWf, '每分鐘');
    const tcall = mock.claude.shift();
    const tsys = tcall && tcall.body.messages.find((m) => m.role === 'system').content;
    const tschema = tcall && tcall.body.response_format.json_schema.schema;
    check('拍照下單的請求：schema 有 price_twd（必填、可 null），規則寫清楚 $／NT$／元是台幣、¥／円／税込是日幣、看不出幣別就都 null',
      tschema && tschema.properties.price_twd && tschema.required.includes('price_twd')
      && /NT\$/.test(tsys) && /台幣/.test(tsys) && /円/.test(tsys) && /看不出是哪一種幣別/.test(tsys), [tschema, tsys]);
    const tg = await cartItem(t1.cart_id);
    check('照片上是 $350 → 售價直接 NT$350（不換算），日幣留空', tg.price_twd === 350 && tg.jpy_taxed === null && tg.ocr_done === true, tg);
    const t2 = await add('ocr_temp_n8ntwd02_202612200900002.jpg');
    mock.claudeScript.push(claudeSays({ name: '麵包超人 叉子', name_ja: null, jpy_taxed: 350, price_twd: null, confidence: 'high' }));
    await run(ocrWf, '每分鐘');
    const tg2 = await cartItem(t2.cart_id);
    check('照片上是 ¥350 → 照價目表換算成台幣', tg2.jpy_taxed === 350 && tg2.price_twd > 0 && tg2.price_twd !== 350, tg2);
    const t3 = await add('ocr_temp_n8ntwd03_202612200900003.jpg');
    mock.claudeScript.push(claudeSays({ name: '麵包超人 碗', name_ja: null, jpy_taxed: null, price_twd: null, confidence: 'medium' }));
    await run(ocrWf, '每分鐘');
    const tg3 = await cartItem(t3.cart_id);
    check('看不出幣別（兩個都 null）→ 售價留空，請客人自己填', tg3.price_twd === null && tg3.jpy_taxed === null && /自行填寫/.test(tg3.note), tg3);

    mock.claude.length = 0;
    mock.claudeScript.length = 0;
    out = await run(ocrWf, '每分鐘');
    check('沒有待辨識的照片就不呼叫模型（不花錢）', mock.claude.length === 0 && !out['組請求'], mock.claude.length);

    section('照片許願自動取名：同一條流程，只取品名寫回許願（011）');
    const wishes = async () => (await api('GET', '/api/v1/wishes/list', { token: buyer })).data;
    const w1 = (await api('POST', '/api/v1/wishes/create', { token: buyer,
      body: { src: 'photo', file_name: 'IMG_9001.jpg', data: jpg, public: true } })).data;
    const w2 = (await api('POST', '/api/v1/wishes/create', { token: buyer,
      body: { src: 'photo', file_name: 'IMG_9002.jpg', data: jpg, item_name: '客人自己填的名字' } })).data;
    check('照片許願沒填品名 → 先叫「照片許願」', w1.item_name === '照片許願' && w2.item_name === '客人自己填的名字');
    mock.claude.length = 0;
    mock.claudeScript.push(claudeSays({ name: '阿卡將 限定口水巾 藍色', name_ja: 'アカチャンホンポ スタイ', jpy_taxed: null, confidence: 'medium' }));
    out = await run(ocrWf, '每分鐘');
    const wcall = mock.claude.shift();
    const wuser = wcall && wcall.body.messages.find((m) => m.role === 'user');
    check('只送「照片許願」那一則去辨識（客人自己填了名的不送、不花錢）',
      mock.claude.length === 0 && out['組請求'].length === 1 && out['組請求'][0].wish_id === w1.wish_id, out['組請求']);
    check('許願的提示語說明可能沒有價格、照片用簽名網址',
      wuser && /可能/.test(wuser.content.find((c) => c.type === 'text').text)
      && wuser.content.find((c) => c.type === 'image_url').image_url.url.startsWith(mock.base + '/storage/v1/object/sign/'), wuser);
    const named = (await wishes()).find((x) => x.wish_id === w1.wish_id);
    check('AI 取的名字寫回許願，日文名一起存', named.item_name === '阿卡將 限定口水巾 藍色'
      && named.item_name_ja === 'アカチャンホンポ スタイ', named);
    check('客人自己填的名字不被動到', (await wishes()).find((x) => x.wish_id === w2.wish_id).item_name === '客人自己填的名字');
    mock.claude.length = 0;
    out = await run(ocrWf, '每分鐘');
    check('辨識過的許願不會再送一次（不重複花錢）', mock.claude.length === 0 && !out['組請求'], mock.claude.length);

    const w3 = (await api('POST', '/api/v1/wishes/create', { token: buyer,
      body: { src: 'photo', file_name: 'IMG_9003.jpg', data: jpg } })).data;
    mock.claudeScript.push(claudeSays({ name: '', name_ja: null, jpy_taxed: null, confidence: 'low' }));
    await run(ocrWf, '每分鐘');
    check('AI 認不出來 → 維持「照片許願」，等店家放上牆時補品名；也不會再送',
      (await wishes()).find((x) => x.wish_id === w3.wish_id).item_name === '照片許願');
    mock.claude.length = 0;
    await run(ocrWf, '每分鐘');
    check('認不出來的也算辨識結束，不會一直重送', mock.claude.length === 0);

    section('多張照片上架：同一條流程，讀品名和照片上的台幣售價（017）');
    const up = async () => (await api('POST', '/api/v1/listings/upload', { token: owner, body: { data: jpg } })).data;
    const l1 = await up();
    const l2 = await up();
    check('上傳後先顯示「正在辨識照片…」', l1.ocr === 'reading' && /正在辨識/.test(l1.hint), l1);
    mock.claude.length = 0;
    mock.claudeScript.push(claudeSays({ name: '小花刺繡圍兜', name_ja: null, price_twd: 390, jpy_taxed: null, confidence: 'high' }));
    mock.claudeScript.push(claudeSays({ name: '吊飾', name_ja: null, price_twd: null, jpy_taxed: null, confidence: 'medium' }));
    out = await run(ocrWf, '每分鐘');
    const lcall = mock.claude[0];
    const ltext = lcall && lcall.body.messages.find((m) => m.role === 'user').content.find((c) => c.type === 'text').text;
    check('上架照片用自己的提示語：要台幣售價、讀不到就回 null', /台幣售價/.test(ltext)
      && lcall.body.response_format.json_schema.schema.properties.price_twd, ltext);
    check('兩張都送去辨識，回寫帶 listing_id', out['組請求'].filter((j) => j.kind === 'listing').length === 2
      && out['回寫辨識結果'].every((r) => r.ok && r.data.listing_id), out['回寫辨識結果']);
    const drafts = (await api('GET', '/api/v1/listings/drafts', { token: owner })).data;
    const d1 = drafts.find((d) => d.draft_id === l1.draft_id);
    const d2 = drafts.find((d) => d.draft_id === l2.draft_id);
    check('讀到台幣 $390 → 品名、售價填好，提示「請確認商品名稱」', d1 && d1.name === '小花刺繡圍兜' && d1.price_twd === 390 && d1.ocr === 'done' && /請確認/.test(d1.hint), [d1, out['回寫辨識結果'], drafts.length]);
    check('讀不到單一台幣售價 → 留空，提示「請填寫」', d2.name === '吊飾' && d2.price_twd === null && /未辨識到單一台幣售價/.test(d2.hint), d2);
    mock.claude.length = 0;
    await run(ocrWf, '每分鐘');
    check('辨識過的上架照片不會再送一次', mock.claude.length === 0);
    const pub = await api('POST', '/api/v1/listings/publish', { token: owner,
      body: { items: [{ draft_id: l1.draft_id }, { draft_id: l2.draft_id, price_twd: 300 }] } });
    check('一起刊登 2 件 → 開出 2 張喊單（手填的價錢也算）', pub.ok && pub.data.count === 2
      && pub.data.broadcasts.map((b) => b.price_twd).join(',') === '390,300', pub);

    const parse = ocrWf.nodes.find((n) => n.name === '解析結果');
    const wishParsed = await runCode(parse, { json: { statusCode: 200, body: claudeSays({ name: 'X', name_ja: null, jpy_taxed: null, confidence: 'high' }).body },
      lineage: { 組請求: { kind: 'wish', wish_id: 'W_x' } } });
    check('許願的回寫帶 wish_id、不帶 cart_id', wishParsed.result.wish_id === 'W_x' && !('cart_id' in wishParsed.result), wishParsed);
    const refused = await runCode(parse, { json: { statusCode: 200,
      body: { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: null, refusal: '不處理' } }] } },
    lineage: { 組請求: { cart_id: 'x' } } });
    check('模型拒絕 → 回寫 failed＋原因（後端記下來、放回佇列）', refused.write === true && refused.result.failed === true
      && /拒絕/.test(refused.result.reason) && refused.result.cart_id === 'x', refused);
    const chatty = await runCode(parse, { json: { statusCode: 200, body: { choices: [{ finish_reason: 'stop',
      message: { content: '好的，以下是結果：{"name":"X","name_ja":null,"jpy_taxed":800,"confidence":"medium"} 希望有幫助' } }] } },
    lineage: { 組請求: { cart_id: 'x' } } });
    check('JSON 前後多講了話也抓得出來', chatty.write === true && !chatty.result.failed && chatty.result.jpy_taxed === 800, chatty);
    const buildReq = ocrWf.nodes.find((n) => n.name === '組請求');
    const cfgLineage = { 設定: { model: 'anthropic/claude-sonnet-5', fallback_models: 'google/gemini-2.5-flash,openai/gpt-4o-mini' } };
    const first = await runCode(buildReq, { json: { kind: 'cart', cart_id: 'x', image_url: 'https://x/y.jpg', ocr_attempts: 1 }, lineage: cfgLineage });
    const third = await runCode(buildReq, { json: { kind: 'cart', cart_id: 'x', image_url: 'https://x/y.jpg', ocr_attempts: 3 }, lineage: cfgLineage });
    const fourth = await runCode(buildReq, { json: { kind: 'cart', cart_id: 'x', image_url: 'https://x/y.jpg', ocr_attempts: 4 }, lineage: cfgLineage });
    check('第 1 次用主模型；重試第 3、4 次輪流換備用模型', first.request.model === 'anthropic/claude-sonnet-5'
      && third.request.model === 'google/gemini-2.5-flash' && fourth.request.model === 'openai/gpt-4o-mini', [first.model, third.model, fourth.model]);
    check('提示詞要求「看不清楚也要給最可能的品名」，不回空字串', /name 一定要填/.test(first.request.messages[0].content));
    const fenced = await runCode(parse, { json: { statusCode: 200, body: { choices: [{ finish_reason: 'stop',
      message: { content: '```json\n{"name":"X","name_ja":null,"jpy_taxed":500,"confidence":"high"}\n```' } }] } },
    lineage: { 組請求: { cart_id: 'x' } } });
    check('回應包在 ```json 區塊裡也解析得出來', fenced.write === true && fenced.result.jpy_taxed === 500, fenced);
    const odd2 = claudeSays({ name: 'X', name_ja: null, jpy_taxed: -5, confidence: 'sure' });
    const weird = await runCode(parse, { json: { statusCode: 200, body: odd2.body }, lineage: { 組請求: { cart_id: 'x' } } });
    check('怪異的價格與信心度被收斂成 null / low', weird.result.jpy_taxed === null && weird.result.ai_confidence === 'low', weird);
  } catch (e) {
    failed++;
    console.error('\n測試中斷：', e);
  } finally {
    if (server) server.kill();
    harness.child.kill('SIGINT');
    mockSrv.close();
  }
  console.log(`\nn8n 流程測試：${passed} 通過 / ${failed} 失敗`);
  process.exit(failed ? 1 : 0);
})();

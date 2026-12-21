import { GET, POST, h, nt, dt, statusTag, toast, fail, modal, session, downloadCsv, twToday, thumb, SOURCE_ZH } from '../app.js';
import { openCreateOrder } from './order-create.js';

const STATUSES = ['待確認', '已報價', '已購買', '已到貨', '已出貨', '已送達', '缺貨', '已取消'];
// 明細上方的進度條（028 加了「已購買」：買齊了、還在日本）
const STEPS = ['待確認', '已報價', '已購買', '已到貨', '已出貨', '已送達'];
const UNPAID = '__unpaid';
const COMBOS = [['待確認,已報價', '待採購（待確認＋已報價）'], ['缺貨,已取消', '缺貨・取消']];

export async function render(root, ctx) {
  // 首頁數字格點進來會帶篩選：unpaid=1（待收款）、status 可以是好幾個（待採購、缺貨・取消）、batch（只看這一團）。
  const state = { status: ctx.query.unpaid === '1' ? UNPAID : (ctx.query.status || ''), q: ctx.query.q || '', batch: ctx.query.batch || '' };
  const known = [UNPAID, ...COMBOS.map((c) => c[0]), ...STATUSES];
  const custom = state.status && !known.includes(state.status) ? state.status : null;

  // 2026-12-21（第 3 輪 B）：已出貨的單可以勾選，一次「標記已送達」
  const picked = new Set();
  const canDeliver = session.can('shipment.write');
  const deliverBtn = canDeliver ? h('button', { class: 'btn', style: 'display:none',
    onClick: () => deliveredDialog([...picked], () => { picked.clear(); syncDeliver(); load(); }).catch(fail) }, '') : null;
  const syncDeliver = () => { if (!deliverBtn) return; deliverBtn.style.display = picked.size ? '' : 'none'; deliverBtn.textContent = `✅ 標記已送達（${picked.size}）`; };
  // 2026-12-21（第 4 輪物流）：已到貨、已付款、超商取貨、還沒建過寄件單的 → 勾選「📦 建立寄件單」（綠界物流開著才有）
  const lgPicked = new Set();
  const lgBtn = canDeliver ? h('button', { class: 'btn', style: 'display:none', onClick: () => createShipments([...lgPicked], () => { lgPicked.clear(); syncLg(); load(); }).catch(fail) }, '') : null;
  const syncLg = () => { if (!lgBtn) return; lgBtn.style.display = lgPicked.size ? '' : 'none'; lgBtn.textContent = `📦 建立寄件單（${lgPicked.size}）`; };
  const batchChip = state.batch ? h('span', { class: 'tag' }, `只看 ${state.batch} `,
    h('a', { href: '#', style: 'text-decoration:none', 'aria-label': '看全部團',
      onClick: (e) => { e.preventDefault(); state.batch = ''; batchChip.remove(); load(); } }, '✕')) : null;
  const filters = h('div', { class: 'card-head' },
    h('h2', {}, '訂單'),
    batchChip,
    h('div', { class: 'spacer' }),
    h('select', { style: 'width:170px', onChange: (e) => { state.status = e.target.value; load(); } },
      h('option', { value: '' }, '全部狀態'),
      h('option', { value: UNPAID, selected: state.status === UNPAID }, '待收款（還沒付）'),
      ...COMBOS.map(([v, label]) => h('option', { value: v, selected: v === state.status }, label)),
      ...STATUSES.map((s) => h('option', { value: s, selected: s === state.status }, s)),
      custom ? h('option', { value: custom, selected: true }, custom) : null),
    h('input', { type: 'search', placeholder: '訂單編號 / 暱稱', style: 'width:200px', value: state.q, onInput: (e) => { state.q = e.target.value; clearTimeout(state.t); state.t = setTimeout(load, 250); } }),
    session.can('order.write') ? h('button', { class: 'btn', onClick: () => pickArrivedBatch(state.batch, load).catch(fail) }, '✈️ 這一團已到台灣') : null,
    deliverBtn,
    lgBtn,
    session.can('payment.reconcile') ? h('button', { class: 'btn', onClick: reconcileDialog }, '付款對帳') : null,
    session.can('order.write') ? h('button', {
      class: 'btn primary', onClick: () => openCreateOrder(() => load()).catch(fail),
    }, '＋ 代客下單') : null);

  const tbody = h('tbody', {});
  const card = h('div', { class: 'card' }, filters,
    h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {},
        h('th', {}, '訂單'), h('th', {}, '客人'), h('th', {}, '狀態'),
        session.can('order.read.price') ? h('th', {}, '金額') : null,
        h('th', {}, '付款'), h('th', {}, '品項'), h('th', {}, '建立'), h('th', {}))),
      tbody)));
  root.append(card);

  ctx.onRefresh(() => load());   // 2026-12-04 自動更新：保留篩選和搜尋
  async function load() {
    const qs = new URLSearchParams();
    if (state.status === UNPAID) qs.set('unpaid', '1');
    else if (state.status) qs.set('status', state.status);
    if (state.batch) qs.set('batch', state.batch);
    if (state.q) qs.set('q', state.q);
    if (ctx.query.shipped_within) qs.set('shipped_within', ctx.query.shipped_within);   // 首頁「即將到貨」
    const orders = await GET('/api/v1/orders/list?' + qs);
    tbody.innerHTML = '';
    if (!orders.length) { tbody.append(h('tr', {}, h('td', { colspan: '8', class: 'empty' }, '沒有符合的訂單'))); return; }
    for (const o of orders) {
      const lgReady = canDeliver && o.status === '已到貨' && o.paid && !o.logistics_id && o.pickup && o.pickup !== '宅配到府';
      const pick = canDeliver && o.status === '已出貨'
        ? h('input', { type: 'checkbox', 'aria-label': `選取 ${o.order_id}`, checked: picked.has(o.order_id), style: 'margin-right:6px',
          onChange: (e) => { if (e.target.checked) picked.add(o.order_id); else picked.delete(o.order_id); syncDeliver(); } })
        : lgReady ? h('input', { type: 'checkbox', 'aria-label': `建寄件單 ${o.order_id}`, title: '勾選後可以一次建立綠界寄件單', checked: lgPicked.has(o.order_id), style: 'margin-right:6px',
          onChange: (e) => { if (e.target.checked) lgPicked.add(o.order_id); else lgPicked.delete(o.order_id); syncLg(); } }) : null;
      tbody.append(h('tr', {},
        h('td', {}, pick, h('span', { class: 'mono' }, o.order_id), o.parent_order_id ? h('div', { class: 'tiny muted' }, `拆自 ${o.parent_order_id}`) : null),
        h('td', {}, o.nickname),
        h('td', {}, statusTag(o.status), o.logistics_id ? h('a', { class: 'tag blue', href: `#/cvs`, style: 'margin-left:4px;text-decoration:none', title: '已建綠界寄件單' }, '📦') : null),
        session.can('order.read.price') ? h('td', {}, nt(o.total_twd)) : null,
        h('td', {}, o.paid ? h('span', { class: 'tag green' }, '已付') : h('span', { class: 'tag amber' }, '未付')),
        h('td', { class: 'small' }, o.items.map((i) => `${i.name_zh}${i.size ? `（${i.size}）` : ''}×${i.qty}`).join('、') || '—'),
        h('td', { class: 'tiny muted' }, dt(o.created_at)),
        h('td', {}, h('button', { class: 'btn sm', onClick: () => detail(o.order_id) }, '明細'))));
    }
  }

  async function detail(orderId) {
    const o = await GET('/api/v1/orders/detail?order_id=' + encodeURIComponent(orderId));
    const body = h('div', {});
    body.append(progressStrip(o.status));
    body.append(h('div', { class: 'row', style: 'margin-bottom:12px' },
      statusTag(o.status),
      o.paid ? h('span', { class: 'tag green' }, '已付款') : h('span', { class: 'tag amber' }, '未付款'),
      session.can('order.read.price') ? h('span', { class: 'tag' }, nt(o.total_twd)) : null,
      // 2026-12-21（第 3 輪 C）：結帳時價格都可信、自動成立已報價的單 → 標出來方便抽查
      (o.status_log || []).some((l) => l.reason === '價格已確認，自動報價') ? h('span', { class: 'tag blue', title: '照片／喊單／許願上的價格，結帳時自動報價。開對帳單前都可以修改報價。' }, '🤖 自動報價') : null,
      h('span', { class: 'muted small' }, `${o.nickname}　${dt(o.created_at)}`)));
    // 2026-12-04（024）：寄到哪裡、收件人是誰（客人在前台「收件地址」填的）
    if (o.pickup || o.recipient_name) {
      body.append(h('div', { class: 'small', style: 'margin:-4px 0 10px' }, h('b', {}, '寄送：'),
        [o.pickup, o.pickup_addr].filter(Boolean).join('　') || '—',
        o.recipient_name ? h('span', {}, '　收件人 ', h('b', {}, o.recipient_name)) : null));
    }

    body.append(h('table', {}, h('tbody', {}, ...o.items.map((i) => h('tr', {},
      h('td', { style: 'width:60px' }, thumb(i.image_url, i.name_zh)),
      h('td', {}, i.name_zh, i.size ? h('span', { class: 'tag', style: 'margin-left:6px' }, `尺寸 ${i.size}`) : null,
        h('div', { class: 'tiny muted' }, [i.sku || SOURCE_ZH[i.source] || '型錄外品項', i.name_local].filter(Boolean).join('　'))),
      h('td', {}, `×${i.qty}`),
      session.can('order.read.price')
        ? h('td', {}, Number(i.unit_price_twd) > 0 ? nt(i.unit_price_twd * i.qty) : h('span', { class: 'tag red' }, '未定價'))
        : null)))));

    // v1.8：客人存的結帳偏好（付款方式、取貨、發票、特殊備註，例如「送禮請勿附價錢」）
    if (o.customer_prefs) {
      const p = o.customer_prefs;
      body.append(h('div', { class: 'banner info', style: 'margin-top:12px' },
        h('b', {}, '客人的結帳偏好：'), p.summary || '—',
        p.invoice ? h('div', { class: 'tiny muted' }, '電子發票還沒串接，請照這個設定另外開立') : null));
    }
    if (!o.coverage.complete && o.coverage.total) {
      body.append(h('div', { class: 'banner warn', style: 'margin-top:12px' }, `尚有品項未採購完成：${o.coverage.missing.join('、')}`));
    }
    if (o.children.length) {
      body.append(h('div', { class: 'small', style: 'margin-top:12px' }, '子單：',
        ...o.children.map((c) => h('span', { class: 'tag', style: 'margin-right:6px' }, `${c.order_id}｜${c.status}`))));
    }
    body.append(h('div', { class: 'small muted', style: 'margin-top:14px' }, '狀態紀錄'));
    body.append(h('table', {}, h('tbody', {}, ...o.status_log.map((l) => h('tr', {},
      h('td', { class: 'tiny muted' }, dt(l.ts)),
      h('td', { class: 'tiny' }, `${l.from_status || '—'} → ${l.to_status}`),
      h('td', { class: 'tiny muted' }, l.reason || ''))))));

    const actions = [];
    // 2026-12-21：已付款／已開對帳單的訂單金額鎖定，不給改價和拆單，改成一行灰字說明
    const locked = o.amount_lock;
    if (locked && session.can('order.write') && ['待確認', '已報價'].includes(o.status)) {
      body.append(h('div', { class: 'small muted', style: 'margin-top:12px' }, `🔒 ${locked.reason}，不能改價或拆單。`));
    }
    // 2026-12-21（Nick 決定 Y11）：報價、改價只有店主。小幫手看到待確認的單顯示「等店主報價」。
    if (!locked && session.can('price.write') && ['待確認', '已報價'].includes(o.status)) {
      actions.push({ label: o.status === '待確認' ? '報價' : '修改報價', primary: o.status === '待確認',
        onClick: (close) => { close(); quoteDialog(o); } });
    } else if (!session.can('price.write') && o.status === '待確認') {
      body.append(h('div', { class: 'small muted', style: 'margin-top:12px' }, '⏳ 等店主報價'));
    }
    if (!locked && session.can('order.write') && session.member.role === 'owner' && o.status === '已報價') {
      actions.push({ label: '拆單', onClick: (close) => { close(); splitDialog(o); } });
    }
    // 028：買齊了、還在日本 → 東西到台灣後按這裡（整團一起到的話，用清單上方的「這一團已到台灣」）
    if (session.can('order.write') && o.status === '已購買') {
      actions.push({ label: '標記已到貨', primary: true, onClick: (close) => { close(); markArrivedDialog([o.order_id], `訂單 ${o.order_id}`, load).catch(fail); } });
    }
    if (session.can('shipment.write') && o.status === '已出貨') {
      actions.push({ label: '標記已送達', onClick: (close) => { close(); deliveredDialog([o.order_id], load).catch(fail); } });
    }
    if (session.can('shipment.write') && o.status === '已到貨') {
      actions.push({ label: '手動出貨（未經掃碼）', onClick: (close) => { close(); shipDialog(o); } });
    }
    modal(`訂單 ${o.order_id}`, body, actions);
  }

  /**
   * 報價：每個品項填日幣（照價目表換算）或直接填台幣（超出級距、大型品加價時用）。
   * 還有未定價的品項時，後端會擋住「已報價」—— 這裡只是讓店主一眼看出還差哪幾項。
   */
  function quoteDialog(o) {
    const rows = o.items.map((i) => ({
      item: i,
      jpy: h('input', { type: 'number', min: '1', placeholder: '日幣税込', value: i.jpy_taxed ?? '', style: 'width:110px' }),
      twd: h('input', { type: 'number', min: '1', placeholder: '或直接填台幣', value: '', style: 'width:120px' }),
    }));
    // 運費預設留空＝照取貨方式與滿額免運自動算；只有要給特別優惠時才手動填。
    const fee = h('input', { type: 'number', min: '0', value: '', placeholder: '留空＝自動', style: 'width:110px' });
    const body = h('div', {},
      h('p', { class: 'small muted', style: 'margin-top:0' },
        '填日幣就好，售價照價目表換算。超出級距或要加大型品費用時，才直接填台幣（會蓋過日幣換算）。'),
      h('table', {}, h('tbody', {}, ...rows.map((r) => h('tr', {},
        h('td', {}, r.item.name_zh, h('div', { class: 'tiny muted' },
          Number(r.item.unit_price_twd) > 0 ? `目前 ${nt(r.item.unit_price_twd)} / 件` : '尚未定價')),
        h('td', { class: 'tiny muted' }, `×${r.item.qty}`),
        h('td', {}, r.jpy), h('td', {}, r.twd))))),
      h('label', { class: 'field', style: 'margin-top:12px' }, h('span', {}, '台灣端運費 (TWD)'), fee,
        h('span', { class: 'tiny muted' },
          `目前 ${nt(o.ship_fee_twd ?? 0)}。留空會照取貨方式重算，商品小計到了免運門檻就自動免運；要給特別優惠才手動填。`)));
    modal(`報價 ${o.order_id}`, body, [{
      label: o.status === '待確認' ? '儲存並轉為已報價' : '儲存報價', primary: true,
      onClick: async (close) => {
        const items = [];
        for (const r of rows) {
          const e = { item_id: r.item.item_id };
          // 只送有變動的：日幣沒改、而且原本就有價格的品項不重算，
          // 免得把之前手動填的台幣加價蓋回查表價。
          const priced = Number(r.item.unit_price_twd) > 0;
          if (r.twd.value) e.unit_price_twd = Number(r.twd.value);
          else if (r.jpy.value && (!priced || Number(r.jpy.value) !== Number(r.item.jpy_taxed))) e.jpy_taxed = Number(r.jpy.value);
          if (Object.keys(e).length > 1) items.push(e);
        }
        const res = await POST('/api/v1/orders/quote', {
          order_id: o.order_id, items, ship_fee_twd: fee.value.trim() === '' ? null : Number(fee.value) });
        close();
        toast(`${res.order_id} 報價完成：${nt(res.total_twd)}，運費 ${nt(res.ship_fee_twd)}（${res.status}）`);
        load();
      },
    }]);
  }

  function splitDialog(o) {
    const picks = new Map();
    const body = h('div', {},
      h('p', { class: 'small muted', style: 'margin-top:0' }, '選擇要拆到子單的品項與數量。拆分後兩單金額合計必須等於原金額，否則整筆回滾。'),
      h('table', {}, h('tbody', {}, ...o.items.map((i) => h('tr', {},
        h('td', {}, i.name_zh, h('div', { class: 'tiny muted mono' }, i.sku)),
        h('td', { class: 'tiny muted' }, `原 ${i.qty} 件`),
        h('td', { style: 'width:110px' }, h('input', {
          type: 'number', min: '0', max: String(i.qty), value: '0',
          onInput: (e) => picks.set(i.item_id, Number(e.target.value)),
        })))))));
    modal(`拆單 ${o.order_id}`, body, [{
      label: '確認拆單', primary: true,
      onClick: async (close) => {
        const items = [...picks.entries()].filter(([, q]) => q > 0).map(([item_id, qty]) => ({ item_id, qty }));
        if (!items.length) return toast('請至少選擇一項', 'err');
        const r = await POST('/api/v1/orders/split', { order_id: o.order_id, items });
        close();
        toast(`已拆出 ${r.child_order_id}（母單 ${nt(r.parent_total_twd)}／子單 ${nt(r.child_total_twd)}）`);
        load();
      },
    }]);
  }

  function shipDialog(o) {
    const reason = h('input', { type: 'text', placeholder: '未付款時必填，會寫入稽核紀錄' });
    const body = h('div', {},
      h('div', { class: 'banner info' }, '這裡出貨不經過掃碼核對，出貨紀錄會標成「未經核對」。'),
      o.paid ? null : h('div', { class: 'banner warn' }, '這張單尚未付款，需店主權限並填寫覆寫原因。'),
      h('label', { class: 'field' }, h('span', {}, '覆寫原因'), reason));
    modal(`出貨 ${o.order_id}`, body, [{
      label: '確認出貨', primary: true,
      onClick: async (close) => {
        const r = await POST('/api/v1/orders/ship', { order_id: o.order_id, override_reason: reason.value || null, verified_by_scan: false });
        close();
        toast('已出貨，並產生客人通知');
        if (r.notification) modal('出貨通知（已透過 LINE 傳給客人）', h('pre', { style: 'white-space:pre-wrap;margin:0;font:inherit' }, r.notification));
        load();
      },
    }]);
  }

  function reconcileDialog() {
    const amount = h('input', { type: 'number', placeholder: '入帳金額' });
    const last5 = h('input', { type: 'text', placeholder: '帳號後五碼（選填）' });
    const result = h('div', { style: 'margin-top:10px' });
    const body = h('div', {},
      h('p', { class: 'small muted', style: 'margin-top:0' }, '用金額找還沒付款的訂單。有好幾筆一樣時要自己選，金額對不上不會自動入帳。'),
      h('label', { class: 'field' }, h('span', {}, '入帳金額 (TWD)'), amount),
      h('label', { class: 'field' }, h('span', {}, '匯款後五碼'), last5),
      h('button', {
        class: 'btn', onClick: async () => {
          try {
            const r = await GET('/api/v1/payments/candidates?amount=' + Number(amount.value));
            result.innerHTML = '';
            if (!r.exact_matches.length) { result.append(h('div', { class: 'banner warn' }, '沒有金額相符的未付款訂單，已標記為待處理，不自動配對。')); return; }
            result.append(h('div', { class: 'small muted', style: 'margin-bottom:6px' }, r.unique ? '唯一符合，可直接認列：' : '多筆符合，請指定：'));
            for (const c of r.exact_matches) {
              result.append(h('div', { class: 'row', style: 'border:1px solid var(--line);border-radius:9px;padding:8px 10px;margin-bottom:6px' },
                h('span', { class: 'mono' }, c.order_id), h('span', {}, c.nickname), h('span', { class: 'spacer', style: 'flex:1' }),
                h('span', {}, nt(c.total_twd)),
                h('button', {
                  class: 'btn sm primary', onClick: async () => {
                    try {
                      await POST('/api/v1/payments/reconcile', { order_id: c.order_id, amount_twd: Number(amount.value), last5: last5.value || null, method: 'transfer' });
                      toast(`${c.order_id} 已認列，狀態轉為已報價`);
                      load();
                    } catch (e) { fail(e); }
                  },
                }, '認列')));
            }
          } catch (e) { fail(e); }
        },
      }, '比對'),
      result);
    modal('付款對帳', body);
  }

  await load();
}

/** 訂單進度條：待確認 → 已報價 → 已購買 → 已到貨 → 已出貨 → 已送達。缺貨、已取消不畫進度。 */
function progressStrip(status) {
  const at = STEPS.indexOf(status);
  if (at < 0) return h('div', { class: 'small muted', style: 'margin-bottom:10px' }, `目前狀態：${status}`);
  return h('ol', { class: 'order-steps', 'aria-label': '訂單進度' }, ...STEPS.map((s, i) =>
    h('li', { class: i < at ? 'done' : i === at ? 'now' : '', 'aria-current': i === at ? 'step' : null }, s)));
}

/**
 * 「這一團已到台灣」：找出有「已購買」訂單的團。有指定團（訂單管理帶 batch、採買清單的本團）就直接用；
 * 沒有的話列出每一團各幾張讓人選。
 */
export async function pickArrivedBatch(batch, onDone) {
  if (batch) return arrivedBatchDialog(batch, onDone);
  const rows = await GET('/api/v1/orders/list?status=' + encodeURIComponent('已購買'));
  const byBatch = new Map();
  for (const o of rows) byBatch.set(o.batch || '', (byBatch.get(o.batch || '') || 0) + 1);
  if (!byBatch.size) return modal('這一團已到台灣', h('div', { class: 'empty' }, '目前沒有「已購買」（買齊了、還在日本）的訂單。'));
  if (byBatch.size === 1 && [...byBatch.keys()][0]) return arrivedBatchDialog([...byBatch.keys()][0], onDone);
  modal('哪一團到台灣了？', h('div', {},
    h('p', { class: 'small muted', style: 'margin-top:0' }, '下面是有「已購買」訂單的團，選一團繼續（下一步會再確認件數）。'),
    ...[...byBatch.entries()].map(([b, n]) => h('div', { class: 'row', style: 'border:1px solid var(--line);border-radius:9px;padding:8px 10px;margin-bottom:6px' },
      h('span', { class: 'mono' }, b || '（沒有團別）'), h('span', { class: 'spacer', style: 'flex:1' }), h('span', { class: 'small' }, `${n} 張`),
      b ? h('button', { class: 'btn sm primary', onClick: () => arrivedBatchDialog(b, onDone).catch(fail) }, '選這團') : null))));
}

/** 先 dry_run 問後端這一團有幾張，確認件數後才真的標記。 */
export async function arrivedBatchDialog(batch, onDone) {
  const pre = await POST('/api/v1/orders/mark-arrived', { batch, dry_run: true });
  if (!pre.count) return modal(`${batch} 已到台灣`, h('div', { class: 'empty' }, `${batch} 這一團目前沒有「已購買」的訂單（可能還沒買齊，或已經標過了）。`));
  return markArrivedDialog(null, `${batch} 這一團`, onDone, { batch, ids: pre.order_ids });
}

async function markArrivedDialog(orderIds, label, onDone, { batch = null, ids = orderIds } = {}) {
  const reason = h('input', { type: 'text', placeholder: '選填，例如：12/24 行李到了', maxlength: '200' });
  const body = h('div', {},
    h('div', { class: 'banner info', style: 'margin-top:0' },
      h('b', {}, `${label}：${ids.length} 張訂單`), ' 會從「已購買」改成「已到貨」，並用 LINE 通知客人「商品已經到台灣」。'),
    h('div', { class: 'small mono', style: 'margin:8px 0;max-height:140px;overflow:auto' }, ids.join('、')),
    h('label', { class: 'field' }, h('span', {}, '備註（寫進稽核紀錄）'), reason));
  modal('確認已到台灣', body, [{
    label: `確認 ${ids.length} 張已到貨`, primary: true,
    onClick: async (close) => {
      const r = await POST('/api/v1/orders/mark-arrived', batch && !orderIds
        ? { batch, reason: reason.value.trim() || null }
        : { order_ids: orderIds, reason: reason.value.trim() || null });
      close();
      toast(`已標記 ${r.count} 張已到貨` + (r.skipped.length ? `，跳過 ${r.skipped.length} 張（${r.skipped[0].reason}${r.skipped.length > 1 ? '…' : ''}）` : ''));
      if (onDone) onDone();
    },
  }]);
}

/** 已出貨 → 已送達（店家標記）。客人不會收到通知；出貨滿 N 天的每天晚上也會自動結案。 */
export async function deliveredDialog(ids, onDone) {
  if (!ids.length) return;
  const reason = h('input', { type: 'text', placeholder: '選填，例如：物流顯示已取件', maxlength: '200' });
  modal('標記已送達', h('div', {},
    h('div', { class: 'banner info', style: 'margin-top:0' }, h('b', {}, `${ids.length} 張訂單`), ' 會從「已出貨」改成「已送達」（這筆結案）。不會通知客人。'),
    h('div', { class: 'small mono', style: 'margin:8px 0;max-height:140px;overflow:auto' }, ids.join('、')),
    h('label', { class: 'field' }, h('span', {}, '備註（寫進稽核紀錄）'), reason)), [{
    label: `確認 ${ids.length} 張已送達`, primary: true,
    onClick: async (close) => {
      const r = await POST('/api/v1/orders/mark-delivered', { order_ids: ids, reason: reason.value.trim() || null });
      close();
      toast(`已標記 ${r.count} 張已送達` + (r.skipped.length ? `，跳過 ${r.skipped.length} 張（${r.skipped[0].reason}${r.skipped.length > 1 ? '…' : ''}）` : ''));
      if (onDone) onDone();
    },
  }]);
}

/** 頁首「↗ 匯出備份」：目前全部訂單（不分團）存成 CSV。看不到金額的角色就不匯出金額。 */
export async function exportBackup() {
  const rows = await GET('/api/v1/orders/list');
  const price = session.can('order.read.price');
  const cols = [
    { label: '訂單編號', key: 'order_id' }, { label: '團別', key: 'batch' }, { label: '客人', key: 'nickname' },
    { label: '狀態', key: 'status' }, { label: '付款', get: (o) => (o.paid ? '已付' : '未付') },
    ...(price ? [{ label: '金額', key: 'total_twd' }, { label: '運費', key: 'ship_fee_twd' }] : []),
    { label: '品項', get: (o) => (o.items || []).map((i) => `${i.name_zh || i.name}×${i.qty}${i.size ? `(${i.size})` : ''}`).join('、') },
    { label: '取貨', key: 'pickup' }, { label: '建立時間', key: 'created_at' },
  ];
  downloadCsv(`heeehababy-orders-${twToday()}.csv`, cols, rows);
  toast(`已匯出 ${rows.length} 張訂單`);
}


/** 第 4 輪物流：勾選的訂單建立綠界寄件單，結果一張一張列出來（成功給寄件代碼、失敗給原因）。 */
async function createShipments(ids, done) {
  if (!ids.length) return;
  if (!confirm(`要幫 ${ids.length} 張訂單建立綠界寄件單嗎？（建好之後到「超商寄件」列印託運單）`)) return;
  const r = await POST('/api/v1/logistics/create', { order_ids: ids });
  const body = h('div', {},
    h('div', { class: 'banner ' + (r.failed ? 'warn' : 'info') }, `成功 ${r.created} 筆${r.failed ? `、失敗 ${r.failed} 筆` : ''}。到「超商寄件」可以列印託運單。`),
    h('table', {}, h('tbody', {}, ...r.results.map((x) => h('tr', {},
      h('td', { class: 'mono small' }, x.order_ids.join('、')),
      h('td', {}, x.ok
        ? h('div', {}, h('span', { class: 'tag green' }, '成功'), ` ${x.brand} ${x.store_name || ''}`, h('div', { class: 'mono small' }, `寄件代碼 ${[x.cvs_payment_no, x.cvs_validation_no].filter(Boolean).join(' ')}`))
        : h('span', { class: 'tag red' }, x.message)))))));
  modal('建立寄件單', body, [h('a', { class: 'btn primary', href: '#/cvs' }, '去超商寄件頁')]);
  done();
}

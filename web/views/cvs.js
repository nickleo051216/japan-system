import { GET, POST, h, nt, dt, toast, fail, session } from '../app.js';

/**
 * 超商寄件（綠界物流 C2C 超商店到店，2026-12-21 第 4 輪，029）。
 *
 *   1. 待建寄件單：已到貨、已付款、超商取貨、還沒建過的訂單 → 勾選 →「📦 建立寄件單（N 筆）」
 *      逐張問綠界，每張回成功（寄件代碼）或失敗原因。
 *   2. 寄件代碼清單：訂單、超商、寄件代碼、物流單號四欄＋狀態；勾選 →「🖨️ 列印託運單」
 *      （一家超商開一個綠界列印頁）。
 *   3. 物流狀態看板：上面的數字格（已建單、運送中、到門市、已取貨、退回、失敗）點了篩選；「🔄 補查狀態」。
 */

const TILE = { created: 'yellow', shipped: 'blue', arrived: 'purple', picked_up: 'green', returned: 'plain', failed: 'plain' };
const STATUS = {
  created: ['已建單，等寄出', 'amber'], shipped: ['運送中', 'blue'], arrived: ['已到門市', 'blue'],
  picked_up: ['已取貨', 'green'], returned: ['退回', 'red'], failed: ['建立失敗', 'red'], creating: ['建立中', ''], cancelled: ['已取消', ''],
};
const BOARD = ['created', 'shipped', 'arrived', 'picked_up', 'returned', 'failed'];

/** 綠界的列印頁要用表單 POST 打開（另開分頁）。 */
function openEcpayForm(form) {
  const el = h('form', { method: form.method || 'POST', action: form.action, target: '_blank', style: 'display:none' },
    ...Object.entries(form.fields).map(([k, v]) => h('input', { type: 'hidden', name: k, value: v })));
  document.body.append(el);
  el.submit();
  el.remove();
}

export async function render(root, ctx) {
  const statusFilter = ctx.query.status || '';
  const isOwner = session.can('settings.write');
  const [cfg, list, arrived] = await Promise.all([
    isOwner ? GET('/api/v1/settings/logistics').catch(() => null) : Promise.resolve(null),
    GET('/api/v1/logistics/shipments' + (statusFilter ? `?status=${encodeURIComponent(statusFilter)}` : '')),
    GET('/api/v1/orders/list?status=' + encodeURIComponent('已到貨') + '&limit=300'),
  ]);

  if (!list.ready) {
    root.append(h('div', { class: 'banner warn' }, '資料庫還沒跑 029（綠界物流），這一頁還不能用。'));
    return;
  }
  if (cfg && !cfg.enabled) {
    root.append(h('div', { class: 'banner warn' }, '綠界物流還沒開啟。', h('a', { href: '#/cvs-settings' }, '到「物流設定」開啟 →')));
  }

  // ---- 狀態看板 ----
  const counts = list.counts || {};
  root.append(h('div', { class: 'tiles' }, ...BOARD.map((s) => {
    const [label] = STATUS[s];
    const on = statusFilter === s;
    const n = counts[s] || 0;
    return h('a', { class: `tile ${TILE[s]}${n ? '' : ' zero'}`, href: on ? '#/cvs' : `#/cvs?status=${s}`, style: on ? 'outline:2px solid var(--brick)' : '' },
      h('div', { class: 'tk' }, label), h('div', { class: 'tn' }, String(n)), h('div', { class: 'ts' }, on ? '再點一次看全部' : '點了只看這個'));
  })));

  // ---- 1. 待建寄件單 ----
  const ready = arrived.filter((o) => o.paid && !o.logistics_id && o.pickup && o.pickup !== '宅配到府');
  const picked = new Set();
  const createBtn = h('button', { class: 'btn primary', disabled: true }, '📦 建立寄件單（0 筆）');
  const syncCreate = () => { createBtn.textContent = `📦 建立寄件單（${picked.size} 筆）`; createBtn.disabled = !picked.size; };
  const resultBox = h('div', {});
  createBtn.onclick = async () => {
    createBtn.disabled = true; createBtn.textContent = '向綠界建立中…';
    try {
      const r = await POST('/api/v1/logistics/create', { order_ids: [...picked] });
      toast(`建立成功 ${r.created} 筆${r.failed ? `、失敗 ${r.failed} 筆` : ''}`, r.failed ? 'err' : '');
      resultBox.innerHTML = '';
      resultBox.append(h('div', { class: 'table-wrap' }, h('table', { class: 'stack' },
        h('thead', {}, h('tr', {}, h('th', {}, '訂單'), h('th', {}, '結果'), h('th', {}, '寄件代碼'), h('th', {}, '物流單號'))),
        h('tbody', {}, ...r.results.map((x) => h('tr', {},
          h('td', { class: 'mono small' }, x.order_ids.join('、')),
          h('td', {}, x.ok ? h('span', { class: 'tag green' }, `成功｜${x.brand} ${x.store_name || ''}`) : h('span', { class: 'tag red' }, x.message)),
          h('td', { class: 'mono' }, x.ok ? [x.cvs_payment_no, x.cvs_validation_no].filter(Boolean).join(' ') : '—'),
          h('td', { class: 'mono small' }, x.ok ? x.allpay_logistics_id : '—')))))));
      if (r.created) setTimeout(() => ctx.reload(), 1500);
      else syncCreate();
    } catch (e) { fail(e); syncCreate(); }
  };
  const allBox = h('input', { type: 'checkbox', onChange: () => {
    picked.clear();
    rowBoxes.forEach((b) => { b.checked = allBox.checked; if (allBox.checked) picked.add(b.value); });
    syncCreate();
  } });
  const rowBoxes = [];
  root.append(h('div', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, `待建寄件單（${ready.length}）`), h('div', { class: 'spacer' }), createBtn),
    h('div', { class: 'card-body' },
      h('div', { class: 'tiny muted' }, '已到貨、已付款、超商取貨、還沒建過寄件單的訂單。門市要是客人用地圖選的，收件人姓名要中文 2～5 字或英文 4～10 字母。'),
      ready.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'stack' },
        h('thead', {}, h('tr', {}, h('th', {}, allBox), h('th', {}, '訂單'), h('th', {}, '客人'), h('th', {}, '收件人'), h('th', {}, '門市'), h('th', {}, '金額'))),
        h('tbody', {}, ...ready.map((o) => {
          const box = h('input', { type: 'checkbox', value: o.order_id, onChange: () => { if (box.checked) picked.add(o.order_id); else picked.delete(o.order_id); syncCreate(); } });
          rowBoxes.push(box);
          return h('tr', {}, h('td', {}, box), h('td', { class: 'mono small' }, o.order_id), h('td', {}, o.nickname || ''),
            h('td', {}, h('span', { class: 'tiny muted' }, '收件人 '), o.recipient_name || '—'),
            h('td', { class: 'small' }, o.pickup, o.ship_group_id ? h('span', { class: 'tag', style: 'margin-left:4px' }, '併單') : null),
            h('td', {}, nt(o.total_twd)));
        })))) : h('div', { class: 'empty' }, '目前沒有要建寄件單的訂單'),
      resultBox)));

  // ---- 2. 寄件代碼清單 ----
  const sel = new Set();
  const printBtn = h('button', { class: 'btn', disabled: true }, '🖨️ 列印託運單（0）');
  const syncPrint = () => { printBtn.textContent = `🖨️ 列印託運單（${sel.size}）`; printBtn.disabled = !sel.size; };
  printBtn.onclick = async () => {
    try {
      const r = await POST('/api/v1/logistics/print', { logistics_ids: [...sel] });
      r.forms.forEach(openEcpayForm);
      toast(`已開啟 ${r.forms.length} 個綠界列印頁（共 ${r.count} 筆）`);
    } catch (e) { fail(e); }
  };
  const syncBtn = h('button', { class: 'btn', onClick: async () => {
    syncBtn.disabled = true; syncBtn.textContent = '補查中…';
    try {
      const r = await POST('/api/v1/logistics/sync', {});
      toast(`查了 ${r.checked} 筆，更新 ${r.updated} 筆${r.errors.length ? `，${r.errors.length} 筆查不到` : ''}`);
      ctx.reload();
    } catch (e) { fail(e); syncBtn.disabled = false; syncBtn.textContent = '🔄 補查狀態'; }
  } }, '🔄 補查狀態');
  const rows = list.shipments;
  root.append(h('div', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, statusFilter ? `寄件代碼清單：${STATUS[statusFilter] ? STATUS[statusFilter][0] : statusFilter}` : '寄件代碼清單'),
      h('div', { class: 'spacer' }), syncBtn, printBtn),
    h('div', { class: 'table-wrap' }, h('table', { class: 'stack' },
      h('thead', {}, h('tr', {}, h('th', {}, ''), h('th', {}, '訂單'), h('th', {}, '超商'), h('th', {}, '寄件代碼'), h('th', {}, '物流單號'), h('th', {}, '狀態'))),
      h('tbody', {}, ...(rows.length ? rows.map((s) => {
        const printable = !!s.allpay_logistics_id && !['failed', 'creating', 'cancelled'].includes(s.status);
        const box = h('input', { type: 'checkbox', disabled: !printable, onChange: () => { if (box.checked) sel.add(s.logistics_id); else sel.delete(s.logistics_id); syncPrint(); } });
        const [label, tone] = STATUS[s.status] || [s.status, ''];
        return h('tr', {},
          h('td', {}, box),
          h('td', {}, h('div', { class: 'mono small' }, s.order_ids.join('、')), h('div', { class: 'tiny muted' }, `${s.nickname || ''}｜收件人 ${s.receiver_name || '—'}`)),
          h('td', { class: 'small' }, `${s.brand} ${s.store_name || ''}`, h('div', { class: 'tiny muted' }, s.store_id || '')),
          h('td', { class: 'mono' }, h('span', { class: 'tiny muted' }, '寄件代碼 '), s.send_code || '—'),
          h('td', { class: 'mono small' }, h('span', { class: 'tiny muted' }, '物流單號 '), s.allpay_logistics_id || '—'),
          h('td', {}, h('span', { class: 'tag ' + tone }, label),
            h('div', { class: 'tiny muted' }, s.status === 'failed' ? (s.error_msg || '') : (s.rtn_msg || '')),
            h('div', { class: 'tiny muted' }, dt(s.status_at || s.created_at))));
      }) : [h('tr', {}, h('td', { colspan: '6', class: 'empty' }, statusFilter ? '這個狀態目前沒有寄件單' : '還沒有寄件單'))]))))));
}

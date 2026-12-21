import { GET, POST, h, nt, statusTag, toast, fail, modal, session, dt } from '../app.js';
import { deliveredDialog } from './orders.js';

/** F-09 看圖理貨 — 對照客人原始圖片撿貨。 */
export async function render(root) {
  const wrap = h('div', {});
  root.append(h('div', { class: 'banner info' },
    '每張卡片顯示客人當初傳來的原始圖片，包貨人員照圖撿貨。此頁出貨不經掃碼核對，稽核紀錄會標記為「未經核對」；'
    + '建議改走「掃碼核對工作站」。'));
  root.append(wrap);

  const shippedBox = h('div', {});
  root.append(shippedBox);

  /** 2026-12-21（第 3 輪 B）：已出貨、還沒結案的單 → 勾選後一次「標記已送達」。出貨滿 N 天也會自動結案。 */
  async function loadShipped() {
    shippedBox.innerHTML = '';
    if (!session.can('shipment.write')) return;
    const rows = await GET('/api/v1/orders/list?status=' + encodeURIComponent('已出貨'));
    if (!rows.length) return;
    const picked = new Set();
    const btn = h('button', { class: 'btn primary sm', disabled: true,
      onClick: () => deliveredDialog([...picked], () => loadShipped().catch(fail)).catch(fail) }, '✅ 標記已送達');
    const sync = () => { btn.disabled = !picked.size; btn.textContent = picked.size ? `✅ 標記已送達（${picked.size}）` : '✅ 標記已送達'; };
    const boxes = rows.map((o) => h('input', { type: 'checkbox', value: o.order_id, 'aria-label': `選取 ${o.order_id}`,
      onChange: (e) => { if (e.target.checked) picked.add(o.order_id); else picked.delete(o.order_id); sync(); } }));
    const all = h('input', { type: 'checkbox', 'aria-label': '全選',
      onChange: (e) => { for (const b of boxes) { b.checked = e.target.checked; if (b.checked) picked.add(b.value); else picked.delete(b.value); } sync(); } });
    shippedBox.append(h('div', { class: 'card', style: 'margin-top:14px' },
      h('div', { class: 'card-head' }, h('h2', {}, `🚚 已出貨、等送達（${rows.length} 張）`), h('div', { class: 'spacer' }), btn),
      h('p', { class: 'tiny muted', style: 'margin:0 0 8px' }, '物流送達就算結案，客人不用按「已收到」。沒標的話，出貨滿幾天（設定頁可以改，預設 7 天）晚上會自動結案。'),
      h('div', { class: 'table-wrap' }, h('table', {},
        h('thead', {}, h('tr', {}, h('th', {}, all), h('th', {}, '訂單'), h('th', {}, '客人'), h('th', {}, '建立'))),
        h('tbody', {}, ...rows.map((o, i) => h('tr', {},
          h('td', {}, boxes[i]), h('td', { class: 'mono' }, o.order_id), h('td', {}, o.nickname), h('td', { class: 'tiny muted' }, dt(o.created_at)))))))));
  }

  async function load() {
    loadShipped().catch(fail);
    const orders = await GET('/api/v1/packing/list');
    wrap.innerHTML = '';
    if (!orders.length) { wrap.append(h('div', { class: 'card' }, h('div', { class: 'empty' }, '目前沒有已到貨待出貨的訂單'))); return; }
    const grid = h('div', { class: 'grid cols-2' });
    for (const o of orders) {
      const items = h('div', { class: 'grid', style: 'grid-template-columns:repeat(auto-fill,minmax(96px,1fr));gap:10px;margin-top:10px' });
      for (const i of o.items) {
        items.append(h('div', { style: 'text-align:center' },
          i.image_url ? h('img', { class: 'thumb lg', src: i.image_url, alt: i.name_zh, style: 'width:100%;height:96px' })
            : h('div', { class: 'thumb lg ph', style: 'width:100%;height:96px', role: 'img', 'aria-label': i.name_zh }, '📦'),
          h('div', { class: 'tiny', style: 'margin-top:4px' }, i.name_zh, i.size ? `（${i.size}）` : ''),
          h('div', { class: 'tiny muted' }, `×${i.qty}`)));
      }
      grid.append(h('div', { class: 'card', style: 'padding:14px' },
        h('div', { class: 'row' },
          h('strong', { class: 'mono' }, o.order_id), statusTag(o.status),
          o.paid ? h('span', { class: 'tag green' }, '已付') : h('span', { class: 'tag amber' }, '未付'),
          // 併單／拆單核准後的出貨單：同一張出貨單的要裝同一箱（到「出貨申請・出貨單」整箱寄）。
          o.ship_group_id ? h('a', { class: 'tag blue', href: '#/ship-requests?tab=' + encodeURIComponent('出貨單') }, `同箱 ${o.ship_group_id}`) : null,
          h('span', { class: 'spacer', style: 'flex:1' }),
          h('span', { class: 'muted small' }, o.nickname)),
        'total_twd' in o ? h('div', { class: 'tiny muted', style: 'margin-top:4px' }, nt(o.total_twd)) : null,
        !o.coverage.complete ? h('div', { class: 'banner warn', style: 'margin-top:10px' }, `尚缺：${o.coverage.missing.join('、')}`) : null,
        items,
        h('div', { class: 'row', style: 'margin-top:12px' },
          h('a', { class: 'btn sm', href: `#/labels?order_ids=${o.order_id}` }, '列印標籤'),
          h('button', { class: 'btn sm', onClick: () => shipDialog(o) }, '直接出貨'))));
    }
    wrap.append(grid);
  }

  function shipDialog(o) {
    const reason = h('input', { type: 'text', placeholder: o.paid ? '選填' : '未付款必填，需店主權限' });
    modal(`出貨 ${o.order_id}`, h('div', {},
      h('div', { class: 'banner warn' }, '沒有掃碼核對的出貨，操作紀錄會標成「手動出貨，沒有掃碼核對」。'),
      h('label', { class: 'field' }, h('span', {}, '覆寫原因'), reason)), [{
      label: '確認出貨', primary: true,
      onClick: async (close) => {
        const r = await POST('/api/v1/orders/ship', { order_id: o.order_id, override_reason: reason.value || null, verified_by_scan: false });
        close();
        toast('已出貨');
        if (r.notification) modal('出貨通知（已透過 LINE 傳給客人）', h('pre', { style: 'white-space:pre-wrap;margin:0;font:inherit' }, r.notification));
        load();
      },
    }]);
  }

  await load();
}

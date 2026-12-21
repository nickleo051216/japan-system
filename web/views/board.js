import { GET, POST, h, nt, jpy, pct, toast, fail, modal, session } from '../app.js';
import { compressImage } from './shop.js';
import { loadCarts, mountCarts } from './carts.js';
import { arrivedBatchDialog } from './orders.js';

/**
 * 連線採買清單（2026-11-25 照周小姐影片 3；原「現場採購看板」）。
 *
 * 上面 3 個數字（還要買幾件、已經買到幾件、缺貨／部分），篩選 chips、搜尋，
 * 底下一張商品一張大照片卡：黃色「✓ 已購買」一按就記成買足；「缺貨」記成 0 件並通知店主。
 * 認領規則不變：別人認領中的品項，只會看到「🔒 誰認領中」，不能替他按。
 *
 * 2026-12-04（周小姐手機實測）：
 *   - 「客人購物車」併進來當一個篩選 chip：客人丟進購物車、還沒變成訂單的東西也看得到，
 *     每件標清楚「待報價／待客人確認／客人已確認／已結帳」，報價只有店主能按。
 *   - 掃標籤視窗多「📷 拍商品」：AI 讀商品或價格標籤，自動填商品名稱和台幣售價。
 */
const STATE = {
  open: ['', '待採買'], claimed: ['blue', '採買中'], got: ['green', '已購買'],
  partial: ['amber', '買到一部分'], out_of_stock: ['red', '缺貨'],
};
const FILTERS = [
  { key: 'all', label: '全部', test: () => true },
  { key: 'todo', label: '待採買', test: (r) => r.state === 'open' || r.state === 'claimed' },
  { key: 'mine', label: '我認領的', test: (r) => r.claimed_by_me },
  { key: 'got', label: '已購買', test: (r) => r.state === 'got' },
  { key: 'issue', label: '缺貨・部分', test: (r) => r.state === 'out_of_stock' || r.state === 'partial' },
  // 不是採買列：切到這個 chip 時底下換成客人購物車（依客人分組）。
  { key: 'carts', label: '🛒 客人購物車', carts: true, test: () => false },
  // 2026-12-20：客人確認過的品項想取消，店主同意或拒絕（只有店主看得到）
  { key: 'cancel', label: '🙋 取消申請', cancel: true, test: () => false },
];

export async function render(root, ctx) {
  const showCost = session.can('order.read.cost');
  const isOwner = session.member.role === 'owner';
  let filter = FILTERS.some((f) => f.key === ctx.query.f) ? ctx.query.f : 'all';
  let line = '';   // 採購線（商品資料庫填的）：'' = 全部、'__none' = 待分類
  let q = '';
  const wrap = h('div', {});
  root.append(wrap);
  let rows = [];
  let batch = '';
  let carts = null;   // 客人購物車清單（看不到的角色就是 null，chip 不顯示）
  let cancels = null;   // 取消申請（店主才有；027 還沒跑就是空的）
  const cartState = { stage: '', photoOnly: null };   // 客人購物車裡選的篩選（自動更新後保留）
  const canCarts = session.can('order.read');

  ctx.onRefresh(() => load());   // 2026-12-04 自動更新：保留篩選 chip
  async function load() {
    const [d, c, cc] = await Promise.all([
      GET('/api/v1/procurement/board' + (ctx.query.batch ? `?batch=${encodeURIComponent(ctx.query.batch)}` : '')),
      canCarts ? loadCarts().catch(() => null) : null,
      isOwner ? GET('/api/v1/cart-cancels/list').catch(() => null) : null,
    ]);
    rows = d.rows; batch = d.batch; carts = c; cancels = cc;
    draw();
  }
  const cartCount = () => (carts ? carts.items.length : 0);

  function draw() {
    wrap.innerHTML = '';
    const left = rows.filter((r) => ['open', 'claimed'].includes(r.state)).reduce((s, r) => s + (r.need_qty - (r.got_qty || 0)), 0);
    const got = rows.reduce((s, r) => s + (['got', 'partial'].includes(r.state) ? (r.got_qty || 0) : 0), 0);
    const issues = rows.filter((r) => ['partial', 'out_of_stock'].includes(r.state)).length;
    wrap.append(h('div', { class: 'lc-stats' },
      h('div', {}, h('b', {}, String(left)), h('span', {}, '還要買的件數')),
      h('div', {}, h('b', {}, String(got)), h('span', {}, '已經買到')),
      h('div', {}, h('b', {}, String(issues)), h('span', {}, '缺貨・部分'))));

    const search = h('input', { type: 'search', placeholder: '搜尋商品、品牌、下單的客人…', value: q });
    search.addEventListener('input', () => { q = search.value.trim(); drawList(); });
    wrap.append(h('button', { class: 'btn primary', type: 'button', style: 'width:100%;margin:12px 0 0', onClick: scanDialog }, '📷 掃標籤・補登漏喊商品'));
    // 028：買齊的訂單是「已購買」（還在日本），整團回到台灣時按這裡，一次標成已到貨（會先確認件數）。
    if (session.can('order.write') && batch) {
      wrap.append(h('button', { class: 'btn', type: 'button', style: 'width:100%;margin:8px 0 0',
        onClick: () => arrivedBatchDialog(batch, () => load()).catch(fail) }, `✈️ ${batch} 這一團已到台灣`));
    }
    wrap.append(h('div', { class: 'lc-tools' },
      h('div', { class: 'chips' }, ...FILTERS.filter((f) => (!f.carts || carts) && (!f.cancel || (cancels && cancels.length))).map((f) => h('button', {
        type: 'button', class: 'chip' + (f.key === filter ? ' on' : '') + (f.carts || f.cancel ? ' cart-chip' : ''), onClick: () => { filter = f.key; draw(); },
      }, f.label, ' ', h('b', {}, String(f.carts ? cartCount() : f.cancel ? cancels.length : rows.filter(f.test).length))))),
      filter === 'carts' || filter === 'cancel' ? null : search,
      h('button', { class: 'btn sm', type: 'button', onClick: () => load().catch(fail) }, '↻ 更新清單')));
    if (filter === 'cancel') {
      const box = h('div', { class: 'lc-grid' });
      wrap.append(box);
      if (!cancels || !cancels.length) box.append(h('div', { class: 'card', style: 'grid-column:1/-1' }, h('div', { class: 'empty' }, '目前沒有取消申請')));
      for (const r of cancels || []) box.append(cancelCard(r));
      return;
    }
    if (filter === 'carts' && carts) {
      const panel = h('div', {});
      wrap.append(panel);
      mountCarts(panel, { data: carts, only: ctx.query.only, state: cartState }).catch(fail);
      return;
    }
    // 採購線（日本線／韓國線…）：商品資料庫有填才會出現；沒填的算「待分類」。
    const lines = [...new Set(rows.map((r) => r.line).filter(Boolean))].sort();
    if (lines.length) {
      wrap.append(h('div', { class: 'chips', style: 'margin:-4px 0 12px' }, ...[['', '全部採購線'], ['__none', '待分類'], ...lines.map((l) => [l, l])].map(([k, label]) =>
        h('button', { type: 'button', class: 'chip' + (line === k ? ' on' : ''), onClick: () => { line = k; draw(); } }, label))));
    }
    const list = h('div', { class: 'lc-grid' });
    wrap.append(list);
    const drawList = () => {
      list.innerHTML = '';
      const f = FILTERS.find((x) => x.key === filter);
      const kw = q.toLowerCase();
      const shown = rows.filter(f.test).filter((r) => !line || (line === '__none' ? !r.line : r.line === line)).filter((r) => !kw || [r.name_zh, r.name_local, r.brand, r.sku, ...r.buyers.map((b) => b.nickname)]
        .some((v) => String(v || '').toLowerCase().includes(kw)));
      if (!shown.length) list.append(h('div', { class: 'card', style: 'grid-column:1/-1' }, h('div', { class: 'empty' },
        rows.length ? '沒有符合的商品' : `${batch ? `團別 ${batch}` : '本團'}目前沒有店主報好價的訂單要採買`,
        // 2026-12-04：這裡空的時候，客人購物車裡常常其實有東西（還沒結帳、或結帳了等店主報價）。
        !rows.length && cartCount() ? h('div', { style: 'margin-top:10px' },
          h('button', { class: 'btn primary sm', type: 'button', onClick: () => { filter = 'carts'; draw(); } },
            `🛒 客人購物車裡有 ${cartCount()} 件 → 看看`)) : null)));
      for (const r of shown) list.append(card(r));
    };
    drawList();
  }

  function card(r) {
    const [tone, label] = STATE[r.state] || ['', r.state];
    const mine = r.claimed_by_me;
    const lockedByOther = r.state === 'claimed' && !mine && !isOwner;
    const acts = h('div', { class: 'lc-acts' });
    if (['open', 'claimed'].includes(r.state) && !lockedByOther) {
      acts.append(
        h('button', { class: 'btn primary', type: 'button', onClick: () => report(r, r.need_qty) }, '✓ 已購買'),
        h('button', { class: 'btn', type: 'button', onClick: () => {
          if (confirm(`「${r.name_zh}」記成缺貨？會通知店主決定補買、改品或退款。`)) report(r, 0);
        } }, '缺貨'));
    } else if (lockedByOther) {
      acts.append(h('span', { class: 'tag' }, `🔒 ${r.claimed_by_nickname || '他人'} 認領中`));
    } else {
      if (['got', 'partial'].includes(r.state)) acts.append(h('a', { class: 'btn sm', href: '#/helper?tab=' + encodeURIComponent('請款') }, '拍收據請款'));
      if (mine || isOwner) acts.append(h('button', { class: 'btn ghost sm', type: 'button', onClick: () => resultDialog(r) }, '修改'));
    }
    const more = h('div', { class: 'row tiny', style: 'gap:10px' });
    if (r.state === 'open') more.append(h('button', { class: 'btn ghost sm', type: 'button', onClick: async () => {
      try { await POST('/api/v1/procurement/claim', { proc_id: r.proc_id }); toast('已認領，其他小幫手不會重複買'); load(); } catch (e) { fail(e); load(); }
    } }, '先認領'));
    if (['open', 'claimed'].includes(r.state) && !lockedByOther) more.append(h('button', { class: 'btn ghost sm', type: 'button', onClick: () => resultDialog(r) }, '只買到一部分'));
    if (r.state === 'claimed' && mine) more.append(h('button', { class: 'btn ghost sm', type: 'button', onClick: async () => {
      try { await POST('/api/v1/procurement/release', { proc_id: r.proc_id }); toast('已放掉'); load(); } catch (e) { fail(e); }
    } }, '放掉'));

    return h('div', { class: 'lc-card' },
      h('div', { class: 'lc-photo' },
        r.image_url ? h('img', { src: r.image_url, alt: r.name_zh, loading: 'lazy' }) : null,
        h('span', { class: 'lc-no' + (r.sku ? ' mono' : '') }, r.sku || '無貨號'),
        h('span', { class: 'tag ' + tone }, label)),
      h('div', { class: 'lc-body' },
        h('div', { class: 'lc-name' }, r.name_zh || '（未命名品項）', r.size ? h('span', { class: 'tiny muted' }, `（${r.size}）`) : null, r.brand ? h('span', { class: 'tiny muted' }, `　${r.brand}`) : null),
        h('div', { class: 'tiny muted' }, `要買 ${r.need_qty} 件${r.got_qty ? `・買到 ${r.got_qty}` : ''}`,
          'price_twd' in r ? `・售價 ${nt(r.price_twd)}` : '', 'est_cost_jpy' in r && r.est_cost_jpy ? `・參考 ${jpy(r.est_cost_jpy)}` : ''),
        h('div', { class: 'tiny' }, '下單：' + (r.buyers.length ? r.buyers.map((b) => `${b.nickname}×${b.qty}`).join('、') : '—')),
        showCost && r.unit_cost_twd != null ? h('div', { class: 'tiny' }, `實付 ${jpy(r.unit_cost_jpy)} → 成本 ${nt(r.unit_cost_twd)}　`,
          h('span', { class: 'tag ' + (r.margin_pct >= 20 ? 'green' : 'red') }, `毛利 ${pct(r.margin_pct)}`)) : null,
        acts, more.children.length ? more : null));
  }

  /** 取消申請（2026-12-20）：同意 → 品項移除、通知客人；拒絕 → 可以寫原因、通知客人。 */
  function cancelCard(r) {
    const decide = (action, note) => POST('/api/v1/cart-cancels/decide', { cart_id: r.cart_id, action, note: note || null });
    return h('div', { class: 'lc-card' },
      h('div', { class: 'lc-photo' }, r.image_url ? h('img', { src: r.image_url, alt: r.name, loading: 'lazy' }) : null,
        h('span', { class: 'tag amber' }, '申請取消')),
      h('div', { class: 'lc-body' },
        h('div', { class: 'lc-name' }, r.name, h('span', { class: 'tiny muted' }, `　×${r.qty}`)),
        h('div', { class: 'tiny muted' }, `${r.nickname}${r.member_no ? `（${r.member_no}）` : ''}・${r.source_zh}${r.subtotal_twd != null ? `・${nt(r.subtotal_twd)}` : ''}`),
        h('div', { class: 'tiny' }, '原因：' + (r.reason || '（沒寫）')),
        r.bought ? h('div', { class: 'banner warn', style: 'margin-top:8px' }, r.bought_hint) : null,
        // 2026-12-21：已經結帳進訂單的（修好之前留下的），要到訂單管理移除那一項；這裡只能拒絕
        r.ordered ? h('div', { class: 'banner warn', style: 'margin-top:8px' }, r.ordered_hint,
          r.order_id ? h('div', {}, h('a', { href: `#/orders?q=${encodeURIComponent(r.order_id)}` }, `打開訂單 ${r.order_id} →`)) : null) : null,
        h('div', { class: 'row', style: 'gap:8px;margin-top:10px' },
          r.ordered ? null : h('button', { class: 'btn primary sm', type: 'button', onClick: () => modal('同意取消？', h('p', { class: 'small', style: 'margin:0' },
            `「${r.name}」×${r.qty} 會從 ${r.nickname} 的購物車移除，並 LINE 通知客人。`, r.bought ? h('br') : null, r.bought ? r.bought_hint : null), [
            { label: '取消', onClick: (close) => close() },
            { label: '同意取消', primary: true, onClick: async (close) => { await decide('approve'); close(); toast('已同意，已通知客人'); load(); } },
          ]) }, '同意'),
          h('button', { class: 'btn ghost sm', type: 'button', onClick: () => {
            const note = h('input', { type: 'text', maxlength: '200', placeholder: '例：已經買了，沒辦法取消' });
            modal('拒絕取消', h('label', { class: 'field' }, h('span', {}, '原因（會傳給客人，選填）'), note), [
              { label: '取消', onClick: (close) => close() },
              { label: '拒絕', primary: true, onClick: async (close) => { await decide('reject', note.value.trim()); close(); toast('已拒絕，已通知客人'); load(); } },
            ]);
          } }, '拒絕'))));
  }

  async function report(r, qty) {
    try {
      const res = await POST('/api/v1/procurement/result', { proc_id: r.proc_id, got_qty: qty });
      toast({ got: `已購買：${r.name_zh}`, partial: '已記為部分買到，已通知店主', out_of_stock: '已記為缺貨，已通知店主' }[res.state]);
      load();
    } catch (e) { fail(e); load(); }
  }

  function resultDialog(r) {
    const qty = h('input', { type: 'number', min: '0', inputmode: 'numeric', value: String(r.got_qty ?? r.need_qty) });
    modal('實際買到幾件？', h('div', {},
      h('p', { class: 'small muted', style: 'margin-top:0' }, `${r.name_zh}　要買 ${r.need_qty} 件。填 0 是缺貨；少於需求會通知店主決定補買、改品或退款。`),
      h('label', { class: 'field' }, h('span', {}, '實際買到件數'), qty)), [{
      label: '送出', primary: true,
      onClick: async (close) => { close(); await report(r, Number(qty.value)); },
    }]);
  }

  /**
   * 掃標籤登記採買（影片 3）：拍條碼／QR 或手打貨號 → 選客人 → 選訂單或新增到購物車 → 確認已採買 1 件。
   * 瀏覽器支援 BarcodeDetector（Android Chrome）就自動讀條碼；iPhone Safari 讀不到，請手打貨號。
   *
   * 2026-12-04：
   *   - 「📷 拍商品」：拍商品或價格標籤 → 跟「多張照片上架」同一套 AI 辨識，自動填商品名稱和台幣售價。
   *     讀不到就留空讓人填（提示字跟「多張照片上架」一樣）。人已經打過的字，AI 不會蓋掉。
   *   - 貨號完全對到型錄或喊單（或只找到一筆）就直接帶出品名和售價，不用再點一次。
   */
  function scanDialog() {
    const st = { match: null, member: null, photo: null, poll: null, typed: { name: false, price: false } };
    const photo = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
    const shot = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
    const code = h('input', { type: 'text', placeholder: '例如 336-0898 或商品編號', autocomplete: 'off' });
    const matches = h('div', { class: 'scan-pick' });
    const who = h('input', { type: 'search', placeholder: '客人暱稱或會員編號（HB-00012）' });
    const people = h('div', { class: 'scan-pick' });
    const order = h('select', {}, h('option', { value: '' }, '新增一筆到購物車'));
    const name = h('input', { type: 'text', maxlength: '60', placeholder: '商品名稱（可以按上面「📷 拍商品」自動填）' });
    const priceIn = h('input', { type: 'number', min: '1', inputmode: 'numeric', placeholder: '台幣售價（選填）' });
    const note = h('input', { type: 'text', maxlength: '80', placeholder: '商品／款式備註（選填）' });
    const shotBox = h('div', { class: 'scan-shot', hidden: true });
    const shotHint = h('div', { class: 'tiny muted' });
    const msg = h('div', { class: 'tiny', role: 'alert' });
    const say = (t, bad) => { msg.textContent = t; msg.style.color = bad ? 'var(--red)' : 'var(--ink-soft)'; };
    name.addEventListener('input', () => { st.typed.name = true; });
    priceIn.addEventListener('input', () => { st.typed.price = true; });

    const pick = (x, el) => {
      st.match = x;
      if (!st.typed.name || !name.value.trim()) name.value = x.name;
      if (x.price_twd && (!st.typed.price || !priceIn.value)) priceIn.value = x.price_twd;
      [...matches.children].forEach((c) => c.classList.toggle('on', c === el));
    };
    const lookup = async () => {
      if (!code.value.trim()) return;
      try {
        const r = await GET('/api/v1/purchase/lookup?code=' + encodeURIComponent(code.value.trim()));
        matches.replaceChildren(...r.matches.map((x) => h('button', { type: 'button', class: 'chip', onClick: (e) => pick(x, e.currentTarget) },
          `${x.source_zh} ${x.id}・${x.name}`)));
        if (!r.matches.length) { st.match = null; say('找不到這個貨號，直接在下面填商品名稱（或按「📷 拍商品」）也可以登記'); return; }
        if (r.best) {
          pick(r.best, [...matches.children][r.matches.findIndex((x) => x.key === r.best.key)]);
          say(`找到了：${r.best.source_zh} ${r.best.id}，已帶出品名${r.best.price_twd ? '和售價' : ''}`);
        } else say(`找到 ${r.matches.length} 筆，請點一個`);
      } catch (e) { say(e.message, true); }
    };
    code.addEventListener('change', lookup);
    photo.addEventListener('change', async () => {
      const f = photo.files && photo.files[0];
      photo.value = '';
      if (!f) return;
      if (!('BarcodeDetector' in window)) { say('這支手機的瀏覽器讀不了條碼，請手打貨號，或按「📷 拍商品」讓 AI 讀品名', true); return; }
      try {
        const bmp = await createImageBitmap(f);
        const found = await new window.BarcodeDetector().detect(bmp);
        if (!found.length) { say('照片裡找不到條碼，請再拍清楚一點，或手打貨號', true); return; }
        code.value = found[0].rawValue; lookup();
      } catch (e) { say('讀條碼失敗：' + e.message, true); }
    });

    // ---- 📷 拍商品：AI 讀品名和台幣售價 ----
    const paintShot = (p) => {
      st.photo = p;
      shotBox.hidden = false;
      shotBox.replaceChildren(p.image_url ? h('img', { src: p.image_url, alt: '' }) : h('div', { class: 'thumb ph' }, '📷'),
        h('div', { style: 'flex:1;min-width:0' },
          h('div', { class: 'small' }, p.ocr === 'reading' ? h('span', { class: 'spinner sm' }) : null, ' ', p.ocr === 'reading' ? '正在辨識照片…' : p.ocr === 'done' ? 'AI 辨識好了' : 'AI 沒認出來'),
          shotHint));
      if (p.ocr !== 'reading') {
        if (p.name && (!st.typed.name || !name.value.trim())) name.value = p.name;
        if (p.price_twd && (!st.typed.price || !priceIn.value)) priceIn.value = p.price_twd;
        // 提示字跟「多張照片上架」一樣：讀不到價錢就請人填，讀到了請人確認品名。
        shotHint.textContent = p.ocr === 'failed' ? p.hint : !priceIn.value ? '未辨識到單一台幣售價，請填寫' : '請確認商品名稱，可直接修改';
        shotHint.className = 'tiny ' + (p.ocr === 'failed' || !priceIn.value ? 'warn-ink' : 'muted');
      } else {
        shotHint.textContent = '大約半分鐘到一分鐘；可以先去選客人。';
        shotHint.className = 'tiny muted';
      }
    };
    const stopPoll = () => { clearTimeout(st.poll); st.poll = null; };
    const poll = (id, started) => {
      st.poll = setTimeout(async () => {
        if (!document.body.contains(shotBox) || !st.photo || st.photo.photo_id !== id) return stopPoll();
        try {
          const p = await GET('/api/v1/purchase/photo?photo_id=' + encodeURIComponent(id));
          if (p.ocr === 'reading' && Date.now() - started > 3 * 60e3) {
            paintShot({ ...p, ocr: 'failed', hint: 'AI 辨識比較慢，請先直接填商品名稱和台幣售價' }); return;
          }
          paintShot(p);
          if (p.ocr === 'reading') poll(id, started);
        } catch (e) { say(e.message, true); }
      }, 3000);
    };
    shot.addEventListener('change', async () => {
      const f = shot.files && shot.files[0];
      shot.value = '';
      if (!f) return;
      stopPoll();
      shotBox.hidden = false;
      shotBox.replaceChildren(h('div', { class: 'small' }, h('span', { class: 'spinner sm' }), ' 上傳照片中…'));
      try {
        const p = await POST('/api/v1/purchase/photo', { data: await compressImage(f) });
        paintShot(p);
        if (p.ocr === 'reading') poll(p.photo_id, Date.now());
      } catch (e) { shotBox.hidden = true; st.photo = null; say(e.message, true); }
    });

    let t = null;
    who.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(async () => {
        try {
          const rows = await GET('/api/v1/purchase/customers?q=' + encodeURIComponent(who.value.trim()));
          people.replaceChildren(...rows.map((m) => h('button', { type: 'button', class: 'chip', onClick: async (e) => {
            st.member = m; [...people.children].forEach((c) => c.classList.toggle('on', c === e.currentTarget));
            const os = await GET('/api/v1/purchase/orders?member_no=' + encodeURIComponent(m.member_no));
            order.replaceChildren(h('option', { value: '' }, '新增一筆到購物車'),
              ...os.map((o) => h('option', { value: o.order_id }, `加進訂單 ${o.order_id}（${o.status}・${o.items} 件）`)));
          } }, `${m.nickname}・${m.member_no}`)));
        } catch (e) { say(e.message, true); }
      }, 250);
    });

    modal('掃標籤・登記採買', h('div', {},
      h('div', { class: 'field' }, h('span', {}, '先拍一張：條碼自動找商品，或拍商品／價格標籤讓 AI 讀品名'),
        h('div', { class: 'row', style: 'gap:8px' },
          h('label', { class: 'btn primary sm' }, '📷 拍商品', shot),
          h('label', { class: 'btn sm' }, '▥ 拍條碼', photo))),
      shotBox,
      h('label', { class: 'field' }, h('span', {}, '條碼／商品貨號'), code), matches,
      h('label', { class: 'field' }, h('span', {}, '喊單帳戶（客人）'), who), people,
      h('label', { class: 'field' }, h('span', {}, '對應訂單'), order),
      h('label', { class: 'field' }, h('span', {}, '商品名稱'), name),
      h('label', { class: 'field' }, h('span', {}, '台幣售價'), priceIn),
      h('label', { class: 'field' }, h('span', {}, '商品／款式備註（選填）'), note),
      msg), [{
      label: '確認已採買 1 件', primary: true,
      onClick: async (close, { key }) => {
        if (!st.member) { say('請先選客人', true); return; }
        if (!name.value.trim()) { say(st.photo && st.photo.ocr === 'reading' ? 'AI 還在讀照片，等一下或直接填商品名稱' : '請填商品名稱（或先按「📷 拍商品」）', true); return; }
        try {
          const r = await POST('/api/v1/purchase/record', { member_no: st.member.member_no, key: st.match ? st.match.key : null,
            code: code.value.trim() || null, name: name.value.trim(), price_twd: priceIn.value === '' ? null : Number(priceIn.value),
            note: note.value.trim() || null, order_id: order.value || null, qty: 1, photo_id: st.photo ? st.photo.photo_id : null },
            { idempotencyKey: key });   // 2026-12-07（B4）：重按同一次登記用同一把 key
          stopPoll();
          close();
          toast(`已登記：${r.name} → ${r.member.nickname}${r.type === 'order' ? ` 的訂單 ${r.order_id}` : ' 的購物車'}${r.notified ? '，已通知客人' : ''}`);
          load();
        } catch (e) { say(e.message, true); }
      },
    }]);
  }

  await load();
}

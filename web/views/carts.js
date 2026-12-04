import { GET, POST, h, nt, dt, toast, fail, modal, session } from '../app.js';

/**
 * 客人購物車（2026-11-26，周小姐：「客人測試時後台好像沒有同步」）。
 * 2026-12-04 起不是獨立頁籤了：放在「連線採買清單」的「客人購物車」篩選裡，小幫手採買時就看得到。
 *
 * 客人拍照下單、按 +1、文字下單之後，東西先放在客人的購物車，要客人按「確認」「結帳」才會變成訂單。
 *   - 依客人分組，每一件附照片、來源、AI 辨識狀態、價格、上傳時間
 *   - 每一件一個大標籤寫「走到哪一步」：待報價／待客人確認／客人已確認／已結帳，
 *     底下一行「能不能買」，避免小幫手買到客人還沒確認的東西
 *   - 「報價」：只有店主看得到。填品名＋日幣（照價目表換算）或台幣 → LINE 通知客人到購物車確認
 */
const OCR_TAG = { pending: ['AI 辨識中', 'amber'], done: ['AI 已辨識', 'green'], failed: ['AI 沒認出來', 'red'], none: null };
const STAGE_TONE = { quote: 'red', confirm: 'amber', checkout: 'blue', ordered: 'green' };
const STAGES = [
  ['', '全部'], ['quote', '待報價'], ['confirm', '待客人確認'], ['checkout', '客人已確認'], ['ordered', '已結帳'],
];

/** 抓清單（連線採買清單用來算 chip 上的數字）。 */
export const loadCarts = () => GET('/api/v1/carts/admin-list?include_ordered=1');

/**
 * 把客人購物車畫進 root。opts.only = 'photo' 只看拍照下單；opts.data 是已經抓好的清單（省一次請求）。
 */
export async function mountCarts(root, opts = {}) {
  const showPrice = session.can('order.read.price');
  // 採買清單自動更新時會重畫這個區塊：opts.state 記住使用者選的篩選，重畫後還是同一個。
  const memo = opts.state || { stage: '', photoOnly: null };
  let stage = opts.stage || memo.stage || '';
  let photoOnly = memo.photoOnly === null || memo.photoOnly === undefined ? opts.only === 'photo' : memo.photoOnly;
  let data = opts.data || null;
  const search = h('input', { type: 'search', placeholder: '搜尋客人、會員編號、品名…', value: opts.q || '' });
  const chips = h('div', { class: 'chips' });
  const body = h('div', {});
  root.append(
    h('div', { class: 'banner info cart-legend' },
      h('strong', {}, '這些是客人購物車裡、還沒變成訂單的東西。'),
      h('div', { class: 'tiny', style: 'margin-top:6px' },
        h('span', { class: 'tag green' }, '已結帳'), ' ', h('span', { class: 'tag blue' }, '客人已確認'), ' ✓ 可以買'),
      h('div', { class: 'tiny', style: 'margin-top:4px' },
        h('span', { class: 'tag amber' }, '待客人確認'), ' ', h('span', { class: 'tag red' }, '待報價'), ' ✋ 先不要買')),
    h('div', { class: 'lc-tools' }, chips, search),
    body);

  let timer = null;
  const load = async () => {
    const qs = new URLSearchParams({ include_ordered: '1', ...(search.value.trim() ? { q: search.value.trim() } : {}) });
    data = await GET('/api/v1/carts/admin-list?' + qs);
    draw();
  };

  const draw = () => {
    memo.stage = stage; memo.photoOnly = photoOnly;
    const d = data;
    const items = d.items.filter((i) => (!photoOnly || i.source === 'image') && (!stage || i.stage === stage));
    chips.replaceChildren(
      ...STAGES.map(([k, label]) => h('button', { type: 'button', class: 'chip' + (stage === k ? ' on' : ''), onClick: () => { stage = k; draw(); } },
        label, ' ', h('b', {}, String(k ? (d.stages?.[k] ?? 0) : d.items.length)))),
      h('button', { type: 'button', class: 'chip' + (photoOnly ? ' on' : ''), onClick: () => { photoOnly = !photoOnly; draw(); } }, '📷 只看拍照下單'));
    body.innerHTML = '';
    body.append(h('div', { class: 'row', style: 'gap:8px;margin:0 0 10px' },
      d.can_quote ? (d.needs_quote ? h('span', { class: 'tag amber' }, `等你報價 ${d.needs_quote} 件`) : h('span', { class: 'tag green' }, '沒有等報價的拍照下單')) : null,
      h('span', { class: 'tiny muted' }, `${d.customers} 位客人、${d.items.length} 件（含最近 14 天已結帳的）`)));
    if (!items.length) {
      body.append(h('div', { class: 'card' }, h('div', { class: 'empty' }, d.items.length ? '沒有符合的品項' : '客人的購物車目前是空的')));
      return;
    }
    const groups = new Map();
    for (const it of items) {
      const k = it.member_no || it.nickname;
      if (!groups.has(k)) groups.set(k, { nickname: it.nickname, member_no: it.member_no, items: [] });
      groups.get(k).items.push(it);
    }
    for (const g of groups.values()) {
      const buyable = g.items.filter((i) => i.can_buy).length;
      body.append(h('div', { class: 'card', style: 'padding:14px;margin-bottom:12px' },
        h('div', { class: 'row', style: 'gap:6px;margin-bottom:8px' }, h('strong', {}, g.nickname),
          g.member_no ? h('span', { class: 'tiny muted mono' }, g.member_no) : null,
          h('span', { class: 'spacer', style: 'flex:1' }),
          h('span', { class: 'tiny muted' }, `${g.items.length} 件${buyable ? `・可以買 ${buyable}` : ''}`)),
        ...g.items.map((it) => itemRow(it, d.can_quote))));
    }
  };

  const itemRow = (it, canQuote) => {
    const tag = it.stage === 'ordered' ? null : OCR_TAG[it.ocr_status];
    return h('div', { class: 'sr-order cart-row' + (it.needs_quote && canQuote ? ' picked' : '') + (it.can_buy ? ' ok' : ' hold') },
      h('div', { class: 'row', style: 'gap:10px;flex-wrap:nowrap;align-items:flex-start' },
        it.image_url ? h('a', { href: it.image_url, target: '_blank', rel: 'noopener' }, h('img', { class: 'thumb', src: it.image_url, alt: '' }))
          : h('div', { class: 'thumb ph' }, it.source === 'image' ? '📷' : '🛍️'),
        h('div', { style: 'flex:1;min-width:0' },
          h('div', { class: 'row', style: 'gap:6px' },
            h('span', { class: 'tag stage ' + (STAGE_TONE[it.stage] || '') }, it.stage_zh),
            h('span', { class: 'tag' }, it.source_zh),
            tag ? h('span', { class: 'tag ' + tag[1] }, tag[0]) : null),
          h('div', { style: 'margin-top:4px' }, it.name, it.size ? `（${it.size}）` : '', ` ×${it.qty}`),
          h('div', { class: 'tiny ' + (it.can_buy ? 'ok-ink' : 'warn-ink') }, (it.can_buy ? '✓ ' : '✋ ') + it.buy_hint),
          h('div', { class: 'tiny muted' }, [showPrice ? (it.price_twd !== null ? nt(it.price_twd) : '還沒有價格') : null,
            it.stage === 'ordered' ? null : (it.ocr_message || it.note || null), dt(it.created_at)].filter(Boolean).join('・'))),
        canQuote && it.source === 'image' && it.stage !== 'ordered'
          ? h('button', { class: 'btn sm' + (it.needs_quote ? ' primary' : ''), type: 'button', onClick: () => quoteDialog(it) }, it.price_twd === null ? '報價' : '改價')
          : null));
  };

  const quoteDialog = (it) => {
    const name = h('input', { type: 'text', maxlength: '80', value: it.name === '拍照下單' ? '' : it.name, placeholder: '例：Pigeon 母乳實感奶瓶 240ml' });
    const jpyIn = h('input', { type: 'number', min: '1', inputmode: 'numeric', placeholder: '日幣含稅價（照價目表換算）', value: it.jpy_taxed || '' });
    const twdIn = h('input', { type: 'number', min: '1', inputmode: 'numeric', placeholder: '或直接填台幣售價' });
    const errBox = h('div', { class: 'tiny', role: 'alert', style: 'color:var(--red)' });
    modal(`替 ${it.nickname} 報價`, h('div', {},
      it.image_url ? h('img', { src: it.image_url, alt: '', style: 'max-width:100%;max-height:260px;border-radius:12px;margin-bottom:8px' }) : null,
      h('label', { class: 'field' }, h('span', {}, '品名'), name),
      h('div', { class: 'row', style: 'gap:8px' },
        h('label', { class: 'field', style: 'flex:1' }, h('span', {}, '日幣含稅價'), jpyIn),
        h('label', { class: 'field', style: 'flex:1' }, h('span', {}, '台幣售價'), twdIn)),
      h('div', { class: 'tiny muted' }, `數量 ${it.qty}。報好價客人會收到 LINE 通知，到購物車確認後才能結帳。`),
      errBox), [{
      label: '報價並通知客人', primary: true,
      onClick: async (close) => {
        errBox.textContent = '';
        try {
          const r = await POST('/api/v1/carts/quote', { cart_id: it.cart_id, name: name.value.trim(),
            jpy_taxed: jpyIn.value ? Number(jpyIn.value) : null, price_twd: twdIn.value ? Number(twdIn.value) : null });
          close(); toast(`已報價 ${nt(r.price_twd)}${r.notified ? '，並通知客人' : ''}`); load().catch(fail);
        } catch (e) { errBox.textContent = e.message; }
      },
    }]);
  };

  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => load().catch(fail), 300); });
  if (data && !search.value.trim()) draw(); else await load();
}

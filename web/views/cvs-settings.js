import { GET, POST, h, dt, toast, fail } from '../app.js';

/**
 * 物流設定（綠界物流 C2C 超商店到店，2026-12-21 第 4 輪，029）。只有店主看得到。
 *
 * - 開關：沒開時客人照舊手動輸入門市；開了之後超商改成用綠界電子地圖選，後台可以一鍵建寄件單。
 * - 環境：測試（stage）／正式（live），跟金流分開。
 * - 金鑰：物流可以自己填一組；不填就沿用「金流設定」同一個環境的金鑰（周的正式特店物流金鑰可能跟金流一樣）。
 *   存進 Supabase Vault，畫面只看得到末四碼。
 * - 寄件人姓名、手機：建寄件單時送給綠界（姓名要中文 2～5 字或英文 4～10 字母）。
 * 運費照「店家與結算設定」的超商運費（含滿額免運），這裡不另外設。取貨期限照綠界，不自己算。
 */

const ENV_LABEL = { stage: '測試環境', live: '正式寄件' };

export async function render(root, ctx) {
  const d = await GET('/api/v1/settings/logistics');
  const reload = () => ctx.reload();

  if (!d.ready) {
    root.append(h('div', { class: 'banner warn' }, '資料庫還沒跑 029（綠界物流）。請先請系統管理者在 Supabase 執行 supabase/migrations/029_ecpay_logistics.sql，這一頁才能用。'));
    return;
  }

  // ---- 開關 ----
  const toggle = h('button', { class: 'btn' + (d.enabled ? '' : ' primary'), onClick: async () => {
    if (d.enabled && !confirm('關掉之後，客人改回手動輸入門市，後台不能再一鍵建寄件單（已經建好的寄件單照常追蹤）。確定要關嗎？')) return;
    toggle.disabled = true;
    try { await POST('/api/v1/settings/logistics', { enabled: !d.enabled }); toast(d.enabled ? '綠界物流已關閉' : '綠界物流已開啟'); reload(); }
    catch (e) { fail(e); toggle.disabled = false; }
  } }, d.enabled ? '關閉綠界物流' : '開啟綠界物流');
  root.append(h('div', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, '綠界物流'), h('div', { class: 'spacer' }),
      h('span', { class: 'tag ' + (d.enabled ? 'green' : '') }, d.enabled ? `使用中（${ENV_LABEL[d.env]}）` : '沒有開')),
    h('div', { class: 'card-body' },
      h('div', { class: 'banner ' + (d.enabled ? 'info' : 'warn') }, d.enabled
        ? '客人在 LINE 結帳選超商時，會跳到綠界電子地圖選門市；到「超商寄件」頁可以勾選訂單一鍵建寄件單、列印託運單。'
        : '目前客人照舊手動輸入門市。要開之前，請先填好下面的寄件人和金鑰。'),
      h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, toggle),
      h('div', { class: 'tiny muted', style: 'margin-top:10px' },
        '運費照「店家與結算設定」的超商運費（含滿額免運）。取貨期限照綠界。'),
      d.reply_urls
        ? h('div', { class: 'tiny muted', style: 'margin-top:6px' }, '綠界回傳網址（不用改，給綠界客服看用）：',
          h('div', { class: 'mono' }, d.reply_urls.map), h('div', { class: 'mono' }, d.reply_urls.status))
        : h('div', { class: 'banner warn', style: 'margin-top:8px' }, '後端的公開網址（LOGISTICS_REPLY_BASE）還沒設定，綠界打不回來。請聯絡系統管理者。'))));

  // ---- 環境、品牌、寄件人 ----
  const envSel = h('select', {}, ...['stage', 'live'].map((e) => h('option', { value: e, selected: d.env === e }, ENV_LABEL[e])));
  const brandBoxes = d.all_brands.map((b) => {
    const box = h('input', { type: 'checkbox', value: b.subtype, checked: d.brands.includes(b.subtype) });
    return { box, node: h('label', { class: 'chk' }, box, ` ${b.brand}`) };
  });
  const sender = h('input', { type: 'text', value: d.sender_name, placeholder: '例：周小姐（中文 2～5 字）', maxlength: '10' });
  const phone = h('input', { type: 'text', value: d.sender_cellphone, placeholder: '09xxxxxxxx', inputmode: 'numeric' });
  const saveBasic = h('button', { class: 'btn primary', onClick: async () => {
    const brands = brandBoxes.filter((x) => x.box.checked).map((x) => x.box.value);
    if (envSel.value === 'live' && d.env !== 'live' && !confirm('切到正式寄件後，建立的寄件單是真的，會產生運費。確定嗎？')) return;
    saveBasic.disabled = true;
    try {
      await POST('/api/v1/settings/logistics', { env: envSel.value, brands, sender_name: sender.value.trim(), sender_cellphone: phone.value.trim() });
      toast('物流設定已儲存'); reload();
    } catch (e) { fail(e); saveBasic.disabled = false; }
  } }, '儲存');
  root.append(h('div', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, '寄件設定')),
    h('div', { class: 'card-body' },
      h('div', { class: 'grid cols-2' },
        h('label', { class: 'field' }, h('span', {}, '環境'), envSel),
        h('div', { class: 'field' }, h('span', {}, '開放的超商'), h('div', { class: 'row', style: 'gap:12px;flex-wrap:wrap' }, ...brandBoxes.map((x) => x.node))),
        h('label', { class: 'field' }, h('span', {}, '寄件人姓名'), sender),
        h('label', { class: 'field' }, h('span', {}, '寄件人手機'), phone)),
      h('div', { class: 'tiny muted', style: 'margin-top:6px' }, `寄件人、收件人姓名都要${d.name_rule}（綠界規定）。`),
      h('div', { class: 'row', style: 'margin-top:12px' }, saveBasic))));

  // ---- 金鑰 ----
  for (const env of ['stage', 'live']) root.append(credCard(env, d.credentials[env], reload));
}

function credCard(env, c, reload) {
  const f = {
    merchant_id: h('input', { type: 'text', inputmode: 'numeric', autocomplete: 'off', placeholder: c.merchant_id || '特店編號' }),
    hash_key: h('input', { type: 'password', autocomplete: 'new-password', placeholder: c.key_last4 ? `目前 ••••${c.key_last4}` : '16 碼英數' }),
    hash_iv: h('input', { type: 'password', autocomplete: 'new-password', placeholder: c.iv_last4 ? `目前 ••••${c.iv_last4}` : '16 碼英數' }),
  };
  const save = h('button', { class: 'btn primary', onClick: async () => {
    const body = { env, merchant_id: f.merchant_id.value.trim() || c.merchant_id || '', hash_key: f.hash_key.value.trim(), hash_iv: f.hash_iv.value.trim() };
    if (!body.hash_key || !body.hash_iv) { toast('HashKey 和 HashIV 都要填', 'err'); return; }
    save.disabled = true; save.textContent = '向綠界確認中…';
    try { await POST('/api/v1/settings/logistics/credentials', body); toast(`${ENV_LABEL[env]}的物流金鑰已儲存`); reload(); }
    catch (e) { fail(e); }
    finally { save.disabled = false; save.textContent = '向綠界確認並儲存'; }
  } }, '向綠界確認並儲存');
  const actions = [save];
  if (c.source === 'logistics') {
    actions.push(h('button', { class: 'btn', onClick: async () => {
      if (!confirm('改回沿用「金流設定」的金鑰？物流自己這組會刪掉。')) return;
      try { await POST('/api/v1/settings/logistics/credentials', { env, use_payment: true }); toast('已改回沿用金流金鑰'); reload(); }
      catch (e) { fail(e); }
    } }, '改回沿用金流金鑰'));
  }
  const status = c.source === 'logistics'
    ? h('div', { class: 'small' },
      h('span', { class: 'tag ' + (c.verify_ok ? 'green' : 'amber') }, c.verify_ok ? '驗證通過' : '已存（還沒完全確認）'), ' ',
      `物流自己的金鑰｜特店編號 ${c.merchant_id}｜HashKey ••••${c.key_last4}｜HashIV ••••${c.iv_last4}｜${dt(c.verified_at)}`,
      c.verify_msg && !c.verify_ok ? h('div', { class: 'tiny muted' }, c.verify_msg) : null)
    : c.source === 'payment'
      ? h('div', { class: 'small' }, h('span', { class: 'tag blue' }, '沿用金流金鑰'), ` 特店編號 ${c.merchant_id}｜HashKey ••••${c.key_last4}`)
      : h('div', { class: 'small muted' }, '還沒有金鑰（金流也沒有可以沿用的）');
  return h('div', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', {}, `${ENV_LABEL[env]}的物流金鑰`), h('div', { class: 'spacer' }),
      h('span', { class: 'muted tiny' }, env === 'live' ? '綠界特店後台 → 系統開發管理 → 系統介接設定' : '綠界物流文件裡的 C2C 測試特店')),
    h('div', { class: 'card-body' },
      status,
      h('div', { class: 'grid cols-2', style: 'margin-top:12px' },
        h('label', { class: 'field' }, h('span', {}, '特店編號（MerchantID）'), f.merchant_id),
        h('label', { class: 'field' }, h('span', {}, 'HashKey'), f.hash_key),
        h('label', { class: 'field' }, h('span', {}, 'HashIV'), f.hash_iv)),
      h('div', { class: 'tiny muted', style: 'margin-top:6px' }, '物流跟金流用同一組金鑰的話，這裡不用填。金鑰存進 Supabase Vault（加密），畫面只顯示末四碼。'),
      h('div', { class: 'row', style: 'margin-top:12px;gap:8px;flex-wrap:wrap' }, ...actions)));
}

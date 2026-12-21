'use strict';
/**
 * 賣方（店主）通知（2026-12-21 第 3 輪追加 A）。
 *
 * 以前店主要自己開後台才知道客人下單、付款、回報匯款。現在這幾件事會：
 *   1. 一定寫進後台站內通知（notifications.audience = 'owner'，首頁「今天要處理」看得到）
 *   2. 店主在「店家與結算設定」勾選的種類，再推一則 LINE 給每一位店主
 *      （排進 notification_outbox，kind = owner_alert；n8n 通知收集器照 payload.text 發，不用改 n8n）
 *
 * 店主可以勾的種類（settings.owner_notify_kinds，JSON 陣列；沒設定 = 全開）：
 *   new_order          新訂單成立
 *   paid               刷卡付款成功
 *   transfer_reported  客人回報匯款
 *   ocr_failed         AI 認不出照片、要人工報價（同一位客人 30 分鐘內合併成一則）
 *   ship_request       客人送出出貨申請（併單／拆單）
 * 缺貨、部分買到、取消申請一直維持推播（不在勾選清單裡，走原本的路徑）。
 *
 * 推播是「附帶」的：排不進佇列（例如正式庫還沒跑 028，kind owner_alert 不被接受）只記 log，
 * 不讓下單、付款本身失敗。站內通知照樣寫。
 */
const db = require('./db');
const { uid, now } = require('./ids');
const customerNotify = require('./customer-notify');

const KINDS = [
  ['new_order', '新訂單成立'],
  ['paid', '刷卡付款成功'],
  ['transfer_reported', '客人回報匯款'],
  ['ocr_failed', 'AI 認不出照片、要人工報價'],
  ['ship_request', '客人送出出貨申請'],
];
const KIND_KEYS = KINDS.map(([k]) => k);
// 2026-12-21（第 4 輪物流）：一定推、不在勾選清單裡的種類（逾期未取、退回、門市關轉這種要馬上處理的）
const ALWAYS_KINDS = ['logistics'];
const EMOJI = { new_order: '🧾', paid: '💳', transfer_reported: '🏦', ocr_failed: '📷', ship_request: '📦', logistics: '🚚' };

/** 店主勾了哪些要推 LINE。沒設定（''）= 全開；設定壞掉也當全開（寧可多推，不要漏）。 */
async function enabledKinds() {
  const raw = await db.setting('owner_notify_kinds', '');
  if (!raw) return new Set(KIND_KEYS);
  try {
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return new Set(KIND_KEYS);
    return new Set(list.filter((k) => KIND_KEYS.includes(k)));
  } catch { return new Set(KIND_KEYS); }
}

async function owners() {
  return db.all("SELECT line_user_id FROM members WHERE role = 'owner' AND status <> '停用'");
}

/**
 * 發一則店主通知。ref 用來避免重複推播（同一個 ref 同一位店主只推一次）。
 * 回傳 { notif_id, pushed }（pushed = 排進 LINE 佇列的店主人數）。
 */
async function alert(item) {
  try { return await alertOnce(item); } catch (e) {
    // 店主通知是附帶的：寫不進去也不能讓下單、付款、回報匯款本身失敗。
    console.warn('[owner-notify] 店主通知沒寫進去（不影響原本的操作）：', item.kind, e.code || '', e.message);
    return { notif_id: null, pushed: 0 };
  }
}

async function alertOnce({ kind, title, body = null, target = null, ref, link = null }) {
  if (!KIND_KEYS.includes(kind) && !ALWAYS_KINDS.includes(kind)) throw new Error(`unknown owner alert kind: ${kind}`);
  const notifId = uid('ntf');
  await db.run('INSERT INTO notifications (notif_id, audience, kind, title, body, target, created_at) VALUES (?,?,?,?,?,?,?)',
    notifId, 'owner', kind, title, body, target, now());
  let pushed = 0;
  if (ALWAYS_KINDS.includes(kind) || (await enabledKinds()).has(kind)) {
    const text = `${EMOJI[kind] || '🔔'} ${title}${body ? `\n\n${body}` : ''}\n\n請到後台處理 🙏`;
    for (const o of await owners()) {
      const queued = await customerNotify.soft({ kind: 'owner_alert', lineUserId: o.line_user_id,
        payload: { ref: `${kind}:${ref}:${o.line_user_id}`, alert_kind: kind, target, link, text } });
      if (queued) pushed += 1;
    }
  }
  return { notif_id: notifId, pushed };
}

/**
 * AI 認不出照片：同一位客人 30 分鐘內還沒讀的那則就把件數加一、不再推第二次 LINE；
 * 否則新開一則（並照設定推 LINE）。
 */
async function ocrFailed(args) {
  try { return await ocrFailedOnce(args); } catch (e) {
    console.warn('[owner-notify] AI 失敗的店主通知沒寫進去：', e.code || '', e.message);
    return { notif_id: null, pushed: 0 };
  }
}

async function ocrFailedOnce({ lineUserId, nickname, cartId }) {
  const target = `ocr:${lineUserId}`;
  const open = await db.one(
    `SELECT notif_id, body FROM notifications
      WHERE audience = 'owner' AND kind = 'ocr_failed' AND target = ? AND read_at IS NULL
        AND created_at > now() - interval '30 minutes'
      ORDER BY created_at DESC LIMIT 1`, target);
  const who = nickname || '客人';
  if (open) {
    const ids = new Set(String(open.body || '').match(/C_[0-9a-zA-Z_]+/g) || []);
    if (ids.has(cartId)) return { notif_id: open.notif_id, merged: true, pushed: 0 };
    ids.add(cartId);
    await db.run('UPDATE notifications SET title = ?, body = ?, created_at = ? WHERE notif_id = ?',
      `${who} 有 ${ids.size} 張照片 AI 認不出來，請報價`, `品項：${[...ids].join('、')}`, now(), open.notif_id);
    return { notif_id: open.notif_id, merged: true, pushed: 0 };
  }
  const r = await alert({ kind: 'ocr_failed', title: `${who} 有 1 張照片 AI 認不出來，請報價`, body: `品項：${cartId}`,
    target, ref: `${lineUserId}:${cartId}`, link: '#/board?f=carts&only=photo' });
  return { ...r, merged: false };
}

/** 後台站內通知點了要去哪裡（首頁「今天要處理」用）。 */
function linkOf(kind, target) {
  switch (kind) {
    case 'new_order': return target ? `#/orders?q=${encodeURIComponent(target)}` : '#/orders';
    case 'paid': return '#/statements?status=' + encodeURIComponent('已核對');
    case 'transfer_reported': return '#/statements?status=' + encodeURIComponent('待官方確認');
    case 'ocr_failed': return '#/board?f=carts&only=photo';
    case 'ship_request': return '#/ship-requests';
    case 'logistics': return '#/cvs';
    default: return null;
  }
}

module.exports = { KINDS, KIND_KEYS, ALWAYS_KINDS, enabledKinds, alert, ocrFailed, linkOf };

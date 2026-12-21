'use strict';
/**
 * 訂單金額鎖定（2026-12-21，周小姐綵排：HB2612-001 已經刷卡付款，後台還能「修改報價」）。
 *
 * 已經付款、或已經開進對帳單的訂單，金額和品項都不能再動，否則跟收到的錢、對帳單的金額對不起來：
 *   已付款（payment_status = 已核對）       → 409 ORDER_PAID「這張訂單已經付款，不能再改價」
 *   已開對帳單、還沒付款（statement_id 有值） → 409 ORDER_BILLED「已開對帳單，改價會跟對帳單金額對不起來」
 * 套用在會改金額或品項的後台操作：/orders/quote（報價／改價）、/orders/split（拆單）。
 * 其他會動金額的地方原本就有擋（見交接檔盤點）。
 * 要調整已開單的金額，之後設計「作廢對帳單後重開」（交接檔待辦）。
 */
const err = (code, message, status = 409) => Object.assign(new Error(message), { code, status });

/** 這張單現在能不能改金額；回 null 表示可以，不然回 { code, reason }（後台顯示灰字用）。 */
function lockOf(order) {
  if (!order) return null;
  if (order.payment_status === '已核對') return { code: 'ORDER_PAID', reason: '已付款，金額已鎖定' };
  if (order.statement_id) return { code: 'ORDER_BILLED', reason: `已開對帳單 ${order.statement_id}，金額已鎖定` };
  return null;
}

function assertAmountEditable(order) {
  const l = lockOf(order);
  if (!l) return;
  if (l.code === 'ORDER_PAID') throw err('ORDER_PAID', '這張訂單已經付款，不能再改價');
  throw err('ORDER_BILLED', '已開對帳單，改價會跟對帳單金額對不起來');
}

module.exports = { lockOf, assertAmountEditable };

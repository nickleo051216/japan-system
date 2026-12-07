'use strict';
/**
 * 採買清單的「這一行訂單品項屬於哪一列採買」（2026-12-07 B1，026）。
 *
 * 有 sku 的品項：照 sku 分組（跟以前一樣）。
 * 沒有 sku 的品項（喊單／拍照／文字／許願轉單）：照「正規化品名＋尺寸＋單價」分組，
 * 存在 procurements.item_key。同品同價的會合併成一列，需求數加總。
 *
 * 026 還沒在正式庫跑之前 procurements.item_key 不存在：
 * hasItemKey() 回 false，所有 SQL 退回只用 sku 比對（沒有 sku 的品項照舊不上清單）。
 */
const { hasColumn } = require('./schema');

/** 一行 order_items 的分組鍵（SQL 運算式）。oi 是 order_items 的別名。 */
function itemKeySql(oi = 'oi') {
  return `('n:' || lower(regexp_replace(btrim(${oi}.name), '\\s+', ' ', 'g')) || '|' || coalesce(${oi}.size, '') || '|' || coalesce(${oi}.unit_price_twd, 0)::numeric(12,2)::text)`;
}

async function hasItemKey() {
  return hasColumn('procurements', 'item_key');
}

/** procurements（pr）和 order_items（oi）對得上的條件。batch 條件另外加。 */
async function matchSql(pr = 'pr', oi = 'oi') {
  if (!(await hasItemKey())) return `${pr}.sku = ${oi}.sku`;
  return `(${pr}.sku = ${oi}.sku OR (${oi}.sku IS NULL AND ${pr}.sku IS NULL AND ${pr}.item_key = ${itemKeySql(oi)}))`;
}

/** 只挑「屬於這一列採買」的 order_items 的條件，參數順序：[sku 或 item_key]。 */
async function itemsOfProcSql(proc, oi = 'oi') {
  if (proc.sku) return { sql: `${oi}.sku = ?`, params: [proc.sku] };
  if (proc.item_key && (await hasItemKey())) return { sql: `${oi}.sku IS NULL AND ${itemKeySql(oi)} = ?`, params: [proc.item_key] };
  return { sql: 'false', params: [] };
}

module.exports = { itemKeySql, hasItemKey, matchSql, itemsOfProcSql };

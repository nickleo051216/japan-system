'use strict';
/**
 * 「這個欄位在正式庫存在嗎」的小快取（2026-12-04）。
 *
 * 新 migration 合進 main 之後，到店主真的在 Supabase 跑完之前，會有一段時間程式比資料庫新。
 * 寫入時如果在交易裡碰到不存在的欄位，整個交易會被 Postgres 作廢，所以要先問一下。
 * 有就永遠記著；沒有的話一分鐘後再查一次（店主跑完 migration 不用重新部署就會生效）。
 */
const db = require('./db');

const yes = new Set();
const noUntil = new Map();

async function hasColumn(table, column) {
  const key = `${table}.${column}`;
  if (yes.has(key)) return true;
  if ((noUntil.get(key) || 0) > Date.now()) return false;
  const r = await db.one(
    "SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? AND column_name = ?",
    table, column);
  if (r) { yes.add(key); return true; }
  noUntil.set(key, Date.now() + 60_000);
  return false;
}

/**
 * 028（2026-12-21）：「已購買」訂單階段跑了沒有。看 order_status_rules 有沒有「已報價 → 已購買」。
 * 沒跑之前，採買完成照舊直接轉「已到貨」（舊行為），不然 Postgres 的 check 會擋下來。
 * 不快取：只有「一張單的品項全部買齊」那一刻才問，一次很小的查詢。
 */
async function hasBoughtStage() {
  return !!(await db.one("SELECT 1 AS ok FROM order_status_rules WHERE from_status = '已報價' AND to_status = '已購買'"));
}

module.exports = { hasColumn, hasBoughtStage };

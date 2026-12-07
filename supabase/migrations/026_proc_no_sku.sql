-- =============================================================
-- 026：沒有 SKU 的品項也能上「連線採買清單」（2026-12-07 上線前必修 B1）
--
-- 喊單／拍照／文字／許願轉購物車的品項 order_items.sku 是 NULL。
-- 以前採買清單用 sku 分組，這些品項不會產生 procurements 列：
-- 小幫手看不到、按不了已購買，整張單永遠到不了「已到貨」，理貨頁也只寫「尚缺：、、」。
--
-- 現在沒有 sku 的品項用「品名＋尺寸＋單價」分組（同品同價合併成一列）：
--   procurements.item_key        分組鍵（'n:' + 正規化品名 + '|' + 尺寸 + '|' + 單價）；有 sku 的列是 NULL
--   procurements.name            品名（給清單顯示用）
--   procurements.image_url       客人拍的照片（第一張）
--   procurements.unit_price_twd  單價（台幣，報價當下）
--   procurements.size            尺寸
--
-- 可以重跑：add column if not exists、index if not exists。
-- 沒跑之前：沒有 sku 的品項照舊不會上清單（程式會先檢查欄位在不在），其他功能不受影響。
-- =============================================================

alter table procurements add column if not exists item_key       text;
alter table procurements add column if not exists name           text;
alter table procurements add column if not exists image_url      text;
alter table procurements add column if not exists unit_price_twd numeric(12,2);
alter table procurements add column if not exists size           text;

create unique index if not exists procurements_batch_item_key_uq
  on procurements (batch, item_key) where item_key is not null;

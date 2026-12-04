-- =============================================================
-- 023：掃標籤・登記採買的「📷 拍商品」（2026-12-04 周小姐手機實測）
--
-- 小幫手在店裡登記採買時，商品名稱原本要手打。現在可以拍商品或價格標籤，
-- 照片走跟「多張照片上架」同一條 n8n 拍照辨識（listing_drafts 佇列），
-- 自動填商品名稱和台幣售價。
--
-- 只加一個欄位分辨用途，不另外開新表，n8n 流程也不用改：
--   purpose = 'listing'   多張照片上架（原本的，預設值）
--   purpose = 'purchase'  登記採買拍的商品照（不會出現在「多張照片上架」的草稿清單）
--
-- 可以重跑：add column if not exists、constraint 先檢查再加。
-- =============================================================

alter table listing_drafts add column if not exists purpose text not null default 'listing';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'listing_drafts_purpose_check') then
    alter table listing_drafts add constraint listing_drafts_purpose_check check (purpose in ('listing','purchase'));
  end if;
end $$;

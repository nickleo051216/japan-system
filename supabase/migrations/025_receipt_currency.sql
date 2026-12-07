-- =============================================================
-- 025：小幫手請款的收據可以是台幣（2026-12-07 周小姐手機回饋）
--
-- 以前每張收據只能填「收據上的日幣總額」。台灣這邊的花費（例如寄貨、包材）沒地方填。
--   helper_receipts.currency      'JPY'（預設）或 'TWD'
--   helper_receipts.amount_twd    台幣收據的金額（日幣收據還是用 amount_jpy）
--   helper_claims.total_twd_cash  這張請款單裡台幣收據的合計（不用換匯）
-- 請款單的 total_jpy 只算日幣收據；total_twd = 日幣合計 × 匯率 + 台幣合計。
--
-- 可以重跑：add column if not exists、constraint 先檢查再加。
-- =============================================================

alter table helper_receipts add column if not exists currency   text not null default 'JPY';
alter table helper_receipts add column if not exists amount_twd numeric(12,2);
alter table helper_claims   add column if not exists total_twd_cash numeric(12,2) not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'helper_receipts_currency_check') then
    alter table helper_receipts add constraint helper_receipts_currency_check check (currency in ('JPY','TWD'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'helper_receipts_amount_twd_check') then
    alter table helper_receipts add constraint helper_receipts_amount_twd_check check (amount_twd is null or amount_twd > 0);
  end if;
end $$;

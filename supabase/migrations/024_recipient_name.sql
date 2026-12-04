-- =============================================================
-- 024：收件人姓名（2026-12-04 總指揮全面檢查前後台資料同步）
--
-- 前台「收件地址」表單有收件人欄位，但後端沒地方存，重新整理就不見。
--   members.recipient_name  客人的預設收件人（沒填就用 LINE 顯示名稱）
--   orders.recipient_name   結帳當下的收件人（之後客人改預設，這張單要寄給誰也不會跟著變）
-- 出貨申請的收件人放在 ship_requests.pickup（jsonb）的 recipient，不用改表。
--
-- 可以重跑：add column if not exists。
-- =============================================================

alter table members add column if not exists recipient_name text;
alter table orders  add column if not exists recipient_name text;

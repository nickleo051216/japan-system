-- =============================================================
-- 027：購物車確認後鎖定＋申請取消（2026-12-20 第 2 輪 A）
--
-- 客人確認過的品項（已經送到小幫手的採買清單）不能再自己移除，要按「申請取消」，
-- 由店主同意或拒絕。
--   cart_items.cancel_status        null｜'requested'（等店主處理）｜'approved'（店主同意，品項已移除）｜'rejected'
--   cart_items.cancel_reason        客人寫的原因（選填）
--   cart_items.cancel_requested_at  申請時間
--   cart_items.cancel_decided_at    店主處理時間
--   cart_items.cancel_decided_by    處理的店主
--   cart_items.cancel_note          店主拒絕時寫給客人的原因
-- notification_outbox.kind 多一種 'cart_cancel'（通知店主有人申請、通知客人結果）。
--
-- 可以重跑：add column if not exists、constraint 先拿掉再加。
-- 沒跑之前：確認過的品項照舊可以自己移除（不鎖定），申請取消回 503 NOT_READY。
-- =============================================================

alter table cart_items add column if not exists cancel_status       text;
alter table cart_items add column if not exists cancel_reason       text;
alter table cart_items add column if not exists cancel_requested_at timestamptz;
alter table cart_items add column if not exists cancel_decided_at   timestamptz;
alter table cart_items add column if not exists cancel_decided_by   text;
alter table cart_items add column if not exists cancel_note         text;

alter table cart_items drop constraint if exists cart_items_cancel_status_check;
alter table cart_items add constraint cart_items_cancel_status_check
  check (cancel_status is null or cancel_status in ('requested','approved','rejected'));

create index if not exists cart_cancel_requested_idx on cart_items (cancel_requested_at) where cancel_status = 'requested';

alter table notification_outbox drop constraint if exists notification_outbox_kind_check;
alter table notification_outbox add constraint notification_outbox_kind_check
  check (kind in ('shipped','arrived','statement','payment_reminder','payment_received','wish_broadcast',
                  'quoted','transfer_verified','out_of_stock','ship_request','bought','wish_auto','cart_cancel'));

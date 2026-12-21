-- =============================================================
-- 028：訂單新增「已購買」階段（2026-12-21 第 3 輪）
--
-- 以前小幫手在連線採買清單按「✓ 已購買」，整張單的品項都買齊時，訂單直接變「已到貨」——
-- 但東西其實還在日本。改成：
--   待確認 → 已報價 → 已購買 → 已到貨 → 已出貨 → 已送達（另有 缺貨、已取消）
--   已報價 → 已購買：整張單的品項都買到了（自動）
--   已購買 → 已到貨：店主或小幫手按「標記已到貨」或「這一團已到台灣」
--
-- 只新增選項，不改任何資料（已經是已到貨的訂單維持原樣）。
-- 已報價 → 已到貨 的規則保留：舊流程、028 之前的資料、出貨申請拆單先寄都還用得到。
--
-- 同一支也放第 3 輪追加 A「賣方通知」：notification_outbox.kind 多一種 'owner_alert'
-- （推 LINE 給店主：新訂單、刷卡付款、回報匯款、AI 認不出照片、出貨申請），同一個 payload.ref 只排一次。
-- 店主要推哪些種類存在 settings.owner_notify_kinds（JSON 陣列），自動結案天數存 settings.auto_deliver_days，
-- 都是 settings 表的一列，不用改 schema。
--
-- 第 3 輪追加 C「照片有價格就自動報價」：cart_items 多 price_edited_by_buyer（客人自己改過價格）。
-- 以前客人一改就把 ai_confidence 提到 high，AI 原本的信心度就不見了；現在信心度保留，另外記這個旗標。
-- 店主的自動報價開關存 settings.auto_quote（'off' = 關），不用改 schema。
--
-- 可以重跑：constraint 先拿掉再加、規則用 on conflict do nothing、index 用 if not exists。
-- 沒跑之前：後端偵測不到「已報價 → 已購買」這條規則，就照舊直接轉成已到貨；
--           店主通知照樣寫進後台站內通知，只是推不了 LINE（kind 不被接受，只記 log）。
-- =============================================================

alter table orders drop constraint if exists orders_status_check;
alter table orders add constraint orders_status_check
  check (status in ('待確認','已報價','已購買','已到貨','已出貨','已送達','缺貨','已取消'));

insert into order_status_rules (from_status, to_status) values
  ('已報價','已購買'),
  ('已購買','已到貨'),
  ('已購買','已取消')
on conflict do nothing;

alter table notification_outbox drop constraint if exists notification_outbox_kind_check;
alter table notification_outbox add constraint notification_outbox_kind_check
  check (kind in ('shipped','arrived','statement','payment_reminder','payment_received','wish_broadcast',
                  'quoted','transfer_verified','out_of_stock','ship_request','bought','wish_auto','cart_cancel',
                  'owner_alert'));
create unique index if not exists notif_outbox_owner_alert_uq
  on notification_outbox (kind, (payload->>'ref')) where kind = 'owner_alert';

alter table cart_items add column if not exists price_edited_by_buyer boolean not null default false;

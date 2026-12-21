-- =============================================================
-- 029：串接綠界物流（C2C 超商店到店、取貨不付款）（2026-12-21 第 4 輪）
--
-- 流程：
--   1. 客人在 LIFF 結帳／出貨申請頁按「用地圖選門市」→ 整頁跳綠界電子地圖 → 選好後綠界把門市 POST 回後端
--      → 後端核對 logistics_map_sessions（一次性、有效期、簽章）→ 寫進會員的 cvs_* → 302 回前台。
--      members 多 cvs_subtype（綠界的物流子類型，例如 UNIMARTC2C）和 cvs_map_at（從地圖選的時間）。
--      客人在「會員資料」手動改門市時這兩欄會清掉：手打的店號不拿去建寄件單。
--   2. 結帳時把門市快照進 orders.logistics_dest（之後會員改預設門市，這張單寄去哪裡不變）。
--   3. 後台勾選訂單 →「建立寄件單」→ 逐張（或逐張出貨單）呼叫綠界 Express/Create → logistics_shipments。
--      orders.logistics_id 指向寄件單：條件式 UPDATE（logistics_id is null）就是冪等鎖，同一張單不會建兩次。
--   4. 綠界的物流狀態回傳（ServerReplyURL）與補查（QueryLogisticsTradeInfo）都寫 logistics_events，
--      同一筆物流單、同一個狀態代碼、同一個時間只記一次（重送不重算）。
--      寄件成功 → 已出貨；到門市 → 通知客人（cvs_arrived）；取件 → 已送達；逾期未取／退回 → 通知店主。
--
-- 金鑰：跟金流一樣存 Supabase Vault（名稱 ecpay_logistics_<stage|live>_hash_key／_hash_iv），
--       logistics_credentials 只放特店編號、末四碼、驗證結果。沒填物流金鑰 = 沿用金流那一組。
-- 設定（settings 表，不用改 schema）：logistics_enabled、logistics_env、logistics_brands、
--       logistics_sender_name、logistics_sender_cellphone、logistics_pickup_days。
--
-- 只新增表、欄位和選項，不改任何資料。可以重跑。
-- 沒跑之前：物流開關打不開（後台會說要先跑 029），結帳、出貨照舊走手動輸入門市。
-- =============================================================

alter table members add column if not exists cvs_subtype text;
alter table members add column if not exists cvs_map_at  timestamptz;

alter table orders add column if not exists logistics_dest jsonb;
alter table orders add column if not exists logistics_id   text;

create table if not exists logistics_credentials (
  env          text primary key check (env in ('stage','live')),
  merchant_id  text not null,
  key_last4    text not null,
  iv_last4     text not null,
  verified_at  timestamptz,
  verify_ok    boolean not null default false,
  verify_msg   text,
  updated_by   text,
  updated_at   timestamptz not null default now()
);

-- 電子地圖的一次性工作階段：session_id 就是送給綠界的 MerchantTradeNo（20 碼內英數）。
-- 綠界的 ExtraData 只有 20 個字，放不下會員和回跳頁 → 存在這裡，ExtraData 只放 session_id 的簽章。
create table if not exists logistics_map_sessions (
  session_id   text primary key,
  line_user_id text not null references members(line_user_id),
  env          text not null check (env in ('stage','live')),
  subtype      text not null,
  return_to    text not null,
  expires_at   timestamptz not null,
  used_at      timestamptz,
  result       text,
  created_at   timestamptz not null default now()
);
create index if not exists logistics_map_sessions_user_idx on logistics_map_sessions (line_user_id, created_at desc);

create table if not exists logistics_shipments (
  logistics_id        text primary key,          -- 送給綠界的 MerchantTradeNo（LG + 18 碼）
  env                 text not null check (env in ('stage','live')),
  line_user_id        text not null references members(line_user_id),
  order_ids           text[] not null,
  ship_group_id       text,
  logistics_type      text not null default 'CVS',
  subtype             text not null,
  is_collection       boolean not null default false,
  goods_amount        int,
  receiver_name       text,
  receiver_cellphone  text,
  receiver_store_id   text,
  receiver_store_name text,
  receiver_addr       text,
  status              text not null default 'creating'
                      check (status in ('creating','created','failed','shipped','arrived','picked_up','returned','cancelled')),
  allpay_logistics_id text,
  cvs_payment_no      text,
  cvs_validation_no   text,
  booking_note        text,
  rtn_code            text,
  rtn_msg             text,
  status_at           timestamptz,
  arrived_at          timestamptz,
  pickup_deadline     date,
  picked_up_at        timestamptz,
  error_code          text,
  error_msg           text,
  created_by          text,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);
create unique index if not exists logistics_shipments_allpay_uq on logistics_shipments (allpay_logistics_id) where allpay_logistics_id is not null;
create index if not exists logistics_shipments_status_idx on logistics_shipments (status, created_at desc);
create index if not exists logistics_shipments_user_idx on logistics_shipments (line_user_id, created_at desc);

create table if not exists logistics_events (
  event_id            text primary key,
  logistics_id        text references logistics_shipments(logistics_id),
  allpay_logistics_id text not null,
  rtn_code            text not null,
  rtn_msg             text,
  status_date         text not null default '',   -- 綠界的 UpdateStatusDate（原樣）
  category            text,                        -- shipped｜arrived｜picked_up｜returned｜info
  source              text not null check (source in ('reply','query')),
  raw                 jsonb,
  created_at          timestamptz not null default now()
);
create unique index if not exists logistics_events_uq on logistics_events (allpay_logistics_id, rtn_code, status_date);
create index if not exists logistics_events_shipment_idx on logistics_events (logistics_id, created_at);

-- 通知：客人的「已到門市，請在 X 日前取貨」（cvs_arrived），同一筆寄件單只推一次。
alter table notification_outbox drop constraint if exists notification_outbox_kind_check;
alter table notification_outbox add constraint notification_outbox_kind_check
  check (kind in ('shipped','arrived','statement','payment_reminder','payment_received','wish_broadcast','quoted',
                  'transfer_verified','out_of_stock','ship_request','bought','wish_auto','cart_cancel','owner_alert',
                  'cvs_arrived'));
create unique index if not exists notif_outbox_cvs_arrived_uq
  on notification_outbox (kind, (payload->>'ref')) where kind = 'cvs_arrived';

alter table logistics_credentials enable row level security;
alter table logistics_map_sessions enable row level security;
alter table logistics_shipments enable row level security;
alter table logistics_events enable row level security;

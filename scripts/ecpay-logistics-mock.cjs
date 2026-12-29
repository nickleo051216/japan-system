'use strict';
/**
 * 測試專用：把綠界物流的 Express/Create（建立寄件單）和 QueryLogisticsTradeInfo（補查／驗金鑰）
 * 換成本機假資料。只由 scripts/smoke.js 透過 NODE_OPTIONS=--require 載入，正式環境的程式碼沒有任何
 * 「跳過驗證」的開關。下面的特店編號和金鑰都是測試用的假值，跟綠界無關。
 *
 * 行為照綠界：
 *   - 檢查碼（MD5）不對 → 「0|CheckMacValue Error」（Create）／ RtnMsg=CheckMacValue Error（Query）
 *   - Create：ReceiverStoreID = 999999 → 「0|門市已關轉，請重新選擇門市」（測建單失敗）
 *             其他 → 「1|AllPayLogisticsID=…&CVSPaymentNo=…&CVSValidationNo=…&RtnCode=300…&CheckMacValue=…」
 *   - Query：AllPayLogisticsID = 1（後台驗金鑰用的不存在單號）→ HTTP 500（綠界 stage 實測，2026-12-29：金鑰對錯都一樣）
 *   - Query：狀態代碼從 LOGISTICS_MOCK_STATE 這個 JSON 檔讀（{ "<AllPayLogisticsID>": "2067" }），
 *            沒有就回 300；回應都簽好 CheckMacValue
 *   - 特店編號 9999999 → 連線失敗
 *   - 每一次 Create 呼叫的參數記到 LOGISTICS_MOCK_LOG（一行一筆 JSON），測試可以看送了什麼
 */
const fs = require('node:fs');
const lg = require('../server/lib/logistics');

const SHOPS = {
  '2000933': { hashKey: 'smokeLgStageKey01', hashIv: 'smokeLgStageIv001' },
  // 金流的假特店（scripts/ecpay-mock.cjs 同一組）：測「物流沒填金鑰 → 沿用金流」
  '3002607': { hashKey: 'smokeStageKey0001', hashIv: 'smokeStageIv00001' },
};
const URLS = new Set(Object.values(lg.BASE).flatMap((b) => [b + lg.PATHS.create, b + lg.PATHS.query]));
const realFetch = globalThis.fetch;
let seq = 0;

const text = (s) => new Response(s, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
const stamp = () => require('../server/lib/ecpay').taipeiStamp();

globalThis.fetch = async (url, opts = {}) => {
  if (!URLS.has(String(url))) return realFetch(url, opts);
  const p = Object.fromEntries(new URLSearchParams(String(opts.body || '')));
  if (p.MerchantID === '9999999') throw new TypeError('fetch failed');
  const shop = SHOPS[p.MerchantID];
  const isCreate = String(url).endsWith(lg.PATHS.create);
  if (!isCreate && p.AllPayLogisticsID === '1') return new Response('Internal Server Error', { status: 500 });
  if (process.env.LOGISTICS_MOCK_LOG && isCreate) {
    try { fs.appendFileSync(process.env.LOGISTICS_MOCK_LOG, JSON.stringify(p) + '\n'); } catch { /* 測試用 */ }
  }
  if (!shop || !lg.verifyMac(p, shop.hashKey, shop.hashIv)) {
    return text(isCreate ? '0|CheckMacValue Error' : 'RtnMsg=CheckMacValue Error');
  }
  if (isCreate) {
    if (p.ReceiverStoreID === '999999') return text('0|門市已關轉，請重新選擇門市');
    seq += 1;
    const reply = {
      AllPayLogisticsID: String(1900000 + seq), BookingNote: '', CVSPaymentNo: `C${String(seq).padStart(9, '0')}`,
      CVSValidationNo: p.LogisticsSubType === 'UNIMARTC2C' ? String(1000 + seq) : '', GoodsAmount: p.GoodsAmount,
      LogisticsSubType: p.LogisticsSubType, LogisticsType: 'CVS', MerchantID: p.MerchantID, MerchantTradeNo: p.MerchantTradeNo,
      ReceiverAddress: '', ReceiverCellPhone: p.ReceiverCellPhone, ReceiverEmail: '', ReceiverName: p.ReceiverName,
      ReceiverPhone: '', RtnCode: '300', RtnMsg: '訂單處理中(已收到訂單資料)', UpdateStatusDate: stamp(),
    };
    reply.CheckMacValue = lg.checkMac(reply, shop.hashKey, shop.hashIv);
    return text('1|' + new URLSearchParams(reply).toString());
  }
  let states = {};
  try { states = JSON.parse(fs.readFileSync(process.env.LOGISTICS_MOCK_STATE || '', 'utf8')); } catch { /* 沒有檔案 = 都是 300 */ }
  const reply = {
    MerchantID: p.MerchantID, AllPayLogisticsID: p.AllPayLogisticsID, LogisticsStatus: states[p.AllPayLogisticsID] || '300',
    GoodsAmount: '0', TradeDate: stamp(), LogisticsType: 'CVS',
  };
  reply.CheckMacValue = lg.checkMac(reply, shop.hashKey, shop.hashIv);
  return text(new URLSearchParams(reply).toString());
};

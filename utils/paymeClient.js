/**
 * paymeClient.js — HSBC PayMe for Business API client（沙盒／正式通用）
 *
 * 認證：OAuth2 client_credentials 換 access token（約 60 分鐘，本模組會快取）
 * 簽名：每個業務請求都要 HTTP Message Signature（hmac-sha256）
 *
 * 憑證（PayMe 開戶後以密碼 PDF 提供，全部放環境變數）：
 *   PAYME_CLIENT_ID
 *   PAYME_CLIENT_SECRET
 *   PAYME_SIGNING_KEY_ID
 *   PAYME_SIGNING_KEY        base64 字串（HMAC 的 key 要 base64 decode 之後先用）
 *
 * 環境：
 *   PAYME_API_URL            預設沙盒 https://sandbox.api.payme.hsbc.com.hk
 *                            （正式：https://api.payme.hsbc.com.hk，或設 PAYME_ENV=live）
 *   PAYME_API_VERSION        預設 0.12
 *   PAYME_EFFECTIVE_DURATION 付款請求有效秒數，預設 600
 */
'use strict';

const crypto = require('node:crypto');

const SANDBOX_URL = 'https://sandbox.api.payme.hsbc.com.hk';
const LIVE_URL = 'https://api.payme.hsbc.com.hk';
const DEFAULT_API_VERSION = '0.12';
const DEFAULT_EFFECTIVE_DURATION = 600;
const TOKEN_SAFETY_WINDOW_MS = 60 * 1000;

// PayMe 官方 statusCode（v0.12 spec）
//   付款請求：PR001 已發起(Active)、PR004 已中止(Aborted)、PR005 已完成(Completed)、PR007 已過期(Expired)
//   交易　　：001 Success、002 Failure、003 Submitted
//   交易類型：003 收款、004 退款、006 銀行轉賬、014 調整
const PAYMENT_REQUEST_COMPLETED = 'PR005';
const TRANSACTION_SUCCESS = '001';
const TRANSACTION_TYPE_COLLECT = '003';

/** 回應係唔係「付款請求已完成（即已收到錢）」。只認官方 PR005。 */
function isPaymentRequestPaid(obj) {
  if (!obj) return false;
  return String(obj.statusCode || '').trim().toUpperCase() === PAYMENT_REQUEST_COMPLETED;
}

/** 回應係唔係「交易成功」。只認官方 001。 */
function isTransactionSuccess(obj) {
  if (!obj) return false;
  return String(obj.statusCode || '').trim() === TRANSACTION_SUCCESS;
}

/**
 * 由 GetPaymentRequestOutputModel 抽出真實交易 id。
 * v0.12 回應冇 top-level transactionId，實際收款交易喺 transactions[]（type=003）；
 * 抽唔到就退返 fallback（例如 paymentRequestId）。
 */
function extractTransactionId(obj, fallback) {
  if (obj && Array.isArray(obj.transactions)) {
    const collect = obj.transactions.find((t) => String(t && t.transactionType) === TRANSACTION_TYPE_COLLECT);
    const picked = collect || obj.transactions[0];
    if (picked && picked.transactionId) return picked.transactionId;
  }
  if (obj && (obj.transactionId || obj.transaction_id)) return obj.transactionId || obj.transaction_id;
  return fallback;
}

function getConfig() {
  const raw = String(process.env.PAYME_API_URL || '').trim();
  const isLive = String(process.env.PAYME_ENV || '').trim().toLowerCase() === 'live';
  const apiUrl = (raw || (isLive ? LIVE_URL : SANDBOX_URL)).replace(/\/+$/, '');
  const duration = parseInt(process.env.PAYME_EFFECTIVE_DURATION, 10);
  return {
    apiUrl,
    clientId: String(process.env.PAYME_CLIENT_ID || '').trim(),
    clientSecret: String(process.env.PAYME_CLIENT_SECRET || '').trim(),
    signingKeyId: String(process.env.PAYME_SIGNING_KEY_ID || '').trim(),
    signingKey: String(process.env.PAYME_SIGNING_KEY || '').trim(),
    apiVersion: String(process.env.PAYME_API_VERSION || DEFAULT_API_VERSION).trim(),
    effectiveDuration: Number.isFinite(duration) && duration > 0 ? duration : DEFAULT_EFFECTIVE_DURATION,
  };
}

function isConfigured() {
  const c = getConfig();
  return Boolean(c.clientId && c.clientSecret && c.signingKeyId && c.signingKey);
}

let tokenCache = { value: null, expiresAt: 0 };

async function getAccessToken({ force = false } = {}) {
  const cfg = getConfig();
  if (!cfg.clientId || !cfg.clientSecret) {
    throw new Error('PayMe 未設定 Client ID / Client Secret');
  }
  const now = Date.now();
  if (!force && tokenCache.value && tokenCache.expiresAt - TOKEN_SAFETY_WINDOW_MS > now) {
    return tokenCache.value;
  }
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
  });
  const res = await fetch(`${cfg.apiUrl}/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Api-Version': cfg.apiVersion,
    },
    body: form.toString(),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  if (!res.ok || !data) {
    throw new Error(`PayMe 取得 access token 失敗（HTTP ${res.status}）：${text.slice(0, 300)}`);
  }
  const token = data.accessToken || data.access_token || '';
  if (!token) throw new Error('PayMe token 回應缺少 accessToken');
  // expiresOn 可能係 ISO 時間字串，亦可能係剩餘秒數；兌唔到就當 50 分鐘。
  const expiresOn = data.expiresOn != null ? data.expiresOn : data.expires_on;
  let expiresAt = now + 50 * 60 * 1000;
  if (expiresOn != null) {
    const asDate = Date.parse(expiresOn);
    if (!Number.isNaN(asDate)) {
      expiresAt = asDate;
    } else if (Number.isFinite(Number(expiresOn))) {
      const n = Number(expiresOn);
      expiresAt = n > 1e12 ? n : now + n * 1000;
    }
  }
  tokenCache = { value: token, expiresAt };
  return token;
}

function computeDigest(body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body == null ? '' : body), 'utf8');
  return 'SHA-256=' + crypto.createHash('sha256').update(buf).digest('base64');
}

// 官方示範嘅簽名 header 次序：
//   (request-target) Api-Version Request-Date-Time Content-Type Digest Accept Trace-Id Authorization
// 簽名字串入面所有 header 名一律用細寫。
function buildSigningString(method, path, headerList) {
  return headerList
    .map((h) => (h.name === '(request-target)'
      ? `(request-target): ${String(method).toLowerCase()} ${path}`
      : `${h.name.toLowerCase()}: ${h.value}`))
    .join('\n');
}

function buildSignatureHeader({ signingKeyId, signingKey, method, path, headerList }) {
  const signingString = buildSigningString(method, path, headerList);
  const key = Buffer.from(String(signingKey || ''), 'base64');
  const signature = crypto.createHmac('sha256', key).update(signingString, 'utf8').digest('base64');
  const names = headerList.map((h) => h.name).join(' ');
  return `keyId="${signingKeyId}",algorithm="hmac-sha256",headers="${names}",signature="${signature}"`;
}

async function signedRequest(method, path, { body } = {}) {
  const cfg = getConfig();
  if (!isConfigured()) {
    throw new Error('PayMe 未設定憑證（需要 Client ID/Secret 及 Signing Key ID/Key）');
  }
  const token = await getAccessToken();
  const methodUpper = String(method).toUpperCase();
  const bodyStr = body === undefined || body === null ? null : JSON.stringify(body);

  const headerList = [
    { name: '(request-target)', value: '' },
    { name: 'Api-Version', value: cfg.apiVersion },
    { name: 'Request-Date-Time', value: new Date().toISOString() },
  ];
  if (bodyStr !== null) {
    headerList.push({ name: 'Content-Type', value: 'application/json' });
    headerList.push({ name: 'Digest', value: computeDigest(bodyStr) });
  }
  headerList.push({ name: 'Accept', value: 'application/json' });
  headerList.push({ name: 'Trace-Id', value: crypto.randomUUID() });
  headerList.push({ name: 'Authorization', value: 'Bearer ' + token });

  const signatureHeader = buildSignatureHeader({
    signingKeyId: cfg.signingKeyId,
    signingKey: cfg.signingKey,
    method: methodUpper,
    path,
    headerList,
  });

  const outHeaders = {};
  for (const h of headerList) {
    if (h.name === '(request-target)') continue;
    outHeaders[h.name] = h.value;
  }
  outHeaders.Signature = signatureHeader;

  const res = await fetch(cfg.apiUrl + path, {
    method: methodUpper,
    headers: outHeaders,
    body: bodyStr === null ? undefined : bodyStr,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  if (!res.ok) {
    const err = new Error(`PayMe API ${methodUpper} ${path} 失敗（HTTP ${res.status}）：${text.slice(0, 400)}`);
    err.status = res.status;
    err.paymeResponse = data;
    throw err;
  }
  return data;
}

/** 建立付款請求。input = { totalAmount, currencyCode?, effectiveDuration?, notificationUri?, appSuccessCallback?, appFailCallback?, merchantData } */
async function createPaymentRequest(input) {
  const cfg = getConfig();
  const payload = {
    totalAmount: Number(input.totalAmount),
    currencyCode: input.currencyCode || 'HKD',
    effectiveDuration: input.effectiveDuration || cfg.effectiveDuration,
    merchantData: input.merchantData || {},
  };
  if (input.notificationUri) payload.notificationUri = input.notificationUri;
  if (input.appSuccessCallback) payload.appSuccessCallback = input.appSuccessCallback;
  if (input.appFailCallback) payload.appFailCallback = input.appFailCallback;
  return signedRequest('POST', '/payments/paymentrequests', { body: payload });
}

/** 查付款請求狀態（回應含 statusCode：PR001 已發起、PR005 已完成、PR007 已過期 …） */
async function getPaymentRequestStatus(paymentRequestId) {
  return signedRequest('GET', `/payments/paymentrequests/${encodeURIComponent(paymentRequestId)}`);
}

/** 取消付款請求（官方 v0.12 spec 用 PUT） */
async function cancelPaymentRequest(paymentRequestId) {
  return signedRequest('PUT', `/payments/paymentrequests/${encodeURIComponent(paymentRequestId)}/cancel`);
}

/** 查單筆交易詳情（v0.12：GET /payments/transactions/{transactionId}） */
async function getTransactionDetail(transactionId) {
  return signedRequest('GET', `/payments/transactions/${encodeURIComponent(transactionId)}`);
}

/**
 * 按時間範圍查交易（v0.12：GET /payments/transactions，支援分頁）。
 * @param {{from?:string,to?:string,startingAfter?:string,limit?:number}} [params]
 */
async function listTransactions(params = {}) {
  const qs = new URLSearchParams();
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  if (params.startingAfter) qs.set('startingAfter', params.startingAfter);
  if (params.limit != null) qs.set('limit', String(params.limit));
  const query = qs.toString();
  return signedRequest('GET', `/payments/transactions${query ? `?${query}` : ''}`);
}

/**
 * 建立退款（v0.12：POST /payments/transactions/{transactionId}/refunds）。
 * @param {string} transactionId 原交易 id
 * @param {{amount:number,currencyCode?:string,reasonCode:string,reasonMessage:string,reference?:string}} input
 */
async function postRefund(transactionId, input) {
  const payload = {
    amount: Number(input.amount),
    currencyCode: input.currencyCode || 'HKD',
    reasonCode: String(input.reasonCode),
    reasonMessage: String(input.reasonMessage),
  };
  if (input.reference) payload.reference = String(input.reference);
  return signedRequest('POST', `/payments/transactions/${encodeURIComponent(transactionId)}/refunds`, { body: payload });
}

module.exports = {
  getConfig,
  isConfigured,
  getAccessToken,
  computeDigest,
  buildSigningString,
  buildSignatureHeader,
  createPaymentRequest,
  getPaymentRequestStatus,
  cancelPaymentRequest,
  getTransactionDetail,
  listTransactions,
  postRefund,
  isPaymentRequestPaid,
  isTransactionSuccess,
  extractTransactionId,
};

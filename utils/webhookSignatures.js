const crypto = require('node:crypto');

function normalizeHexSignature(v) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (s.startsWith('sha256=')) return s.slice('sha256='.length);
  return s;
}

function timingSafeEqualHex(aHex, bHex) {
  if (!aHex || !bHex) return false;
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function verifyShipanySignature({ secret, rawBody, headerValue }) {
  if (!secret) return false;
  if (!rawBody || !Buffer.isBuffer(rawBody)) return false;
  const provided = normalizeHexSignature(headerValue);
  if (!provided) return false;
  const expected = crypto.createHmac('sha256', String(secret)).update(rawBody).digest('hex');
  return timingSafeEqualHex(provided, expected);
}

// ---- PayMe for Business（HTTP Message Signature, hmac-sha256）----

// 解析 Signature header，例如：
//   keyId="...",algorithm="hmac-sha256",headers="(request-target) ...",signature="base64"
function parsePaymeSignatureHeader(value) {
  const params = {};
  const re = /([A-Za-z-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(String(value || '')))) params[m[1]] = m[2];
  return params;
}

function timingSafeEqualBase64(aB64, bB64) {
  if (!aB64 || !bB64) return false;
  const a = Buffer.from(aB64, 'base64');
  const b = Buffer.from(bB64, 'base64');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function timingSafeEqualUtf8(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * 驗 PayMe webhook 簽名。
 * 用返 Signature header 入面 headers="..." 列出嘅欄位（同次序）重建簽名字串，
 * 以 base64_decode(signingKey) 做 HMAC-SHA256 key，再比對 signature。
 *
 * @param {string} signingKey  PayMe Signing Key（base64）
 * @param {Buffer} rawBody     原始 request body（express verify 存入 req.rawBody）
 * @param {object} headers     req.headers（Node 會細寫化）
 * @param {string} method      HTTP method（例如 'POST'）
 * @param {string} path        相對路徑（例如 '/webhooks/payme'）
 */
function verifyPaymeSignature({ signingKey, rawBody, headers, method, path }) {
  if (!signingKey) return false;
  const h = headers || {};
  const params = parsePaymeSignatureHeader(h['signature'] || h['Signature']);
  if (!params.signature || !params.headers) return false;

  const names = params.headers.split(/\s+/).filter(Boolean);
  const signingString = names
    .map((name) => {
      if (name === '(request-target)') {
        return `(request-target): ${String(method || 'post').toLowerCase()} ${path}`;
      }
      const lc = name.toLowerCase();
      let value = h[lc];
      if (value === undefined) value = h[name];
      return `${lc}: ${value == null ? '' : value}`;
    })
    .join('\n');

  const key = Buffer.from(String(signingKey), 'base64');
  const expected = crypto.createHmac('sha256', key).update(signingString, 'utf8').digest('base64');
  if (!timingSafeEqualBase64(params.signature, expected)) return false;

  // 如有 Digest，同時核對 body 完整性。
  const digest = h['digest'] || h['Digest'];
  if (digest && rawBody && Buffer.isBuffer(rawBody)) {
    const expectedDigest = 'SHA-256=' + crypto.createHash('sha256').update(rawBody).digest('base64');
    if (!timingSafeEqualUtf8(digest, expectedDigest)) return false;
  }
  return true;
}

module.exports = { verifyShipanySignature, verifyPaymeSignature };


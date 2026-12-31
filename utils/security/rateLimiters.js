const rateLimit = require('express-rate-limit');

function loginLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: '請稍後再試' },
  });
}

function adminWriteLimiter() {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: '請稍後再試' },
  });
}

function createAdminWriteMiddleware() {
  // express-rate-limit must be created at app initialization, not per request.
  const limiter = adminWriteLimiter();
  return function adminWriteGate(req, res, next) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next();
    return limiter(req, res, next);
  };
}

function webhookLimiter() {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 300,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'too many requests' },
  });
}

function cspReportLimiter() {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'too many requests' },
  });
}

// Conservative first-line abuse control for machine writes. This is process-local:
// serverless instances do not share counters, so it is not a global quota.
function agentWriteLimiter() {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    keyGenerator: (req) => req.agentCredential ? req.agentCredential.id : 'unauthenticated',
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many agent writes; retry later', code: 'AGENT_RATE_LIMITED' },
  });
}

// 前台事件收集（public、fail-open）。process-local：serverless 唔係 global quota。
function createAnalyticsEventLimiter() {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'too many analytics events' },
  });
}

// 前台唯讀濫用防護（Phase 3）：擋「已經過咗 JS 握手／UA 閘」但係仍然高頻打
// storefront 唯讀頁／公開 API 嘅爬蟲，令佢哋唔可以持續令 cache MISS → 查 DB → 喚醒 Neon。
// 門檻寬鬆（每 IP 每分鐘 150），真人瀏覽遠低於此；正規搜尋引擎喺 app.js 白名單放行。
// process-local best-effort（serverless 多實例唔共享計數器），真正全域限流留返
// Vercel Firewall／WAF。
function createStorefrontReadLimiter() {
  return rateLimit({
    windowMs: 60 * 1000,
    max: 150,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'too many requests' },
  });
}

module.exports = {
  loginLimiter,
  adminWriteLimiter,
  createAdminWriteMiddleware,
  agentWriteLimiter,
  webhookLimiter,
  cspReportLimiter,
  createAnalyticsEventLimiter,
  createStorefrontReadLimiter,
};

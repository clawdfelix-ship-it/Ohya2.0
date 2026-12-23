module.exports = function registerMzakkaSyncRoutes(app, pool) {
  const { requirePermission } = require('./middleware/auth');
  const { bootstrapCoreSchema } = require('../utils/dbBootstrap');
  const { normalizeSyncOptions, syncMzakkaNewItemsToDb } = require('../utils/mzakkaSync');
  const { getSetting, setSetting } = require('../utils/settings');

  // ---- mzakka-import 6 小時守衛 -------------------------------------------
  // 外部 scheduler 點密 call 都好，最多每 6 小時先真正匯入一次，避免頻繁
  // 喚醒 Neon compute。同一個 sync run 會有好多個 batch POST（每個 run 帶同一個
  // x-sync-run-id），所以要分辨「同一輪」同「新一輪」：
  //   - runId 同上次相同 → 當同一輪，直接放行，唔查 DB。
  //   - 進程內記憶最近跑過 → 直接封鎖，唔查 DB（唔喚醒 Neon）。
  //   - 記憶冇（冷啟動）→ 查 app_settings 作跨實例權威判斷。
  // 狀態存 app_settings value（text，JSON 字串），因為 updated_by 係 integer FK。
  const IMPORT_GUARD_KEY = 'mzakka_import_last_run_at';
  const IMPORT_MIN_INTERVAL_MS = 360 * 60 * 1000; // 6 小時
  const importGuardMemory = { atMs: 0, runId: null };

  function parseImportGuardValue(value) {
    if (!value) return null;
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && parsed.at) {
        const atMs = Date.parse(parsed.at);
        if (Number.isFinite(atMs)) return { atMs, runId: parsed.runId || null };
      }
    } catch (_) { /* fall through to raw ISO */ }
    const atMs = Date.parse(value);
    return Number.isFinite(atMs) ? { atMs, runId: null } : null;
  }

  async function evaluateImportGuard(runId) {
    const now = Date.now();
    const rid = runId ? String(runId) : null;
    if (rid && importGuardMemory.runId && rid === importGuardMemory.runId) {
      return { allow: true, reason: 'same-run' };
    }
    if (importGuardMemory.atMs && now - importGuardMemory.atMs < IMPORT_MIN_INTERVAL_MS) {
      return { allow: false, reason: 'throttled', lastRunAt: new Date(importGuardMemory.atMs).toISOString() };
    }
    let stored = null;
    try {
      const row = await getSetting(pool, IMPORT_GUARD_KEY);
      stored = parseImportGuardValue(row && row.value);
    } catch (err) {
      console.error('mzakka import guard read failed:', err && err.message);
    }
    if (stored) {
      if (rid && stored.runId && rid === stored.runId) {
        importGuardMemory.atMs = stored.atMs;
        importGuardMemory.runId = rid;
        return { allow: true, reason: 'same-run' };
      }
      if (now - stored.atMs < IMPORT_MIN_INTERVAL_MS) {
        importGuardMemory.atMs = stored.atMs;
        importGuardMemory.runId = stored.runId;
        return { allow: false, reason: 'throttled', lastRunAt: new Date(stored.atMs).toISOString() };
      }
    }
    importGuardMemory.atMs = now;
    importGuardMemory.runId = rid;
    try {
      await setSetting(pool, IMPORT_GUARD_KEY, JSON.stringify({ at: new Date(now).toISOString(), runId: rid }), null);
    } catch (err) {
      console.error('mzakka import guard write failed:', err && err.message);
    }
    return { allow: true, reason: 'new-run' };
  }

  function getConfiguredSyncSecrets() {
    return Array.from(new Set(
      [process.env.MZAKKA_SYNC_SECRET, process.env.CRON_SECRET]
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .filter(Boolean)
    ));
  }

  function getSyncSecretFromRequest(req) {
    const headerSecret = req.get('x-sync-secret');
    if (headerSecret) return String(headerSecret);
    const auth = req.get('authorization') || '';
    const match = auth.match(/^Bearer\s+(.+)$/i);
    return match ? String(match[1]) : '';
  }

  function ensurePool(res) {
    if (pool) return true;
    res.status(500).json({ error: 'DATABASE_URL not configured' });
    return false;
  }

  async function handleSync(req, res, source) {
    if (!ensurePool(res)) return;
    try {
      const options = normalizeSyncOptions({
        ...(req.query || {}),
        ...(req.body || {}),
      });
      const result = await syncMzakkaNewItemsToDb({
        pool,
        ...options,
      });
      res.json({ ok: true, source, result });
    } catch (err) {
      console.error('Mzakka sync failed:', err);
      res.status(500).json({
        ok: false,
        error: String((err && err.message) || err),
      });
    }
  }

  function ensureInternalSyncAuthorized(req, res) {
    const expectedSecrets = getConfiguredSyncSecrets();
    if (expectedSecrets.length === 0) {
      res.status(503).json({ error: 'MZAKKA_SYNC_SECRET or CRON_SECRET not configured' });
      return false;
    }
    const provided = getSyncSecretFromRequest(req);
    if (!provided || !expectedSecrets.includes(provided)) {
      res.status(401).json({ error: 'Invalid sync secret' });
      return false;
    }
    return true;
  }

  app.post('/api/admin/catalog/mzakka-sync', requirePermission('catalog:write'), async (req, res) => {
    await handleSync(req, res, 'admin');
  });

  async function handleInternalSync(req, res) {
    if (!ensureInternalSyncAuthorized(req, res)) return;
    await handleSync(req, res, 'internal');
  }

  async function handleInternalBootstrap(req, res) {
    if (!ensurePool(res)) return;
    if (!ensureInternalSyncAuthorized(req, res)) return;
    try {
      const result = await bootstrapCoreSchema(pool);
      res.json({ ok: true, source: 'internal', result });
    } catch (err) {
      console.error('DB bootstrap failed:', err);
      res.status(500).json({
        ok: false,
        error: String((err && err.message) || err),
      });
    }
  }

  // 純匯入端點：只做 upsert、唔爬網。畀本機長時間爬好嘅細批上傳，
  // 避開 serverless 爬網 timeout。需要有效 sync secret。
  // 記錄邊個 call 緊 mzakka-import：user-agent + IP（含 X-Forwarded-For 原字串）
  // + referer/origin + runId。輸出喺 Vercel function log，方便查不規律 call 嘅來源。
  function describeImportCaller(req) {
    const xff = req.get('x-forwarded-for') || '';
    const ip = (xff.split(',')[0] || '').trim()
      || req.get('x-real-ip')
      || (req.socket && req.socket.remoteAddress)
      || '';
    const body = req.body || {};
    return {
      ip,
      xff,
      userAgent: req.get('user-agent') || '',
      referer: req.get('referer') || '',
      origin: req.get('origin') || '',
      runId: req.get('x-sync-run-id') || body.runId || null,
    };
  }

  // 截斷匿名／預設 UA 嘅濫叫（唔會查 DB）：Node 內建 fetch 預設 UA 就係 "node"，
  // 空 UA 亦係常見掃描器。正常同步客戶端會帶自訂 UA，故此唔受影響。
  // （edge 層 vercel.json 亦有同樣嘅 UA=node 攔截，呢層係兜底。）
  function isDefaultOrMissingUserAgent(req) {
    const ua = String(req.get('user-agent') || '').trim().toLowerCase();
    return ua === '' || ua === 'node' || ua === 'node-fetch';
  }

  async function handleInternalImport(req, res) {
    if (isDefaultOrMissingUserAgent(req)) {
      return res.status(403).json({ ok: false, error: 'blocked: missing or default user-agent' });
    }
    if (!ensureInternalSyncAuthorized(req, res)) return;
    if (!ensurePool(res)) return;
    try {
      const caller = describeImportCaller(req);
      console.log('[mzakka-import][caller] ' + JSON.stringify({
        at: new Date().toISOString(),
        ip: caller.ip,
        xff: caller.xff,
        ua: caller.userAgent,
        referer: caller.referer,
        origin: caller.origin,
        runId: caller.runId,
      }));
      const body = req.body || {};
      const records = Array.isArray(body.records) ? body.records.filter(Boolean) : [];
      const batchSize = Number(body.batchSize) > 0 ? Number(body.batchSize) : 100;
      if (records.length === 0) {
        return res.status(400).json({ ok: false, error: 'records array is required' });
      }
      const runId = req.get('x-sync-run-id') || body.runId || null;
      const guard = await evaluateImportGuard(runId);
      if (!guard.allow) {
        return res.status(429).json({
          ok: false,
          error: 'throttled',
          reason: guard.reason,
          lastRunAt: guard.lastRunAt,
          minIntervalMs: IMPORT_MIN_INTERVAL_MS,
        });
      }
      const { importMzakkaRecords } = require('../scripts/import-mzakka-to-postgres');
      const result = await importMzakkaRecords({ records, batchSize, pool });
      return res.json({ ok: true, source: 'internal-import', received: records.length, result });
    } catch (err) {
      console.error('Mzakka import failed:', err);
      return res.status(500).json({ ok: false, error: String((err && err.message) || err) });
    }
  }

  app.get('/api/internal/jobs/mzakka-sync', handleInternalSync);
  app.post('/api/internal/jobs/mzakka-sync', handleInternalSync);
  app.post('/api/internal/jobs/mzakka-import', handleInternalImport);
  app.get('/api/internal/jobs/db-bootstrap', handleInternalBootstrap);
  app.post('/api/internal/jobs/db-bootstrap', handleInternalBootstrap);
};

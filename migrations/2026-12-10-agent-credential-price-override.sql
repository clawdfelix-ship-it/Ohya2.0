-- 2026-12-10: 允許指定 agent 憑證喺建單時指定單價
--
-- 背景：KOA HK LTD 等 B2B 客戶嘅報價同網站現價唔同（例如 GODS427 客戶價 46 vs 網站 35.41）。
-- 一般 agent 憑證仍然唔准傳價；只有 can_override_price = true 嘅憑證先可以，
-- 而且每次改價都會寫入 agent_audit_events 留痕。

ALTER TABLE agent_api_credentials
  ADD COLUMN IF NOT EXISTS can_override_price BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN agent_api_credentials.can_override_price IS
  '允許建立訂單時指定 unit_price（僅限受信任的白名單憑證；每次改價有 audit）';

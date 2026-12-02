-- 2026-12-02: 順豐香港網點同步（purchase points 擴充）
-- 加 code（順豐 serviceCode）、source、service_type、telephone、service_time，
-- 讓「提貨點」頁可一鍵同步順豐全部網點並按 code 去重更新。
ALTER TABLE pickup_points
  ADD COLUMN IF NOT EXISTS code VARCHAR(64),
  ADD COLUMN IF NOT EXISTS source VARCHAR(20) NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS service_type SMALLINT,
  ADD COLUMN IF NOT EXISTS telephone VARCHAR(50),
  ADD COLUMN IF NOT EXISTS service_time VARCHAR(150);

-- 去重鍵：(source, code)。手動新增嘅點（code = NULL）不受影響。
CREATE UNIQUE INDEX IF NOT EXISTS uniq_pickup_points_source_code
  ON pickup_points (source, code);

COMMENT ON COLUMN pickup_points.code IS '外部點位編號（順豐 serviceCode；手動新增為 NULL）';
COMMENT ON COLUMN pickup_points.source IS '來源：manual（人手新增）| sf（順豐同步）';
COMMENT ON COLUMN pickup_points.service_type IS '順豐網點類型：1=營業點 2=便利店 6=智能櫃';
COMMENT ON COLUMN pickup_points.service_time IS '順豐網點服務時間';

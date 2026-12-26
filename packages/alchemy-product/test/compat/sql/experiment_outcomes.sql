-- Reconcile accepted observations with D1 by experiment, arm and metric.
-- Includes pending units. Values are raw, before per-unit aggregation/clipping.
-- Use the decision report for mature denominators and statistical inference.
WITH payloads AS (
    -- Name the columns. Cloudflare adds __ingest_ts, which differs per delivery.
    SELECT DISTINCT project_id, fact_id, kind, subject, unit, flag, variant, experiment,
           metric, event_uuid, source, design, detail, version, occurred_at_ms, value
    FROM waymark.facts
),
checked AS (
    SELECT f.*, COUNT(*) OVER (PARTITION BY f.project_id, f.fact_id) AS payload_count
    FROM payloads f
),
exposures AS (
    SELECT f.*, json_get_int(f.detail, 'windowHours') AS window_hours,
           ROW_NUMBER() OVER (
               PARTITION BY f.project_id, f.experiment, f.unit
               ORDER BY f.occurred_at_ms, f.fact_id
           ) AS enrollment_rank
    FROM checked f
    WHERE f.payload_count = 1 AND f.kind = 'exposure' AND f.unit <> ''
      AND f.experiment <> '' AND f.detail <> ''
)
SELECT x.project_id, x.experiment, x.design, x.flag, x.variant, o.metric,
       COUNT(*) AS observations, COUNT(DISTINCT x.unit) AS contributing_units,
       SUM(o.value) AS raw_total
FROM exposures x
JOIN checked o
  ON o.project_id = x.project_id AND o.experiment = x.experiment AND o.unit = x.unit
 AND o.flag = x.flag AND o.design = x.design AND o.variant = x.variant AND o.version = x.version
WHERE x.enrollment_rank = 1 AND o.payload_count = 1 AND o.kind = 'outcome'
  -- Manual enrollment and credit are already checked against D1 receipt time.
  AND (o.source = 'manual' OR (
    o.occurred_at_ms >= x.occurred_at_ms
    AND o.occurred_at_ms < x.occurred_at_ms + x.window_hours * 3600000
  ))
GROUP BY x.project_id, x.experiment, x.design, x.flag, x.variant, o.metric;

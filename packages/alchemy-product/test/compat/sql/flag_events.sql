-- Exploratory timeline for each person-randomized exposure.
-- For group-wide outcomes use experiment_outcomes.sql, keyed by the enrolled unit.
-- Scope each base table to the allowed project before serving this through an API.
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
      AND f.subject <> '' AND f.experiment <> '' AND f.detail <> ''
      AND json_get_bool(f.detail, 'isGroup') = FALSE
),
captures AS (
    SELECT e.*, ROW_NUMBER() OVER (
               PARTITION BY e.project_id, e.source, e.uuid
               ORDER BY e.received_at_ms, e.occurred_at_ms
           ) AS event_rank
    FROM waymark.events e
    WHERE e.source IN ('server', 'browser') AND e.subject <> ''
),
members AS (
    SELECT i.project_id, i.distinct_id, i.person_id,
           ROW_NUMBER() OVER (
               PARTITION BY i.project_id, i.distinct_id
               ORDER BY i.version DESC
           ) AS identity_rank
    FROM waymark.identities i
    WHERE i.kind <> 'decision'
)
SELECT x.project_id, x.flag, x.version, x.experiment, x.design, x.variant,
       x.unit, x.subject, x.occurred_at_ms AS exposed_at_ms, x.fact_id AS exposure_id,
       e.source, e.uuid, e.event, e.occurred_at_ms, e.distinct_id,
       COALESCE(m.person_id, e.distinct_id) AS person_id,
       e.properties_json
FROM exposures x
JOIN captures e
  ON e.project_id = x.project_id AND e.subject = x.subject
LEFT JOIN members m
  ON m.project_id = e.project_id AND m.distinct_id = e.distinct_id AND m.identity_rank = 1
WHERE x.enrollment_rank = 1 AND e.event_rank = 1
  AND e.occurred_at_ms >= x.occurred_at_ms
  AND e.occurred_at_ms < x.occurred_at_ms + x.window_hours * 3600000
  -- These events were checked for consent when accepted. Erasure still applies.
  AND NOT EXISTS (
      SELECT 1 FROM waymark.denials d
      WHERE d.project_id = e.project_id AND d.reason = 'erasure' AND d.denied
        AND d.distinct_id = e.distinct_id
  )
  AND NOT EXISTS (
      SELECT 1 FROM waymark.denials d
      WHERE d.project_id = e.project_id AND d.reason = 'erasure' AND d.denied
        AND d.distinct_id = m.person_id
  );

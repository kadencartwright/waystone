-- Keep only immutable facts. See reconcile_facts.sql for conflicting IDs.
WITH payloads AS (
    -- Name the columns. Cloudflare adds __ingest_ts, which differs per delivery.
    SELECT DISTINCT project_id, fact_id, kind, subject, unit, flag, variant, experiment,
           metric, event_uuid, source, design, detail, version, occurred_at_ms, value
    FROM waymark.facts
),
checked AS (
    SELECT f.*, COUNT(*) OVER (PARTITION BY f.project_id, f.fact_id) AS payload_count
    FROM payloads f
)
SELECT project_id, fact_id, kind, subject, unit, flag, variant, experiment,
       metric, event_uuid, source, design, detail, version, occurred_at_ms, value
FROM checked
WHERE payload_count = 1;

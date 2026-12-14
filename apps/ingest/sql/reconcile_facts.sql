-- Repeated copies of an immutable fact are expected after a lost acknowledgement.
-- A conflicting ID has multiple payloads and must be investigated before reporting.
WITH payloads AS (
    SELECT project_id, fact_id, kind, subject, unit, flag, variant, experiment,
           metric, event_uuid, source, design, detail, version, occurred_at_ms,
           value, COUNT(*) AS copies
    FROM waymark.facts
    GROUP BY project_id, fact_id, kind, subject, unit, flag, variant, experiment,
             metric, event_uuid, source, design, detail, version, occurred_at_ms, value
),
ids AS (
    SELECT project_id, fact_id, SUM(copies) AS copies, COUNT(*) AS payloads
    FROM payloads
    GROUP BY project_id, fact_id
)
SELECT project_id, COUNT(*) AS logical_ids, SUM(copies) AS physical_rows,
       SUM(copies - payloads) AS extra_copies,
       SUM(CASE WHEN payloads > 1 THEN 1 ELSE 0 END) AS conflicting_ids
FROM ids
GROUP BY project_id;

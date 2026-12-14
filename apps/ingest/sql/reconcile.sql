-- Distinguish physical retries from UUIDs accepted at multiple versions.
WITH event_counts AS (
    SELECT project_id, source, uuid, COUNT(*) AS copies,
           MIN(ingest_version) AS first_version,
           MAX(ingest_version) AS last_version
    FROM waymark.events
    GROUP BY project_id, source, uuid
)
SELECT project_id, COUNT(*) AS logical_events,
       SUM(copies) AS physical_rows,
       SUM(copies - 1) AS extra_copies,
       SUM(CASE WHEN first_version <> last_version THEN 1 ELSE 0 END) AS reused_uuids
FROM event_counts
GROUP BY project_id;

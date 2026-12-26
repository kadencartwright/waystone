-- Every request a client retries stores its events again. Copies of one request
-- share a receive time. More than one time means the request itself was repeated.
WITH event_counts AS (
    SELECT project_id, source, uuid, COUNT(*) AS copies,
           MIN(received_at_ms) AS first_received,
           MAX(received_at_ms) AS last_received
    FROM waymark.events
    GROUP BY project_id, source, uuid
)
SELECT project_id, COUNT(*) AS logical_events,
       SUM(copies) AS physical_rows,
       SUM(copies - 1) AS extra_copies,
       SUM(CASE WHEN first_received <> last_received THEN 1 ELSE 0 END) AS repeated_events
FROM event_counts
GROUP BY project_id;

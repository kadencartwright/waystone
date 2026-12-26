-- All projects. See docs/query.md before running on a production warehouse.
WITH ranked_events AS (
    -- A retried request stores its events again. Keep the first copy.
    SELECT e.*,
           ROW_NUMBER() OVER (
               PARTITION BY e.project_id, e.source, e.uuid
               ORDER BY e.received_at_ms, e.occurred_at_ms
           ) AS event_rank
    FROM waymark.events e
),
decisions AS (
    -- Each opt-out lasts until the next decision about the same ID.
    SELECT d.project_id, d.distinct_id, d.reason, d.denied, d.at_ms,
           LEAD(d.at_ms) OVER (
               PARTITION BY d.project_id, d.distinct_id, d.reason
               ORDER BY d.revision
           ) AS until_ms
    FROM waymark.denials d
),
blocked AS (
    SELECT project_id, distinct_id, reason,
           CASE WHEN reason = 'erasure' THEN 0 ELSE at_ms END AS from_ms,
           CASE WHEN reason = 'erasure' THEN NULL ELSE until_ms END AS until_ms
    FROM decisions WHERE denied
),
ranked_identities AS (
    -- Rank links and profiles together. A former root can become a link.
    SELECT i.project_id, i.distinct_id, i.person_id, i.kind,
           i.is_identified, i.properties_json, i.version,
           ROW_NUMBER() OVER (
               PARTITION BY i.project_id, i.distinct_id
               ORDER BY i.version DESC
           ) AS identity_rank
    FROM waymark.identities i
    WHERE i.kind <> 'decision'
),
current_ids AS (
    SELECT * FROM ranked_identities WHERE identity_rank = 1
),
resolved AS (
    -- Until the hourly fold has seen an ID, it is its own person.
    SELECT e.*, COALESCE(m.person_id, e.distinct_id) AS person_id,
           m.is_identified AS member_identified
    FROM ranked_events e
    LEFT JOIN current_ids m
      ON m.project_id = e.project_id AND m.distinct_id = e.distinct_id
    WHERE e.event_rank = 1
)
SELECT e.project_id, e.source, e.subject, e.uuid, e.event, e.distinct_id,
       e.person_id,
       CASE WHEN e.is_identified OR e.member_identified OR p.is_identified
            THEN TRUE ELSE FALSE END AS is_identified,
       e.session_id, e.device_id, e.occurred_at_ms, e.received_at_ms,
       e.properties_json,
       p.properties_json AS person_properties_json,
       p.version AS profile_version
FROM resolved e
LEFT JOIN current_ids p
  ON p.project_id = e.project_id
 AND p.distinct_id = e.person_id
 AND p.kind = 'profile'
WHERE NOT EXISTS (
    SELECT 1 FROM blocked b
    WHERE b.project_id = e.project_id AND b.distinct_id = e.distinct_id
      AND (b.reason = 'erasure' OR e.source NOT IN ('server', 'browser'))
      AND e.received_at_ms >= b.from_ms
      AND (b.until_ms IS NULL OR e.received_at_ms < b.until_ms)
)
AND NOT EXISTS (
    SELECT 1 FROM blocked b
    WHERE b.project_id = e.project_id AND b.distinct_id = e.person_id
      AND (b.reason = 'erasure' OR e.source NOT IN ('server', 'browser'))
      AND e.received_at_ms >= b.from_ms
      AND (b.until_ms IS NULL OR e.received_at_ms < b.until_ms)
);

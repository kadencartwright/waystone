-- All projects. See docs/query.md before running on a production warehouse.
WITH ranked_events AS (
    SELECT e.*,
           ROW_NUMBER() OVER (
               PARTITION BY e.project_id, e.source, e.uuid
               ORDER BY e.ingest_version
           ) AS event_rank
    FROM waymark.events e
),
ranked_identities AS (
    -- Rank links and profiles together. A former root can become a link.
    SELECT i.project_id, i.distinct_id, i.person_id, i.kind,
           i.is_identified, i.properties_json, i.ingest_version,
           ROW_NUMBER() OVER (
               PARTITION BY i.project_id, i.distinct_id
               ORDER BY i.ingest_version DESC
           ) AS identity_rank
    FROM waymark.identities i
),
current_ids AS (
    SELECT * FROM ranked_identities WHERE identity_rank = 1
),
resolved AS (
    -- A newer event can reach Iceberg before its corresponding link.
    SELECT e.*,
           CASE WHEN m.ingest_version > e.ingest_version THEN m.person_id
                ELSE e.person_id END AS current_person_id,
           m.is_identified AS member_identified
    FROM ranked_events e
    LEFT JOIN current_ids m
      ON m.project_id = e.project_id AND m.distinct_id = e.distinct_id
    WHERE e.event_rank = 1
)
SELECT e.project_id, e.source, e.subject, e.uuid, e.event, e.distinct_id,
       e.current_person_id AS person_id,
       CASE WHEN e.is_identified OR e.member_identified OR p.is_identified
            THEN TRUE ELSE FALSE END AS is_identified,
       e.person_id AS person_id_at_ingest,
       e.is_identified AS is_identified_at_ingest,
       e.session_id, e.device_id, e.occurred_at_ms, e.received_at_ms,
       e.ingest_version, e.properties_json, e.identity_status,
       p.properties_json AS person_properties_json,
       p.ingest_version AS profile_version
FROM resolved e
LEFT JOIN current_ids p
  ON p.project_id = e.project_id
 AND p.distinct_id = e.current_person_id
 AND p.kind = 'profile';

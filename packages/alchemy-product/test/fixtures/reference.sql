-- Waystone ce6b5ba ingestionRelations("test", new Set(["events"]), { people: false })
WITH ws_decisions AS (
        SELECT distinct_id, reason, denied, at_ms,
               LEAD(at_ms) OVER (PARTITION BY distinct_id, reason ORDER BY revision) AS until_ms
        FROM waymark.denials WHERE project_id = 'test'
      ),
ws_erased AS (SELECT DISTINCT distinct_id FROM ws_decisions WHERE reason = 'erasure' AND denied),
ws_events AS (
        SELECT project_id, source, subject, uuid, event, distinct_id, is_identified, session_id, device_id, occurred_at_ms, received_at_ms, properties_json FROM (
          SELECT e.*, ROW_NUMBER() OVER (
            PARTITION BY project_id, source, uuid ORDER BY received_at_ms, occurred_at_ms
          ) AS event_rank FROM waymark.events e WHERE project_id = 'test'
        ) r WHERE event_rank = 1
      ),
ws_links AS (
        SELECT distinct_id, person_id, is_identified FROM (
          SELECT l.distinct_id, l.person_id, l.is_identified, ROW_NUMBER() OVER (
            PARTITION BY l.project_id, l.distinct_id ORDER BY l.version DESC
          ) AS identity_rank FROM waymark.links l WHERE l.project_id = 'test' AND l.distinct_id <> ''
        ) ranked WHERE identity_rank = 1
      ),
ws_resolved_events AS (
          SELECT e.*, COALESCE(m.person_id, e.distinct_id) AS person_id,
                 m.is_identified AS member_identified
          FROM ws_events e LEFT JOIN ws_links m ON m.distinct_id = e.distinct_id
        ),
"events" AS (
          SELECT e.project_id, e.source, e.subject, e.uuid, e.event, e.distinct_id,
                 e.session_id, e.device_id, e.occurred_at_ms, e.received_at_ms, e.properties_json,
                 e.person_id,
                 e.person_id AS user_id, e.occurred_at_ms AS "timestamp", e.properties_json AS properties
          FROM ws_resolved_events e
          WHERE NOT EXISTS (SELECT 1 FROM ws_erased x WHERE x.distinct_id = e.distinct_id)
          AND NOT EXISTS (SELECT 1 FROM ws_decisions d
            WHERE d.distinct_id = e.distinct_id AND d.reason = 'consent' AND d.denied
              AND e.source NOT IN ('server', 'browser')
              AND e.received_at_ms >= d.at_ms AND (d.until_ms IS NULL OR e.received_at_ms < d.until_ms))
            AND NOT EXISTS (SELECT 1 FROM ws_erased x WHERE x.distinct_id = e.person_id)
          AND NOT EXISTS (SELECT 1 FROM ws_decisions d
            WHERE d.distinct_id = e.person_id AND d.reason = 'consent' AND d.denied
              AND e.source NOT IN ('server', 'browser')
              AND e.received_at_ms >= d.at_ms AND (d.until_ms IS NULL OR e.received_at_ms < d.until_ms))
        )
SELECT uuid,person_id,occurred_at_ms FROM events ORDER BY uuid

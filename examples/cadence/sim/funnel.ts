import assert from "node:assert/strict";
import { funnel } from "../src/analytics/studio.ts";

/**
 * Simulation only. For this unsegmented three-step report, a conversion exists
 * iff the latest in-window payment follows the earliest valid offer open.
 * Referencing the scoped view once avoids repeating the identity and UUID sorts.
 * Keep every tenant, deduplication and denial predicate upstream of this query.
 */
export function singleReferenceFunnel(asOf: number) {
  assert(Number.isSafeInteger(asOf));
  assert.deepEqual(funnel, {
    kind: "funnel",
    days: 14,
    timezone: "UTC",
    events: [
      "LockedEpisodeClicked",
      "UpgradeModalOpened",
      "SubscriptionActivated",
    ],
  });
  const day = 86_400_000;
  const start = (Math.floor(asOf / day) - 13) * day;
  return `WITH first_click AS (
    SELECT user_id, event, timestamp,
      min(CASE WHEN event = 'LockedEpisodeClicked' THEN timestamp END)
        OVER (PARTITION BY user_id) AS started
    FROM "events"
    WHERE timestamp BETWEEN ${start} AND ${asOf}
      AND user_id IS NOT NULL AND user_id <> ''
      AND event IN ('LockedEpisodeClicked','UpgradeModalOpened','SubscriptionActivated')
  ), per_person AS (
    SELECT user_id,
      min(CASE WHEN event = 'UpgradeModalOpened' AND timestamp > started THEN timestamp END) AS opened,
      max(CASE WHEN event = 'SubscriptionActivated' THEN timestamp END) AS last_paid
    FROM first_click WHERE timestamp BETWEEN started AND started + ${day}
    GROUP BY user_id
  ), totals AS (
    SELECT count(*) AS clicks, count(opened) AS opens,
      count(CASE WHEN last_paid > opened THEN 1 END) AS paid
    FROM per_person
  ), steps(step,label) AS (
    VALUES (0,'LockedEpisodeClicked'), (1,'UpgradeModalOpened'), (2,'SubscriptionActivated')
  )
  SELECT steps.label, CASE steps.step WHEN 0 THEN clicks WHEN 1 THEN opens ELSE paid END AS value
  FROM totals CROSS JOIN steps ORDER BY steps.step`;
}

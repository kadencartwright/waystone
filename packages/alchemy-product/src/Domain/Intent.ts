import type { Experiment, Flag } from "../internal/types.ts"
import type { Report } from "../internal/stats.ts"

export function releaseChoices(
  flag: Flag | undefined,
  { experiment, report }: { experiment: Experiment; report: Report },
) {
  const blocked = (reason: string) => ({ variants: [] as string[], reason })
  if (!flag?.enabled) return blocked("This experiment is no longer running in the published release.")
  if (report.srm.mismatch) return blocked("Resolve the sample ratio mismatch before proposing a rollout.")
  if (report.arms.some((arm) => arm.n < experiment.minPerArm))
    return blocked("Wait for the minimum number of completed windows in each arm.")
  const challengers = report.arms.filter((arm) => arm.variant !== experiment.control)
  // The stats engine checks the primary threshold and every guardrail for ship.
  const variants = challengers.filter((arm) => arm.decision === "ship").map((arm) => arm.variant)
  if (variants.length)
    return { variants, reason: "These variants cleared the primary target and all guardrails." }
  if (challengers.length && challengers.every((arm) => arm.decision === "reject"))
    return {
      variants: [experiment.control],
      reason: "Every challenger was rejected. Return eligible traffic to control.",
    }
  return blocked(
    "Keep collecting data. No challenger has cleared every gate and at least one is inconclusive.",
  )
}

export type EvidenceFence = { id: string; revision: number; cutoff: number | null }
export type ReviewIntent = {
  env: string
  id: string
  author: string
  reviewer: string
  version: number
  evidence: string | null
  fence?: EvidenceFence
  audiences: string[]
}
// A failed named CHECK aborts the entire D1 batch. Success inserts zero rows.
// Pinned metric revisions and audience definitions are immutable. Studio proofs
// and audience expiry must still be checked under the primary write lock.
export function assertIntent<T>(
  db: { prepare(sql: string): { bind(...values: (string | number | null)[]): T } },
  intent: ReviewIntent,
) {
  const { env, id, author, reviewer, version, evidence, fence, audiences } = intent
  return db
    .prepare(
      `INSERT INTO review_assertions(ok)
    SELECT 0 WHERE NOT EXISTS (
      SELECT 1 FROM reviews r WHERE r.env=?1 AND r.id=?2 AND r.status='pending'
      AND r.author_id=?3 AND r.author_id<>?4 AND r.version=?5 AND r.evidence IS ?6
      AND ?5=COALESCE((SELECT MAX(version) FROM releases WHERE env=?1),0)
      AND (?4='owner' OR EXISTS(SELECT 1 FROM team_members WHERE env=?1 AND id=?4
          AND role IN ('reviewer','admin') AND revoked_at IS NULL))
      AND (?6 IS NULL OR (json_extract(?6,'$.experiment.id')=?7
        AND json_extract(?6,'$.fence.revision')=?8 AND json_extract(?6,'$.fence.cutoff') IS ?9
        AND EXISTS(SELECT 1 FROM experiments WHERE env=?1 AND id=?7 AND evidence_revision=?8
          AND allocation_warning=0 AND (?9 IS NULL OR unixepoch('subsec')*1000<?9))))
      AND NOT EXISTS (SELECT 1 FROM json_each(?10) d WHERE NOT EXISTS (
        SELECT 1 FROM audiences a WHERE a.env=?1 AND a.ref=d.value AND a.expires_at>unixepoch('subsec')*1000
        AND (a.source IS NULL OR a.source NOT LIKE 'studio:%' OR EXISTS (
          SELECT 1 FROM studio_audience_proof p WHERE p.env=a.env AND p.ref=a.ref))))
    )`,
    )
    .bind(
      env,
      id,
      author,
      reviewer,
      version,
      evidence,
      fence?.id ?? null,
      fence?.revision ?? null,
      fence?.cutoff ?? null,
      JSON.stringify(audiences),
    )
}

export async function relay<T>(
  db: {
    prepare(sql: string): { bind(...values: (string | number | null)[]): T }
    batch(statements: T[]): Promise<unknown>
  },
  intent: ReviewIntent,
  writes: T[],
) {
  const version = intent.version + 1
  const published = db
    .prepare(
      `INSERT INTO review_assertions(ok) SELECT 0 WHERE NOT EXISTS (
    SELECT 1 FROM releases r JOIN reviews q ON q.env=r.env AND q.id=r.review_id
    WHERE r.env=? AND r.version=? AND r.review_id=? AND q.status='approved' AND q.decided_id=?
    AND q.config=r.config AND q.message=r.message)`,
    )
    .bind(intent.env, version, intent.id, intent.reviewer)
  await db.batch([assertIntent(db, intent), ...writes, published])
  return { id: intent.id, version, reviewer: intent.reviewer, evidence: intent.evidence ?? "" }
}

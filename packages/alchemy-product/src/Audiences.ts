export const Audience = {
  atLeast(minCount: number, input: string | { name: string; source: "server" }) {
    const event = typeof input === "string" ? input : input.name
    if (
      !Number.isInteger(minCount) ||
      minCount < 1 ||
      minCount > 1000 ||
      !event ||
      event !== event.trim() ||
      event.length > 200
    )
      throw Error("Invalid rolling audience")
    return {
      within(windowHours: number) {
        if (!Number.isInteger(windowHours) || windowHours < 1 || windowHours > 2160)
          throw Error("Use 1–2160 hours")
        return { kind: "rolling" as const, event, minCount, windowHours, windowMs: windowHours * 3600000 }
      },
    }
  },
}

export function projectHits<T>(
  db: { prepare(sql: string): { bind(...args: (string | number)[]): T } },
  name: string,
  subject: string,
  id: string,
  event: string,
  at: number,
  now: number,
): T[] {
  if (!Number.isSafeInteger(at) || at < 0 || at > now) return []
  return [
    db
      .prepare(
        `INSERT INTO audience_hits(env,ref,event_id,subject,expires_at)
        SELECT env, ref, ?, ?, MIN(expires_at, ? + window_ms)
        FROM audiences WHERE env=? AND event=? AND kind='rolling'
          AND created_at<=? AND expires_at>? AND ? + window_ms>?
        ON CONFLICT DO NOTHING`,
      )
      .bind(id, subject, at, name, event, at, now, at, now),
    // The Nth newest hit determines the precise instant the rolling count
    // falls below N. No cron or event scan is needed at evaluation time.
    db
      .prepare(
        `INSERT INTO audience_members(env,ref,subject,expires_at)
        SELECT env,ref,subject,expires_at FROM (
          SELECT h.env,h.ref,h.subject,h.expires_at,a.min_count,
                 ROW_NUMBER() OVER (PARTITION BY h.ref ORDER BY h.expires_at DESC) AS position
          FROM audience_hits h JOIN audiences a USING (env,ref)
          WHERE h.env=? AND h.subject=? AND h.expires_at>? AND a.event=?
        ) WHERE position=min_count
        ON CONFLICT(env,ref,subject) DO UPDATE SET expires_at=excluded.expires_at
        WHERE excluded.expires_at>audience_members.expires_at`,
      )
      .bind(name, subject, now, event),
  ]
}
export const projection = `
  (SELECT json_group_array(m.ref) FROM audience_members m
     WHERE m.env=s.env AND m.subject=s.subject AND m.expires_at>?1) AS refs`

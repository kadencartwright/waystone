import type { Columns, Row } from "@waystone/core/studio"
import { check, object } from "@waystone/core/studioSql"

// Map the four upstream export contracts before rows enter Iceberg. Preserve
// decimal clocks as strings so sequence values above 2^53 never round.
const listens: Columns = {
  listen_id: "TEXT",
  user_id: "TEXT",
  content_id: "TEXT",
  occurred_ms: "INTEGER",
  progress: "REAL",
}
export const listenerProfiles = {
  "sql-server-listens": { key: "listen_id", columns: listens },
  "mixpanel-history": { key: "listen_id", columns: listens },
  "r2-observations": {
    key: "observation_id",
    columns: {
      ...listens,
      observation_id: "TEXT",
      created_exact: "TEXT",
      extraction_sequence: "TEXT",
      batch_id: "TEXT",
    },
  },
  "sanity-content": { key: "content_id", columns: { content_id: "TEXT", title: "TEXT", series: "TEXT" } },
} as const
export type ListenerProfile = keyof typeof listenerProfiles

function text(value: unknown) {
  check(
    (typeof value === "string" && value.trim().length) || Number.isSafeInteger(value),
    "Use lossless source identifiers",
  )
  return String(value)
}
function instant(value: unknown) {
  if (Number.isSafeInteger(value)) return Number(value)
  check(
    typeof value === "string" &&
      /^\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)?$/.test(value),
    "Invalid UTC timestamp",
  )
  const ms = Date.parse(value.replace(" ", "T") + (/Z$|[+-]\d\d:\d\d$/.test(value) ? "" : "Z"))
  check(Number.isSafeInteger(ms), "Invalid source timestamp")
  return ms
}
export function listenerRow(profile: ListenerProfile, r: unknown): Row {
  check(object(r), "Expected a source record")
  const listen = (id: unknown, user: unknown, content: unknown, time: unknown, progress: unknown) => {
    check(progress === null || Number.isFinite(progress), "Invalid listening progress")
    return {
      listen_id: text(id),
      user_id: user === null ? null : text(user),
      content_id: content === null ? null : text(content),
      occurred_ms: time === null ? null : instant(time),
      progress: progress as number | null,
    }
  }
  switch (profile) {
    case "sql-server-listens":
      return listen(r.id, r.user_id, r.cms_id, r.created_utc, r.progress_percentage)
    case "mixpanel-history":
      return listen(r.insertId, r.userId, r.devoId, r.eventDate, r.percentage)
    case "sanity-content": {
      check(
        r.series === null || typeof r.series === "string" || Array.isArray(r.series),
        "Invalid series metadata",
      )
      return {
        content_id: text(r._id),
        title: r.title === null ? null : text(r.title),
        series: r.series === null || typeof r.series === "string" ? r.series : JSON.stringify(r.series),
      }
    }
    case "r2-observations": {
      const row = listen(r.Id, r.UserId, r.CmsId, r.CreatedUtc, r.ProgressPercentage)
      const sequence = text(r.ExtractionSequence),
        batch = text(r.BatchId),
        exact = text(r.CreatedUtcExact)
      check(/^(?:0|[1-9]\d*)$/.test(sequence), "Invalid extraction sequence")
      return {
        ...row,
        extraction_sequence: sequence,
        batch_id: batch,
        created_exact: exact,
        observation_id: JSON.stringify([row.listen_id, exact, sequence, batch]),
      }
    }
  }
}

import { object } from "@waystone/core/studioSql"

const counter = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null

// Cloudflare's Wrangler client defines result.metrics in packages/wrangler/src/basin/sql.ts.
// Keep raw scan counts so the per-query minimum and monthly allowance can be applied separately.
export function logBasinUsage(payload: unknown) {
  if (!object(payload) || payload.success !== true) return
  const metrics = object(payload.result) && object(payload.result.metrics) ? payload.result.metrics : {}
  console.info({
    event: "basin_query",
    bytes_scanned: counter(metrics.bytes_scanned),
    files_scanned: counter(metrics.files_scanned),
    r2_requests_count: counter(metrics.r2_requests_count),
  })
}

// Rows for the size tests. They go straight into the streams, because sending
// millions of events through capture would test capture instead of the queries.
import type { EventRow, IdentityFact, IdentityRow } from "@waystone/protocol/contract"

const DAY = 86_400_000
const plans = ["free", "plus", "pro", "team"]
const names = ["Page viewed", "Audio progress", "Search", "Share opened", "Song added"]

// Cheap, repeatable noise. Real properties compress badly, so these must too.
function noise(seed: number, length: number) {
  let state = (seed ^ 0x9e3779b9) >>> 0 || 1
  let text = ""
  while (text.length < length) {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    text += (state >>> 0).toString(36)
  }
  return text.slice(0, length)
}

const spread = (n: number, now: number) => now - ((n * 7_919) % (30 * DAY))

export function eventRow(project: string, n: number, users: number, now: number, bytes: number): EventRow {
  const at = spread(n, now)
  const user = "user-" + (n % users)
  const properties = {
    $current_url: "https://app.example.com/library/" + noise(n % 997, 12),
    $browser: "Chrome",
    $lib: "web",
    duration: n % 600,
    item: noise(n, 24),
  }
  const size = JSON.stringify(properties).length
  // About half of a real payload repeats between events.
  const rest = Math.max(0, bytes - size)
  return {
    project_id: project,
    source: "public",
    subject: "",
    uuid: "scale-" + n,
    event: names[n % names.length],
    distinct_id: user,
    is_identified: true,
    session_id: user + "-" + Math.floor(at / DAY),
    device_id: "device-" + (n % users),
    occurred_at_ms: at,
    received_at_ms: at,
    properties_json: JSON.stringify({
      ...properties,
      unique: noise(n + 1, rest >> 1),
      shared: noise(n % 50, rest - (rest >> 1)),
    }),
  }
}

// Every so many events arrive a second time, as a client's retry would.
export const COPY_EVERY = 1_000
export function copyRow(project: string, n: number, users: number, now: number, bytes: number): EventRow {
  const row = eventRow(project, n * COPY_EVERY, users, now, bytes)
  return { ...row, received_at_ms: row.received_at_ms + 5_000 }
}

// What the fold leaves behind for one user: a profile and a decision.
export function identityRows(project: string, n: number, now: number): IdentityRow[] {
  const at = spread(n, now)
  const version = n + 1
  const traits = {
    plan: plans[n % plans.length],
    email: noise(n, 10) + "@example.com",
    name: noise(n + 7, 12),
    city: noise(n % 400, 8),
    signed_up: new Date(at).toISOString(),
  }
  const common = {
    project_id: project,
    fact_id: "public:scale-" + n,
    distinct_id: "user-" + n,
    person_id: "user-" + n,
    is_identified: true,
    occurred_at_ms: at,
    received_at_ms: at,
    version,
  }
  return [
    {
      ...common,
      kind: "profile",
      properties_json: JSON.stringify(traits),
      traits_json: JSON.stringify(
        Object.entries(traits).map(([key, value]) => [key, { at, version, op: "set", value }]),
      ),
      status: "",
    },
    { ...common, kind: "decision", properties_json: "{}", traits_json: "[]", status: "updated" },
  ]
}

// The facts behind those decisions, plus a tail that nobody has decided yet.
export function factRow(project: string, n: number, now: number, pending: boolean): IdentityFact {
  const at = pending ? now - 60_000 + (n % 1_000) : spread(n, now)
  return {
    project_id: project,
    fact_id: (pending ? "public:pending-" : "public:scale-") + n,
    seq: 0,
    event: "$set",
    distinct_id: "user-" + n,
    source_id: "",
    is_identified: true,
    set_json: JSON.stringify({ plan: plans[(n + 1) % plans.length] }),
    set_once_json: "{}",
    unset_json: "[]",
    occurred_at_ms: at,
    received_at_ms: at,
  }
}

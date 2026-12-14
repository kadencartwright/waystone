export type LakeInfo = {
  name: string
  kind: string
  everyMinutes: number
  updatedAt?: number
  rowsStaged?: number
  rowsPublished?: number
  compacted?: number
  mode?: "incremental" | "full"
  status: "ready" | "pending" | "staging" | "verifying" | "failed" | "stale"
}

import type { MetricSpec, PublishedMetric } from "./metrics.js"
import type { Insight } from "./insights.js"

export type Cell = string | number | null
export type Row = Record<string, Cell>
export type Columns = Record<string, "TEXT" | "INTEGER" | "REAL">
export type Params = Record<string, "text" | "number" | "boolean">
export type Values = Record<string, string | number | boolean>
export type Chart = "table" | "line" | "bar" | "number"
export type QuerySpec = {
  name: string
  engine?: "basin"
  membershipReport?: string
  title: string
  params: Params
  ttlSeconds: number
  chart: Chart
} & ({ sql: string; insight?: never } | { insight: Insight; sql?: never })
export type Tile = { title?: string; name: string; version: number; values: Values; chart: Chart }
export type Dashboard = { name: string; title: string; tiles: Tile[] }
export type Versioned = { version: number; createdAt: number }
export type TableInfo = {
  name: string
  kind: "import" | "model" | "events" | "source"
  columns: Columns
  rows: number
  updatedAt: number
  everyMinutes?: number
  version?: number
  sql?: string
  error?: string
}
export type StudioCatalog = {
  admin: boolean
  metrics: PublishedMetric[]
  lake?: LakeInfo[]
  lakeReports?: QuerySpec[]
  tables: TableInfo[]
  sources: { name: string; kind: string; everyMinutes: number; error?: string }[]
  queries: (QuerySpec & Versioned)[]
  dashboards: (Dashboard & Versioned)[]
}
export type Result = {
  rows: Row[]
  columns: string[]
  truncated: boolean
  cached: boolean
  stale?: boolean
  projected?: number
  executedAt: number
  dataAt: number
  version?: number
}
export type StudioWrite =
  | { op: "defineMetric"; metric: MetricSpec; expected: number }
  | { op: "import"; name: string; columns: Columns; rows: Row[] }
  | { op: "model"; name: string; sql: string; everyMinutes: number; expected: number }
  | { op: "save"; query: QuerySpec; expected: number }
  | { op: "dashboard"; dashboard: Dashboard; expected: number }
export type StudioAction =
  | StudioWrite
  | { op: "key" | "metric" | "revoke"; name: string; version: number }
  | { op: "syncLake"; name: string; reset?: boolean }
  | { op: "refresh"; name: string }
  | { op: "preview"; query: QuerySpec; values: Values }
  | { op: "run"; name: string; version: number; values: Values; refresh?: boolean }
  | { op: "tile"; dashboard: string; index: number; version: number }
  | { op: "freeze"; name: string; version: number; values: Values; key: string }

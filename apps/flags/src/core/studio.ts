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
import type { Insight, chartTypes, ValueFormat } from "./insights.js"

export type Cell = string | number | null
export type Row = Record<string, Cell>
export type Columns = Record<string, "TEXT" | "INTEGER" | "REAL">
export type Params = Record<string, "text" | "number" | "boolean">
export type Values = Record<string, string | number | boolean>
export type Chart = (typeof chartTypes)[number]
export type QuerySpec = {
  name: string
  engine?: "basin" | "iceberg"
  membershipReport?: string
  title: string
  params: Params
  ttlSeconds: number
  chart: Chart
  format?: ValueFormat
} & ({ sql: string; insight?: never } | { insight: Insight; sql?: never })
export type DashboardFilters = {
  days?: number
  asOf?: number
  interval?: "day" | "week"
  filters?: { property: string; value: string }[]
  breakdown?: string
  cohort?: string
}
export type DashboardVariable = {
  key: string
  label: string
  type: Params[string]
  default: Cell | boolean
  options?: { label: string; value: Values[string]; values?: Values }[]
}
export type Tile = {
  title?: string
  name: string
  version: number
  values: Values
  chart: Chart
  format?: ValueFormat
  id?: string
  kind?: "query" | "text" | "image" | "experiments"
  text?: string
  url?: string
  group?: string
  width?: number
  height?: number
  ignoreFilters?: boolean
  bindings?: Record<string, string>
  filters?: DashboardFilters
  environment?: string
}
export type Dashboard = {
  name: string
  title: string
  tiles: Tile[]
  description?: string
  pinned?: boolean
  tags?: string[]
  folder?: string
  template?: boolean
  view?: "sections" | "tabs"
  groups?: { id: string; title: string; collapsed?: boolean }[]
  annotations?: { date: string; text: string }[]
  filters?: DashboardFilters
  variables?: DashboardVariable[]
  access?: "team" | "private"
  viewers?: string[]
  editors?: string[]
  archived?: boolean
  canEdit?: boolean
  shared?: boolean
}
export type TileRequest = {
  dashboard: string
  index: number
  version: number
  variables?: Values
  filters?: DashboardFilters
  refresh?: boolean
}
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
  members?: { id: string; name: string }[]
  cohorts?: string[]
  metrics: PublishedMetric[]
  lake?: LakeInfo[]
  iceberg?: {
    name: string
    dataset?: string
    columns: Columns
    kind: "events" | "identities" | "facts" | "dataset"
  }[]
  lakeReports?: QuerySpec[]
  tables: TableInfo[]
  sources: { name: string; kind: string; everyMinutes: number; error?: string }[]
  queries: (QuerySpec & Versioned)[]
  dashboards: (Dashboard & Versioned)[]
}
export type Result = {
  engine?: QuerySpec["engine"]
  ignored?: string[]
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
export type StudioChange = Extract<StudioWrite, { op: "save" | "dashboard" }>
export type StudioReview = {
  id: string
  digest: string
  author: string
  createdAt: number
  expiresAt: number
  state: "pending" | "approved" | "rejected" | "applied" | "expired"
  canReview: boolean
  reviewer?: string
  version?: number
  change: StudioChange
  before?: Dashboard | QuerySpec
}
export type ReviewAction =
  | { op: "studioPropose"; change: StudioChange }
  | { op: "studioReviews" }
  | { op: "studioReview"; id: string; digest: string; approve: boolean }
  | { op: "studioProposal"; id: string }
  | { op: "studioApply"; id: string; digest: string; idempotencyKey: string }
export type StudioAction =
  | ReviewAction
  | StudioWrite
  | { op: "key" | "metric" | "revoke"; name: string; version: number }
  | { op: "syncLake"; name: string; reset?: boolean }
  | { op: "refresh"; name: string }
  | { op: "preview"; query: QuerySpec; values: Values }
  | { op: "run"; name: string; version: number; values: Values; refresh?: boolean }
  | ({ op: "tile" } & TileRequest)
  | ({ op: "drill"; label: string; series?: string } & TileRequest)
  | { op: "dashboardArchive"; boards: { name: string; expected: number }[] }
  | { op: "dashboardHistory"; name: string }
  | { op: "dashboardRestore"; name: string; expected: number; version: number }
  | { op: "dashboardDelete" | "dashboardUnshare"; name: string; expected: number }
  | { op: "dashboardShare"; name: string; expected: number; password?: string; expiresAt?: number }
  | { op: "freeze"; name: string; version: number; values: Values; key: string }

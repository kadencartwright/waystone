import { Schema } from "effect"
import type { Insight } from "@waystone/core/insights"
import type { StudioCatalog, QuerySpec, Tile, TableInfo } from "@waystone/core/studio"
import { ChartMode, RowSchema, ValueFormat } from "./chart-schema"
import { EventMatch } from "./config-schema"
import { Session } from "./api"

// The catalog, the review queue and the editors share the same wire schemas.
export const ValuesSchema = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
)
export const ResultSchema = Schema.Struct({
  engine: Schema.optional(Schema.Literals(["iceberg", "basin"])),
  ignored: Schema.optionalKey(Schema.mutable(Schema.Array(Schema.String))),
  rows: Schema.mutable(Schema.Array(RowSchema)),
  columns: Schema.mutable(Schema.Array(Schema.String)),
  truncated: Schema.Boolean,
  cached: Schema.Boolean,
  stale: Schema.optionalKey(Schema.Boolean),
  projected: Schema.optionalKey(Schema.Number),
  executedAt: Schema.Number,
  dataAt: Schema.Number,
  version: Schema.optionalKey(Schema.Number),
})
export type Saved = StudioCatalog["queries"][number]
export type Board = StudioCatalog["dashboards"][number]

const Published = {
  key: Schema.String,
  title: Schema.String,
  revision: Schema.Number,
  createdAt: Schema.Number,
  models: Schema.Record(Schema.String, Schema.Number),
}
export const MetricSchema = Schema.Union([
  Schema.Struct({
    ...Published,
    kind: Schema.Literal("people"),
    windowHours: Schema.Number,
    rule: EventMatch,
  }),
  Schema.Struct({
    ...Published,
    kind: Schema.Literal("sql"),
    sql: Schema.String,
    report: Schema.optionalKey(Schema.String),
    engine: Schema.optionalKey(Schema.Literal("iceberg")),
  }),
])

export const FilterSchema = Schema.Struct({
  days: Schema.optionalKey(Schema.Number),
  asOf: Schema.optionalKey(Schema.Number),
  interval: Schema.optionalKey(Schema.Literals(["day", "week"])),
  filters: Schema.optionalKey(
    Schema.mutable(Schema.Array(Schema.Struct({ property: Schema.String, value: Schema.String }))),
  ),
  breakdown: Schema.optionalKey(Schema.String),
  cohort: Schema.optionalKey(Schema.String),
})
export const ScalarSchema = Schema.Union([Schema.Boolean, Schema.String, Schema.Number])
export const VariableSchema = Schema.Struct({
  key: Schema.String,
  label: Schema.String,
  type: Schema.Literals(["boolean", "number", "text"]),
  default: Schema.NullOr(ScalarSchema),
  options: Schema.optionalKey(
    Schema.mutable(
      Schema.Array(
        Schema.Struct({
          label: Schema.String,
          value: ScalarSchema,
          values: Schema.optionalKey(ValuesSchema),
          overrideText: Schema.optionalKey(Schema.String),
        }),
      ),
    ),
  ),
})

export const TileSchema: Schema.Codec<Tile> = Schema.Struct({
  name: Schema.String,
  version: Schema.Number,
  values: ValuesSchema,
  chart: ChartMode,
  format: Schema.optionalKey(ValueFormat),
  title: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.Literals(["query", "text", "image", "experiments"])),
  text: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.String),
  width: Schema.optionalKey(Schema.Number),
  height: Schema.optionalKey(Schema.Number),
  ignoreFilters: Schema.optionalKey(Schema.Boolean),
  bindings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  filters: Schema.optionalKey(FilterSchema),
  environment: Schema.optionalKey(Schema.String),
})

const GroupSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  collapsed: Schema.optionalKey(Schema.Boolean),
})
const AnnotationSchema = Schema.Struct({ date: Schema.String, text: Schema.String })
const StringList = Schema.mutable(Schema.Array(Schema.String))
export const TilesSchema = Schema.mutable(Schema.Array(TileSchema))
export const DashboardSchema = Schema.Struct({
  name: Schema.String,
  title: Schema.String,
  tiles: TilesSchema,
  description: Schema.optionalKey(Schema.String),
  pinned: Schema.optionalKey(Schema.Boolean),
  tags: Schema.optionalKey(StringList),
  folder: Schema.optionalKey(Schema.String),
  template: Schema.optionalKey(Schema.Boolean),
  view: Schema.optionalKey(Schema.Literals(["tabs", "sections"])),
  groups: Schema.optionalKey(Schema.mutable(Schema.Array(GroupSchema))),
  annotations: Schema.optionalKey(Schema.mutable(Schema.Array(AnnotationSchema))),
  variables: Schema.optionalKey(Schema.mutable(Schema.Array(VariableSchema))),
  filters: Schema.optionalKey(FilterSchema),
  access: Schema.optionalKey(Schema.Literals(["team", "private"])),
  viewers: Schema.optionalKey(StringList),
  editors: Schema.optionalKey(StringList),
  archived: Schema.optionalKey(Schema.Boolean),
})

const Version = { version: Schema.Number, createdAt: Schema.Number }
export const BoardSchema: Schema.Codec<Board> = Schema.Struct({
  ...DashboardSchema.fields,
  ...Version,
  canEdit: Schema.optionalKey(Schema.Boolean),
  shared: Schema.optionalKey(Schema.Boolean),
})

const Filters = Schema.mutable(
  Schema.Array(
    Schema.Struct({
      property: Schema.String,
      value: Schema.String,
      op: Schema.optionalKey(
        Schema.Literals(["eq", "neq", "contains", "notContains", "gt", "lt", "set", "unset"]),
      ),
    }),
  ),
)
export const InsightSchema: Schema.Codec<Insight> = Schema.Struct({
  kind: Schema.Literals(["trend", "funnel", "retention", "paths", "stickiness", "lifecycle"]),
  events: StringList,
  days: Schema.Number,
  source: Schema.optionalKey(Schema.String),
  timezone: Schema.optionalKey(Schema.Literals(["UTC", "America/Chicago"])),
  allHistory: Schema.optionalKey(Schema.Boolean),
  interval: Schema.optionalKey(Schema.Literals(["day", "week"])),
  measure: Schema.optionalKey(Schema.Literals(["people", "events"])),
  windowHours: Schema.optionalKey(Schema.Number),
  breakdown: Schema.optionalKey(Schema.String),
  secondBreakdown: Schema.optionalKey(Schema.String),
  filters: Schema.optionalKey(Filters),
  dashboardFilters: Schema.optionalKey(Filters),
  filterMode: Schema.optionalKey(Schema.Literals(["all", "any"])),
  compare: Schema.optionalKey(Schema.Boolean),
  formula: Schema.optionalKey(Schema.String),
  funnelView: Schema.optionalKey(Schema.Literals(["steps", "dropoff", "conversion", "trend"])),
  retentionView: Schema.optionalKey(Schema.Literals(["curve", "grid"])),
  returnMode: Schema.optionalKey(Schema.Literals(["exact", "onOrAfter"])),
  pathScope: Schema.optionalKey(Schema.Literals(["person", "session"])),
  pathView: Schema.optionalKey(Schema.Literals(["pairs", "journeys"])),
  asOf: Schema.optionalKey(Schema.Number),
})

const QueryFields = {
  name: Schema.String,
  title: Schema.String,
  chart: ChartMode,
  params: Schema.Record(Schema.String, Schema.Literals(["text", "number", "boolean"])),
  ttlSeconds: Schema.Number,
  format: Schema.optionalKey(ValueFormat),
  engine: Schema.optionalKey(Schema.Literals(["basin", "iceberg"])),
  membershipReport: Schema.optionalKey(Schema.String),
}
const sql = { sql: Schema.String, insight: Schema.optionalKey(Schema.Never) }
const insight = { insight: InsightSchema, sql: Schema.optionalKey(Schema.Never) }
export const QuerySchema: Schema.Codec<QuerySpec> = Schema.Union([
  Schema.Struct({ ...QueryFields, ...sql }),
  Schema.Struct({ ...QueryFields, ...insight }),
])
export const SavedSchema: Schema.Codec<Saved> = Schema.Union([
  Schema.Struct({ ...QueryFields, ...Version, ...sql }),
  Schema.Struct({ ...QueryFields, ...Version, ...insight }),
])

export const ColumnType = Schema.Literals(["INTEGER", "TEXT", "REAL"])
export const ColumnsSchema = Schema.Record(Schema.String, ColumnType)
export const TableSchema: Schema.Codec<TableInfo> = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(["import", "model", "events", "source"]),
  columns: ColumnsSchema,
  rows: Schema.Number,
  updatedAt: Schema.Number,
  everyMinutes: Schema.optionalKey(Schema.Number),
  version: Schema.optionalKey(Schema.Number),
  sql: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
})
const Source = { name: Schema.String, kind: Schema.String, everyMinutes: Schema.Number }
const LakeSchema = Schema.Struct({
  ...Source,
  status: Schema.Literals(["ready", "pending", "staging", "verifying", "failed", "stale"]),
  mode: Schema.optionalKey(Schema.Literals(["incremental", "full"])),
  updatedAt: Schema.optionalKey(Schema.Number),
  rowsStaged: Schema.optionalKey(Schema.Number),
  rowsPublished: Schema.optionalKey(Schema.Number),
  compacted: Schema.optionalKey(Schema.Number),
})
const IcebergSchema = Schema.Struct({
  name: Schema.String,
  dataset: Schema.optionalKey(Schema.String),
  kind: Schema.Literals(["events", "identities", "facts", "dataset"]),
  columns: ColumnsSchema,
})
export const StudioCatalogSchema: Schema.Codec<StudioCatalog> = Schema.Struct({
  admin: Schema.Boolean,
  members: Schema.optionalKey(
    Schema.mutable(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))),
  ),
  cohorts: Schema.optionalKey(StringList),
  metrics: Schema.mutable(Schema.Array(MetricSchema)),
  lake: Schema.optionalKey(Schema.mutable(Schema.Array(LakeSchema))),
  iceberg: Schema.optionalKey(Schema.mutable(Schema.Array(IcebergSchema))),
  lakeReports: Schema.optionalKey(Schema.mutable(Schema.Array(QuerySchema))),
  sources: Schema.mutable(
    Schema.Array(Schema.Struct({ ...Source, error: Schema.optionalKey(Schema.String) })),
  ),
  tables: Schema.mutable(Schema.Array(TableSchema)),
  queries: Schema.mutable(Schema.Array(SavedSchema)),
  dashboards: Schema.mutable(Schema.Array(BoardSchema)),
})
export const StudioProps = { session: Session, catalog: StudioCatalogSchema }
export type StudioProps = { session: Session; catalog: StudioCatalog }

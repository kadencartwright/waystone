import { group, type UI } from "./view"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html, HtmlFiles } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { failureMessage, validateInput } from "./effects"
import { ConsoleApi, Session } from "./api"
import { ChevronRight, Database, DatabaseZap, Pencil, Plus, RefreshCw, SquareTerminal, Upload } from "./icons"
import type { Columns, Row, TableInfo } from "@waystone/core/studio"
import { Alert, Modal, count, pretty } from "./ui"
import { SqlEditor, SqlText } from "./sql-editor"
import { Identifier, StudioProps } from "./studio-ui"
import { RowSchema } from "./chart-schema"

const ModelVersion = Schema.Struct({ version: Schema.Number })
const SyncStatus = Schema.Struct({ status: Schema.String })
const TableSchema = Schema.declare<TableInfo>(
  (v): v is TableInfo => !!v && typeof v === "object" && "columns" in v && "kind" in v && "name" in v,
)
const TableFormProps = { session: Session, table: Schema.optional(TableSchema) }
const TableFormEvents = UiSchema.TaggedEnum({ RequestedClose: {}, Saved: { notice: Schema.String } })
const ModelMessage = UiSchema.TaggedEnum({
  UpdatedName: { name: Schema.String },
  UpdatedSql: { sql: Schema.String },
  SubmittedModel: { minutes: Schema.Number },
  RequestedClose: {},
  SucceededMaterialize: { version: Schema.Number },
  FailedMaterialize: { error: Schema.String },
})
class Materialize extends Command.Service<Materialize>()("warehouse/Materialize", {
  args: {
    session: Session,
    name: Schema.String,
    sql: Schema.String,
    minutes: Schema.Number,
    expected: Schema.Number,
  },
  success: ModelMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { run } = yield* ConsoleApi
      return ({ session, name, sql, minutes, expected }) =>
        run(ModelVersion)(session, { op: "model", expected, name, sql, everyMinutes: minutes }).pipe(
          Effect.matchCause({
            onSuccess: ({ version }) => ModelMessage.SucceededMaterialize({ version }),
            onFailure: (c) => ModelMessage.FailedMaterialize({ error: failureMessage(c) }),
          }),
        )
    }),
  )
}
const Model = Html.component({
  name: "WarehouseModel",
  props: Schema.Struct(TableFormProps),
  model: Schema.Struct({ name: Schema.String, sql: Schema.String, error: Schema.String }),
  message: ModelMessage,
  events: TableFormEvents,
})
  .make({
    init: ({ props: { table } }) => ({ name: table?.name ?? "", sql: table?.sql ?? "", error: "" }),
    update: {
      UpdatedName: ($, { name }) => $.evolve({ name }),
      UpdatedSql: ($, { sql }) => $.evolve({ sql }),
      SubmittedModel: ($, { minutes }) =>
        $.evolve({ error: "" }).run(
          Materialize.make({
            session: $.props.session,
            name: $.model.name,
            sql: $.model.sql,
            minutes,
            expected: $.props.table?.version ?? 0,
          }),
        ),
      SucceededMaterialize: ($, { version }) =>
        $.emit(TableFormEvents.Saved({ notice: "Materialized " + $.model.name + " v" + version + "." })),
      FailedMaterialize: ($, { error }) => $.evolve({ error }),
      RequestedClose: ($) => $.emit(TableFormEvents.RequestedClose()),
    },
    view: (h, { name, sql, error }) => {
      const { table } = h.props
      const busy = h.isRunning(Materialize)
      const close = ModelMessage.RequestedClose()
      return Modal(h, {
        wide: true,
        title: table ? "Edit model" : "New model",
        close: busy ? undefined : close,
        children: h.form
          .on("submit", ({ fields }) => ModelMessage.SubmittedModel({ minutes: Number(fields.minutes) }))
          .children(
            h.div.class("stack modal-body").children(
              h.p(
                "Store a local SQLite query result as a table and refresh it on a schedule. Published queries keep their model version.",
              ),
              h.div.class("columns").children(
                Identifier(h, {
                  label: "Model name",
                  value: name,
                  change: (name) => ModelMessage.UpdatedName({ name }),
                  locked: !!table,
                }),
                h.label(
                  "Refresh every (minutes)",
                  h.input
                    .attr("type", "number")
                    .attr("name", "minutes")
                    .attr("min", "5")
                    .attr("max", "1440")
                    .attr("required", "")
                    .prop("defaultValue", String(table?.everyMinutes ?? 15)),
                ),
              ),
              SqlEditor(h, {
                label: "Model SQL",
                rows: 8,
                required: true,
                placeholder: "SELECT user_id, count(*) AS visits FROM events GROUP BY user_id",
                value: sql,
                change: (sql) => ModelMessage.UpdatedSql({ sql }),
              }),
              h.small(
                "Use one SQLite SELECT or WITH statement without parameters. Return up to 10,000 rows and 40 named columns.",
              ),
              error && Alert(h, { children: error }),
            ),
            h.footer(
              h.button.attr("type", "button").disabled(busy).on("click", close).children("Cancel"),
              h.button
                .class("primary")
                .disabled(busy)
                .children("Materialize v", String((table?.version ?? 0) + 1)),
            ),
          ),
      })
    },
  })
  .pipe(Component.provide(Materialize.layer))

function infer(rows: Row[]): Columns {
  if (!Array.isArray(rows) || !rows[0] || typeof rows[0] !== "object" || Array.isArray(rows[0]))
    throw Error("Paste a JSON array with at least one row.")
  if (rows.length > 10000 || Object.keys(rows[0]).length > 40)
    throw Error("Use up to 10,000 rows and 40 columns.")
  return Object.fromEntries(
    Object.keys(rows[0]).map((key) => {
      const values = rows.map((row) => row[key]).filter((v) => v !== null)
      const type =
        !values.length || values.every((v) => typeof v === "string")
          ? "TEXT"
          : values.every(Number.isSafeInteger)
            ? "INTEGER"
            : values.every(Number.isFinite)
              ? "REAL"
              : undefined
      if (!type) throw Error("Use text, numbers or null consistently in " + key + ".")
      return [key, type]
    }),
  )
}

const ColumnType = Schema.Literals(["INTEGER", "TEXT", "REAL"])
const ColumnsSchema = Schema.Record(Schema.String, ColumnType)
const ImportMessage = UiSchema.TaggedEnum({
  UpdatedName: { name: Schema.String },
  UpdatedRows: { data: Schema.String },
  ChoseFile: { file: Schema.instanceOf(File) },
  UpdatedColumns: { columns: ColumnsSchema },
  SubmittedRows: {},
  RequestedClose: {},
  SucceededImportRows: { notice: Schema.String },
  FailedImportRows: { error: Schema.String },
  CompletedReadFile: { data: Schema.String },
  FailedReadFile: { error: Schema.String },
  InferredColumns: { columns: ColumnsSchema },
})
const ReadFile = Command.make(
  "warehouse/ReadFile",
  { args: { file: Schema.instanceOf(File) }, mode: "switch" },
  ({ file }) =>
    file.size > 3 * 1024 * 1024
      ? Effect.succeed(ImportMessage.FailedReadFile({ error: "Choose a file up to 3 MiB." }))
      : HtmlFiles.readAsText(file).pipe(
          Effect.matchCause({
            onSuccess: (data) => ImportMessage.CompletedReadFile({ data }),
            onFailure: () => ImportMessage.FailedReadFile({ error: "Could not read the file." }),
          }),
        ),
)
const rowsJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.mutable(Schema.Array(RowSchema))))
class ImportRows extends Command.Service<ImportRows>()("warehouse/ImportRows", {
  args: {
    session: Session,
    name: Schema.String,
    data: Schema.String,
    columns: Schema.UndefinedOr(ColumnsSchema),
    existing: Schema.UndefinedOr(ColumnsSchema),
  },
  success: ImportMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { post } = yield* ConsoleApi
      return ({ session, name, data, columns, existing }) =>
        Effect.gen(function* () {
          const rows = yield* Effect.try({
            try: () => rowsJson(data),
            catch: () => new Error("Paste a JSON array with text, numeric or null values."),
          })
          if (!columns) {
            const suggested = yield* validateInput(() => infer(rows))
            return ImportMessage.InferredColumns({ columns: existing ?? suggested })
          }
          yield* post(session, { op: "import", name, columns, rows })
          return ImportMessage.SucceededImportRows({
            notice: "Imported " + count(rows.length) + " rows into " + name + ".",
          })
        }).pipe(
          Effect.catchCause((c) =>
            Effect.succeed(ImportMessage.FailedImportRows({ error: failureMessage(c) })),
          ),
        )
    }),
  )
}
const ImportTable = Html.component({
  name: "ImportTable",
  props: Schema.Struct({ ...StudioProps, table: TableFormProps.table }),
  events: TableFormEvents,
  message: ImportMessage,
  restore: false,
  model: Schema.Struct({
    name: Schema.String,
    data: Schema.String,
    columns: Schema.UndefinedOr(ColumnsSchema),
    error: Schema.String,
  }),
})
  .make({
    init: ({ props }) => ({ name: props.table?.name ?? "", data: "", columns: undefined, error: "" }),
    update: {
      UpdatedName: ($, { name }) => $.evolve({ name }),
      UpdatedRows: ($, { data }) => $.evolve({ data, columns: undefined, error: "" }),
      ChoseFile: ($, { file }) => $.evolve({ error: "" }).run(ReadFile.make({ file })),
      CompletedReadFile: ($, { data }) => $.evolve({ data, columns: undefined }),
      UpdatedColumns: ($, { columns }) => $.evolve({ columns }),
      SubmittedRows: ($) => {
        const { name, data, columns } = $.model
        const { session, table, catalog } = $.props
        if (!table && catalog.tables.some((existing) => existing.name === name))
          return $.evolve({
            error: "That table already exists. Open Replace on the table to update its rows.",
          })
        return $.evolve({ error: "" }).run(
          ImportRows.make({ session, name, data, columns, existing: table?.columns }),
        )
      },
      InferredColumns: ($, { columns }) => $.evolve({ columns }),
      SucceededImportRows: ($, { notice }) => $.emit(TableFormEvents.Saved({ notice })),
      FailedImportRows: ($, { error }) => $.evolve({ error }),
      FailedReadFile: ($, { error }) => $.evolve({ error }),
      RequestedClose: ($) => $.emit(TableFormEvents.RequestedClose()),
    },
    view: (h, { name, data, columns, error }) => {
      const { table } = h.props
      const busy = h.isRunning(ImportRows) || h.isRunning(ReadFile)
      const close = ImportMessage.RequestedClose()
      return Modal(h, {
        wide: true,
        title: table ? "Replace snapshot" : "Import snapshot",
        close: busy ? undefined : close,
        children: h.form.on("submit", ImportMessage.SubmittedRows()).children(
          h.div.class("stack modal-body").children(
            Identifier(h, {
              label: "Table name",
              value: name,
              change: (name) => ImportMessage.UpdatedName({ name }),
              locked: !!table,
            }),
            h.label(
              "JSON rows",
              h.textarea
                .attr("rows", "8")
                .value(data)
                .attr("spellcheck", "false")
                .attr("required", "")
                .attr("placeholder", pretty([{ user_id: "sample_1", plan: "plus" }]))
                .on("input", ({ value }) => ImportMessage.UpdatedRows({ data: value })),
            ),
            h.small(
              "Import a JSON array into local SQLite. Use the same fields for every row. Use up to 10,000 rows, 40 columns and 3 MiB per import.",
            ),
            h.label(
              "Or open a JSON file",
              h.input
                .attr("type", "file")
                .attr("accept", ".json,application/json")
                .value("")
                .on("change", ({ files }) =>
                  files[0] ? ImportMessage.ChoseFile({ file: files[0] }) : undefined,
                ),
            ),
            columns &&
              h.div.class("studio-fields").children(
                Object.entries(columns).map(([key, type]) =>
                  h.label.key(key).children(
                    key,
                    h.select
                      .disabled(!!table)
                      .value(type)
                      .on("change", ({ value }) =>
                        Schema.is(ColumnType)(value)
                          ? ImportMessage.UpdatedColumns({ columns: { ...columns, [key]: value } })
                          : undefined,
                      )
                      .children(h.option("TEXT"), h.option("INTEGER"), h.option("REAL")),
                  ),
                ),
              ),
            columns &&
              table &&
              h.p(
                "This replaces all ",
                count(table.rows),
                " existing rows. The columns and types must match.",
              ),
            error && Alert(h, { children: error }),
          ),
          h.footer(
            h.button.attr("type", "button").disabled(busy).on("click", close).children("Cancel"),
            h.button
              .class("primary")
              .disabled(busy)
              .children(!columns ? "Check columns" : table ? "Replace rows" : "Import rows"),
          ),
        ),
      })
    },
  })
  .pipe(Component.provide(ImportRows.layer))

function TableColumns<M>(h: UI<M>, { columns, sql }: { columns: Columns; sql?: string | undefined }) {
  return h.details
    .class("studio-schema")
    .children(
      h.summary(
        ChevronRight(h),
        String(Object.keys(columns).length),
        " columns",
        sql ? " and model SQL" : "",
      ),
      h.div
        .class("inline studio-wrap")
        .children(
          Object.entries(columns).map(([key, type]) =>
            h.span.class("badge mono").key(key).children(key, " · ", type),
          ),
        ),
      sql && SqlText(h, { sql }),
    )
}

const WarehouseMessage = UiSchema.TaggedEnum({
  UpdatedFilter: { value: Schema.String },
  RequestedEdit: { kind: Schema.Literals(["model", "import"]), table: Schema.optional(TableSchema) },
  ClickedRefresh: { name: Schema.String },
  ClickedSync: { name: Schema.String, relation: Schema.String },
  RequestedExplore: { table: Schema.String, engine: Schema.Literals(["iceberg", "local"]) },
  RequestedCloseForm: {},
  SavedTable: { notice: Schema.String },
  SucceededRefreshTable: { notice: Schema.String },
  FailedRefreshTable: { error: Schema.String },
})
const WarehouseEvents = UiSchema.TaggedEnum({
  RequestedExplore: { table: Schema.String, engine: Schema.Literals(["iceberg", "local"]) },
  ChangedWarehouse: { notice: Schema.String },
})
class RefreshTable extends Command.Service<RefreshTable>()("warehouse/RefreshTable", {
  args: { session: Session, name: Schema.String, relation: Schema.optional(Schema.String) },
  success: WarehouseMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { post, run } = yield* ConsoleApi
      return ({ session, name, relation }) =>
        (relation
          ? run(SyncStatus)(session, { op: "syncLake", name }).pipe(
              Effect.map((r) => relation + " · " + r.status),
            )
          : post(session, { op: "refresh", name }).pipe(Effect.as("Refreshed " + name + "."))
        ).pipe(
          Effect.matchCause({
            onSuccess: (notice) => WarehouseMessage.SucceededRefreshTable({ notice }),
            onFailure: (c) => WarehouseMessage.FailedRefreshTable({ error: failureMessage(c) }),
          }),
        )
    }),
  )
}
export const Warehouse = Html.component({
  name: "Warehouse",
  props: Schema.Struct(StudioProps),
  message: WarehouseMessage,
  events: WarehouseEvents,
  model: Schema.Struct({
    filter: Schema.String,
    dialog: Schema.UndefinedOr(
      Schema.Struct({ kind: Schema.Literals(["model", "import"]), table: Schema.optional(TableSchema) }),
    ),
    error: Schema.String,
  }),
})
  .make({
    init: () => ({ filter: "", dialog: undefined, error: "" }),
    update: {
      UpdatedFilter: ($, { value }) => $.evolve({ filter: value }),
      RequestedEdit: ($, { kind, table }) => $.evolve({ dialog: { kind, table } }),
      ClickedRefresh: ($, { name }) =>
        $.evolve({ error: "" }).run(RefreshTable.make({ session: $.props.session, name })),
      ClickedSync: ($, { name, relation }) =>
        $.evolve({ error: "" }).run(RefreshTable.make({ session: $.props.session, name, relation })),
      RequestedExplore: ($, { table, engine }) => $.emit(WarehouseEvents.RequestedExplore({ table, engine })),
      RequestedCloseForm: ($) => $.evolve({ dialog: undefined }),
      SavedTable: ($, { notice }) =>
        $.evolve({ dialog: undefined }).emit(WarehouseEvents.ChangedWarehouse({ notice })),
      SucceededRefreshTable: ($, { notice }) => $.emit(WarehouseEvents.ChangedWarehouse({ notice })),
      FailedRefreshTable: ($, { error }) => $.evolve({ error }),
    },
    view: (h, { filter, dialog, error }) => {
      const { session, catalog } = h.props
      const busy = h.isRunning(RefreshTable)
      const form = { session, table: dialog?.table }
      const onEmit = {
        RequestedClose: () => WarehouseMessage.RequestedCloseForm(),
        Saved: ({ notice }: { notice: string }) => WarehouseMessage.SavedTable({ notice }),
      }
      const matches = (name: string) => name.includes(filter.trim().toLowerCase())
      const names = [...new Set([...catalog.tables, ...catalog.sources].map((t) => t.name))].filter(matches)
      // A registry dataset named "events" is exposed as "dataset_events".
      // SQL uses the alias. Sync must still target the original registry key.
      const datasets = new Map(catalog.lake?.map((d) => [d.name, d]))
      const relations = (catalog.iceberg ?? []).map((table) => {
        const key = table.dataset ?? table.name
        const dataset = table.kind === "dataset" ? datasets.get(key) : undefined
        if (dataset) datasets.delete(key)
        return { name: table.name, table, dataset }
      })
      const iceberg = [
        ...relations,
        ...Array.from(datasets, ([name, dataset]) => ({ name, table: undefined, dataset })),
      ].filter(({ name, dataset }) => matches(name) || (dataset && matches(dataset.name)))
      return h.div.class("stack").children(
        h.div.class("between studio-wrap").children(
          h.input
            .attr("type", "search")
            .class("studio-filter")
            .value(filter)
            .attr("aria-label", "Find table")
            .attr("placeholder", "Find a table…")
            .on("input", (e) => WarehouseMessage.UpdatedFilter({ value: e.value })),
        ),
        error && Alert(h, { children: error }),
        !iceberg.length && !names.length && filter.trim() && h.p("No tables match this search."),
        !!iceberg.length &&
          group(
            h.h2("Iceberg tables"),
            h.div.class("card").children(
              iceberg.map(({ name, table, dataset }) =>
                h.section
                  .class("studio-catalog")
                  .key((table ? "lake-" : "sync-") + name)
                  .children(
                    h.div.class("between studio-wrap").children(
                      h.div
                        .class("inline")
                        .children(
                          h.div.class("tile").children(Database(h)),
                          h.div
                            .class("grow")
                            .children(
                              h.h3.class("mono").children(name),
                              h.small(
                                "Iceberg · ",
                                dataset?.kind ?? table?.kind,
                                table?.dataset && " · Source " + table.dataset,
                                dataset && [
                                  " · " + dataset.status,
                                  dataset.mode && " · " + dataset.mode + " refresh",
                                  dataset.rowsPublished !== undefined &&
                                    " · " + count(dataset.rowsPublished) + " rows published",
                                  !!dataset.compacted &&
                                    " · " + count(dataset.compacted) + " partitions compacted",
                                  dataset.rowsStaged !== undefined &&
                                    " · " + count(dataset.rowsStaged) + " rows staged",
                                  !!dataset.updatedAt &&
                                    " · Published " + new Date(dataset.updatedAt).toLocaleString(),
                                ],
                              ),
                            ),
                        ),
                      h.div.class("inline studio-wrap").children(
                        table &&
                          h.button
                            .attr("aria-label", "Query Iceberg " + name)
                            .on(
                              "click",
                              WarehouseMessage.RequestedExplore({ table: name, engine: "iceberg" }),
                            )
                            .children(SquareTerminal(h), " Query Iceberg"),
                        dataset &&
                          h.button
                            .disabled(busy)
                            .on("click", WarehouseMessage.ClickedSync({ name: dataset.name, relation: name }))
                            .children(RefreshCw(h), " Sync Iceberg"),
                      ),
                    ),
                    table && TableColumns(h, { columns: table.columns }),
                  ),
              ),
            ),
          ),
        h.div.class("between studio-wrap").children(
          h.h2("Local SQLite"),
          h.div.class("inline studio-wrap").children(
            h.button
              .on("click", WarehouseMessage.RequestedEdit({ kind: "import" }))
              .children(Upload(h), "Import snapshot"),
            h.button
              .class("primary")
              .on("click", WarehouseMessage.RequestedEdit({ kind: "model" }))
              .children(Plus(h), "New model"),
          ),
        ),
        !!names.length &&
          h.div.class("card").children(
            names.map((name) => {
              const table = catalog.tables.find((t) => t.name === name)
              const source = catalog.sources.find((t) => t.name === name)
              const Icon = table?.kind === "model" ? DatabaseZap : Database
              const minutes = source?.everyMinutes ?? table?.everyMinutes
              const status = source?.error ?? table?.error
              return h.section
                .class("studio-catalog")
                .key(name)
                .children(
                  h.div.class("between studio-wrap").children(
                    h.div
                      .class("inline")
                      .children(
                        h.div.class("tile").children(Icon(h)),
                        h.div
                          .class("grow")
                          .children(
                            h.h3.class("mono").children(name),
                            h.small(
                              source?.kind ?? table?.kind,
                              !!table?.version && " v" + table.version,
                              table && " · " + count(table.rows) + " rows",
                              !!minutes && " · Every " + minutes + " min",
                              table?.updatedAt
                                ? " · Updated " + new Date(table.updatedAt).toLocaleString()
                                : " · Awaiting first sync",
                            ),
                          ),
                      ),
                    h.div.class("inline studio-wrap").children(
                      table &&
                        h.button
                          .attr("aria-label", "Query " + name)
                          .on("click", WarehouseMessage.RequestedExplore({ table: name, engine: "local" }))
                          .children(SquareTerminal(h), "Query local"),
                      table?.kind === "import"
                        ? h.button
                            .on("click", WarehouseMessage.RequestedEdit({ kind: "import", table }))
                            .children(Upload(h), "Replace")
                        : h.button
                            .attr("aria-label", "Sync " + name)
                            .disabled(busy)
                            .on("click", WarehouseMessage.ClickedRefresh({ name }))
                            .children(RefreshCw(h), "Sync"),
                      table?.kind === "model" &&
                        h.button
                          .class("icon")
                          .attr("aria-label", "Edit " + name)
                          .on("click", WarehouseMessage.RequestedEdit({ kind: "model", table }))
                          .children(Pencil(h)),
                    ),
                  ),
                  status && Alert(h, { children: status }),
                  table && TableColumns(h, { columns: table.columns, sql: table.sql }),
                )
            }),
          ),
        h.small(
          "Scheduled sources are configured on the Worker. Sync refreshes the selected table. Models keep their last successful snapshot if a refresh fails.",
        ),
        dialog?.kind === "model" && Model(h, { props: form, onEmit }),
        dialog?.kind === "import" && ImportTable(h, { props: { ...form, catalog }, onEmit }),
      )
    },
  })
  .pipe(Component.provide(RefreshTable.layer))

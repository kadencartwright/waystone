import { group, type UI, type DomEvent, handle } from "./view"
import { Effect } from "effect"
import { screen, validateInput } from "./screen"
import { ChevronRight, Database, DatabaseZap, Pencil, Plus, RefreshCw, SquareTerminal, Upload } from "./icons"
import type { Columns, Row, TableInfo } from "../core/studio"
import { Alert, Modal, count, pretty } from "./ui"
import { SqlEditor, SqlText } from "./sql-editor"
import { Identifier, post, type StudioProps } from "./studio-ui"
import type { TableSeed } from "./studio-query"

type FormProps = Pick<StudioProps, "session"> & {
  table?: TableInfo
  close: () => void
  done: (notice: string) => void
}

const Model = screen(
  "Model",
  ({ table }: FormProps) => {
    const name = table?.name ?? ""
    const sql = table?.sql ?? ""
    return { name, sql }
  },
  (ui, { session, table, close, done }) => {
    const [name, change] = ui.bind("name")
    const [sql, setSql] = ui.bind("sql")
    const { busy, error, run } = ui.action()
    return (h) => {
      return Modal(h, {
        wide: true,
        title: table ? "Edit model" : "New model",
        close: () => !busy && close(),
        children: h.form
          .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
            e.preventDefault()
            const form = new FormData(e.currentTarget)
            run(
              Effect.gen(function* () {
                const result = yield* post<{ version: number }>(session, {
                  op: "model",
                  expected: table?.version ?? 0,
                  name,
                  sql: String(form.get("sql")),
                  everyMinutes: Number(form.get("minutes")),
                })
                done("Materialized " + name + " v" + result.version + ".")
              }),
            )
          })
          .children(
            h.div.class("stack modal-body").children(
              h.p(
                "Store a local SQLite query result as a table and refresh it on a schedule. Published queries keep their model version.",
              ),
              h.div.class("columns").children(
                Identifier(h, { label: "Model name", value: name, change, locked: !!table }),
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
                change: setSql,
              }),
              h.small(
                "Use one SQLite SELECT or WITH statement without parameters. Return up to 10,000 rows and 40 named columns.",
              ),
              error && Alert(h, { children: error }),
            ),
            h.footer(
              h.button.attr("type", "button").disabled(busy).on("click", handle(close)).children("Cancel"),
              h.button
                .class("primary")
                .disabled(busy)
                .children("Materialize v", String((table?.version ?? 0) + 1)),
            ),
          ),
      })
    }
  },
)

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

const ImportTable = screen(
  "ImportTable",
  ({ table }: FormProps & Pick<StudioProps, "catalog">) => {
    const name = table?.name ?? ""
    const data = ""
    const columns = undefined as Columns | undefined
    return { name, data, columns }
  },
  (ui, { session, table, close, done, catalog }) => {
    const [name, change] = ui.bind("name")
    const [data, paste] = ui.bind("data")
    const [columns, setColumns] = ui.bind("columns")
    const { busy, error, run } = ui.action()
    return (h) => {
      return Modal(h, {
        wide: true,
        title: table ? "Replace snapshot" : "Import snapshot",
        close: () => !busy && close(),
        children: h.form
          .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
            e.preventDefault()
            run(
              Effect.gen(function* () {
                if (!table && catalog.tables.some((existing) => existing.name === name)) {
                  return yield* Effect.fail(
                    new Error("That table already exists. Open Replace on the table to update its rows."),
                  )
                }
                const rows: Row[] = yield* validateInput(() => JSON.parse(data))
                if (!columns) {
                  const suggested = yield* validateInput(() => infer(rows))
                  setColumns(table?.columns ?? suggested)
                  return
                }
                yield* post(session, { op: "import", name, columns, rows })
                done("Imported " + count(rows.length) + " rows into " + name + ".")
              }),
            )
          })
          .children(
            h.div.class("stack modal-body").children(
              Identifier(h, { label: "Table name", value: name, change, locked: !!table }),
              h.label(
                "JSON rows",
                h.textarea
                  .attr("rows", "8")
                  .value(data)
                  .attr("spellcheck", "false")
                  .attr("required", "")
                  .attr("placeholder", pretty([{ user_id: "sample_1", plan: "plus" }]))
                  .on(
                    "input",
                    handle((e) => {
                      paste(e.value)
                      setColumns(undefined)
                    }),
                  ),
              ),
              h.small(
                "Import a JSON array into local SQLite. Use the same fields for every row. Use up to 10,000 rows, 40 columns and 3 MiB per import.",
              ),
              h.label(
                "Or open a JSON file",
                h.input
                  .attr("type", "file")
                  .attr("accept", ".json,application/json")
                  .prop("onchange", (e: DomEvent<HTMLInputElement>) => {
                    const file = e.target.files?.[0]
                    if (file)
                      run(
                        Effect.gen(function* () {
                          if (file.size > 3 * 1024 * 1024)
                            return yield* Effect.fail(new Error("Choose a file up to 3 MiB."))
                          paste(
                            yield* Effect.tryPromise({
                              try: () => file.text(),
                              catch: () => new Error("Could not read the file."),
                            }),
                          )
                          setColumns(undefined)
                        }),
                      )
                  }),
              ),
              columns &&
                h.div.class("studio-fields").children(
                  Object.entries(columns).map(([key, type]) =>
                    h.label.key(key).children(
                      key,
                      h.select
                        .disabled(!!table)
                        .value(type)
                        .on(
                          "change",
                          handle((e) => setColumns({ ...columns, [key]: e.value as Columns[string] })),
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
              h.button.attr("type", "button").disabled(busy).on("click", handle(close)).children("Cancel"),
              h.button
                .class("primary")
                .disabled(busy)
                .children(!columns ? "Check columns" : table ? "Replace rows" : "Import rows"),
            ),
          ),
      })
    }
  },
)

function Schema(h: UI, { columns, sql }: { columns: Columns; sql?: string }) {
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

export const Warehouse = screen(
  "Warehouse",
  (_: StudioProps & { explore: (table: TableSeed) => void; notify: (message: string) => void }) => ({
    dialog: undefined as { kind: "model" | "import"; table?: TableInfo } | undefined,
    filter: "",
  }),
  (ui, { session, catalog, reload, explore, notify }) => {
    const [dialog, edit] = ui.bind("dialog")
    const [filter, search] = ui.bind("filter")
    const { busy, error, run } = ui.action()
    function done(message: string) {
      edit(undefined)
      notify(message)
      reload()
    }
    const form = { session, table: dialog?.table, close: () => edit(undefined), done }
    function refresh(name: string) {
      run(
        Effect.gen(function* () {
          yield* post(session, { op: "refresh", name })
          done("Refreshed " + name + ".")
        }),
      )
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
    return (h) => {
      return h.div.class("stack").children(
        h.div.class("between studio-wrap").children(
          h.input
            .attr("type", "search")
            .class("studio-filter")
            .value(filter)
            .attr("aria-label", "Find table")
            .attr("placeholder", "Find a table…")
            .on(
              "input",
              handle((e) => search(e.value)),
            ),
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
                              handle(() => explore({ table: name, engine: "iceberg" })),
                            )
                            .children(SquareTerminal(h), " Query Iceberg"),
                        dataset &&
                          h.button
                            .disabled(busy)
                            .on(
                              "click",
                              handle(() =>
                                run(
                                  Effect.gen(function* () {
                                    const result = yield* post<{ status: string }>(session, {
                                      op: "syncLake",
                                      name: dataset.name,
                                    })
                                    done(name + " · " + result.status)
                                  }),
                                ),
                              ),
                            )
                            .children(RefreshCw(h), " Sync Iceberg"),
                      ),
                    ),
                    table && Schema(h, { columns: table.columns }),
                  ),
              ),
            ),
          ),
        h.div.class("between studio-wrap").children(
          h.h2("Local SQLite"),
          h.div.class("inline studio-wrap").children(
            h.button
              .on(
                "click",
                handle(() => edit({ kind: "import" })),
              )
              .children(Upload(h), "Import snapshot"),
            h.button
              .class("primary")
              .on(
                "click",
                handle(() => edit({ kind: "model" })),
              )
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
                          .on(
                            "click",
                            handle(() => explore({ table: name, engine: "local" })),
                          )
                          .children(SquareTerminal(h), "Query local"),
                      table?.kind === "import"
                        ? h.button
                            .on(
                              "click",
                              handle(() => edit({ kind: "import", table })),
                            )
                            .children(Upload(h), "Replace")
                        : h.button
                            .attr("aria-label", "Sync " + name)
                            .disabled(busy)
                            .on(
                              "click",
                              handle(() => refresh(name)),
                            )
                            .children(RefreshCw(h), "Sync"),
                      table?.kind === "model" &&
                        h.button
                          .class("icon")
                          .attr("aria-label", "Edit " + name)
                          .on(
                            "click",
                            handle(() => edit({ kind: "model", table })),
                          )
                          .children(Pencil(h)),
                    ),
                  ),
                  status && Alert(h, { children: status }),
                  table && Schema(h, { columns: table.columns, sql: table.sql }),
                )
            }),
          ),
        h.small(
          "Scheduled sources are configured on the Worker. Sync refreshes the selected table. Models keep their last successful snapshot if a refresh fails.",
        ),
        dialog?.kind === "model" && Model(h, { ...form }),
        dialog?.kind === "import" && ImportTable(h, { ...form, catalog }),
      )
    }
  },
)

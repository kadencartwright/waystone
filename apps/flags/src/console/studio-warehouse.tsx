import { screen } from "./screen"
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
    return (
      <Modal wide title={table ? "Edit model" : "New model"} close={() => !busy && close()}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            const form = new FormData(e.currentTarget)
            void run(async () => {
              const result = await post<{ version: number }>(session, {
                op: "model",
                expected: table?.version ?? 0,
                name,
                sql: String(form.get("sql")),
                everyMinutes: Number(form.get("minutes")),
              })
              done("Materialized " + name + " v" + result.version + ".")
            })
          }}
        >
          <div className="stack modal-body">
            <p>
              Store a local SQLite query result as a table and refresh it on a schedule. Published queries
              keep their model version.
            </p>
            <div className="columns">
              <Identifier label="Model name" value={name} change={change} locked={!!table} />
              <label>
                Refresh every (minutes)
                <input
                  type="number"
                  name="minutes"
                  min={5}
                  max={1440}
                  required
                  defaultValue={table?.everyMinutes ?? 15}
                />
              </label>
            </div>
            <SqlEditor
              label="Model SQL"
              rows={8}
              required
              placeholder="SELECT user_id, count(*) AS visits FROM events GROUP BY user_id"
              value={sql}
              change={setSql}
            />
            <small>
              Use one SQLite SELECT or WITH statement without parameters. Return up to 10,000 rows and 40
              named columns.
            </small>
            {error && <Alert>{error}</Alert>}
          </div>
          <footer>
            <button type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className="primary" disabled={busy}>
              Materialize v{(table?.version ?? 0) + 1}
            </button>
          </footer>
        </form>
      </Modal>
    )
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
    return (
      <Modal wide title={table ? "Replace snapshot" : "Import snapshot"} close={() => !busy && close()}>
        <form
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              if (!table && catalog.tables.some((existing) => existing.name === name)) {
                throw Error("That table already exists. Open Replace on the table to update its rows.")
              }
              const rows: Row[] = JSON.parse(data)
              if (!columns) {
                const suggested = infer(rows)
                setColumns(table?.columns ?? suggested)
                return
              }
              await post(session, { op: "import", name, columns, rows })
              done("Imported " + count(rows.length) + " rows into " + name + ".")
            })
          }}
        >
          <div className="stack modal-body">
            <Identifier label="Table name" value={name} change={change} locked={!!table} />
            <label>
              JSON rows
              <textarea
                rows={8}
                value={data}
                spellCheck={false}
                required
                placeholder={pretty([{ user_id: "sample_1", plan: "plus" }])}
                onChange={(e) => {
                  paste(e.target.value)
                  setColumns(undefined)
                }}
              />
            </label>
            <small>
              Import a JSON array into local SQLite. Use the same fields for every row. Use up to 10,000 rows,
              40 columns and 3 MiB per import.
            </small>
            <label>
              Or open a JSON file
              <input
                type="file"
                accept=".json,application/json"
                onChange={(e) => {
                  const file = e.target.files?.[0]
                  if (file)
                    void run(async () => {
                      if (file.size > 3 * 1024 * 1024) throw Error("Choose a file up to 3 MiB.")
                      paste(await file.text())
                      setColumns(undefined)
                    })
                }}
              />
            </label>
            {columns && (
              <div className="studio-fields">
                {Object.entries(columns).map(([key, type]) => (
                  <label key={key}>
                    {key}
                    <select
                      disabled={!!table}
                      value={type}
                      onChange={(e) => setColumns({ ...columns, [key]: e.target.value as Columns[string] })}
                    >
                      <option>TEXT</option>
                      <option>INTEGER</option>
                      <option>REAL</option>
                    </select>
                  </label>
                ))}
              </div>
            )}
            {columns && table && (
              <p>This replaces all {count(table.rows)} existing rows. The columns and types must match.</p>
            )}
            {error && <Alert>{error}</Alert>}
          </div>
          <footer>
            <button type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className="primary" disabled={busy}>
              {!columns ? "Check columns" : table ? "Replace rows" : "Import rows"}
            </button>
          </footer>
        </form>
      </Modal>
    )
  },
)

function Schema({ columns, sql }: { columns: Columns; sql?: string }) {
  return (
    <details className="studio-schema">
      <summary>
        <ChevronRight />
        {Object.keys(columns).length} columns{sql ? " and model SQL" : ""}
      </summary>
      <div className="inline studio-wrap">
        {Object.entries(columns).map(([key, type]) => (
          <span className="badge mono" key={key}>
            {key} · {type}
          </span>
        ))}
      </div>
      {sql && <SqlText sql={sql} />}
    </details>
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
      void run(async () => {
        await post(session, { op: "refresh", name })
        done("Refreshed " + name + ".")
      })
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
    return (
      <div className="stack">
        <div className="between studio-wrap">
          <input
            type="search"
            className="studio-filter"
            value={filter}
            aria-label="Find table"
            placeholder="Find a table…"
            onChange={(e) => search(e.target.value)}
          />
        </div>
        {error && <Alert>{error}</Alert>}
        {!iceberg.length && !names.length && filter.trim() && <p>No tables match this search.</p>}
        {!!iceberg.length && (
          <>
            <h2>Iceberg tables</h2>
            <div className="card">
              {iceberg.map(({ name, table, dataset }) => (
                <section className="studio-catalog" key={(table ? "lake-" : "sync-") + name}>
                  <div className="between studio-wrap">
                    <div className="inline">
                      <div className="tile">
                        <Database />
                      </div>
                      <div className="grow">
                        <h3 className="mono">{name}</h3>
                        <small>
                          Iceberg · {dataset?.kind ?? table?.kind}
                          {table?.dataset && " · Source " + table.dataset}
                          {dataset && (
                            <>
                              {" · " + dataset.status}
                              {dataset.mode && " · " + dataset.mode + " refresh"}
                              {dataset.rowsPublished !== undefined &&
                                " · " + count(dataset.rowsPublished) + " rows published"}
                              {!!dataset.compacted &&
                                " · " + count(dataset.compacted) + " partitions compacted"}
                              {dataset.rowsStaged !== undefined &&
                                " · " + count(dataset.rowsStaged) + " rows staged"}
                              {dataset.updatedAt &&
                                " · Published " + new Date(dataset.updatedAt).toLocaleString()}
                            </>
                          )}
                        </small>
                      </div>
                    </div>
                    <div className="inline studio-wrap">
                      {table && (
                        <button
                          aria-label={"Query Iceberg " + name}
                          onClick={() => explore({ table: name, engine: "iceberg" })}
                        >
                          <SquareTerminal /> Query Iceberg
                        </button>
                      )}
                      {dataset && (
                        <button
                          disabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const result = await post<{ status: string }>(session, {
                                op: "syncLake",
                                name: dataset.name,
                              })
                              done(name + " · " + result.status)
                            })
                          }
                        >
                          <RefreshCw /> Sync Iceberg
                        </button>
                      )}
                    </div>
                  </div>
                  {table && <Schema columns={table.columns} />}
                </section>
              ))}
            </div>
          </>
        )}
        <div className="between studio-wrap">
          <h2>Local SQLite</h2>
          <div className="inline studio-wrap">
            <button onClick={() => edit({ kind: "import" })}>
              <Upload />
              Import snapshot
            </button>
            <button className="primary" onClick={() => edit({ kind: "model" })}>
              <Plus />
              New model
            </button>
          </div>
        </div>
        {!!names.length && (
          <div className="card">
            {names.map((name) => {
              const table = catalog.tables.find((t) => t.name === name)
              const source = catalog.sources.find((t) => t.name === name)
              const Icon = table?.kind === "model" ? DatabaseZap : Database
              const minutes = source?.everyMinutes ?? table?.everyMinutes
              const status = source?.error ?? table?.error
              return (
                <section className="studio-catalog" key={name}>
                  <div className="between studio-wrap">
                    <div className="inline">
                      <div className="tile">
                        <Icon />
                      </div>
                      <div className="grow">
                        <h3 className="mono">{name}</h3>
                        <small>
                          {source?.kind ?? table?.kind}
                          {table?.version && " v" + table.version}
                          {table && " · " + count(table.rows) + " rows"}
                          {minutes && " · Every " + minutes + " min"}
                          {table?.updatedAt
                            ? " · Updated " + new Date(table.updatedAt).toLocaleString()
                            : " · Awaiting first sync"}
                        </small>
                      </div>
                    </div>
                    <div className="inline studio-wrap">
                      {table && (
                        <button
                          aria-label={"Query " + name}
                          onClick={() => explore({ table: name, engine: "local" })}
                        >
                          <SquareTerminal />
                          Query local
                        </button>
                      )}
                      {table?.kind === "import" ? (
                        <button onClick={() => edit({ kind: "import", table })}>
                          <Upload />
                          Replace
                        </button>
                      ) : (
                        <button aria-label={"Sync " + name} disabled={busy} onClick={() => refresh(name)}>
                          <RefreshCw />
                          Sync
                        </button>
                      )}
                      {table?.kind === "model" && (
                        <button
                          className="icon"
                          aria-label={"Edit " + name}
                          onClick={() => edit({ kind: "model", table })}
                        >
                          <Pencil />
                        </button>
                      )}
                    </div>
                  </div>
                  {status && <Alert>{status}</Alert>}
                  {table && <Schema columns={table.columns} sql={table.sql} />}
                </section>
              )
            })}
          </div>
        )}
        <small>
          Scheduled sources are configured on the Worker. Sync refreshes the selected table. Models keep their
          last successful snapshot if a refresh fails.
        </small>
        {dialog?.kind === "model" && <Model {...form} />}
        {dialog?.kind === "import" && <ImportTable {...form} catalog={catalog} />}
      </div>
    )
  },
)

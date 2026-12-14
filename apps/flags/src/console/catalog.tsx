import { screen } from "./screen"
import { Download, Pencil, Plus, Search, TableProperties } from "./icons"
import { generateBindings } from "../core/bindings.js"
import type { Config, Flag, Json } from "../core/types.js"
import { available } from "./variant-form"
import { Heading, percent } from "./ui"

// Start with working values and distinct keys, even in a populated environment.
export function multivariateTemplate(config: Config): Flag {
  const keys = config.flags.flatMap((f) => f.variables?.map((v) => v.key) ?? [])
  const title = available("headline", keys)
  const featured = available("featured", keys)
  return {
    key: "",
    enabled: true,
    fallback: "control",
    variables: [
      { key: title, type: "string" },
      { key: featured, type: "boolean" },
    ],
    variants: [
      { key: "control", weight: 3334, value: { [title]: "Get started", [featured]: false } },
      { key: "a", weight: 3333, value: { [title]: "Try it free", [featured]: true } },
      { key: "b", weight: 3333, value: { [title]: "Explore plans", [featured]: true } },
    ],
    rules: [{ name: "Everyone", when: { all: [] } }],
  }
}

function download(config: Config) {
  const url = URL.createObjectURL(new Blob([generateBindings(config)], { type: "text/plain" }))
  const anchor = document.createElement("a")
  anchor.href = url
  anchor.download = "flagstone-variables.ts"
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const VariableCatalog = screen(
  "VariableCatalog",
  (_: { config: Config; edit: (flag: Flag) => void; create: () => void; readOnly?: boolean }) => ({
    query: "",
  }),
  (ui, { config, edit, create, readOnly }) => {
    const [query, setQuery] = ui.bind("query")
    const search = query.trim().toLowerCase()
    const flags = config.flags.filter((f) => f.variables)
    const matches = flags.filter((f) =>
      [f.key, ...f.variables!.map((v) => v.key)].some((k) => k.toLowerCase().includes(search)),
    )
    return (
      <>
        <Heading
          title="Variables"
          subtitle="Compare the values your application receives from a single assignment."
        >
          {!readOnly && (
            <button className="primary" onClick={create}>
              <Plus />
              New multivariate flag
            </button>
          )}
        </Heading>
        {!flags.length ? (
          <div className="card empty">
            <span className="tile large">
              <TableProperties />
            </span>
            {readOnly ? (
              <h2>No typed variables in this environment</h2>
            ) : (
              <>
                {" "}
                <h2>Group related settings</h2>
                <p>
                  Create a multivariate flag or open an existing flag and choose{" "}
                  <strong>Use typed variables</strong>. Each key belongs to one flag in this environment.
                </p>
              </>
            )}
          </div>
        ) : (
          <div className="stack">
            <div className="card">
              <div className="toolbar catalog-toolbar">
                <label className="input-icon">
                  <Search />
                  <input
                    type="search"
                    aria-label="Search variables"
                    placeholder="Find a variable or flag…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </label>
                <button onClick={() => download(config)}>
                  <Download />
                  Download TypeScript
                </button>
              </div>
              <small className="catalog-note">
                Download all keys and types in this draft for the server SDK. Values and targeting rules stay
                private.
              </small>
            </div>
            {!matches.length && <p role="status">No variable or flag matches this search.</p>}
            {matches.map((f) => (
              <section className="card pad stack" key={f.key}>
                <div className="between">
                  <div className="grow">
                    <h3 className="mono">{f.key}</h3>
                    <small>
                      {f.enabled ? "Enabled" : "Disabled"} · {f.variables!.length}{" "}
                      {f.variables!.length === 1 ? "variable" : "variables"} · {f.variants.length}{" "}
                      {f.variants.length === 1 ? "variant" : "variants"}
                    </small>
                  </div>
                  {!readOnly && (
                    <button aria-label={"Edit variables for " + f.key} onClick={() => edit(f)}>
                      <Pencil />
                      Edit
                    </button>
                  )}
                </div>
                <div
                  className="table-wrap catalog-table"
                  tabIndex={0}
                  role="region"
                  aria-label={f.key + " variable values"}
                >
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Variable</th>
                        {f.variants.map((v) => (
                          <th scope="col" key={v.key}>
                            <strong>{v.name ?? v.key}</strong>
                            <small>
                              {v.name && v.key + " · "}
                              {percent(v.weight / 10000)} default split
                            </small>
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {f.variables!.map((variable) => (
                        <tr key={variable.key}>
                          <th scope="row">
                            <code>{variable.key}</code>
                            <small>{variable.type}</small>
                          </th>
                          {f.variants.map((v) => {
                            const value = (v.value as Record<string, Json>)[variable.key]
                            return (
                              <td key={v.key}>
                                <code>{JSON.stringify(value)}</code>
                              </td>
                            )
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {f.rules
                  .filter((r) => r.weights || r.variant)
                  .map((r) => (
                    <small key={r.name}>
                      <strong>{r.name}</strong> ·{" "}
                      {r.variant ??
                        f.variants.map((v) => v.key + " " + percent(r.weights![v.key] / 10000)).join(" / ")}
                    </small>
                  ))}
                <small>Disabled or unmatched flags use the defaults supplied in code for named reads.</small>
              </section>
            ))}
          </div>
        )}
      </>
    )
  },
)

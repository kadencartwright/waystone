import { group, handle } from "./view"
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
    return (h) => {
      return group(
        Heading(h, {
          title: "Variables",
          subtitle: "Compare the values your application receives from a single assignment.",
          children:
            !readOnly &&
            h.button.class("primary").on("click", handle(create)).children(Plus(h), "New multivariate flag"),
        }),
        !flags.length
          ? h.div
              .class("card empty")
              .children(
                h.span.class("tile large").children(TableProperties(h)),
                readOnly
                  ? h.h2("No typed variables in this environment")
                  : [
                      " ",
                      h.h2("Group related settings"),
                      h.p(
                        "Create a multivariate flag or open an existing flag and choose",
                        " ",
                        h.strong("Use typed variables"),
                        ". Each key belongs to one flag in this environment.",
                      ),
                    ],
              )
          : h.div.class("stack").children(
              h.div.class("card").children(
                h.div.class("toolbar catalog-toolbar").children(
                  h.label.class("input-icon").children(
                    Search(h),
                    h.input
                      .attr("type", "search")
                      .attr("aria-label", "Search variables")
                      .attr("placeholder", "Find a variable or flag…")
                      .value(query)
                      .on(
                        "input",
                        handle((e) => setQuery(e.value)),
                      ),
                  ),
                  h.button
                    .on(
                      "click",
                      handle(() => download(config)),
                    )
                    .children(Download(h), "Download TypeScript"),
                ),
                h.small
                  .class("catalog-note")
                  .children(
                    "Download all keys and types in this draft for the server SDK. Values and targeting rules stay private.",
                  ),
              ),
              !matches.length &&
                h.p.attr("role", "status").children("No variable or flag matches this search."),
              matches.map((f) =>
                h.section
                  .class("card pad stack")
                  .key(f.key)
                  .children(
                    h.div.class("between").children(
                      h.div
                        .class("grow")
                        .children(
                          h.h3.class("mono").children(f.key),
                          h.small(
                            f.enabled ? "Enabled" : "Disabled",
                            " · ",
                            String(f.variables!.length),
                            " ",
                            f.variables!.length === 1 ? "variable" : "variables",
                            " · ",
                            String(f.variants.length),
                            " ",
                            f.variants.length === 1 ? "variant" : "variants",
                          ),
                        ),
                      !readOnly &&
                        h.button
                          .attr("aria-label", "Edit variables for " + f.key)
                          .on(
                            "click",
                            handle(() => edit(f)),
                          )
                          .children(Pencil(h), "Edit"),
                    ),
                    h.div
                      .class("table-wrap catalog-table")
                      .attr("tabindex", "0")
                      .attr("role", "region")
                      .attr("aria-label", f.key + " variable values")
                      .children(
                        h.table(
                          h.thead(
                            h.tr(
                              h.th.attr("scope", "col").children("Variable"),
                              f.variants.map((v) =>
                                h.th
                                  .attr("scope", "col")
                                  .key(v.key)
                                  .children(
                                    h.strong(v.name ?? v.key),
                                    h.small(
                                      v.name && v.key + " · ",
                                      percent(v.weight / 10000),
                                      " default split",
                                    ),
                                  ),
                              ),
                            ),
                          ),
                          h.tbody(
                            f.variables!.map((variable) =>
                              h.tr.key(variable.key).children(
                                h.th
                                  .attr("scope", "row")
                                  .children(h.code(variable.key), h.small(variable.type)),
                                f.variants.map((v) => {
                                  const value = (v.value as Record<string, Json>)[variable.key]
                                  return h.td.key(v.key).children(h.code(JSON.stringify(value)))
                                }),
                              ),
                            ),
                          ),
                        ),
                      ),
                    f.rules
                      .filter((r) => r.weights || r.variant)
                      .map((r) =>
                        h.small
                          .key(r.name)
                          .children(
                            h.strong(r.name),
                            " ·",
                            " ",
                            r.variant ??
                              f.variants
                                .map((v) => v.key + " " + percent(r.weights![v.key] / 10000))
                                .join(" / "),
                          ),
                      ),
                    h.small("Disabled or unmatched flags use the defaults supplied in code for named reads."),
                  ),
              ),
            ),
      )
    }
  },
)

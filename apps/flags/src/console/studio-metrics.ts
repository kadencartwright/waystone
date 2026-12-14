import { group, type DomEvent, handle, SelectDefault } from "./view"
import { Effect } from "effect"
import { screen, validateInput } from "./screen"
import { metricBinding, metricQueries, type MetricSpec, type PublishedMetric } from "../core/metrics"
import type { Config } from "../core/types"
import { validateConfig } from "../core/validation"
import { Alert } from "./ui"
import { SqlEditor } from "./sql-editor"
import { Identifier, post, type StudioProps } from "./studio-ui"

const defaultSql = "SELECT user_id FROM events"

export const Metrics = screen(
  "Metrics",
  (
    _: StudioProps & {
      inspect: (report: { name: string; version: number }) => void
      draft: Config
      update: (draft: Config) => void
      notify: (message: string) => void
    },
  ) => ({
    selected: undefined as PublishedMetric | undefined,
    key: "",
    kind: "people" as MetricSpec["kind"],
    target: "",
    sql: defaultSql,
    source: "iceberg",
  }),
  (ui, { catalog, session, reload, inspect, draft, update, notify }) => {
    const [selected, set] = ui.bind("selected")
    const [key, changeKey] = ui.bind("key")
    const [kind, changeKind] = ui.bind("kind")
    const { busy, error, run } = ui.action()
    const latest = catalog.metrics.find((m) => m.key === key)
    const [target, choose] = ui.bind("target")
    const [sql, setSql] = ui.bind("sql")
    const [source, setSource] = ui.bind("source")
    const registered = source.startsWith("report/")
    const disconnected = kind === "sql" && source !== "local" && !catalog.iceberg?.length
    function restoreSql(m?: PublishedMetric) {
      setSql(m?.kind === "sql" ? m.sql : defaultSql)
      setSource(m?.kind !== "sql" ? "iceberg" : m.report ? "report/" + m.report : (m.engine ?? "local"))
    }
    const eligible = draft.flags.filter(
      (f) =>
        f.experiment?.measurement &&
        (!f.experiment.primary.aggregation || f.experiment.primary.aggregation === "binary"),
    )
    function edit(m?: PublishedMetric) {
      set(m)
      changeKey(m?.key ?? "")
      changeKind(m?.kind ?? "people")
      restoreSql(m)
    }
    function pin(m: PublishedMetric) {
      run(
        validateInput(() => {
          const next = structuredClone(draft)
          const study = next.flags.find((f) => f.key === target)?.experiment
          if (!study?.measurement) throw Error("Choose a mapped binary experiment in the flag draft.")
          const binding = metricBinding(m)
          if (binding.windowHours !== study.windowHours)
            throw Error("The experiment window must match this metric.")
          next.events ??= {}
          const previous = next.events[binding.ref]
          if (previous && JSON.stringify(previous) !== JSON.stringify(binding.rule))
            throw Error("The draft already contains a different rule with this key.")
          next.events[binding.ref] = binding.rule
          study.measurement.outcomes[study.primary.key] = binding.ref
          study.primary.definition = binding.definition
          update(validateConfig(next))
          notify(
            "Pinned " +
              m.key +
              " v" +
              m.revision +
              " to the draft. Use a new study ID for an existing experiment.",
          )
        }),
      )
    }
    return (h) => {
      return h.div.class("studio-workbench").children(
        h.form
          .class("card pad stack")
          .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
            e.preventDefault()
            const fields = new FormData(e.currentTarget)
            run(
              Effect.gen(function* () {
                const title = String(fields.get("title"))
                const engine = registered
                  ? { report: source.slice(7) }
                  : source === "iceberg"
                    ? { engine: "iceberg" as const }
                    : {}
                const metric: MetricSpec =
                  kind === "sql"
                    ? { kind, key, title, sql: String(fields.get("sql")), ...engine }
                    : {
                        kind,
                        key,
                        title,
                        windowHours: Number(fields.get("hours")),
                        rule: {
                          event: String(fields.get("event")),
                          source: fields.get("source") as "server" | "browser" | "either",
                          where: yield* validateInput(() =>
                            JSON.parse(String(fields.get("filters")) || "{}"),
                          ),
                        },
                      }
                const published = yield* post<PublishedMetric>(session, {
                  op: "defineMetric",
                  expected: selected?.revision ?? 0,
                  metric,
                })
                edit(published)
                notify("Published " + key + " v" + published.revision + ". Earlier revisions remain pinned.")
                reload()
              }),
            )
          })
          .key(selected ? selected.key + selected.revision : "new")
          .children(
            h.div.class("between").children(
              h.h2(selected ? "Revise metric" : "New metric"),
              selected &&
                h.button
                  .attr("type", "button")
                  .on(
                    "click",
                    handle(() => edit()),
                  )
                  .children("New metric"),
            ),
            h.label(
              "Metric title",
              h.input
                .attr("required", "")
                .attr("name", "title")
                .attr("maxlength", "88")
                .prop("defaultValue", selected?.title)
                .attr("placeholder", "Weekly active listeners"),
            ),
            Identifier(h, { label: "Metric key", value: key, change: changeKey, locked: !!selected }),
            h.label(
              "Definition",
              h.select
                .value(kind)
                .on(
                  "change",
                  handle((e) => {
                    changeKind(e.value as MetricSpec["kind"])
                    restoreSql(selected)
                  }),
                )
                .children(
                  h.option.attr("value", "people").children("Unique people who performed an event"),
                  h.option.attr("value", "sql").children("People from a SQL query"),
                ),
            ),
            kind === "people"
              ? [
                  h.label(
                    "Event name",
                    h.input
                      .attr("required", "")
                      .attr("name", "event")
                      .prop("defaultValue", selected?.kind === "people" ? selected.rule.event : ""),
                  ),
                  h.div.class("studio-fields").children(
                    h.label(
                      "Lookback in hours",
                      h.input
                        .attr("required", "")
                        .attr("type", "number")
                        .attr("min", "1")
                        .attr("max", "2160")
                        .attr("name", "hours")
                        .prop(
                          "defaultValue",
                          String(selected?.kind === "people" ? selected.windowHours : 168),
                        ),
                    ),
                    h.label(
                      "Event source",
                      h.select
                        .attr("name", "source")
                        .onMount(
                          SelectDefault({
                            value: selected?.kind === "people" ? selected.rule.source : "either",
                          }),
                        )
                        .children(
                          h.option.attr("value", "either").children("Server and browser"),
                          h.option.attr("value", "server").children("Server"),
                          h.option.attr("value", "browser").children("Browser"),
                        ),
                    ),
                  ),
                  h.label(
                    "Property filters (JSON)",
                    h.textarea
                      .attr("name", "filters")
                      .attr("rows", "3")
                      .prop(
                        "defaultValue",
                        JSON.stringify(
                          selected?.kind === "people" ? (selected.rule.where ?? {}) : {},
                          null,
                          2,
                        ),
                      ),
                  ),
                  h.small(
                    "Reports look back from now. Experiments measure the same event for this many hours after entry.",
                  ),
                ]
              : group(
                  h.label(
                    "Query engine",
                    h.select
                      .value(source)
                      .on(
                        "change",
                        handle((e) => {
                          const next = e.value
                          setSource(next)
                          if (next.startsWith("report/"))
                            setSql(catalog.lakeReports?.find((q) => q.name === next.slice(7))?.sql ?? "")
                          else if (registered) setSql(defaultSql)
                        }),
                      )
                      .children(
                        h.option.attr("value", "iceberg").children("Iceberg · Basin SQL"),
                        h.option.attr("value", "local").children("Local SQLite · local tables only"),
                        catalog.lakeReports
                          ?.filter((q) => !Object.keys(q.params).length)
                          .map((q) =>
                            h.option
                              .attr("value", "report/" + q.name)
                              .key(q.name)
                              .children("Approved report · ", q.name),
                          ),
                      ),
                  ),
                  disconnected &&
                    Alert(h, {
                      children: "Connect Iceberg for this environment in WAYSTONE_LAKE to publish.",
                    }),
                  SqlEditor(h, {
                    label: "Membership SQL",
                    readOnly: registered,
                    rows: 7,
                    required: true,
                    value: sql,
                    change: setSql,
                  }),
                  h.small(
                    "Return a user_id column. Use the result for reports or eligibility. Only event metrics can measure a live outcome.",
                  ),
                ),
            error && Alert(h, { children: error }),
            h.button
              .disabled(busy || disconnected || latest?.revision !== selected?.revision)
              .class("primary")
              .children("Publish metric v", String((selected?.revision ?? 0) + 1)),
          ),
        h.section.class("card pad stack").children(
          h.h2("Metric library"),
          !catalog.metrics.length &&
            h.p("Publish once to create a count report and a list of people for your audiences."),
          !!eligible.length &&
            h.label(
              "Draft experiment",
              h.select
                .value(target)
                .on(
                  "change",
                  handle((e) => choose(e.value)),
                )
                .children(
                  h.option.attr("value", "").children("Choose a flag"),
                  eligible.map((f) =>
                    h.option
                      .attr("value", f.key)
                      .key(f.key)
                      .children(f.key, " · ", String(f.experiment!.windowHours), "h"),
                  ),
                ),
            ),
          catalog.metrics.map((m) =>
            h.section
              .class("stack")
              .key(m.key + "@" + m.revision)
              .children(
                h.div
                  .class("between")
                  .children(
                    h.strong(m.title),
                    h.span.class("badge mono").children(m.key, " v", String(m.revision)),
                  ),
                h.small(
                  m.kind === "sql"
                    ? (m.report || m.engine ? "Iceberg" : "Local SQLite") + " · SQL membership"
                    : m.rule.event + " · " + m.windowHours + "h",
                  Object.entries(m.models).map(([n, v]) => " · " + n + " v" + v),
                ),
                h.div.class("inline studio-wrap").children(
                  h.button
                    .on(
                      "click",
                      handle(() => edit(m)),
                    )
                    .children("Definition"),
                  h.button
                    .on(
                      "click",
                      handle(() => inspect(metricQueries(m).count)),
                    )
                    .children("Count"),
                  h.button
                    .on(
                      "click",
                      handle(() => inspect(metricQueries(m).members)),
                    )
                    .children("Members"),
                  m.kind === "people" &&
                    target &&
                    h.button
                      .disabled(busy)
                      .on(
                        "click",
                        handle(() => pin(m)),
                      )
                      .children("Pin as primary"),
                ),
              ),
          ),
        ),
      )
    }
  },
)

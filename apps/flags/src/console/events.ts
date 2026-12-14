import { group, handle, SelectDefault } from "./view"
import { Effect } from "effect"
import { screen } from "./screen"
import type { FormEvent } from "./view"
import { Plus } from "./icons"
import pilot from "../../examples/share.json"
import type { Config, Experiment } from "../core/types.js"
import { validateConfig } from "../core/validation.js"
import { metricsFor, isNumeric, type EventRule, type Measurement } from "../core/measurement.js"
import { request, getResource, type Session } from "./api"
import { Alert, Heading, Modal, pretty, errorText, ResourceState } from "./ui"

type Props = {
  config: Config
  session: Session
  update: (config: Config) => void
  admin: boolean
  readOnly: boolean
}
type Edit = { ref?: string; study?: Experiment }
type Delivery = {
  connected: boolean
  delivered: number
  lanes: { lane: string; pending: number; oldest: number; stopped: number; lastError: number | null }[]
}
type Activity = {
  occurred: number
  event: string
  source: string
  version: number
  decisions: { key: string; variant: string; version: number; verified: boolean }[]
  warnings: string[]
  accepted: string[]
}

const DeliveryPanel = screen(
  "DeliveryPanel",
  (_: { session: Session }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: Delivery; error?: string } = {}
    const notice = ""
    return { resourceAttempt, resourceResult, notice }
  },
  (ui, { session }) => {
    const status = getResource<Delivery>(ui, session, "exports")
    const { busy, error, run } = ui.action()
    const [notice, setNotice] = ui.bind("notice")
    function drain(op: string) {
      setNotice("")
      run(
        Effect.gen(function* () {
          const result = yield* request<Delivery>(session, "exports", { op }, "POST")
          setNotice(`Delivered ${result.delivered} rows.`)
          status.retry()
        }),
      )
    }
    return (h) => {
      return h.section.class("card pad stack").children(
        h.div
          .class("between")
          .children(h.h2("Lake delivery"), h.button.on("click", handle(status.retry)).children("Refresh")),
        !status.data
          ? ResourceState(h, { ...status })
          : group(
              h.p(
                status.data.connected
                  ? "Connected to the ingestion Worker."
                  : "No bridge configured. Captures and release records stay queued in D1.",
              ),
              status.data.lanes.length === 0
                ? h.small("Queue empty")
                : status.data.lanes.map((l) =>
                    h.div
                      .key(l.lane)
                      .children(
                        h.strong(l.lane === "facts" ? "Experiment and release records" : "Product events"),
                        h.p(
                          String(l.pending),
                          " queued · ",
                          String(l.stopped),
                          " stopped · oldest",
                          " ",
                          new Date(1000 * l.oldest).toLocaleString(),
                        ),
                        l.lastError !== null &&
                          h.small("Delivery error ", String(l.lastError || "· connection failed")),
                      ),
                  ),
              status.data.connected &&
                h.div.class("wrap").children(
                  h.button
                    .disabled(busy)
                    .on(
                      "click",
                      handle(() => drain("flush")),
                    )
                    .children("Send ready rows"),
                  h.button
                    .disabled(busy)
                    .on(
                      "click",
                      handle(() => drain("retry")),
                    )
                    .children("Retry failed rows"),
                ),
            ),
        notice && Alert(h, { success: true, children: notice }),
        error && Alert(h, { children: error }),
      )
    }
  },
)

const ActivityPanel = screen(
  "ActivityPanel",
  (_: { session: Session }) => ({ events: undefined as Activity[] | undefined }),
  (ui, { session }) => {
    const [events, setEvents] = ui.bind("events")
    const { busy, error, run } = ui.action()
    function search(e: FormEvent<HTMLFormElement>) {
      e.preventDefault()
      const id = new FormData(e.currentTarget).get("id")
      setEvents(undefined)
      run(
        Effect.gen(function* () {
          const response = yield* request<{ events: Activity[] }>(session, "journey", { id }, "POST")
          setEvents(response.events)
        }),
      )
    }
    return (h) => {
      return h.section.class("card pad stack").children(
        h.h2("Recent activity"),
        h.p(
          "Look up the last 100 product events received through this environment in 72 hours. Each distinct ID has its own history.",
        ),
        h.form
          .prop("onsubmit", search)
          .class("inline bottom")
          .children(
            h.label.class("grow").children(
              "Distinct ID",
              h.input
                .attr("name", "id")
                .attr("autocomplete", "off")
                .attr("required", "")
                .disabled(busy)
                .prop("oninput", () => setEvents(undefined)),
            ),
            h.button.disabled(busy).children("Look up"),
          ),
        error && Alert(h, { children: error }),
        events?.length === 0 && h.p("No matching events in the last 72 hours."),
        events?.map((r, i) =>
          h.div
            .class("stack")
            .key(String(i))
            .children(
              h.div(
                h.small(
                  new Date(r.occurred).toLocaleString(),
                  " · ",
                  r.source,
                  " · validated against v",
                  String(r.version),
                ),
                h.h3(r.event),
                r.decisions.map((d) =>
                  h.p
                    .key(d.key)
                    .children(
                      d.key,
                      " → ",
                      d.variant,
                      " · served v",
                      String(d.version),
                      " · ",
                      d.verified ? "verified" : "unverified",
                    ),
                ),
                r.accepted.map((s) => h.span.class("badge").key(s).children(s)),
              ),
              r.warnings.map((w) => Alert(h, { children: w }).key(w)),
            ),
        ),
      )
    }
  },
)

export const Events = screen(
  "Events",
  (_: Props) => ({ edit: undefined as Edit | undefined, error: "" }),
  (ui, { session, config, update, admin, readOnly }) => {
    const [edit, setEdit] = ui.bind("edit")
    const [error, setError] = ui.bind("error")
    const events = config.events ?? {}
    const study = edit?.study
    const rule = edit?.ref ? events[edit.ref] : undefined
    const studies = config.flags.flatMap((f) => (f.experiment ? [f.experiment] : []))
    function open(next?: Edit) {
      setError("")
      setEdit(next)
    }
    function apply(build: () => Config) {
      try {
        update(validateConfig(build()))
        open()
      } catch (err) {
        setError(errorText(err))
      }
    }
    function load() {
      apply(() => {
        if (
          config.flags.some((f) => f.key === pilot.flags[0].key) ||
          Object.hasOwn(config.segments, "plus-members") ||
          Object.keys(pilot.events).some((k) => Object.hasOwn(events, k))
        )
          throw Error("A sharing pilot flag, segment or event definition already exists.")
        return {
          ...config,
          flags: [...config.flags, ...(structuredClone(pilot.flags) as Config["flags"])],
          segments: { ...config.segments, ...pilot.segments } as Config["segments"],
          events: { ...events, ...pilot.events } as Config["events"],
        }
      })
    }
    function bind(measurement?: Measurement) {
      apply(() => ({
        ...config,
        flags: config.flags.map((f) => {
          if (!study || f.experiment !== study) return f
          const next = { ...study }
          if (measurement) next.measurement = measurement
          else delete next.measurement
          return { ...f, experiment: next }
        }),
      }))
    }
    function save(e: FormEvent<HTMLFormElement>) {
      e.preventDefault()
      const form = new FormData(e.currentTarget)
      const field = (name: string) => String(form.get(name) ?? "").trim()
      if (study) {
        bind({
          exposure: field("exposure"),
          ...(field("activation") && { activation: field("activation") }),
          latenessMinutes: Number(field("late")),
          outcomes: Object.fromEntries(metricsFor(study).map((m) => [m.key, field("outcome-" + m.key)])),
        })
        return
      }
      apply(() => {
        const ref = field("key")
        if (!edit?.ref && Object.hasOwn(events, ref)) throw Error("Choose a unique definition key.")
        const next: EventRule = { event: field("event"), source: field("source") as EventRule["source"] }
        if (field("where")) next.where = JSON.parse(field("where"))
        if (field("value")) next.valueProperty = field("value")
        if (field("id")) next.idProperty = field("id")
        return { ...config, events: { ...events, [ref]: next } }
      })
    }
    return (h) => {
      const select = (label: string, name: string, value?: string, numeric = false) =>
        h.label.key(name).children(
          label,
          h.select
            .attr("name", name)
            .onMount(SelectDefault({ value: value ?? "" }))
            .attr("required", name !== "activation" ? "" : undefined)
            .children(
              h.option
                .attr("value", "")
                .children(name === "activation" ? "Start the window at exposure" : "Choose a definition"),
              Object.entries(events)
                .filter(([, r]) => !!r.valueProperty === numeric)
                .map(([k, r]) => h.option.attr("value", k).key(k).children(k, " · ", r.source)),
            ),
        )
      return h.div.class("stack").children(
        Heading(h, {
          title: "Event catalog",
          subtitle: "Define what counts as an exposure or outcome, then publish those rules with the flag.",
          children:
            !readOnly &&
            h.button
              .class("primary")
              .on(
                "click",
                handle(() => open({})),
              )
              .children(Plus(h), "New definition"),
        }),
        error && !edit && Alert(h, { children: error }),
        Object.keys(events).length === 0
          ? h.section
              .class("card pad stack")
              .children(
                h.h2("Start with Share and Unlock"),
                h.p(
                  "Test two defaults for a sharing option. Count enabled views, successful links and failures over 24 hours. The example adds three definitions, a segment and one experiment to your draft.",
                ),
                !readOnly && h.button.class("start").on("click", handle(load)).children("Load sharing pilot"),
              )
          : Object.entries(events).map(([ref, r]) =>
              h.section
                .class("card pad stack")
                .key(ref)
                .children(
                  h.div.class("between").children(
                    h.div.class("grow").children(h.div.class("eyebrow").children(ref), h.h2(r.event)),
                    !readOnly &&
                      h.button
                        .attr("aria-label", "Edit " + ref)
                        .on(
                          "click",
                          handle(() => open({ ref })),
                        )
                        .children("Edit"),
                  ),
                  h.div(
                    h.span.class("badge").children(r.source === "either" ? "Server or browser" : r.source),
                    Object.entries(r.where ?? {}).map(([k, v]) =>
                      h.span.class("badge mono").key(k).children(k, " = ", JSON.stringify(v)),
                    ),
                    r.valueProperty &&
                      h.p("Value from ", r.valueProperty, " · deduplicate by ", r.idProperty ?? "event ID"),
                  ),
                ),
            ),
        h.section.class("card pad stack").children(
          h.h2("Experiment measurement"),
          h.p(
            "Published designs lock their definitions. Use a new experiment ID when changing a running study.",
          ),
          !studies.length && h.p("Create an experiment to connect its metrics here."),
          studies.map((s) =>
            h.div
              .class("between")
              .key(s.id)
              .children(
                h.div.class("grow").children(
                  h.h3(s.id),
                  s.measurement
                    ? group(
                        h.p("Exposure · ", s.measurement.exposure),
                        s.measurement.activation && h.p("Activation · ", s.measurement.activation),
                        metricsFor(s).map((m) =>
                          h.p.key(m.key).children(m.key, " · ", s.measurement!.outcomes[m.key]),
                        ),
                        h.small(
                          String(s.windowHours),
                          "h window + ",
                          String(s.measurement.latenessMinutes ?? 0),
                          " min grace",
                        ),
                      )
                    : h.p("Manual measurement"),
                ),
                !readOnly &&
                  h.button
                    .on(
                      "click",
                      handle(() => open({ study: s })),
                    )
                    .children("Map events"),
              ),
          ),
        ),
        admin && group(DeliveryPanel(h, { session }), ActivityPanel(h, { session })),
        edit &&
          Modal(h, {
            title: study ? "Map events to " + study.id : rule ? "Edit definition" : "New definition",
            close: () => open(),
            children: h.form
              .class("modal-body stack")
              .prop("onsubmit", save)
              .children(
                study
                  ? group(
                      select("Exposure", "exposure", study.measurement?.exposure),
                      select("Activation (optional)", "activation", study.measurement?.activation),
                      h.small(
                        "With activation, only units activating within ",
                        String(study.windowHours),
                        " hours of exposure enter the report. Their outcome window then runs for ",
                        String(study.windowHours),
                        " hours. Choose a trigger unaffected by the variant.",
                      ),
                      metricsFor(study).map((m) =>
                        select(m.key, "outcome-" + m.key, study.measurement?.outcomes[m.key], isNumeric(m)),
                      ),
                      h.label(
                        "Allow late outcomes for (minutes)",
                        h.input
                          .attr("type", "number")
                          .attr("min", "0")
                          .attr("max", "1440")
                          .attr("name", "late")
                          .prop("defaultValue", String(study.measurement?.latenessMinutes ?? 0))
                          .attr("required", ""),
                      ),
                      h.p(
                        "Enrollment requires a verified rendered decision. Reports wait for the full window and grace period.",
                      ),
                      study.measurement &&
                        h.button
                          .attr("type", "button")
                          .on(
                            "click",
                            handle(() => bind()),
                          )
                          .children("Use manual measurement"),
                    )
                  : [
                      h.label(
                        "Definition key",
                        h.input
                          .attr("name", "key")
                          .attr("required", "")
                          .prop("defaultValue", edit.ref)
                          .attr("readonly", !!edit.ref ? "" : undefined)
                          .attr("placeholder", "order-placed-v1"),
                      ),
                      h.label(
                        "Event name",
                        h.input
                          .attr("required", "")
                          .attr("name", "event")
                          .prop("defaultValue", rule?.event)
                          .attr("placeholder", "Order placed"),
                      ),
                      h.label(
                        "Producer",
                        h.select
                          .attr("name", "source")
                          .onMount(SelectDefault({ value: rule?.source ?? "server" }))
                          .children(
                            h.option.attr("value", "server").children("Server"),
                            h.option.attr("value", "browser").children("Browser"),
                            h.option.attr("value", "either").children("Server or browser"),
                          ),
                      ),
                      h.label(
                        "Required properties (JSON)",
                        h.textarea
                          .attr("name", "where")
                          .prop("defaultValue", rule?.where ? pretty(rule.where) : "")
                          .attr("placeholder", '{"succeeded":true}'),
                      ),
                      h.p(
                        "Match every listed property exactly. For numeric outcomes, choose a value property and optionally a business ID for deduplication.",
                      ),
                      h.div
                        .class("columns")
                        .children(
                          h.label(
                            "Value property",
                            h.input.attr("name", "value").prop("defaultValue", rule?.valueProperty),
                          ),
                          h.label(
                            "Business ID property",
                            h.input.attr("name", "id").prop("defaultValue", rule?.idProperty),
                          ),
                        ),
                      edit.ref &&
                        h.button
                          .class("danger")
                          .attr("type", "button")
                          .on(
                            "click",
                            handle(() =>
                              apply(() => {
                                const rest = { ...events }
                                delete rest[edit.ref!]
                                return { ...config, events: rest }
                              }),
                            ),
                          )
                          .children("Remove definition"),
                    ],
                error && Alert(h, { children: error }),
                h.button.class("primary").children("Save to draft"),
              ),
          }),
      )
    }
  },
)

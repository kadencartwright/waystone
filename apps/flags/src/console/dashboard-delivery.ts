import { group, type UI, type DomEvent, handle } from "./view"
import { Effect } from "effect"
import { screen } from "./screen"
import { Bell } from "./icons"
import {
  comparisons,
  evaluateAlert,
  frequencies,
  reductions,
  subscribable,
  type AlertRule,
  type Subscription,
  type Subscriptions,
} from "../core/dashboardDelivery"
import type { Result } from "../core/studio"
import { request, getResource, type Session } from "./api"
import { post, type Board } from "./studio-ui"
import { Alert, Modal } from "./ui"
import "./dashboard-delivery.css"

type Props = { session: Session; board: Board }
type View = "Summary" | "Alert" | "Manage"

export const DashboardDelivery = screen(
  "DashboardDelivery",
  (_: Props) => ({ open: false }),
  (ui, props) => {
    const [open, show] = ui.bind("open")
    return (h) => {
      return [
        h.button
          .attr("type", "button")
          .on(
            "click",
            handle(() => show(true)),
          )
          .children(Bell(h), "Subscribe"),
        open &&
          DeliveryDialog(
            h,
            { ...props, close: () => show(false) },
            props.board.name + "@" + props.board.version,
          ),
      ]
    }
  },
)

const DeliveryDialog = screen(
  "DeliveryDialog",
  ({ board }: Props & { close: () => void }) => {
    const available = board.tiles
      .map((tile, index) => ({ tile, index }))
      .filter(({ tile }) => subscribable(tile))
    const resourceAttempt = 0
    const resourceResult: { data?: Subscriptions; error?: string } = {}
    const view = "Summary" as View
    const tiles = available.map((t) => t.index)
    const index = available[0]?.index
    const column = "value"
    const comparison = "above" as AlertRule["comparison"]
    const reduction = "last" as AlertRule["reduction"]
    const threshold = "0"
    const sample = undefined as Result | undefined
    const destination = ""
    const frequency = "day" as Subscription["frequency"]
    const start = ""
    const confirmation = ""
    const notice = ""
    return {
      resourceAttempt,
      resourceResult,
      view,
      tiles,
      index,
      column,
      comparison,
      reduction,
      threshold,
      sample,
      destination,
      frequency,
      start,
      confirmation,
      notice,
    }
  },
  (ui, { session, board, close }) => {
    const available = board.tiles
      .map((tile, index) => ({ tile, index }))
      .filter(({ tile }) => subscribable(tile))
    const { data, error: loadingError, retry } = getResource<Subscriptions>(ui, session, "subscriptions")
    const { busy, error, run } = ui.action()
    const [view, setView] = ui.bind("view")
    const [tiles, select] = ui.bind("tiles")
    const [index, setIndex] = ui.bind("index")
    const [column, setColumn] = ui.bind("column")
    const [comparison, setComparison] = ui.bind("comparison")
    const [reduction, setReduction] = ui.bind("reduction")
    const [threshold, setThreshold] = ui.bind("threshold")
    const [sample, setSample] = ui.bind("sample")
    const [destination, setDestination] = ui.bind("destination")
    const [frequency, setFrequency] = ui.bind("frequency")
    const [start, setStart] = ui.bind("start")
    const [confirmation, confirm] = ui.bind("confirmation")
    const [notice, showNotice] = ui.bind("notice")
    const list = data?.subscriptions.filter((s) => s.dashboard === board.name)
    const rule = { column, comparison, reduction, threshold: Number(threshold) }
    const alert = view === "Alert"
    const change = (body: Record<string, unknown>, notice: string) =>
      run(
        Effect.gen(function* () {
          showNotice("")
          yield* request(session, "subscriptions", body, "POST")
          confirm("")
          setView("Manage")
          showNotice(notice)
          retry()
        }),
      )
    const tileName = (index: number) => board.tiles[index]?.title || board.tiles[index]?.name
    return (h) => {
      return Modal(h, {
        wide: true,
        title: "Subscriptions and alerts",
        label: board.title + " · v" + board.version,
        close: () => !busy && close(),
        children: h.div.class("delivery stack modal-body").children(
          h.div.class("studio-segment").children(
            (["Summary", "Alert", "Manage"] as const).map((key) =>
              h.button
                .attr("type", "button")
                .disabled(busy)
                .attr("aria-pressed", view === key ? "true" : "false")
                .on(
                  "click",
                  handle(() => {
                    setView(key)
                    showNotice("")
                    confirm("")
                  }),
                )
                .key(key)
                .children(key, key === "Manage" && list ? " (" + list.length + ")" : ""),
            ),
          ),
          error && Alert(h, { children: error }),
          notice && Alert(h, { success: true, children: notice }),
          loadingError
            ? Alert(h, {
                children: [
                  loadingError,
                  " ",
                  h.button.attr("type", "button").on("click", handle(retry)).children("Retry"),
                ],
              })
            : !data
              ? h.p("Loading subscriptions…")
              : view === "Manage"
                ? group(
                    !list?.length && h.p("No schedules for this dashboard."),
                    list?.map((s) =>
                      h.section
                        .class("delivery-schedule")
                        .key(s.id)
                        .children(
                          h.strong(
                            s.alert ? "Alert" : "Summary",
                            " · ",
                            s.destination,
                            " · ",
                            frequencies[s.frequency],
                            " · v",
                            String(s.version),
                          ),
                          h.p(
                            s.version !== board.version
                              ? "Revision changed. Create a new schedule."
                              : s.alert
                                ? tileName(s.tiles[0]) +
                                  " · " +
                                  reductions[s.alert.reduction] +
                                  " of " +
                                  s.alert.column +
                                  " · " +
                                  comparisons[s.alert.comparison] +
                                  " " +
                                  s.alert.threshold
                                : s.tiles.map(tileName).join(", "),
                          ),
                          h.p(
                            s.paused && s.status !== "Paused" && "Paused · ",
                            s.status,
                            s.lastValue !== undefined && " · last value " + s.lastValue,
                            !!s.checked && [h.br, "Checked ", new Date(s.checked * 1000).toLocaleString()],
                            !!s.sent && [h.br, "Sent ", new Date(s.sent * 1000).toLocaleString()],
                            !!s.next && [h.br, "Next check ", new Date(s.next * 1000).toLocaleString()],
                          ),
                          h.div.class("inline studio-wrap").children(
                            confirmation === s.id
                              ? [
                                  h.button
                                    .attr("type", "button")
                                    .disabled(busy)
                                    .on(
                                      "click",
                                      handle(() => confirm("")),
                                    )
                                    .children("Cancel"),
                                  h.button
                                    .attr("type", "button")
                                    .class("danger")
                                    .disabled(busy)
                                    .on(
                                      "click",
                                      handle(() =>
                                        change({ action: "remove", id: s.id }, "Schedule removed."),
                                      ),
                                    )
                                    .children("Confirm removal"),
                                ]
                              : [
                                  (!s.paused || s.version === board.version) &&
                                    h.button
                                      .attr("type", "button")
                                      .disabled(busy)
                                      .on(
                                        "click",
                                        handle(() =>
                                          change(
                                            { action: s.paused ? "resume" : "pause", id: s.id },
                                            s.paused ? "Schedule resumed." : "Schedule paused.",
                                          ),
                                        ),
                                      )
                                      .children(s.paused ? "Resume" : "Pause"),
                                  h.button
                                    .attr("type", "button")
                                    .class("ghost")
                                    .disabled(busy)
                                    .on(
                                      "click",
                                      handle(() => confirm(s.id)),
                                    )
                                    .children("Remove"),
                                ],
                          ),
                        ),
                    ),
                  )
                : !data.destinations.length
                  ? Alert(h, {
                      children: [
                        "Ask the deployment owner to configure an approved Slack, email relay or webhook destination for",
                        " ",
                        session.env,
                        " in WAYSTONE_DELIVERY and WEBHOOK_HOSTS.",
                      ],
                    })
                  : board.archived || !available.length
                    ? h.p("Choose an active dashboard with a local report.")
                    : h.form
                        .class("stack")
                        .prop("onsubmit", (event: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
                          event.preventDefault()
                          change(
                            {
                              action: "create",
                              dashboard: board.name,
                              version: board.version,
                              frequency,
                              destination,
                              start: start ? Date.parse(start + "Z") / 1000 : undefined,
                              tiles: alert ? [index] : tiles,
                              alert: alert ? rule : undefined,
                            },
                            alert ? "Alert scheduled." : "Summary scheduled.",
                          )
                        })
                        .children(
                          h.fieldset
                            .disabled(busy)
                            .class("stack")
                            .children(
                              alert
                                ? group(
                                    h.label(
                                      "Report",
                                      h.select
                                        .value(String(index))
                                        .on(
                                          "change",
                                          handle((e) => {
                                            setIndex(Number(e.value))
                                            setSample(undefined)
                                          }),
                                        )
                                        .children(
                                          available.map(({ index }) =>
                                            h.option
                                              .attr("value", String(index))
                                              .key(String(index))
                                              .children(tileName(index)),
                                          ),
                                        ),
                                    ),
                                    h.div.class("studio-fields").children(
                                      h.label(
                                        "Numeric column",
                                        h.input
                                          .attr("required", "")
                                          .attr("maxlength", "128")
                                          .value(column)
                                          .attr("list", "delivery-columns")
                                          .on(
                                            "input",
                                            handle((e) => setColumn(e.value)),
                                          ),
                                        h.datalist
                                          .attr("id", "delivery-columns")
                                          .children(
                                            sample?.columns.map((name) =>
                                              h.option.attr("value", name).key(name),
                                            ),
                                          ),
                                      ),
                                      h.label(
                                        "Aggregation",
                                        h.select
                                          .value(reduction)
                                          .on(
                                            "change",
                                            handle((e) => setReduction(e.value as AlertRule["reduction"])),
                                          )
                                          .children(
                                            Object.entries(reductions).map(([key, label]) =>
                                              h.option.attr("value", key).key(key).children(label),
                                            ),
                                          ),
                                      ),
                                    ),
                                    h.div.class("studio-fields").children(
                                      h.label(
                                        "Condition",
                                        h.select
                                          .value(comparison)
                                          .on(
                                            "change",
                                            handle((e) => {
                                              const next = e.value as AlertRule["comparison"]
                                              setComparison(next)
                                              setThreshold(
                                                next === "anomaly"
                                                  ? "3"
                                                  : next === "above" || next === "below"
                                                    ? "0"
                                                    : "10",
                                              )
                                            }),
                                          )
                                          .children(
                                            Object.entries(comparisons).map(([key, label]) =>
                                              h.option.attr("value", key).key(key).children(label),
                                            ),
                                          ),
                                      ),
                                      h.label(
                                        "Threshold",
                                        h.input
                                          .attr("required", "")
                                          .attr("type", "number")
                                          .attr("step", "any")
                                          .value(threshold)
                                          .on(
                                            "input",
                                            handle((e) => setThreshold(e.value)),
                                          ),
                                      ),
                                    ),
                                    h.p(
                                      "Notify once when the condition becomes true. A normal reading resets the alert.",
                                      " ",
                                      comparison === "anomaly"
                                        ? "Uses the previous 5–12 readings."
                                        : comparison === "up" || comparison === "down"
                                          ? "Compares with the previous reading. A zero baseline skips the comparison."
                                          : "",
                                    ),
                                    h.div.class("inline studio-wrap").children(
                                      h.button
                                        .attr("type", "button")
                                        .on(
                                          "click",
                                          handle(() =>
                                            run(
                                              Effect.gen(function* () {
                                                setSample(undefined)
                                                setSample(
                                                  yield* post<Result>(session, {
                                                    op: "tile",
                                                    dashboard: board.name,
                                                    version: board.version,
                                                    index,
                                                    refresh: true,
                                                  }),
                                                )
                                              }),
                                            ),
                                          ),
                                        )
                                        .children("Check current value"),
                                      sample && Sample(h, { result: sample, rule }),
                                    ),
                                  )
                                : group(
                                    h.p(
                                      "Send each selected report’s title and up to three numbers from its last row. Reports without numbers show a row count.",
                                    ),
                                    h.div.class("delivery-reports").children(
                                      available.map(({ index }) =>
                                        h.label.key(String(index)).children(
                                          h.input
                                            .attr("type", "checkbox")
                                            .checked(tiles.includes(index))
                                            .on(
                                              "input",
                                              handle((e) =>
                                                select(
                                                  e.checked
                                                    ? [...tiles, index]
                                                    : tiles.filter((i) => i !== index),
                                                ),
                                              ),
                                            ),
                                          tileName(index),
                                        ),
                                      ),
                                    ),
                                  ),
                              h.label(
                                "Destination",
                                h.select
                                  .attr("required", "")
                                  .value(destination)
                                  .on(
                                    "change",
                                    handle((e) => setDestination(e.value)),
                                  )
                                  .children(
                                    h.option.attr("value", "").children("Choose an approved destination"),
                                    data.destinations.map(({ name, kind }) =>
                                      h.option
                                        .attr("value", name)
                                        .key(name)
                                        .children(name, " · ", kind === "email" ? "Email relay" : kind),
                                    ),
                                  ),
                              ),
                              h.div.class("studio-fields").children(
                                h.label(
                                  "Frequency",
                                  h.select
                                    .value(frequency)
                                    .on(
                                      "change",
                                      handle((e) => setFrequency(e.value as Subscription["frequency"])),
                                    )
                                    .children(
                                      Object.entries(frequencies).map(([key, label]) =>
                                        h.option.attr("value", key).key(key).children(label),
                                      ),
                                    ),
                                ),
                                h.label(
                                  "First check (UTC, optional)",
                                  h.input
                                    .attr("type", "datetime-local")
                                    .value(start)
                                    .on(
                                      "input",
                                      handle((e) => setStart(e.value)),
                                    ),
                                ),
                              ),
                              h.p(
                                "Leave the time blank to start on the next cron run. Uses saved filters and defaults. Saving a new revision stops this schedule. Unsupported dashboard filters pause delivery.",
                              ),
                              h.button
                                .class("primary")
                                .attr("type", "submit")
                                .disabled(!alert && !tiles.length)
                                .children(alert ? "Create alert" : "Schedule summary"),
                            ),
                        ),
        ),
      })
    }
  },
)

function Sample(h: UI, { result, rule }: { result: Result; rule: AlertRule }) {
  if (result.ignored?.length)
    return h.span
      .attr("role", "status")
      .children(
        "This report ignores ",
        result.ignored.join(", "),
        ". Remove these dashboard filters before subscribing.",
      )
  try {
    const { value } = evaluateAlert(rule, result, { history: [], firing: false })
    return h.span.attr("role", "status").children("Current value · ", String(value))
  } catch {
    return h.span
      .attr("role", "status")
      .children("Select a numeric column from a complete report. Columns · ", result.columns.join(", "))
  }
}

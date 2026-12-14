import { group, type UI, type DomEvent, handle } from "./view"
import { Effect } from "effect"
import { screen } from "./screen"
import {
  ArrowRight,
  BookOpen,
  ChevronRight,
  FileCode2,
  History as HistoryIcon,
  RotateCcw,
  Upload,
} from "./icons"
import { validateConfig } from "../core/engine.js"
import type { Config, Flag } from "../core/types.js"
import { request, getResource, type Revision, type Session, type Snapshot } from "./api"
import { Alert, Heading, Modal, ResourceState, errorText, pretty } from "./ui"

function entries(config: Config) {
  const items = new Map<string, unknown>()
  for (const f of config.flags) items.set(`Flag / ${f.key}`, f)
  for (const [key, value] of Object.entries(config.segments)) items.set(`Segment / ${key}`, value)
  for (const [key, value] of Object.entries(config.events ?? {})) items.set(`Event / ${key}`, value)
  if (config.analytics) items.set("Evaluation analytics", config.analytics)
  return items
}

export function diff(before: Config, after: Config) {
  const old = entries(before)
  const current = entries(after)
  return Array.from(new Set([...old.keys(), ...current.keys()]))
    .filter((key) => JSON.stringify(old.get(key)) !== JSON.stringify(current.get(key)))
    .map((key) => ({
      key,
      before: old.get(key),
      after: current.get(key),
      status: !old.has(key) ? "Added" : !current.has(key) ? "Removed" : "Modified",
    }))
}

export function Changes(h: UI, { changes }: { changes: ReturnType<typeof diff> }) {
  if (!changes.length) return h.p("Identical to the open version.")
  return group(
    changes.some((item) => item.key.startsWith("Flag / ") && (item.after as Flag | undefined)?.browser) &&
      Alert(h, {
        children:
          "Browser access is enabled for one or more changed flags. Their values may be public. Remove any sensitive data before publishing.",
      }),
    h.div.class("card").children(
      changes.map((change) =>
        h.details.key(change.key).children(
          h.summary(
            ChevronRight(h),
            h.span(change.key),
            h.span.class(`badge ${change.status}`).children(change.status),
          ),
          h.div.class("columns pad").children(
            [
              ["Current", change.before],
              ["Proposed", change.after],
            ].map(([label, value]) =>
              h.div.key(String(label)).children(h.small(String(label)), h.pre(pretty(value) ?? "—")),
            ),
          ),
        ),
      ),
    ),
  )
}

export const Review = screen(
  "Review",
  (_: {
    session: Session
    current: Snapshot
    draft: Config
    changes: ReturnType<typeof diff>
    close: () => void
    publish: (next: Snapshot) => void
    requestApproval: boolean
    submitted: () => void
  }) => ({}),
  (ui, { session, current, draft, changes, close, publish, requestApproval, submitted }) => {
    const { busy, error, run } = ui.action()
    return (h) => {
      return Modal(h, {
        title: "Review changes",
        label: `${session.env} · v${current.version}`,
        wide: true,
        close: () => {
          if (!busy) close()
        },
        children: h.form
          .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
            e.preventDefault()
            const message = String(new FormData(e.currentTarget).get("message")).trim()
            if (!message) return run(Effect.fail(new Error("Describe the change before publishing.")))
            run(
              Effect.gen(function* () {
                const proposal = { version: current.version, config: draft, message }
                if (requestApproval) {
                  yield* request(session, "reviews", proposal)
                  submitted()
                } else {
                  publish(yield* request<Snapshot>(session, "config", proposal))
                }
              }),
            )
          })
          .children(
            h.div
              .class("modal-body stack")
              .children(
                h.p(
                  "Expand a change to compare it with version ",
                  String(current.version),
                  ".",
                  " ",
                  requestApproval
                    ? "Submission queues this draft for another team member. The published configuration stays active until approval."
                    : "Publishing updates all flags and segments together.",
                ),
                Changes(h, { changes }),
                h.label(
                  "Release message",
                  h.input
                    .attr("name", "message")
                    .attr("required", "")
                    .attr("maxlength", "256")
                    .attr("placeholder", "What changed and why?"),
                ),
                error && Alert(h, { children: error }),
              ),
            h.footer(
              h.button.attr("type", "button").disabled(busy).on("click", handle(close)).children("Cancel"),
              h.button
                .class("primary")
                .disabled(busy)
                .children(
                  Upload(h),
                  busy ? "Saving…" : requestApproval ? "Submit for approval" : `Publish to ${session.env}`,
                ),
            ),
          ),
      })
    }
  },
)

export const ConfigEditor = screen(
  "ConfigEditor",
  ({
    config,
  }: {
    config: Config
    edit?: () => void
    close?: () => void
    update?: (config: Config) => void
  }) => ({ input: pretty(config), error: "" }),
  (ui, { config, edit, close, update }) => {
    const [input, setInput] = ui.bind("input")
    const [error, setError] = ui.bind("error")
    return (h) => {
      if (close && update)
        return Modal(h, {
          title: "Edit configuration",
          label: "JSON",
          wide: true,
          close,
          children: group(
            h.div.class("modal-body stack").children(
              h.p(
                "Set segments, prerequisites, rules and payloads in one draft. Weights and rollout percentages use basis points, with 10,000 equal to 100%.",
              ),
              h.textarea
                .value(input)
                .on(
                  "input",
                  handle((e) => setInput(e.value)),
                )
                .attr("aria-label", "Configuration JSON")
                .attr("spellcheck", "false")
                .attr("rows", "22"),
              error && Alert(h, { children: error }),
            ),
            h.footer(
              h.button.on("click", handle(close)).children("Cancel"),
              h.button
                .class("primary")
                .on(
                  "click",
                  handle(() => {
                    try {
                      update(validateConfig(JSON.parse(input)))
                    } catch (err) {
                      setError(errorText(err))
                    }
                  }),
                )
                .children("Save draft"),
            ),
          ),
        })
      return group(
        Heading(h, {
          title: "Configuration",
          subtitle: "Manage reusable segments and the complete flag definition.",
          children:
            edit && h.button.on("click", handle(edit)).class("primary").children(FileCode2(h), "Edit JSON"),
        }),
        h.div
          .class("stack")
          .children(
            h.div
              .class("card")
              .children(
                h.div
                  .class("pad inline")
                  .children(
                    BookOpen(h),
                    h.h3("Segments"),
                    h.span.class("badge").children(String(Object.keys(config.segments).length)),
                  ),
                Object.keys(config.segments).length
                  ? Object.entries(config.segments).map(([key, val]) =>
                      h.details
                        .key(key)
                        .children(h.summary(ChevronRight(h), h.code(key)), h.pre(pretty(val))),
                    )
                  : h.p
                      .class("pad")
                      .children(
                        "Add a named condition under ",
                        h.code("segments"),
                        " in the JSON editor to reuse it in targeting.",
                      ),
              ),
            h.div
              .class("card")
              .children(
                h.div.class("pad inline").children(FileCode2(h), h.h3("Workspace JSON")),
                h.pre(pretty(config)),
              ),
          ),
      )
    }
  },
)

const Restore = screen(
  "Restore",
  (_: {
    session: Session
    current: Snapshot
    version: number
    close: () => void
    restore?: (config: Config) => void
  }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: Snapshot; error?: string } = {}
    return { resourceAttempt, resourceResult }
  },
  (ui, { session, current, version, close, restore }) => {
    const state = getResource<Snapshot>(ui, session, `history/${version}`)
    const changes = state.data ? diff(current.config, state.data.config) : []
    return (h) => {
      return Modal(h, {
        label: "Release history",
        title: `Version ${version}`,
        wide: true,
        close,
        children: group(
          h.div
            .class("modal-body stack")
            .children(
              state.data
                ? group(
                    h.p(
                      "Compare the open version (v",
                      String(current.version),
                      ") with v",
                      String(version),
                      ". Restoring only creates a draft.",
                    ),
                    Changes(h, { changes }),
                    h.details(
                      h.summary(ChevronRight(h), "View full configuration"),
                      h.pre(pretty(state.data.config)),
                    ),
                  )
                : ResourceState(h, { ...state }),
            ),
          h.footer(
            h.button.on("click", handle(close)).children("Close"),
            restore &&
              h.button
                .class("primary")
                .disabled(!changes.length)
                .on(
                  "click",
                  handle(() => state.data && restore(state.data.config)),
                )
                .children(RotateCcw(h), "Restore as draft"),
          ),
        ),
      })
    }
  },
)

export const History = screen(
  "History",
  (_: { session: Session; current: Snapshot; restore?: (config: Config) => void }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: { history: Revision[] }; error?: string } = {}
    const version = undefined as number | undefined
    return { resourceAttempt, resourceResult, version }
  },
  (ui, { session, current, restore }) => {
    const state = getResource<{ history: Revision[] }>(ui, session, "history")
    const [version, setVersion] = ui.bind("version")
    return (h) => {
      return group(
        Heading(h, {
          title: "History",
          subtitle: "Inspect past releases or restore a previous configuration.",
        }),
        !state.data
          ? ResourceState(h, { ...state })
          : state.data.history.length
            ? h.div.class("card").children(
                state.data.history.map((v) =>
                  h.button
                    .class("list-item")
                    .on(
                      "click",
                      handle(() => setVersion(v.version)),
                    )
                    .key(String(v.version))
                    .children(
                      h.span.class("badge mono").children("v", String(v.version)),
                      h.span
                        .class("grow")
                        .children(
                          h.strong(v.message),
                          h.small(
                            new Date(v.createdAt).toLocaleString(),
                            v.author && ` · Proposed by ${v.author}`,
                            v.publisher && ` · Published by ${v.publisher}`,
                          ),
                        ),
                      v.version === current.version && h.span.class("badge Added").children("Open"),
                      ArrowRight(h),
                    ),
                ),
              )
            : h.div
                .class("card empty")
                .children(
                  HistoryIcon(h),
                  h.h2("No releases yet"),
                  h.p("Published changes will appear here."),
                ),
        version !== undefined &&
          Restore(h, { session, current, version, restore, close: () => setVersion(undefined) }),
      )
    }
  },
)

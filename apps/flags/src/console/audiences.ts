import { css, group, type DomEvent, handle } from "./view"
import { Effect } from "effect"
import { screen } from "./screen"
import type { FormEvent } from "./view"
import { Calculator, GitCompareArrows, ListPlus, Plus, RefreshCw, Search, Snowflake, Users } from "./icons"
import { validateConfig } from "../core/engine.js"
import { gatesFor } from "../core/measurement.js"
import type { Config, Experiment, Metric } from "../core/types.js"
import { request, getResource, type Session } from "./api"
import { Alert, Heading, Modal, ResourceState, count, errorText, percent } from "./ui"
import "./audiences.css"

type Audience = {
  key: string
  ref: string
  kind: "static" | "rolling" | "frozen"
  minCount: number | null
  windowHours: number | null
  event: string | null
  source: string | null
  members: number
  ready: boolean
  expiresAt: string
}
type Listing = { audiences: Audience[]; sampleSize: number }
type Report = {
  version: number
  total: number
  affected: number
  eligible?: number
  flags: { key: string; changed: number; entering: number; leaving: number }[]
  baselines?: {
    subjects: number
    windowHours: number
    dailyEligible: number
    means: Record<string, number>
  } | null
  plan?: { perArm: number; total: number; power: number } | null
  daysAtSampleRate?: number | null
}
type Props = { session: Session; config: Config; admin: boolean; update: (config: Config) => void }
type Rates = Record<string, { control?: number; treatment: number }>
const post = <T>(session: Session, body: unknown) => request<T>(session, "audiences", body, "POST")

const NewAudience = screen(
  "NewAudience",
  ({
    source,
  }: Pick<Props, "session" | "config"> & {
    source?: Audience
    close: () => void
    created: (ref: string) => void
  }) => ({ kind: source ? "frozen" : "rolling" }),
  (ui, { session, config, source, close, created }) => {
    const [kind, setKind] = ui.bind("kind")
    const { busy, error, run } = ui.action()
    function submit(e: FormEvent<HTMLFormElement>) {
      e.preventDefault()
      const form = new FormData(e.currentTarget)
      const members = String(form.get("members") ?? "")
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)
      if (kind === "static" && !members.length)
        return run(Effect.fail(new Error("Supply at least one user ID.")))
      const rule =
        kind === "rolling"
          ? {
              event: form.get("event"),
              minCount: Number(form.get("minCount")),
              windowHours: Number(form.get("windowHours")),
            }
          : kind === "static"
            ? { members }
            : { source: source!.ref }
      run(
        Effect.gen(function* () {
          const result = yield* post<{ ref: string }>(session, {
            op: "create",
            kind,
            key: form.get("key"),
            ttlDays: Number(form.get("ttlDays")),
            ...rule,
          })
          created(result.ref)
        }),
      )
    }
    return (h) => {
      return Modal(h, {
        title: source ? "Freeze audience" : "New audience",
        close: () => {
          if (!busy) close()
        },
        label: session.env,
        children: h.form.prop("onsubmit", submit).children(
          h.div.class("modal-body stack").children(
            source
              ? h.p(
                  "Copy current members of ",
                  h.strong(source.ref),
                  " into a new version. Its membership stays fixed until expiry.",
                )
              : h.label(
                  "Membership",
                  h.select
                    .value(kind)
                    .on(
                      "change",
                      handle((e) => setKind(e.value)),
                    )
                    .children(
                      h.option.attr("value", "rolling").children("Rolling event count"),
                      h.option.attr("value", "static").children("Static user list"),
                    ),
                ),
            h.div
              .class("columns")
              .children(
                h.label(
                  "Audience key",
                  h.input
                    .attr("name", "key")
                    .attr("required", "")
                    .attr("pattern", "[a-z][a-z0-9_\\-]{0,47}")
                    .attr("maxlength", "48")
                    .attr("placeholder", "active-readers")
                    .prop("defaultValue", source?.key)
                    .attr("autocomplete", "off")
                    .attr(
                      "title",
                      "Start with a lowercase letter. Use lowercase letters, digits, hyphens and underscores.",
                    ),
                ),
                h.label(
                  "Lifetime (days)",
                  h.input
                    .attr("name", "ttlDays")
                    .attr("required", "")
                    .attr("type", "number")
                    .attr("min", "1")
                    .attr("max", "365")
                    .prop("defaultValue", "90"),
                ),
              ),
            kind === "rolling" &&
              group(
                h.label(
                  "Event name",
                  h.input
                    .attr("required", "")
                    .attr("name", "event")
                    .attr("list", "audience-events")
                    .attr("maxlength", "200")
                    .attr("placeholder", "article_opened")
                    .attr("autocomplete", "off"),
                ),
                h.datalist.attr("id", "audience-events").children(
                  [
                    ...new Set(
                      Object.values(config.events ?? {})
                        .filter((rule) => rule.source !== "browser")
                        .map((rule) => rule.event),
                    ),
                  ].map((name) => h.option.attr("value", name).key(name)),
                ),
                h.div
                  .class("columns")
                  .children(
                    h.label(
                      "Minimum events",
                      h.input
                        .attr("required", "")
                        .attr("type", "number")
                        .attr("name", "minCount")
                        .attr("min", "1")
                        .attr("max", "1000")
                        .prop("defaultValue", "3"),
                    ),
                    h.label(
                      "Window (hours)",
                      h.input
                        .attr("required", "")
                        .attr("type", "number")
                        .attr("name", "windowHours")
                        .attr("min", "1")
                        .attr("max", "2160")
                        .prop("defaultValue", "168"),
                    ),
                  ),
                h.small(
                  "Counts start at creation. Only server captures with this exact event name count. Freeze the audience before using it in an experiment.",
                ),
              ),
            kind === "static" &&
              h.label(
                "User IDs",
                h.textarea
                  .attr("name", "members")
                  .attr("rows", "5")
                  .attr("required", "")
                  .attr("maxlength", "260000")
                  .attr("spellcheck", "false")
                  .attr("autocomplete", "off")
                  .attr("placeholder", "One opaque user ID per line"),
                h.small(
                  "Up to 1,000 IDs. Membership is stored as keyed hashes. Keep personal details out of this list.",
                ),
              ),
            h.small("Reusing a key creates another version. Existing targeting stays pinned."),
            error && Alert(h, { children: error }),
          ),
          h.footer(
            h.button.attr("type", "button").disabled(busy).on("click", handle(close)).children("Cancel"),
            h.button
              .class("primary")
              .disabled(busy)
              .children(source ? "Create snapshot" : "Create audience"),
          ),
        ),
      })
    }
  },
)

function unit(m: Metric) {
  return m.aggregation === "sum" || m.aggregation === "average"
    ? { scale: 1, min: m.min ?? 0, max: m.max, label: m.currency ?? "mean" }
    : { scale: 100, min: 0, max: 100, label: "%" }
}

const Traffic = screen(
  "Traffic",
  (_: { study: Experiment; report: Report; busy: boolean; calculate: (rates: Rates) => void }) => ({
    edited: false,
  }),
  (ui, { study, report, busy, calculate }) => {
    const [edited, setEdited] = ui.bind("edited")
    const metrics = gatesFor(study)
    const { baselines, plan } = report
    ui.observe("reset-edits", () => setEdited(false), [report])
    return (h) => {
      return h.form
        .class("stack audience-traffic")
        .prop("oninput", () => setEdited(true))
        .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
          e.preventDefault()
          const form = new FormData(e.currentTarget)
          calculate(
            Object.fromEntries(
              metrics.map((m, i) => [
                m.key,
                {
                  control: form.get("c" + i) === "" ? undefined : Number(form.get("c" + i)) / unit(m).scale,
                  treatment: Number(form.get("t" + i)) / unit(m).scale,
                },
              ]),
            ),
          )
        })
        .children(
          h.div(
            h.h3("Plan sample size"),
            baselines
              ? h.small(
                  "Control defaults use ",
                  count(baselines.subjects),
                  " mature sampled users and a",
                  " ",
                  String(baselines.windowHours),
                  "-hour outcome window. Enter an override or leave it blank to use the observed rate.",
                )
              : h.small(
                  "No supported, complete event windows in this sample. Supply both assumptions to estimate traffic at 80% power.",
                ),
          ),
          metrics.map((m, i) => {
            const { min, max, scale, label } = unit(m)
            const baseline = baselines?.means[m.key]
            return h.div
              .class("triple")
              .key(m.key)
              .children(
                h.div(h.strong(m.key), h.small(i ? "Guardrail" : "Primary", " · ", m.direction)),
                h.label(
                  "Control (",
                  label,
                  ")",
                  h.input
                    .attr("aria-label", m.key + " control")
                    .attr("name", "c" + i)
                    .attr("type", "number")
                    .attr("required", baseline === undefined ? "" : undefined)
                    .attr("min", String(min))
                    .attr("max", String(max))
                    .attr("step", "any")
                    .attr(
                      "placeholder",
                      baseline === undefined ? "" : String(Number((baseline * scale).toFixed(4))),
                    ),
                ),
                h.label(
                  "Challenger (",
                  label,
                  ")",
                  h.input
                    .attr("aria-label", m.key + " challenger")
                    .attr("required", "")
                    .attr("name", "t" + i)
                    .attr("type", "number")
                    .attr("min", String(min))
                    .attr("max", String(max))
                    .attr("step", "any"),
                ),
              )
          }),
          h.button.class("start").disabled(busy).children(Calculator(h), "Estimate traffic"),
          !edited &&
            plan === null &&
            Alert(h, {
              children:
                "These assumptions do not clear the primary goal and all guardrails by enough to estimate traffic.",
            }),
          !edited &&
            plan &&
            h.div
              .class("audience-estimate")
              .children(
                h.h3(count(plan.perArm), " mature units per arm"),
                h.p(
                  "Allow about ",
                  count(plan.total),
                  " eligible units at this split for ",
                  percent(plan.power),
                  " power.",
                ),
                report.daysAtSampleRate != null &&
                  h.small(
                    "About ",
                    count(report.daysAtSampleRate),
                    " days at the sampled rate, including the outcome window and grace period. Partial sampling can overstate duration.",
                  ),
              ),
        )
    }
  },
)

const Preview = screen(
  "Preview",
  (_: Pick<Props, "session" | "config"> & { data: Listing }) => ({
    audience: "",
    experiment: "",
    limit: "100",
    report: undefined as Report | undefined,
  }),
  (ui, { session, config, data }) => {
    const [audience, setAudience] = ui.bind("audience")
    const [experiment, setExperiment] = ui.bind("experiment")
    const [limit, setLimit] = ui.bind("limit")
    const { busy, error, run, clearError } = ui.action()
    const [report, setReport] = ui.bind("report")
    const studies = config.flags.flatMap((f) => (f.experiment ? [f.experiment] : []))
    const study = studies.find((s) => s.id === experiment)
    ui.observe(
      "preview-membership",
      () => {
        setReport(undefined)
        clearError()
      },
      [audience, experiment, limit, config, data],
    )
    function compare(rates?: Rates) {
      run(
        Effect.gen(function* () {
          setReport(
            yield* post<Report>(session, {
              op: "preview",
              config,
              audience: audience || undefined,
              limit: Number(limit),
              experiment: experiment || undefined,
              rates,
            }),
          )
        }),
      )
    }
    return (h) => {
      return h.section.class("card pad stack").children(
        h.div
          .class("between audience-row")
          .children(
            h.h2("Release preview"),
            h.span.class("badge").children(count(data.sampleSize), " sampled · last 7 days"),
          ),
        h.p(
          data.sampleSize
            ? "Compare this draft with the live release using opted-in server contexts. Each user counts once."
            : "No recent samples. Enable sampling on trusted server captures or plan an experiment with your own assumptions.",
        ),
        h.form
          .class("stack")
          .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
            e.preventDefault()
            compare()
          })
          .children(
            h.div.class("triple").children(
              h.label(
                "Preview audience",
                h.select
                  .disabled(busy)
                  .value(audience)
                  .on(
                    "change",
                    handle((e) => setAudience(e.value)),
                  )
                  .children(
                    h.option.attr("value", "").children("All sampled users"),
                    data.audiences.filter((a) => a.ready).map((a) => h.option.key(a.ref).children(a.ref)),
                  ),
              ),
              h.label(
                "Experiment",
                h.select
                  .disabled(busy)
                  .value(experiment)
                  .on(
                    "change",
                    handle((e) => setExperiment(e.value)),
                  )
                  .children(
                    h.option.attr("value", "").children("Impact only"),
                    studies.map((s) => h.option.key(s.id).children(s.id)),
                  ),
              ),
              h.label(
                "Sample limit",
                h.input
                  .disabled(busy)
                  .attr("type", "number")
                  .attr("min", "1")
                  .attr("max", "1000")
                  .attr("required", "")
                  .value(limit)
                  .on(
                    "input",
                    handle((e) => setLimit(e.value)),
                  ),
              ),
            ),
            h.button.class("start").disabled(busy).children(GitCompareArrows(h), "Compare draft"),
          ),
        error && Alert(h, { children: error }),
        report &&
          group(
            h.div
              .attr("aria-live", "polite")
              .children(
                h.h3(
                  report.total
                    ? count(report.affected) + " of " + count(report.total) + " sampled users affected"
                    : "No matching samples",
                ),
                h.small(
                  "Compared with v",
                  String(report.version),
                  study ? " · " + count(report.eligible ?? 0) + " eligible for " + study.id : "",
                ),
              ),
            report.flags.length > 0 &&
              h.div
                .class("audience-changes")
                .children(
                  report.flags.map((f) =>
                    h.div
                      .key(f.key)
                      .children(
                        h.strong(f.key),
                        h.div(
                          h.div
                            .class("audience-bar")
                            .children(
                              h.span.prop("style", css({ width: (100 * f.changed) / report.total + "%" })),
                            ),
                          h.small(
                            count(f.changed),
                            " changed · ",
                            count(f.entering),
                            " entering experiments ·",
                            " ",
                            count(f.leaving),
                            " leaving",
                          ),
                        ),
                      ),
                  ),
                ),
            study && Traffic(h, { study, report, busy, calculate: compare }),
          ),
      )
    }
  },
)

export const Audiences = screen(
  "Audiences",
  (_: Props) => {
    const resourceAttempt = 0
    const resourceResult: { data?: Listing; error?: string } = {}
    const modal = undefined as Audience | "new" | undefined
    const filter = ""
    const notice = undefined as { success: boolean; text: string } | undefined
    return { resourceAttempt, resourceResult, modal, filter, notice }
  },
  (ui, { session, config, admin, update }) => {
    const { data, error, retry } = getResource<Listing>(ui, session, "audiences")
    const [modal, setModal] = ui.bind("modal")
    const [filter, setFilter] = ui.bind("filter")
    const [notice, setNotice] = ui.bind("notice")
    const visible = data?.audiences.filter((a) =>
      [a.ref, a.event, a.source].join(" ").toLowerCase().includes(filter.toLowerCase().trim()),
    )
    const add = (item: Audience, key: string) => {
      try {
        if (Object.hasOwn(config.segments, key))
          throw Error("A different segment already uses " + key + ". Rename it in Configuration first.")
        update(
          validateConfig({
            ...config,
            segments: {
              ...config.segments,
              [key]: { path: "attributes.audiences", op: "contains", value: item.ref },
            },
          }),
        )
        setNotice({
          success: true,
          text: "Added " + key + " to the draft. Select this segment in a flag’s targeting rules.",
        })
      } catch (err) {
        setNotice({ success: false, text: errorText(err) })
      }
    }
    return (h) => {
      return group(
        Heading(h, {
          title: "Audiences",
          subtitle: "Use product behavior and imported lists to target releases.",
          children: h.div.class("inline").children(
            h.button
              .on("click", handle(retry))
              .attr("aria-label", "Refresh audiences")
              .attr("title", "Refresh audiences")
              .children(RefreshCw(h)),
            admin &&
              h.button
                .class("primary")
                .on(
                  "click",
                  handle(() => setModal("new")),
                )
                .children(Plus(h), "New audience"),
          ),
        }),
        h.div.class("audience-page stack").children(
          notice && Alert(h, { success: notice.success, children: notice.text }),
          !data
            ? ResourceState(h, { error, retry })
            : group(
                h.section.class("card").children(
                  h.div.class("toolbar audience-row").children(
                    h.h2("Audience versions"),
                    h.div.class("input-icon").children(
                      Search(h),
                      h.input
                        .attr("aria-label", "Filter audience versions")
                        .attr("placeholder", "Find a key or event")
                        .value(filter)
                        .on(
                          "input",
                          handle((e) => setFilter(e.value)),
                        ),
                    ),
                  ),
                  !visible?.length &&
                    h.div
                      .class("audience-empty")
                      .children(
                        h.div.class("tile large").children(Users(h)),
                        h.h3(filter ? "No matching versions" : "No audiences yet"),
                        h.p(
                          filter
                            ? "Try another key or event name."
                            : "Import user IDs or count a server event over a rolling window. Add the version to a draft as a reusable segment.",
                        ),
                      ),
                  visible?.map((a) => {
                    const key = a.ref.replace("@", "-v")
                    const existing = Object.values(config.segments).some(
                      (c) =>
                        "path" in c &&
                        c.path === "attributes.audiences" &&
                        c.op === "contains" &&
                        c.value === a.ref,
                    )
                    return h.article
                      .attr("aria-label", a.ref)
                      .class("audience-item")
                      .key(a.ref)
                      .children(
                        h.div(
                          h.strong(a.ref),
                          h.small(
                            a.kind === "rolling"
                              ? a.minCount + " × " + a.event + " in " + a.windowHours + "h"
                              : a.kind === "frozen"
                                ? "Snapshot of " + a.source
                                : "Static import",
                          ),
                        ),
                        h.div(
                          h.span
                            .class("badge " + (a.ready ? "Added" : "Removed"))
                            .children(
                              a.ready
                                ? count(a.members) + (a.members === 1 ? " member" : " members")
                                : "Expired",
                            ),
                          h.small(
                            a.ready ? "Expires " : "Expired ",
                            h.time
                              .attr("datetime", a.expiresAt)
                              .attr("title", a.expiresAt)
                              .children(new Date(a.expiresAt).toLocaleDateString()),
                          ),
                        ),
                        a.ready &&
                          admin &&
                          h.div.class("inline audience-row").children(
                            a.kind === "rolling" &&
                              h.button
                                .on(
                                  "click",
                                  handle(() => setModal(a)),
                                )
                                .children(Snowflake(h), "Freeze"),
                            h.button
                              .disabled(existing)
                              .on(
                                "click",
                                handle(() => add(a, key)),
                              )
                              .children(ListPlus(h), existing ? "In draft" : "Add segment"),
                          ),
                      )
                  }),
                ),
                admin && Preview(h, { session, config, data }),
              ),
          modal &&
            NewAudience(h, {
              session,
              config,
              source: modal === "new" ? undefined : modal,
              close: () => setModal(undefined),
              created: (ref) => {
                setModal(undefined)
                setFilter("")
                setNotice({ success: true, text: "Created " + ref + ". Existing flags are unchanged." })
                retry()
              },
            }),
        ),
      )
    }
  },
)

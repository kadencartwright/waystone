import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Redacted, Result, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ConfigSchema, ConsoleApi, RequestError, Session } from "./api"
import { failureMessage } from "./effects"
import { css, group } from "./view"
import { Calculator, GitCompareArrows, ListPlus, Plus, RefreshCw, Search, Snowflake, Users } from "./icons"
import { validateConfig } from "@waystone/core/engine"
import { gatesFor } from "@waystone/core/measurement"
import type { Experiment, Metric } from "@waystone/core/types"
import { Alert, Heading, Modal, ResourceState, count, errorText, percent } from "./ui"
import "./audiences.css"

const Membership = Schema.Literals(["static", "rolling", "frozen"])
const Audience = Schema.Struct({
  key: Schema.String,
  ref: Schema.String,
  kind: Membership,
  minCount: Schema.NullOr(Schema.Int),
  windowHours: Schema.NullOr(Schema.Number),
  event: Schema.NullOr(Schema.String),
  source: Schema.NullOr(Schema.String),
  members: Schema.Int,
  ready: Schema.Boolean,
  expiresAt: Schema.String,
})
const CreatedAudience = Schema.Struct({ ref: Schema.String, version: Schema.Int })
const Listing = Schema.Struct({ audiences: Schema.Array(Audience), sampleSize: Schema.Int })
const Report = Schema.Struct({
  version: Schema.Int,
  total: Schema.Int,
  affected: Schema.Int,
  eligible: Schema.optionalKey(Schema.Int),
  flags: Schema.Array(
    Schema.Struct({ key: Schema.String, changed: Schema.Int, entering: Schema.Int, leaving: Schema.Int }),
  ),
  baselines: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        subjects: Schema.Int,
        windowHours: Schema.Number,
        dailyEligible: Schema.Number,
        means: Schema.Record(Schema.String, Schema.Number),
      }),
    ),
  ),
  plan: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ perArm: Schema.Int, total: Schema.Int, power: Schema.Number })),
  ),
  daysAtSampleRate: Schema.optionalKey(Schema.NullOr(Schema.Number)),
})
const Rates = Schema.Record(
  Schema.String,
  Schema.Struct({ control: Schema.optionalKey(Schema.Number), treatment: Schema.Number }),
)
const sourceProps = { session: Session, config: ConfigSchema }

class GetAudiences extends Query.Service<GetAudiences>()("audiences/GetAudiences", {
  args: { session: Session },
  success: Listing,
  error: RequestError,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session }) => read(Listing)(session, "audiences")
    }),
  )
}
const RefreshAudiences = Command.make("audiences/RefreshAudiences", { args: { session: Session } }, (args) =>
  GetAudiences.invalidate(args).pipe(Effect.as(Component.noop)),
)

const MemberList = Schema.Redacted(Schema.String, { disallowJsonEncode: true })
const AudienceForm = Schema.Struct({
  key: Schema.String,
  ttlDays: Schema.Int,
  event: Schema.String,
  minCount: Schema.Int,
  windowHours: Schema.Int,
  members: MemberList,
})
const NewAudienceMessage = UiSchema.TaggedEnum({
  RequestedClose: {},
  ChangedMembership: { kind: Membership },
  SubmittedAudience: { form: AudienceForm },
  SucceededCreateAudience: { ref: Schema.String },
  FailedCreateAudience: { reason: Schema.String },
})
const NewAudienceEvents = UiSchema.TaggedEnum({ RequestedClose: {}, Created: { ref: Schema.String } })
class CreateAudience extends Command.Service<CreateAudience>()("audiences/CreateAudience", {
  args: { session: Session, kind: Membership, source: Schema.NullOr(Schema.String), form: AudienceForm },
  success: NewAudienceMessage,
  invalidates: ({ session }) => [GetAudiences.entry({ session })],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session, kind, source, form }) =>
        Effect.gen(function* () {
          const { key, ttlDays, event, minCount, windowHours } = form
          const members = Redacted.value(form.members)
            .split(/\r?\n/)
            .map((id) => id.trim())
            .filter(Boolean)
          if (kind === "static" && !members.length)
            return NewAudienceMessage.FailedCreateAudience({ reason: "Supply at least one user ID." })
          const rule =
            kind === "rolling"
              ? { event, minCount, windowHours }
              : kind === "static"
                ? { members }
                : { source }
          const { ref } = yield* read(CreatedAudience)(
            session,
            "audiences",
            { op: "create", kind, key, ttlDays, ...rule },
            "POST",
          )
          return NewAudienceMessage.SucceededCreateAudience({ ref })
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(NewAudienceMessage.FailedCreateAudience({ reason: failureMessage(cause) })),
          ),
        )
    }),
  )
}

const NewAudience = Html.component({
  name: "NewAudience",
  props: Schema.Struct({ ...sourceProps, source: Schema.NullOr(Audience) }),
  model: Schema.Struct({ kind: Membership, busy: Schema.Boolean, error: Schema.String }),
  message: NewAudienceMessage,
  events: NewAudienceEvents,
  restore: false,
})
  .make({
    init: ({ props }) => ({
      kind: props.source ? ("frozen" as const) : ("rolling" as const),
      busy: false,
      error: "",
    }),
    update: {
      RequestedClose: ($) => ($.model.busy ? $.model : $.emit(NewAudienceEvents.RequestedClose())),
      ChangedMembership: ($, { kind }) => $.evolve({ kind, error: "" }),
      SubmittedAudience: ($, { form }) =>
        $.model.busy
          ? $.model
          : $.evolve({ busy: true, error: "" }).run(
              CreateAudience.make({
                session: $.props.session,
                kind: $.model.kind,
                source: $.props.source?.ref ?? null,
                form,
              }),
            ),
      SucceededCreateAudience: ($, { ref }) =>
        $.evolve({ busy: false }).emit(NewAudienceEvents.Created({ ref })),
      FailedCreateAudience: ($, { reason }) => $.evolve({ busy: false, error: reason }),
    },
    view: (h, { kind, busy, error }) => {
      const { session, config, source } = h.props
      const close = NewAudienceMessage.RequestedClose()
      return Modal(h, {
        title: source ? "Freeze audience" : "New audience",
        close,
        label: session.env,
        children: h.form
          .on("submit", ({ fields }) =>
            NewAudienceMessage.SubmittedAudience({
              form: {
                key: fields.key,
                ttlDays: Number(fields.ttlDays),
                event: fields.event ?? "",
                minCount: Number(fields.minCount ?? 0),
                windowHours: Number(fields.windowHours ?? 0),
                members: Redacted.make(fields.members ?? ""),
              },
            }),
          )
          .children(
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
                      .disabled(busy)
                      .value(kind)
                      .on("change", ({ value }) =>
                        NewAudienceMessage.ChangedMembership({
                          kind: value === "static" ? "static" : "rolling",
                        }),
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
              h.button.attr("type", "button").disabled(busy).on("click", close).children("Cancel"),
              h.button
                .class("primary")
                .disabled(busy)
                .children(source ? "Create snapshot" : "Create audience"),
            ),
          ),
      })
    },
  })
  .pipe(Component.provide([CreateAudience.layer]))

function unit(m: Metric) {
  return m.aggregation === "sum" || m.aggregation === "average"
    ? { scale: 1, min: m.min ?? 0, max: m.max, label: m.currency ?? "mean" }
    : { scale: 100, min: 0, max: 100, label: "%" }
}

const PreviewMessage = UiSchema.TaggedEnum({
  ChangedAudience: { value: Schema.String },
  ChangedExperiment: { value: Schema.String },
  UpdatedLimit: { value: Schema.String },
  SubmittedComparison: {},
  UpdatedAssumptions: {},
  SubmittedAssumptions: { fields: Schema.Record(Schema.String, Schema.String) },
  SucceededCompareDraft: { report: Report },
  FailedCompareDraft: { reason: Schema.String },
})

class CompareDraft extends Command.Service<CompareDraft>()("audiences/CompareDraft", {
  args: {
    ...sourceProps,
    audience: Schema.String,
    experiment: Schema.String,
    limit: Schema.Int,
    rates: Schema.NullOr(Rates),
  },
  success: PreviewMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session, config, audience, experiment, limit, rates }) =>
        read(Report)(
          session,
          "audiences",
          {
            op: "preview",
            config,
            audience: audience || undefined,
            experiment: experiment || undefined,
            limit,
            rates: rates ?? undefined,
          },
          "POST",
        ).pipe(
          Effect.matchCause({
            onSuccess: (report) => PreviewMessage.SucceededCompareDraft({ report }),
            onFailure: (cause) => PreviewMessage.FailedCompareDraft({ reason: failureMessage(cause) }),
          }),
        )
    }),
  )
}

const PreviewDef = Html.component({
  name: "Preview",
  props: Schema.Struct({ ...sourceProps, data: Listing }),
  model: Schema.Struct({
    audience: Schema.String,
    experiment: Schema.String,
    limit: Schema.String,
    report: Schema.NullOr(Report),
    edited: Schema.Boolean,
    error: Schema.String,
  }),
  message: PreviewMessage,
})

const traffic = PreviewDef.fragment((h, study: Experiment, report: typeof Report.Type, edited: boolean) => {
  const metrics = gatesFor(study)
  const { baselines, plan } = report
  const busy = h.isRunning(CompareDraft)
  return h.form
    .class("stack audience-traffic")
    .on("submit", ({ fields }) => PreviewMessage.SubmittedAssumptions({ fields }))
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
                .disabled(busy)
                .on("input", PreviewMessage.UpdatedAssumptions())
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
                .disabled(busy)
                .on("input", PreviewMessage.UpdatedAssumptions())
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
})
const blank = { report: null, edited: false, error: "" }
const Preview = PreviewDef.make({
  init: () => ({ audience: "", experiment: "", limit: "100", ...blank }),
  update: ($, message) => {
    const { session, config } = $.props
    const { audience, experiment, limit } = $.model
    const compare = (rates: typeof Rates.Type | null) =>
      $.evolve({ error: "" }).run(
        CompareDraft.make({
          session,
          config,
          audience,
          experiment,
          limit: Number(limit),
          rates,
        }),
      )
    return PreviewMessage.match(message, {
      ChangedAudience: ({ value }) => $.evolve({ ...blank, audience: value }),
      ChangedExperiment: ({ value }) => $.evolve({ ...blank, experiment: value }),
      UpdatedLimit: ({ value }) => $.evolve({ ...blank, limit: value }),
      SubmittedComparison: () => compare(null),
      UpdatedAssumptions: () => $.evolve({ edited: true }),
      SubmittedAssumptions: ({ fields }) => {
        const study = config.flags.find((f) => f.experiment?.id === experiment)?.experiment
        if (!study) return $.model
        return compare(
          Object.fromEntries(
            gatesFor(study).map((metric, i) => {
              const { scale } = unit(metric)
              const control = fields["c" + i]
              return [
                metric.key,
                {
                  ...(control ? { control: Number(control) / scale } : {}),
                  treatment: Number(fields["t" + i]) / scale,
                },
              ]
            }),
          ),
        )
      },
      SucceededCompareDraft: ({ report }) => $.evolve({ report, edited: false }),
      FailedCompareDraft: ({ reason }) => $.evolve({ error: reason }),
    })
  },
  view: (h, { audience, experiment, limit, report, error, edited }) => {
    const { config, data } = h.props
    const busy = h.isRunning(CompareDraft)
    const studies = config.flags.flatMap((f) => (f.experiment ? [f.experiment] : []))
    const study = studies.find((s) => s.id === experiment)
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
        .on("submit", PreviewMessage.SubmittedComparison())
        .children(
          h.div.class("triple").children(
            h.label(
              "Preview audience",
              h.select
                .disabled(busy)
                .value(audience)
                .on("change", ({ value }) => PreviewMessage.ChangedAudience({ value }))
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
                .on("change", ({ value }) => PreviewMessage.ChangedExperiment({ value }))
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
                .on("input", ({ value }) => PreviewMessage.UpdatedLimit({ value })),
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
          study && traffic(h, study, report, edited),
        ),
    )
  },
}).pipe(Component.provide([CompareDraft.layer]))

const AudiencesMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  UpdatedFilter: { value: Schema.String },
  ClickedNew: {},
  ClickedFreeze: { audience: Audience },
  ClickedAddSegment: { ref: Schema.String },
  RequestedCloseNewAudience: {},
  CreatedNewAudience: { ref: Schema.String },
})
const AudiencesEvents = UiSchema.TaggedEnum({ RequestedConfig: { config: ConfigSchema } })
export const Audiences = Html.component({
  name: "Audiences",
  props: Schema.Struct({ ...sourceProps, admin: Schema.Boolean }),
  model: Schema.Struct({
    modal: Schema.NullOr(Schema.Union([Schema.Literal("new"), Audience])),
    filter: Schema.String,
    notice: Schema.NullOr(Schema.Struct({ success: Schema.Boolean, text: Schema.String })),
  }),
  message: AudiencesMessage,
  events: AudiencesEvents,
  queries: { listing: { query: GetAudiences, args: ({ props }) => ({ session: props.session }) } },
})
  .make({
    init: () => ({ modal: null, filter: "", notice: null }),
    update: {
      ClickedRefresh: ($) => $.run(RefreshAudiences.make({ session: $.props.session })),
      UpdatedFilter: ($, { value }) => $.evolve({ filter: value }),
      ClickedNew: ($) => $.evolve({ modal: "new" }),
      ClickedFreeze: ($, { audience }) => $.evolve({ modal: audience }),
      RequestedCloseNewAudience: ($) => $.evolve({ modal: null }),
      CreatedNewAudience: ($, { ref }) =>
        $.evolve({
          modal: null,
          filter: "",
          notice: { success: true, text: "Created " + ref + ". Existing flags are unchanged." },
        }),
      ClickedAddSegment: ($, { ref }) => {
        const { config } = $.props
        const key = ref.replace("@", "-v")
        if (Object.hasOwn(config.segments, key))
          return $.evolve({
            notice: {
              success: false,
              text: "A different segment already uses " + key + ". Rename it in Configuration first.",
            },
          })
        const proposed = Result.try({
          try: () =>
            validateConfig({
              ...config,
              segments: {
                ...config.segments,
                [key]: { path: "attributes.audiences", op: "contains", value: ref },
              },
            }),
          catch: errorText,
        })
        return Result.isFailure(proposed)
          ? $.evolve({ notice: { success: false, text: proposed.failure } })
          : $.evolve({
              notice: {
                success: true,
                text: "Added " + key + " to the draft. Select this segment in a flag’s targeting rules.",
              },
            }).emit(AudiencesEvents.RequestedConfig({ config: proposed.success }))
      },
    },
    view: (h, { modal, filter, notice }) => {
      const { session, config, admin } = h.props
      const { listing } = h.queries
      const data = AsyncResult.isSuccess(listing) ? listing.value : undefined
      const error = AsyncResult.isFailure(listing) ? failureMessage(listing.cause) : undefined
      const retry = AudiencesMessage.ClickedRefresh()
      const visible = data?.audiences.filter((a) =>
        [a.ref, a.event, a.source].join(" ").toLowerCase().includes(filter.toLowerCase().trim()),
      )
      return h.div.class("view-fragment").children(
        Heading(h, {
          title: "Audiences",
          subtitle: "Use product behavior and imported lists to target releases.",
          children: h.div
            .class("inline")
            .children(
              h.button
                .on("click", retry)
                .attr("aria-label", "Refresh audiences")
                .attr("title", "Refresh audiences")
                .children(RefreshCw(h)),
              admin &&
                h.button
                  .class("primary")
                  .on("click", AudiencesMessage.ClickedNew())
                  .children(Plus(h), "New audience"),
            ),
        }),
        h.div.class("audience-page stack").children(
          notice && Alert(h, { success: notice.success, children: notice.text }),
          !data
            ? ResourceState(h, { error, retry })
            : [
                h.section.class("card").children(
                  h.div.class("toolbar audience-row").children(
                    h.h2("Audience versions"),
                    h.div.class("input-icon").children(
                      Search(h),
                      h.input
                        .attr("aria-label", "Filter audience versions")
                        .attr("placeholder", "Find a key or event")
                        .value(filter)
                        .on("input", ({ value }) => AudiencesMessage.UpdatedFilter({ value })),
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
                                .on("click", AudiencesMessage.ClickedFreeze({ audience: a }))
                                .children(Snowflake(h), "Freeze"),
                            h.button
                              .disabled(existing)
                              .on("click", AudiencesMessage.ClickedAddSegment({ ref: a.ref }))
                              .children(ListPlus(h), existing ? "In draft" : "Add segment"),
                          ),
                      )
                  }),
                ),

                admin &&
                  AsyncResult.isSuccess(listing) &&
                  Preview(h, {
                    key: listing.timestamp + "-" + Object.keys(config.segments).length,
                    props: { session, config, data },
                  }),
              ],
          modal &&
            NewAudience(h, {
              props: { session, config, source: modal === "new" ? null : modal },
              onEmit: {
                RequestedClose: () => AudiencesMessage.RequestedCloseNewAudience(),
                Created: ({ ref }) => AudiencesMessage.CreatedNewAudience({ ref }),
              },
            }),
        ),
      )
    },
  })
  .pipe(Component.provide([GetAudiences.layer]))

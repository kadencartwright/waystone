import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Clock, Effect, Result, Schema } from "effect"
import type { UI } from "./view"
import { ConfigSchema, FlagSchema } from "./api"
import { Impact } from "./impact"
import {
  ArrowRight,
  Braces,
  ChevronRight,
  Flag as FlagIcon,
  FlaskConical,
  ListFilter,
  Play,
  Plus,
  Search,
  Sparkles,
} from "./icons"
import { evaluate, validateContext } from "../core/engine.js"
import { sampleContext } from "../core/sample.js"
import type { Flag } from "../core/types.js"
import { Alert, Heading, Toggle, errorText, percent, pretty } from "./ui"

function kind(flag: Flag) {
  if (flag.experiment) return "Experiment"
  if (flag.variables) return "Multivariate"
  if (flag.variants.every((v) => typeof v.value === "boolean")) return "Boolean"
  return flag.variants.length > 1 ? "Multivariate" : "Payload"
}

export function Allocation<M>(h: UI<M>, { flag }: { flag: Flag }) {
  return h.div.class("allocation").children(
    h.svg
      .attr("viewBox", "0 0 10000 6")
      .attr("preserveAspectRatio", "none")
      .class("track")
      .attr("aria-hidden", "true")
      .children(
        flag.variants.map((v, i) =>
          h.rect
            .attr("x", String(flag.variants.slice(0, i).reduce((total, prev) => total + prev.weight, 0)))
            .attr("width", String(v.weight))
            .attr("height", "6")
            .attr("fill", "currentColor")
            .key(v.key)
            .children(h.el("title").children(v.key)),
        ),
      ),
    h.small(flag.variants.map((v) => percent(v.weight / 10000)).join(" / ")),
  )
}

const FlagsMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { value: Schema.String },
  ChangedStatus: { value: Schema.String },
  ClickedResetFilters: {},
  ClickedCreate: {},
  ClickedSample: {},
  ClickedEdit: { flag: FlagSchema },
  ToggledFlag: { key: Schema.String },
})
const FlagsEvents = UiSchema.TaggedEnum({
  RequestedCreate: {},
  RequestedSample: {},
  RequestedEdit: { flag: FlagSchema },
  RequestedConfig: { config: ConfigSchema },
})

export const Flags = Html.component({
  name: "Flags",
  props: Schema.Struct({ config: ConfigSchema, readOnly: Schema.Boolean, sample: Schema.Boolean }),
  model: Schema.Struct({ query: Schema.String, filter: Schema.String }),
  message: FlagsMessage,
  events: FlagsEvents,
}).make({
  init: () => ({ query: "", filter: "All flags" }),
  update: {
    UpdatedSearch: ($, { value }) => $.evolve({ query: value }),
    ChangedStatus: ($, { value }) => $.evolve({ filter: value }),
    ClickedResetFilters: () => ({ query: "", filter: "All flags" }),
    ClickedCreate: ($) => $.emit(FlagsEvents.RequestedCreate()),
    ClickedSample: ($) => $.emit(FlagsEvents.RequestedSample()),
    ClickedEdit: ($, { flag }) => $.emit(FlagsEvents.RequestedEdit({ flag })),
    ToggledFlag: ($, { key }) => {
      const { config } = $.props
      const flags = config.flags.map((flag) =>
        flag.key === key ? { ...flag, enabled: !flag.enabled } : flag,
      )
      return $.emit(FlagsEvents.RequestedConfig({ config: { ...config, flags } }))
    },
  },
  view: (h, { query, filter }) => {
    const { config, sample, readOnly } = h.props
    const flags = config.flags.filter(
      (f) =>
        `${f.key} ${f.description ?? ""} ${f.experiment?.id ?? ""} ${f.variables?.map((v) => v.key).join(" ") ?? ""} ${f.variants.map((v) => v.name ?? v.key).join(" ")}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()) &&
        (filter === "All flags" || (filter === "Enabled" ? f.enabled : !f.enabled)),
    )
    return h.div.class("view-fragment").children(
      Heading(h, {
        title: "Feature flags",
        subtitle: "Control releases, audiences and variant allocation.",
        children:
          !readOnly &&
          h.button.class("primary").on("click", FlagsMessage.ClickedCreate()).children(Plus(h), "New flag"),
      }),
      config.flags.length
        ? h.section.class("card").children(
            h.div.class("toolbar").children(
              h.label.class("input-icon").children(
                Search(h),
                h.input
                  .attr("type", "search")
                  .attr("aria-label", "Search flags")
                  .attr("placeholder", "Search flags…")
                  .value(query)
                  .on("input", ({ value }) => FlagsMessage.UpdatedSearch({ value })),
              ),
              h.label.class("input-icon").children(
                ListFilter(h),
                h.select
                  .attr("aria-label", "Filter status")
                  .value(filter)
                  .on("change", ({ value }) => FlagsMessage.ChangedStatus({ value }))
                  .children(h.option("All flags"), h.option("Enabled"), h.option("Disabled")),
              ),
            ),
            h.div
              .class("flag-grid labels")
              .attr("aria-hidden", "true")
              .children(
                h.span("Flag"),
                h.span("Type"),
                h.span("Targeting"),
                h.span("Default split"),
                h.span("Enabled"),
                h.span,
              ),
            flags.map((f) =>
              h.div
                .class("flag-grid flag-row")
                .key(f.key)
                .children(
                  h.button
                    .disabled(!!readOnly)
                    .class("flag-name")
                    .on("click", FlagsMessage.ClickedEdit({ flag: f }))
                    .children(
                      h.span.class("tile").children(f.experiment ? FlaskConical(h) : FlagIcon(h)),
                      h.span
                        .class("grow")
                        .children(
                          h.strong.class("mono").children(f.key),
                          f.description && h.small(f.description),
                          f.variables && h.small(f.variables.map((v) => v.key).join(" · ")),
                        ),
                    ),
                  h.span.class("badge").children(kind(f)),
                  h.span
                    .class("rule-count")
                    .children(String(f.rules.length), " ", f.rules.length === 1 ? "rule" : "rules"),
                  Allocation(h, { flag: f }),
                  readOnly
                    ? h.small(f.enabled ? "On" : "Off")
                    : Toggle(h, {
                        on: f.enabled,
                        label: `Enable ${f.key}`,
                        change: FlagsMessage.ToggledFlag({ key: f.key }),
                      }),
                  !readOnly &&
                    h.button
                      .class("icon ghost")
                      .on("click", FlagsMessage.ClickedEdit({ flag: f }))
                      .attr("aria-label", `Edit ${f.key}`)
                      .children(ChevronRight(h)),
                ),
            ),
            flags.length
              ? h.div
                  .class("pad")
                  .children(
                    h.small(
                      "Showing ",
                      String(flags.length),
                      " of ",
                      String(config.flags.length),
                      " ",
                      config.flags.length === 1 ? "flag" : "flags",
                    ),
                  )
              : h.div
                  .class("empty")
                  .children(
                    Search(h),
                    h.h2("No matching flags"),
                    h.button.on("click", FlagsMessage.ClickedResetFilters()).children("Reset filters"),
                  ),
          )
        : h.div
            .class("card empty")
            .children(
              h.span.class("tile large").children(FlagIcon(h)),
              readOnly
                ? h.h2("No flags in this environment")
                : [
                    " ",
                    h.h2("Create your first flag"),
                    h.p(
                      "Choose a fallback, set targeting rules and preview your changes in the simulator before publishing.",
                    ),
                    h.button
                      .class("primary")
                      .on("click", FlagsMessage.ClickedCreate())
                      .children("Create flag", ArrowRight(h)),
                    sample &&
                      h.button
                        .class("ghost")
                        .on("click", FlagsMessage.ClickedSample())
                        .children(Sparkles(h), "Load sample as draft"),
                  ],
            ),
    )
  },
})

const SimulatorMessage = UiSchema.TaggedEnum({
  ClickedResetSample: {},
  UpdatedContext: { value: Schema.String },
  UpdatedTime: { value: Schema.String },
  ClickedRun: {},
  CompletedReadEvaluationTime: { now: Schema.Number },
})

const ReadEvaluationTime = Command.make("simulator/ReadEvaluationTime", {}, () =>
  Effect.map(Clock.currentTimeMillis, (now) => SimulatorMessage.CompletedReadEvaluationTime({ now })),
)

const Decision = Schema.Struct({
  variant: Schema.String,
  value: Schema.Json,
  variantName: Schema.optionalKey(Schema.String),
  variableKeys: Schema.optionalKey(Schema.Array(Schema.String)),
  reason: Schema.String,
  rule: Schema.optionalKey(Schema.String),
  experiment: Schema.optionalKey(Schema.String),
  unit: Schema.optionalKey(Schema.String),
  trace: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const Simulator = Html.component({
  name: "Simulator",
  props: Schema.Struct({ config: ConfigSchema, published: ConfigSchema }),
  model: Schema.Struct({
    input: Schema.String,
    time: Schema.String,
    decisions: Schema.NullOr(Schema.Record(Schema.String, Decision)),
    error: Schema.String,
  }),
  message: SimulatorMessage,
}).make({
  init: () => ({ input: pretty(sampleContext), time: "", decisions: null, error: "" }),
  update: {
    ClickedResetSample: ($) => $.evolve({ input: pretty(sampleContext), decisions: null, error: "" }),
    UpdatedContext: ($, { value }) => $.evolve({ input: value, decisions: null, error: "" }),
    UpdatedTime: ($, { value }) => $.evolve({ time: value, decisions: null, error: "" }),
    ClickedRun: ($) => $.run(ReadEvaluationTime.make()),
    CompletedReadEvaluationTime: ($, { now }) => {
      const { time, input } = $.model
      return Result.match(
        Result.try(() =>
          evaluate($.props.config, validateContext(JSON.parse(input)), {
            now: time ? Date.parse(time) : now,
            explain: true,
          }),
        ),
        {
          onSuccess: (decisions) => $.evolve({ decisions, error: "" }),
          onFailure: (err) => $.evolve({ decisions: null, error: errorText(err) }),
        },
      )
    },
  },
  view: (h, { input, time, decisions, error }) => {
    const { config, published } = h.props
    return h.div.class("view-fragment").children(
      Heading(h, {
        title: "Simulator",
        subtitle: "Evaluate your draft locally without recording exposures or sending context.",
      }),
      h.div.class("columns").children(
        h.div.class("card stack pad").children(
          h.div
            .class("between")
            .children(
              h.h3.class("inline").children(Braces(h), "Context"),
              h.button
                .class("ghost")
                .on("click", SimulatorMessage.ClickedResetSample())
                .children("Reset sample"),
            ),
          h.textarea
            .attr("rows", "19")
            .attr("spellcheck", "false")
            .value(input)
            .attr("aria-label", "Context JSON")
            .on("input", ({ value }) => SimulatorMessage.UpdatedContext({ value })),
          h.label(
            "Evaluation time (local, optional)",
            h.input
              .attr("type", "datetime-local")
              .value(time)
              .on("input", ({ value }) => SimulatorMessage.UpdatedTime({ value })),
          ),
          error && Alert(h, { children: error }),
          h.button
            .disabled(!config.flags.length)
            .class("primary")
            .on("click", SimulatorMessage.ClickedRun())
            .children(Play(h), "Run simulation"),
        ),
        h.div.class("card").children(
          h.div
            .class("pad inline")
            .children(h.h3("Decisions"), h.span.class("badge").children(String(config.flags.length))),
          !decisions
            ? h.div
                .class("empty")
                .children(
                  Play(h),
                  h.p(
                    config.flags.length
                      ? "Run a simulation to inspect each decision and targeting trace."
                      : "Create a flag to try the simulator.",
                  ),
                )
            : Object.entries(decisions).map(([name, decision]) =>
                h.details
                  .attr("open", Object.keys(decisions).length <= 4 ? "" : undefined)
                  .key(name)
                  .children(
                    h.summary(
                      ChevronRight(h),
                      h.code(name),
                      h.span.class("badge Modified").children(decision.variant),
                    ),
                    h.div
                      .class("pad stack")
                      .children(
                        h.small(
                          decision.reason,
                          decision.rule && ` · ${decision.rule}`,
                          decision.experiment && ` · ${decision.experiment}`,
                        ),
                        decision.variantName && h.strong(decision.variantName),
                        decision.variableKeys
                          ? [h.small("Assigned variables"), h.pre(pretty(decision.value))]
                          : [
                              config.flags.find((f) => f.key === name)?.variables &&
                                h.small("Named reads use code defaults. The raw fallback follows."),
                              h.pre(pretty(decision.value)),
                            ],
                        decision.trace?.length
                          ? h.ol
                              .class("trace")
                              .children(decision.trace.map((line, i) => h.li.key(String(i)).children(line)))
                          : null,
                      ),
                  ),
              ),
        ),
      ),
      Impact(h, { props: { draft: config, published } }),
    )
  },
})

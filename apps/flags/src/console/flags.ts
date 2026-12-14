import { group, type UI, handle } from "./view"
import { screen } from "./screen"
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
import type { Config, Decision, Flag } from "../core/types.js"
import { Alert, Heading, Toggle, errorText, percent, pretty } from "./ui"

function kind(flag: Flag) {
  if (flag.experiment) return "Experiment"
  if (flag.variables) return "Multivariate"
  if (flag.variants.every((v) => typeof v.value === "boolean")) return "Boolean"
  return flag.variants.length > 1 ? "Multivariate" : "Payload"
}

export function Allocation(h: UI, { flag }: { flag: Flag }) {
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

export const Flags = screen(
  "Flags",
  (_: {
    config: Config
    update: (c: Config) => void
    edit: (f: Flag) => void
    create: () => void
    sample?: () => void
    readOnly?: boolean
  }) => ({ query: "", filter: "All flags" }),
  (ui, { config, update, edit, create, sample, readOnly }) => {
    const [query, search] = ui.bind("query")
    const [filter, select] = ui.bind("filter")
    const flags = config.flags.filter(
      (f) =>
        `${f.key} ${f.description ?? ""} ${f.experiment?.id ?? ""} ${f.variables?.map((v) => v.key).join(" ") ?? ""} ${f.variants.map((v) => v.name ?? v.key).join(" ")}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()) &&
        (filter === "All flags" || (filter === "Enabled" ? f.enabled : !f.enabled)),
    )
    return (h) => {
      return group(
        Heading(h, {
          title: "Feature flags",
          subtitle: "Control releases, audiences and variant allocation.",
          children:
            !readOnly && h.button.class("primary").on("click", handle(create)).children(Plus(h), "New flag"),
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
                    .on(
                      "input",
                      handle((e) => search(e.value)),
                    ),
                ),
                h.label.class("input-icon").children(
                  ListFilter(h),
                  h.select
                    .attr("aria-label", "Filter status")
                    .value(filter)
                    .on(
                      "change",
                      handle((e) => select(e.value)),
                    )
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
                      .on(
                        "click",
                        handle(() => edit(f)),
                      )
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
                          change: () =>
                            update({
                              ...config,
                              flags: config.flags.map((flag) =>
                                flag === f ? { ...f, enabled: !f.enabled } : flag,
                              ),
                            }),
                        }),
                    !readOnly &&
                      h.button
                        .class("icon ghost")
                        .on(
                          "click",
                          handle(() => edit(f)),
                        )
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
                : h.div.class("empty").children(
                    Search(h),
                    h.h2("No matching flags"),
                    h.button
                      .on(
                        "click",
                        handle(() => {
                          search("")
                          select("All flags")
                        }),
                      )
                      .children("Reset filters"),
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
                        .on("click", handle(create))
                        .children("Create flag", ArrowRight(h)),
                      sample &&
                        h.button
                          .class("ghost")
                          .on("click", handle(sample))
                          .children(Sparkles(h), "Load sample as draft"),
                    ],
              ),
      )
    }
  },
)

export const Simulator = screen(
  "Simulator",
  (_: { config: Config; published: Config }) => ({
    input: pretty(sampleContext),
    time: "",
    decisions: undefined as Record<string, Decision> | undefined,
    error: "",
  }),
  (ui, { config, published }) => {
    const [input, setInput] = ui.bind("input")
    const [time, setTime] = ui.bind("time")
    const [decisions, setDecisions] = ui.bind("decisions")
    const [error, setError] = ui.bind("error")
    function run() {
      setError("")
      try {
        const context = validateContext(JSON.parse(input))
        setDecisions(evaluate(config, context, { now: time ? Date.parse(time) : Date.now(), explain: true }))
      } catch (err) {
        setDecisions(undefined)
        setError(errorText(err))
      }
    }
    return (h) => {
      return group(
        Heading(h, {
          title: "Simulator",
          subtitle: "Evaluate your draft locally without recording exposures or sending context.",
        }),
        h.div.class("columns").children(
          h.div.class("card stack pad").children(
            h.div.class("between").children(
              h.h3.class("inline").children(Braces(h), "Context"),
              h.button
                .class("ghost")
                .on(
                  "click",
                  handle(() => {
                    setInput(pretty(sampleContext))
                    setDecisions(undefined)
                    setError("")
                  }),
                )
                .children("Reset sample"),
            ),
            h.textarea
              .attr("rows", "19")
              .attr("spellcheck", "false")
              .value(input)
              .attr("aria-label", "Context JSON")
              .on(
                "input",
                handle((e) => {
                  setInput(e.value)
                  setDecisions(undefined)
                }),
              ),
            h.label(
              "Evaluation time (local, optional)",
              h.input
                .attr("type", "datetime-local")
                .value(time)
                .on(
                  "input",
                  handle((e) => {
                    setTime(e.value)
                    setDecisions(undefined)
                  }),
                ),
            ),
            error && Alert(h, { children: error }),
            h.button
              .disabled(!config.flags.length)
              .class("primary")
              .on("click", handle(run))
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
        Impact(h, { draft: config, published }),
      )
    }
  },
)

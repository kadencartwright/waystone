import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import type { UI } from "./view"
import { ConfigSchema, FlagSchema } from "./api"
import {
  ArrowRight,
  ChevronRight,
  Flag as FlagIcon,
  FlaskConical,
  ListFilter,
  Plus,
  Search,
  Sparkles,
} from "./icons"
import type { Flag } from "@waystone/core/types"
import { Heading, Toggle, percent } from "./ui"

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

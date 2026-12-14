import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Clock, Effect, Result, Schema } from "effect"
import { ConfigSchema } from "./api"
import { group } from "./view"
import { ChevronRight, GitCompareArrows } from "./icons"
import { sampleContext } from "@waystone/core/sample"
import { compareReleases } from "@waystone/core/impact"
import { Alert, errorText, percent, pretty } from "./ui"

const ImpactMessage = UiSchema.TaggedEnum({
  UpdatedContexts: { value: Schema.String },
  ClickedCompare: {},
  CompletedReadComparisonTime: { now: Schema.Number },
})
const ReadComparisonTime = Command.make("impact/ReadComparisonTime", {}, () =>
  Effect.map(Clock.currentTimeMillis, (now) => ImpactMessage.CompletedReadComparisonTime({ now })),
)
const ImpactReport = Schema.Struct({
  total: Schema.Number,
  affected: Schema.Number,
  flags: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      changed: Schema.Number,
      entering: Schema.Number,
      leaving: Schema.Number,
      examples: Schema.Array(Schema.Struct({ row: Schema.Number, from: Schema.String, to: Schema.String })),
    }),
  ),
})

export const Impact = Html.component({
  name: "Impact",
  props: Schema.Struct({ published: ConfigSchema, draft: ConfigSchema }),
  model: Schema.Struct({ input: Schema.String, report: Schema.NullOr(ImpactReport), error: Schema.String }),
  message: ImpactMessage,
}).make({
  init: () => ({ input: pretty([sampleContext, { id: "visitor-43" }]), report: null, error: "" }),
  update: {
    UpdatedContexts: ($, { value }) => $.evolve({ input: value, report: null, error: "" }),
    ClickedCompare: ($) => $.run(ReadComparisonTime.make()),
    CompletedReadComparisonTime: ($, { now }) => {
      const { published, draft } = $.props
      const { input } = $.model
      if (input.length > 2_000_000)
        return $.evolve({ report: null, error: "Keep the sample under two million characters." })
      return Result.match(
        Result.try(() => compareReleases(published, draft, JSON.parse(input), now)),
        {
          onSuccess: (report) => $.evolve({ report, error: "" }),
          onFailure: (err) => $.evolve({ report: null, error: errorText(err) }),
        },
      )
    },
  },
  view: (h, { input, report, error }) => {
    return h.details.class("card").children(
      h.summary(ChevronRight(h), "Compare release impact"),
      h.div.class("pad stack").children(
        h.p(
          "Compare the published version and draft at the current time. Paste up to 1,000 sample contexts as a JSON array. Each row counts once and stays in this tab.",
        ),
        h.textarea
          .attr("aria-label", "Sample contexts")
          .value(input)
          .attr("spellcheck", "false")
          .attr("rows", "8")
          .on("input", ({ value }) => ImpactMessage.UpdatedContexts({ value })),
        h.button
          .class("start")
          .on("click", ImpactMessage.ClickedCompare())
          .children(GitCompareArrows(h), "Compare draft"),
        error && Alert(h, { children: error }),
        report &&
          group(
            h.h3(
              String(report.affected),
              " of ",
              String(report.total),
              " contexts affected (",
              percent(report.affected / report.total),
              ")",
            ),
            h.p(
              "Changes include variant, payload, variable availability and experiment membership. Entry and exit counts reflect eligibility before exposure logging.",
            ),
            report.flags.map((f) =>
              h.div
                .class("card stack pad")
                .key(f.key)
                .children(
                  h.div
                    .class("between")
                    .children(
                      h.strong(f.key),
                      h.span.class("badge Modified").children(String(f.changed), " changed"),
                    ),
                  h.small(
                    String(f.entering),
                    " entering experiments · ",
                    String(f.leaving),
                    " leaving experiments",
                  ),
                  h.small(f.examples.map((e) => `Row ${e.row} · ${e.from} → ${e.to}`).join("   /   ")),
                ),
            ),
          ),
      ),
    )
  },
})

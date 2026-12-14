import { group, handle } from "./view"
import { screen } from "./screen"
import { ChevronRight, GitCompareArrows } from "./icons"
import { sampleContext } from "../core/sample.js"
import { compareReleases } from "../core/impact.js"
import type { Config } from "../core/types.js"
import { Alert, errorText, percent, pretty } from "./ui"

export const Impact = screen(
  "Impact",
  (_: { published: Config; draft: Config }) => ({
    input: pretty([sampleContext, { id: "visitor-43" }]),
    report: undefined as ReturnType<typeof compareReleases> | undefined,
    error: "",
  }),
  (ui, { published, draft }) => {
    const [input, setInput] = ui.bind("input")
    const [report, setReport] = ui.bind("report")
    const [error, setError] = ui.bind("error")
    return (h) => {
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
            .on(
              "input",
              handle((e) => {
                setInput(e.value)
                setReport(undefined)
                setError("")
              }),
            ),
          h.button
            .class("start")
            .on(
              "click",
              handle(() => {
                try {
                  if (input.length > 2_000_000)
                    throw new Error("Keep the sample under two million characters.")
                  setReport(compareReleases(published, draft, JSON.parse(input)))
                  setError("")
                } catch (e) {
                  setError(errorText(e))
                  setReport(undefined)
                }
              }),
            )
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
    }
  },
)

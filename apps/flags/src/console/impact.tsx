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
    return (
      <details className="card">
        <summary>
          <ChevronRight />
          Compare release impact
        </summary>
        <div className="pad stack">
          <p>
            Compare the published version and draft at the current time. Paste up to 1,000 sample contexts as
            a JSON array. Each row counts once and stays in this tab.
          </p>
          <textarea
            aria-label="Sample contexts"
            value={input}
            spellCheck={false}
            rows={8}
            onChange={(e) => {
              setInput(e.target.value)
              setReport(undefined)
              setError("")
            }}
          />
          <button
            className="start"
            onClick={() => {
              try {
                if (input.length > 2_000_000) throw new Error("Keep the sample under two million characters.")
                setReport(compareReleases(published, draft, JSON.parse(input)))
                setError("")
              } catch (e) {
                setError(errorText(e))
                setReport(undefined)
              }
            }}
          >
            <GitCompareArrows />
            Compare draft
          </button>
          {error && <Alert>{error}</Alert>}
          {report && (
            <>
              <h3>
                {report.affected} of {report.total} contexts affected (
                {percent(report.affected / report.total)})
              </h3>
              <p>
                Changes include variant, payload, variable availability and experiment membership. Entry and
                exit counts reflect eligibility before exposure logging.
              </p>
              {report.flags.map((f) => (
                <div className="card stack pad" key={f.key}>
                  <div className="between">
                    <strong>{f.key}</strong>
                    <span className="badge Modified">{f.changed} changed</span>
                  </div>
                  <small>
                    {f.entering} entering experiments · {f.leaving} leaving experiments
                  </small>
                  <small>{f.examples.map((e) => `Row ${e.row} · ${e.from} → ${e.to}`).join("   /   ")}</small>
                </div>
              ))}
            </>
          )}
        </div>
      </details>
    )
  },
)

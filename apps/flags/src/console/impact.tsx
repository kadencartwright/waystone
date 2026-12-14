import { useState } from "react"
import { ChevronRight, GitCompareArrows } from "lucide-react"
import { sampleContext } from "../core/sample.js"
import { compareReleases } from "../core/impact.js"
import type { Config } from "../core/types.js"
import { Alert, errorText, percent, pretty } from "./ui"

export function Impact({ published, draft }: { published: Config; draft: Config }) {
  const [input, setInput] = useState(() => pretty([sampleContext, { id: "visitor-43" }]))
  const [report, setReport] = useState<ReturnType<typeof compareReleases>>()
  const [error, setError] = useState("")
  return (
    <details className="card">
      <summary>
        <ChevronRight />
        Compare release impact
      </summary>
      <div className="pad stack">
        <p>
          Compare the published version and draft at the current time. Paste up to 1,000 sample contexts as a
          JSON array. Each row counts once and stays in this tab.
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
              {report.affected} of {report.total} contexts affected ({percent(report.affected / report.total)}
              )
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
}

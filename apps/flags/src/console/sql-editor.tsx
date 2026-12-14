import { sqlTokens } from "./sql-tokens"
import "./sql-editor.css"

function highlight(sql: string) {
  return sqlTokens(sql).map(({ kind, text }, index) =>
    kind ? (
      <span key={index} className={"sql-" + kind}>
        {text}
      </span>
    ) : (
      text
    ),
  )
}

export function SqlText({ sql }: { sql: string }) {
  return <pre className="sql-source">{highlight(sql)}</pre>
}

type Props = {
  label: string
  value: string
  change: (sql: string) => void
  run?: () => void
  required?: boolean
  readOnly?: boolean
  rows: number
  placeholder?: string
}

// The textarea owns selection, undo, IME and form validation. The inert
// layer below it mirrors scrolling, including a blank final line.
export function SqlEditor({ label, value, change, run, required, readOnly, rows, placeholder }: Props) {
  return (
    <label>
      {label}
      <span className="sql-editor">
        <span className="sql-source" aria-hidden="true">
          {highlight(value)}
          {value.endsWith("\n") && "\n"}
        </span>
        <textarea
          aria-label={label}
          name="sql"
          className="studio-sql"
          value={value}
          rows={rows}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          maxLength={16384}
          required={required}
          readOnly={readOnly}
          placeholder={placeholder}
          onChange={(e) => change(e.currentTarget.value)}
          onScroll={(e) => {
            const field = e.currentTarget
            const paint = field.previousElementSibling!
            paint.scrollTop = field.scrollTop
            paint.scrollLeft = field.scrollLeft
          }}
          onKeyDown={(e) => {
            if (run && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              run()
            }
          }}
        />
      </span>
    </label>
  )
}

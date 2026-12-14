import { Fragment } from "./jsx-runtime"

// Render a small Markdown subset as plain text. No raw HTML, inline styles or executable URLs.
function inline(line: string) {
  const tokens = line.split(/(\*\*[^*]+\*\*|\*[^*]+\*|\x60[^\x60]+\x60|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g)
  return tokens.map((token, i) => {
    if (i % 2 === 0) return token
    if (token.startsWith("**")) return <strong key={i}>{token.slice(2, -2)}</strong>
    if (token.startsWith("*")) return <em key={i}>{token.slice(1, -1)}</em>
    if (token.startsWith("[")) {
      const middle = token.indexOf("](")
      return (
        <a key={i} href={token.slice(middle + 2, -1)} target="_blank" rel="noopener noreferrer">
          {token.slice(1, middle)}
        </a>
      )
    }
    return <code key={i}>{token.slice(1, -1)}</code>
  })
}

export function DashboardNote({ text }: { text: string }) {
  return (
    <div className="dashboard-note">
      {text.split(/\r?\n/).map((line, i) => {
        if (/^-{3,}\s*$/.test(line)) return <hr key={i} />
        if (/^#{1,3} /.test(line)) return <h3 key={i}>{inline(line.replace(/^#+ /, ""))}</h3>
        if (/^[-*] /.test(line)) return <div key={i}>• {inline(line.slice(2))}</div>
        return (
          <Fragment key={i}>
            {inline(line)}
            <br />
          </Fragment>
        )
      })}
    </div>
  )
}

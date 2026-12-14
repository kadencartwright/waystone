// This lexer also runs on partial input. Validation and binding remain the
// responsibility of the worker's sqlPlan, including its ban on comments.
const keywords = new Set(
  `ALL AND AS ASC BETWEEN BY CASE CAST COLLATE CROSS CURRENT CURRENT_DATE CURRENT_TIME CURRENT_TIMESTAMP
   DESC DISTINCT ELSE END ESCAPE EXCEPT EXCLUDE EXISTS FALSE FILTER FIRST FOLLOWING FROM FULL GLOB GROUP
   GROUPS HAVING IN INNER INTERSECT INTERVAL IS ISNULL JOIN LAST LEFT LIKE LIMIT MATERIALIZED NATURAL NO
   NOT NOTHING NOTNULL NULL NULLS OFFSET ON OR ORDER OTHERS OUTER OVER PARTITION PRECEDING RANGE RECURSIVE
   REGEXP RIGHT ROW ROWS SELECT THEN TIES TRUE UNBOUNDED UNION USING VALUES WHEN WHERE WINDOW WITH`.split(
    /\s+/,
  ),
)
type Kind = "keyword" | "function" | "string" | "identifier" | "parameter" | "number" | "comment"
type Token = { kind?: Kind; text: string }

const lexeme =
  /--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'?|"(?:""|[^"])*"?|:[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_]*|0[xX][\da-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/g

function classify(text: string, sql: string, end: number): Kind | undefined {
  if (text.startsWith("--") || text.startsWith("/*")) return "comment"
  if (text.startsWith("'")) return "string"
  if (text.startsWith('"')) return "identifier"
  if (text.startsWith(":")) return /^:[a-z][a-z0-9_]*$/.test(text) ? "parameter" : undefined
  if (/^[\d.]/.test(text)) return "number"
  if (keywords.has(text.toUpperCase())) return "keyword"
  if (/^\s*\(/.test(sql.slice(end))) return "function"
}

export function sqlTokens(sql: string): Token[] {
  const tokens: Token[] = []
  let start = 0
  for (const match of sql.matchAll(lexeme)) {
    const text = match[0]
    const end = match.index + text.length
    const kind = classify(text, sql, end)
    if (!kind) continue
    if (match.index > start) tokens.push({ text: sql.slice(start, match.index) })
    tokens.push({ kind, text })
    start = end
  }
  if (start < sql.length) tokens.push({ text: sql.slice(start) })
  return tokens
}

export function parameterNames(sql: string) {
  return [
    ...new Set(
      sqlTokens(sql)
        .filter((t) => t.kind === "parameter")
        .map((t) => t.text.slice(1)),
    ),
  ]
}

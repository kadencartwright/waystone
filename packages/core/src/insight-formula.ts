// A formula can only reference the per-event counts in its own bucket. Parse
// arithmetic here so a saved visual insight can never inject a SQL expression.
export function compileFormula(formula: string, eventCount: number): string {
  const invalid = () => {
    throw Error("Use the event letters, numbers, parentheses and + - * / in formulas")
  }
  if (typeof formula !== "string" || formula.length > 160) return invalid()
  const tokens = formula.match(/\d+(?:\.\d+)?|[^\s]/g) ?? []
  let cursor = 0,
    referenced = false
  function atom(): string {
    const token = tokens[cursor++]
    if (!token) return invalid()
    if (token === "(") {
      const value = expression(0)
      if (tokens[cursor++] !== ")") return invalid()
      return value
    }
    if (token === "-") return "(-1 * " + atom() + ")"
    if (/^\d/.test(token)) return token
    if (/^[A-F]$/i.test(token) && token.toUpperCase().charCodeAt(0) - 65 < eventCount) {
      referenced = true
      return "coalesce(_count" + token.toUpperCase() + ",0)"
    }
    return invalid()
  }
  function expression(minimum: number): string {
    let left = atom()
    while (cursor < tokens.length) {
      const op = tokens[cursor]
      const order = op === "+" || op === "-" ? 1 : op === "*" || op === "/" ? 2 : 0
      if (!order || order < minimum) break
      cursor++
      const right = expression(order + 1)
      left =
        op === "/"
          ? "(1.0 * " + left + " / nullif(" + right + ",0))"
          : "(" + left + " " + op + " " + right + ")"
    }
    return left
  }
  const sql = expression(0)
  if (cursor !== tokens.length || !referenced) return invalid()
  return sql
}

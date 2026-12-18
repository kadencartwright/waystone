import {
  astMapper,
  astVisitor,
  locationOf,
  parse,
  type Expr,
  type From,
  type OrderByStatement,
  type SelectFromStatement,
  type Statement,
} from "pgsql-ast-parser"
import { check, StudioError, type Plan } from "@waystone/core/studioSql"
import { asksAboutIdentity, asksAboutPeople } from "./icebergRelations.js"

// The catalog token can read multiple projects. Treat the parser only as a
// front end. Emit SQL from a closed set of nodes, never the submitted text.
// Only a named, scoped relation or an earlier lexical CTE can be a table.
export const icebergFunctions: ReadonlySet<string> = new Set(
  `
  count min max sum avg median stddev stddev_samp stddev_pop variance var_samp var_pop
  approx_distinct approx_median approx_percentile_cont corr covar_pop covar_samp bool_and bool_or
  row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value
  abs ceil ceiling floor power sqrt ln log exp mod round trunc sign signum greatest least coalesce nullif
  upper lower length char_length octet_length trim ltrim rtrim replace concat concat_ws starts_with
  ends_with split_part substr regexp_like regexp_match regexp_replace string_agg
  date_trunc date_part date_bin to_date to_char to_timestamp to_timestamp_millis to_timestamp_seconds
  to_timestamp_micros to_timestamp_nanos from_unixtime now
  json_get json_get_str json_get_int json_get_float json_get_bool json_as_text json_contains
`
    .trim()
    .split(/\s+/),
)
const operators = new Set([
  "+",
  "-",
  "*",
  "/",
  "%",
  "||",
  "=",
  "!=",
  "<>",
  "<",
  ">",
  "<=",
  ">=",
  "AND",
  "OR",
  "IN",
  "NOT IN",
  "LIKE",
  "NOT LIKE",
  "ILIKE",
  "NOT ILIKE",
])
const types = new Set([
  "bigint",
  "int",
  "integer",
  "float",
  "double",
  "double precision",
  "real",
  "varchar",
  "text",
  "boolean",
  "timestamp",
  "date",
])
function id(name: string) {
  check(/^[a-z_][a-z0-9_]*$/.test(name) && !name.startsWith("ws_"), "Use simple lowercase identifiers")
  return '"' + name + '"'
}
const unsupported = "Unsupported Iceberg SQL. Use SELECT, joins, aggregates or non-recursive WITH queries."

// SQL whose placeholders are filled in order.
export type Bound = Pick<Plan, "text" | "args">

const conjuncts = (x: Expr): Expr[] =>
  x.type === "binary" && x.op === "AND" ? [...conjuncts(x.left), ...conjuncts(x.right)] : [x]
const nullable = (from: From[], i: number) =>
  from.some(({ join }, j) => {
    const type = join?.type ?? "INNER JOIN"
    return type === "FULL JOIN" || (j === i && type === "LEFT JOIN") || (j > i && type === "RIGHT JOIN")
  })

// The conditions of one SELECT that depend on nothing but an event's own time.
// Every row they reject is rejected by the SELECT itself, so events can be
// filtered by them first. An outer join could turn a missing event into a row
// of nulls, so its optional side does not qualify.
function timeConditions(node: SelectFromStatement, i: number) {
  const from = node.from!
  const source = from[i]
  if (!node.where || source.type !== "table" || nullable(from, i)) return []
  const name = source.name.alias ?? source.name.name
  return conjuncts(node.where).filter((condition) => {
    let refs = 0
    let only = true
    astVisitor((visit) => ({
      ref: (r) => {
        refs++
        only &&=
          (r.name === "timestamp" || r.name === "occurred_at_ms") &&
          (r.table ? r.table.name === name : from.length === 1)
      },
      select: () => void (only = false),
      call: (c) => {
        only &&= !c.over
        visit.super().call(c)
      },
    })).expr(condition)
    return refs > 0 && only
  })
}
const onRawTime = astMapper(() => ({ ref: () => ({ type: "ref", name: "occurred_at_ms" }) }))
// The earliest time a condition allows, if it says so plainly.
function earliest(conditions: Expr[]) {
  for (const x of conditions) {
    const bound =
      x.type === "binary" && [">=", ">", "="].includes(x.op) && x.left.type === "ref"
        ? x.right
        : x.type === "ternary" && x.op === "BETWEEN" && x.value.type === "ref"
          ? x.lo
          : undefined
    let refs = 0
    if (bound) astVisitor(() => ({ ref: () => void refs++ })).expr(bound)
    if (bound && !refs) return bound
  }
}

export function compileIceberg(plan: Plan, catalog: ReadonlySet<string>) {
  const tables = new Set<string>()
  // One entry per use of the events table. Undefined means all of history.
  const uses: ({ where: string; since?: string } | undefined)[] = []
  // Whether any column it names, or a *, could be one that describes a person.
  let people = false
  // Whether any column it names, or a *, needs resolved person identity.
  let links = false
  let index = 0
  // sqlPlan has already replaced both literals and :parameters with placeholders.
  // Keep their positions even if the parser normalizes a LIMIT or another clause.
  const source = plan.text.replace(/\?/g, () => "$" + ++index)
  let statements: Statement[]
  try {
    statements = parse(source, { locationTracking: true })
  } catch {
    throw new StudioError("Check the Iceberg SQL syntax. Use a single SELECT or WITH query.")
  }
  check(statements.length === 1, unsupported)
  function query(node: Statement, visible: ReadonlySet<string>): string {
    if (node.type === "with") {
      const scope = new Set(visible)
      const parts = node.bind.map(({ alias, statement }) => {
        const name = alias.name
        check(!scope.has(name) && !catalog.has(name), "Choose a unique CTE name outside the Iceberg catalog")
        const body = query(statement, scope)
        scope.add(name)
        return id(name) + " AS (" + body + ")"
      })
      return "WITH " + parts.join(", ") + " " + query(node.in, scope)
    }
    if (node.type === "union" || node.type === "union all") {
      // The parser nests even a flat UNION chain on the right, with a global
      // ORDER BY/LIMIT attached to its last SELECT. Only restore explicit
      // parentheses. Reading a delimiter never interpolates user SQL.
      const branch = (part: Statement) => {
        const sql = query(part, visible)
        const start = locationOf(part).start
        // In A UNION ALL (B) UNION C the right subtree starts with B's
        // parenthesis. Only a delimiter *before* B groups the subtree.
        const grouped =
          source[start] === "(" &&
          (!(part.type === "union" || part.type === "union all") || start < locationOf(part.left).start)
        return grouped ? "(" + sql + ")" : sql
      }
      return branch(node.left) + " " + node.type.toUpperCase() + " " + branch(node.right)
    }
    check(
      node.type === "select" &&
        node.columns?.length &&
        !node.for &&
        !node.skip &&
        !Array.isArray(node.distinct),
      unsupported,
    )
    const expressions = (items: Expr[]) => items.map(expr).join(", ")
    const order = (items?: OrderByStatement[] | null) =>
      items?.length
        ? " ORDER BY " +
          items
            .map(
              ({ by, order, nulls }) =>
                expr(by) + (order ? " " + order : "") + (nulls ? " NULLS " + nulls : ""),
            )
            .join(", ")
        : ""
    function expr(x: Expr): string {
      switch (x.type) {
        case "ref":
          check(!x.table?.schema, unsupported)
          people ||= x.name === "*" || asksAboutPeople(x.name)
          links ||= x.name === "*" || asksAboutIdentity(x.name)
          return (x.table ? id(x.table.name) + "." : "") + (x.name === "*" ? "*" : id(x.name))
        case "parameter":
          check(/^\$[1-9][0-9]*$/.test(x.name) && Number(x.name.slice(1)) <= index, unsupported)
          return x.name
        case "integer":
        case "numeric":
          check(
            Number.isFinite(x.value) && (!Number.isInteger(x.value) || Number.isSafeInteger(x.value)),
            "Use a safe numeric literal",
          )
          return String(x.value)
        case "boolean":
          return x.value ? "TRUE" : "FALSE"
        case "null":
          return "NULL"
        case "binary":
          check(!x.opSchema && operators.has(x.op), unsupported)
          return "(" + expr(x.left) + " " + x.op + " " + expr(x.right) + ")"
        case "unary":
          check(!x.opSchema, unsupported)
          return x.op.startsWith("IS ")
            ? "(" + expr(x.operand) + " " + x.op + ")"
            : "(" + x.op + " " + expr(x.operand) + ")"
        case "ternary":
          return "(" + expr(x.value) + " " + x.op + " " + expr(x.lo) + " AND " + expr(x.hi) + ")"
        case "list":
          return "(" + expressions(x.expressions) + ")"
        case "select":
        case "union":
        case "union all":
        case "with":
          return "(" + query(x, visible) + ")"
        case "case":
          return (
            "CASE" +
            (x.value ? " " + expr(x.value) : "") +
            x.whens.map((w) => " WHEN " + expr(w.when) + " THEN " + expr(w.value)).join("") +
            (x.else ? " ELSE " + expr(x.else) : "") +
            " END"
          )
        case "cast":
          check(!x.to.kind && !x.to.schema && !x.to.config && types.has(x.to.name), unsupported)
          return "CAST(" + expr(x.operand) + " AS " + x.to.name + ")"
        case "extract":
          check(
            /^(year|month|day|hour|minute|second|epoch|week|quarter|dow|doy)$/i.test(x.field.name),
            unsupported,
          )
          return "EXTRACT(" + x.field.name + " FROM " + expr(x.from) + ")"
        case "call": {
          const name = x.function.name
          check(!x.function.schema && !x.withinGroup, unsupported)
          if (name === "exists" && x.args.length === 1 && x.args[0].type === "select")
            return "EXISTS " + expr(x.args[0])
          check(icebergFunctions.has(name), "Unsupported Iceberg function " + name)
          // Normalize familiar aliases to the names shared by Basin and DataFusion.
          if (name === "mod") {
            check(x.args.length === 2 && !x.distinct && !x.orderBy && !x.filter && !x.over, unsupported)
            return "(" + expr(x.args[0]) + " % " + expr(x.args[1]) + ")"
          }
          // This counts rows, whatever their columns.
          const counts =
            name === "count" && x.args.length === 1 && x.args[0].type === "ref" && x.args[0].name === "*"
          const canonical =
            name === "variance" ? "var_samp" : name === "sign" ? "signum" : name === "ceiling" ? "ceil" : name
          const call =
            canonical +
            "(" +
            (x.distinct === "distinct" ? "DISTINCT " : "") +
            (counts ? "*" : expressions(x.args)) +
            order(x.orderBy) +
            ")"
          const filter = x.filter ? " FILTER (WHERE " + expr(x.filter) + ")" : ""
          const partition = x.over?.partitionBy ? "PARTITION BY " + expressions(x.over.partitionBy) : ""
          return call + filter + (x.over ? " OVER (" + partition + order(x.over.orderBy) + ")" : "")
        }
        default:
          throw new StudioError(unsupported)
      }
    }
    let sql =
      "SELECT " +
      (node.distinct === "distinct" ? "DISTINCT " : "") +
      node.columns.map((c) => expr(c.expr) + (c.alias ? " AS " + id(c.alias.name) : "")).join(", ")
    for (const [i, from] of (node.from ?? []).entries()) {
      check(!from.lateral && from.type !== "call", "Use Iceberg tables or SELECT subqueries in FROM")
      const join = from.join
      sql += !i ? " FROM " : join ? " " + join.type + " " : ", "
      if (from.type === "statement") {
        check(!from.columnNames, unsupported)
        sql += "(" + query(from.statement, visible) + ") AS " + id(from.alias)
      } else {
        const { name, alias, schema, columnNames } = from.name
        check(!schema && !columnNames, "Use unqualified names from Browse tables")
        if (!visible.has(name)) {
          check(catalog.has(name), "Unknown Iceberg table " + name + ". Choose a table from Browse tables.")
          tables.add(name)
          if (name === "events") {
            const conditions = timeConditions(node, i)
            const since = earliest(conditions)
            uses.push(
              conditions.length
                ? {
                    where: conditions.map((x) => expr(onRawTime.expr(x)!)).join(" AND "),
                    since: since && expr(since),
                  }
                : undefined,
            )
          }
        }
        sql += id(name) + (alias ? " AS " + id(alias) : "")
      }
      if (join?.on) sql += " ON " + expr(join.on)
      people ||= !!join?.using?.some((k) => asksAboutPeople(k.name))
      links ||= !!join?.using?.some((k) => asksAboutIdentity(k.name))
      if (join?.using) sql += " USING (" + join.using.map((k) => id(k.name)).join(", ") + ")"
    }
    if (node.where) sql += " WHERE " + expr(node.where)
    if (node.groupBy) sql += " GROUP BY " + expressions(node.groupBy)
    if (node.having) sql += " HAVING " + expr(node.having)
    sql += order(node.orderBy)
    if (node.limit?.limit) sql += " LIMIT " + expr(node.limit.limit)
    if (node.limit?.offset) sql += " OFFSET " + expr(node.limit.offset)
    return sql
  }
  const bind = (sql: string): Bound => {
    const args: Plan["args"] = []
    const text = sql.replace(/\$(\d+)/g, (_, i) => {
      args.push(plan.args[Number(i) - 1])
      return "?"
    })
    return { text, args }
  }
  const { text, args } = bind(query(statements[0], new Set()))
  check(args.length === plan.args.length && tables.size > 0, "Select from at least one Iceberg table")
  // Keep what any use of the table needs.
  const ranges = uses.every((use) => use !== undefined) ? uses : []
  const since = ranges.flatMap((use) => use.since ?? [])
  const window = ranges.length
    ? {
        where: bind([...new Set(ranges.map((use) => "(" + use.where + ")"))].join(" OR ")),
        since: since.length === ranges.length ? [...new Set(since)].map(bind) : undefined,
      }
    : undefined
  return { text, args, tables, window, people, links }
}

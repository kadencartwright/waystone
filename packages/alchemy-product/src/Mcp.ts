import type { AnyWithProps } from "effect/rpc/Rpc"
import * as Ai from "@alchemy.run/domain/Ai"
import { McpProtocol, McpServer } from "effect/ai"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { approvedColumn } from "./internal/report.ts"
export { approvedColumn }

/** Inspect every encoded field, including optional fields and nested arrays.
 * Open dictionaries and recursive references have no finite column allowlist. */
export function checkToolSchemaDrift(reply: Schema.Top, allowed: readonly string[]) {
  const { schema, definitions } = Schema.toJsonSchemaDocument(reply)
  const fail = (path: string): never => {
    throw Error("Unapproved reply field: " + path)
  }
  function visit(node: unknown, prefix: string, seen: Set<string>) {
    if (!node || typeof node !== "object") return fail(prefix)
    const n = node as Record<string, unknown>
    if (n.patternProperties || typeof n.additionalProperties === "object") return fail(prefix)
    if (typeof n.$ref === "string") {
      const ref = n.$ref.split("/").at(-1)!
      if (seen.has(ref)) return fail(prefix)
      return visit(definitions[ref], prefix, new Set([...seen, ref]))
    }
    if (n.properties && typeof n.properties === "object") {
      for (const [name, value] of Object.entries(n.properties)) {
        const path = prefix ? prefix + "." + name : name
        if (
          name.includes(".") ||
          !approvedColumn(name, [name]) ||
          !allowed.some((k) => k === path || k.startsWith(path + "."))
        )
          fail(path)
        visit(value, path, seen)
      }
    } else if (n.type === "array") visit(n.items, prefix, seen)
    else if (Array.isArray(n.anyOf)) for (const item of n.anyOf) visit(item, prefix, seen)
    else if (!["null", "integer", "number", "boolean", "string"].includes(String(n.type)) && !("const" in n))
      fail(prefix)
  }
  visit(schema, "", new Set())
}

export const AnalyticsMcp = {
  serve<A extends Ai.Toolable>(
    api: A,
    reports: Partial<Record<Ai.Exposable<A>, readonly string[]>>,
    path: `/${string}` = "/mcp",
  ) {
    const expose = Object.keys(reports) as Ai.Exposable<A>[]
    for (const name of expose) {
      const entry = api.serves.find((s) =>
        s.kind === "Query"
          ? s.queryName === name
          : s.kind === "Command" && s.tag === name && /^Propose[A-Z]/.test(s.tag),
      )
      const rpc = api.group.requests.get(name)
      if (!entry || !rpc) throw Error("Only approved reports and proposals are available")
      checkToolSchemaDrift((rpc as AnyWithProps).successSchema, reports[name]!)
    }
    const tools = Ai.toMcp(api, { expose })
    const options = { name: api.apiName, version: "1.0.0", protocols: [McpProtocol.v2025_11_25] } as const
    return {
      http: tools.pipe(Layer.provide(McpServer.layerHttp({ ...options, path }))),
      stdio: tools.pipe(Layer.provide(McpServer.layerStdio(options))),
    }
  },
}

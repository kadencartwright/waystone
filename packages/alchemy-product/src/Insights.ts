import { compileDialect, type Insight as Definition } from "./internal/insights.ts"
export * from "./internal/insights.ts"
export type Insight = Definition
export const Insight = {
  define(definition: Definition) {
    compileDialect(definition, "sqlite")
    return structuredClone(definition)
  },
  compile(definition: Definition, dialect: "sqlite" | "basin") {
    const spec = structuredClone({ ...definition, asOf: definition.asOf ?? Date.now() })
    return {
      asOf: spec.asOf,
      sql: compileDialect(spec, dialect),
      drill: (label: string, series?: string) => compileDialect(spec, dialect, { label, series }),
    }
  },
}

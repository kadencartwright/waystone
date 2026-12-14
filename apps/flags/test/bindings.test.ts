import { resolve } from "node:path"
import ts from "typescript"
import { expect, it } from "vitest"
import { generateBindings } from "../src/core/bindings.ts"
import type { Config } from "../src/core/types.ts"

const config: Config = {
  segments: {},
  flags: [
    {
      key: "private-feature",
      enabled: true,
      fallback: "control",
      variables: [
        { key: "title", type: "string" },
        { key: "cart.limit", type: "number" },
        { key: "button-options", type: "json" },
        { key: "1-click", type: "boolean" },
      ],
      variants: [
        {
          key: "control",
          weight: 10000,
          value: { title: "unreleased-copy", "cart.limit": 15, "button-options": {}, "1-click": false },
        },
      ],
      rules: [{ name: "preview", when: { path: "id", op: "eq", value: "private-id" } }],
    },
    {
      key: "legacy",
      enabled: true,
      fallback: "on",
      rules: [],
      variants: [{ key: "on", weight: 10000, value: { legacyField: true } }],
    },
  ],
}

it("exports sorted declarations without private values, targeting or legacy payloads", () => {
  const code = generateBindings(config)
  const reordered = structuredClone(config)
  reordered.flags[0].variables!.reverse()
  expect(generateBindings(reordered)).toEqual(code)
  expect(code).not.toMatch(/private-feature|unreleased-copy|private-id|legacyField/)
  expect(generateBindings({ flags: [], segments: {} })).toContain("type VariableValues = {\n}")
})

it.each(["Bundler", "NodeNext"] as const)(
  "checks SDK keys, default types and return values with %s module resolution",
  (resolution) => {
    const source =
      generateBindings(config) +
      `
declare const evaluation: Evaluation
export const enabled: boolean = readVariable(evaluation, "1-click", false)
export const title: string = readVariable(evaluation, "title", "hello")
export const limit: number = readVariable(evaluation, "cart.limit", 1)
export const options: Record<string, Json> = readVariable(evaluation, "button-options", { icons: ["cart", null] })
// @ts-expect-error unknown key
readVariable(evaluation, "cart.limt", 1)
// @ts-expect-error wrong default type
readVariable(evaluation, "1-click", "no")
// @ts-expect-error JSON defaults must be objects
readVariable(evaluation, "button-options", [1,2])
// @ts-expect-error default literals must not narrow the returned value
export const alwaysTrue: true = readVariable(evaluation, "1-click", true)
// @ts-expect-error a numeric variable cannot yield a string
export const wrong: string = readVariable(evaluation, "cart.limit", 2)
`
    const files = new Map([
      [resolve("generated-bindings.ts"), source],
      [resolve("empty-bindings.ts"), generateBindings({ flags: [], segments: {} })],
      [
        resolve("boolean-bindings.ts"),
        generateBindings({
          segments: {},
          flags: [
            {
              ...config.flags[0],
              variables: [{ key: "enabled", type: "boolean" }],
              variants: [{ key: "control", weight: 10000, value: { enabled: false } }],
            },
          ],
        }),
      ],
    ])
    const options: ts.CompilerOptions = {
      strict: true,
      noEmit: true,
      noUnusedLocals: true,
      skipLibCheck: true,
      types: [],
      target: ts.ScriptTarget.ES2023,
      module: resolution === "Bundler" ? ts.ModuleKind.ESNext : ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind[resolution],
      allowImportingTsExtensions: true,
      paths: { "@waystone/server": [resolve("src/sdk.ts")] },
    }
    const host = ts.createCompilerHost(options)
    const original = host.getSourceFile
    host.getSourceFile = (name, ...args) =>
      files.has(name) ? ts.createSourceFile(name, files.get(name)!, args[0]) : original(name, ...args)
    const program = ts.createProgram([...files.keys()], options, host)
    const diagnostics = ts.getPreEmitDiagnostics(program)
    expect(ts.formatDiagnostics(diagnostics, host)).toBe("")
  },
)

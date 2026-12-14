import { it, expect } from "vitest"
import { compareReleases } from "../src/core/impact.ts"
import { sampleConfig, sampleContext } from "../src/core/sample.ts"

it("shows cascading impact and membership changes without retaining contexts", () => {
  const draft = structuredClone(sampleConfig)
  draft.flags[0].enabled = false
  draft.flags[1].enabled = false
  const report = compareReleases(sampleConfig, draft, [sampleContext, { id: "another" }])
  expect(report).toMatchObject({
    affected: 1,
    total: 2,
    flags: [
      { key: "command-menu", changed: 1 },
      { key: "search-layout", leaving: 1 },
      { key: "menu-shortcuts", changed: 1 },
    ],
  })
  expect(JSON.stringify(report)).not.toContain(sampleContext.id)
})
it("detects payload changes even for an unchanged variant and ignores descriptions", () => {
  const draft = structuredClone(sampleConfig)
  draft.flags[2].description = "Reworded"
  expect(compareReleases(sampleConfig, draft, [sampleContext]).affected).toBe(0)
  draft.flags[2].variants[1].value = []
  expect(compareReleases(sampleConfig, draft, [sampleContext]).affected).toBe(1)
  expect(() => compareReleases(sampleConfig, draft, [{}])).toThrow()
})

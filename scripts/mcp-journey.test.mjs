import { strict as assert } from "node:assert"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { z } from "zod"
import { compileInsight } from "../apps/flags/src/core/insights.ts"
import { studioTools } from "./mcp-studio.mjs"

test("MCP accepts journey previews and returns aggregate people without exposing IDs", async (t) => {
  const db = new DatabaseSync(":memory:")
  t.after(() => db.close())
  db.exec(`CREATE TABLE events(user_id TEXT, session_id TEXT, event TEXT, timestamp INTEGER);
    INSERT INTO events VALUES ('private','s1','Read',1),('private','s2','Read',2)`)
  const tools = new Map()
  studioTools((name, _, shape, run) => tools.set(name, { input: z.strictObject(shape), run }), {
    write: false,
  })
  const { input, run } = tools.get("insight_preview")
  const insight = {
    kind: "paths",
    pathScope: "session",
    pathView: "journeys",
    events: ["Read"],
    days: 1,
    asOf: 2,
  }
  const ctx = {
    policy: { events: ["Read"] },
    post: async ({ query }) => {
      const rows = db.prepare(compileInsight(query.insight)).all()
      return {
        columns: [...Object.keys(rows[0]), "user_id"],
        rows: rows.map((r) => ({ ...r, user_id: "private" })),
      }
    },
  }
  const result = await run(input.parse({ insight }), ctx)
  assert.deepEqual(result.columns, ["label", "value", "people"])
  assert.deepEqual(result.rows, [{ label: '["Read"]', value: 2, people: 1 }])
  assert.throws(() => input.parse({ insight: { ...insight, pathView: "other" } }))
})

import { expect, it } from "vitest"
import { local } from "../scripts/local.ts"
import { sampleConfig } from "@waystone/core/sample"

it("upgrades a 0.2 database without changing experiment fingerprints, history or counts", async () => {
  const admin = "test-upgrade".repeat(4)
  const config = structuredClone(sampleConfig)
  const flag = config.flags[1]
  const id = flag.experiment!.id
  // 0.2 canonical hash for the sample search experiment, with no prerequisites.
  const hash = "fa7d65adad061ff891d42ec22a7e1acb039fe3afcf742da8896dfed109e440fb"
  const mf = await local({
    admin,
    secret: "legacy".repeat(8),
    seedLegacy: async (db) => {
      await db.batch([
        db
          .prepare("INSERT INTO releases VALUES ('legacy',1,?,'Legacy release','2026-11-10T00:00:00Z')")
          .bind(JSON.stringify(config)),
        db.prepare("INSERT INTO experiments VALUES('legacy',?,?,?)").bind(id, hash, JSON.stringify(flag)),
        db
          .prepare("INSERT INTO enrollments VALUES('legacy',?,'old-subject','compact',unixepoch()-100000,1)")
          .bind(id),
      ])
    },
  })
  try {
    const url = (await mf.ready).origin + "/v1/legacy/"
    const headers = { Authorization: "Bearer " + admin, "Content-Type": "application/json" }
    expect(await (await fetch(url + "history", { headers })).json()).toMatchObject({
      history: [{ version: 1, message: "Legacy release" }],
    })
    const publish = async (version: number) =>
      fetch(url + "config", {
        method: "PUT",
        headers,
        body: JSON.stringify({ version, message: "After upgrade", config }),
      })
    flag.enabled = false
    expect((await publish(1)).status).toEqual(200)
    flag.variants[0].value = { changed: true }
    expect((await publish(2)).status).toEqual(409)
    expect(await (await fetch(url + "experiments/" + id, { headers })).json()).toMatchObject({
      report: { total: 1 },
    })
  } finally {
    await mf.dispose()
  }
})

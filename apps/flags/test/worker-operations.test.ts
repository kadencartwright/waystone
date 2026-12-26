import { Cause, Effect, Exit } from "effect"
import { expect, it, vi } from "vitest"
import { local } from "../scripts/local.ts"
import { fault, type Env } from "../src/worker/common.ts"
import { requestFailure, scheduledJob } from "../src/worker/diagnostics.ts"
import { studio, scheduledStudio } from "../src/worker/studio.ts"

it("redacts request and scheduled failures while correlating a 500 with a specific operation", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {})
  try {
    const request = new Request("https://example.test/v1/private/studio/private?sql=private", {
      headers: { Authorization: "Bearer private" },
    })
    const defect = new TypeError("private")
    const response = await Effect.runPromise(requestFailure(request, Cause.die(defect)))
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: "Internal error" })
    const incident = response.headers.get("X-Waystone-Incident")
    expect(incident).toBeTruthy()
    expect(log).toHaveBeenCalledWith({
      event: "waystone_request_failed",
      operation: "studio",
      incident,
      status: 500,
      reason: "type_error",
    })
    await Effect.runPromise(requestFailure(request, Cause.fail(fault(409, "private"))))
    expect(log).toHaveBeenCalledTimes(1)
    const result = await Effect.runPromiseExit(scheduledJob("studio", Effect.die(defect)))
    expect(Exit.isFailure(result)).toBe(true)
    expect(log).toHaveBeenCalledWith({
      event: "waystone_schedule_failed",
      job: "studio",
      reasons: ["type_error"],
    })
    expect(JSON.stringify([log.mock.calls, result])).not.toMatch(/private/)
  } finally {
    log.mockRestore()
  }
})

it("freezes against captures present at request start and still detects an intervening acknowledgement", async () => {
  const admin = crypto.randomUUID()
  const secret = crypto.randomUUID()
  const mf = await local({ admin, secret })
  try {
    const db = await mf.getD1Database("DB")
    let drain = false
    const env = {
      DB: db,
      UNIT_SECRET: secret,
      ADMIN_TOKEN: admin,
      STUDIO: {
        idFromName: () => "user",
        get: () => ({
          async fetch() {
            if (drain) {
              await db.batch([
                db.prepare("INSERT INTO studio_progress SELECT 'pilot',max(id) FROM studio_queue"),
                db.prepare("DELETE FROM studio_queue"),
              ])
            } else {
              await db.prepare("INSERT INTO studio_queue(env,payload) VALUES('pilot','{}')").run()
            }
            return Response.json({
              columns: ["user_id"],
              rows: [{ user_id: "buyer" }],
              projected: 0,
              dataAt: 1000,
              stale: false,
            })
          },
        }),
      },
    } as unknown as Env
    const freeze = () =>
      Effect.runPromise(
        studio(
          new Request("https://example.test/v1/pilot/studio", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ op: "freeze", name: "buyers", version: 1, values: {}, key: "paid" }),
          }),
          env,
          "pilot",
          { id: "owner", name: "owner", role: "owner" },
        ),
      )
    expect((await freeze()).status).toBe(201)
    await expect(freeze()).rejects.toMatchObject({ status: 409 })
    drain = true
    await expect(freeze()).rejects.toMatchObject({ status: 409 })
  } finally {
    await mf.dispose()
  }
})

it("keeps the Warehouse asleep when registered environments have no projection work", async () => {
  const admin = crypto.randomUUID()
  const secret = crypto.randomUUID()
  const mf = await local({ admin, secret })
  try {
    const db = await mf.getD1Database("DB")
    await db.prepare("INSERT INTO studio_environments VALUES('idle')").run()
    const get = vi.fn()
    const env = { DB: db, STUDIO: { get, idFromName: String } } as unknown as Env
    await Effect.runPromise(scheduledStudio(env, 0))
    expect(get).not.toHaveBeenCalled()
    await db.prepare("INSERT INTO exports(env,lane,payload) VALUES('idle','batch','{\"uuid\":\"u\"}')").run()
    expect(await db.prepare("SELECT payload FROM studio_queue").first("payload")).toBe("{}")
    await db.prepare("DELETE FROM exports").run()
    expect(await db.prepare("SELECT payload FROM studio_pending_rows").first("payload")).toBe('{"uuid":"u"}')
  } finally {
    await mf.dispose()
  }
})

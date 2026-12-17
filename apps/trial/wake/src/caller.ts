import type { Change } from "@waystone/protocol/profile"
import type { Bare, Profile } from "./objects.ts"

interface Env {
  TOKEN: string
  HEAVY: DurableObjectNamespace<Profile>
  LIGHT: DurableObjectNamespace<Profile>
  BARE: DurableObjectNamespace<Bare>
}
type Kind = "HEAVY" | "LIGHT" | "BARE"
type Input = { op: "create" | "look" | "where"; kinds: Kind[]; ids: string[] }

export default {
  async fetch(request, env) {
    if (request.headers.get("authorization") !== "Bearer " + env.TOKEN) return new Response(null, { status: 403 })
    const { op, kinds, ids } = (await request.json()) as Input
    const out: unknown[] = []
    // One call at a time, taking turns, so no kind gets a quieter moment.
    for (const id of ids)
      for (const kind of kinds) {
        const start = performance.now()
        const object = env[kind].getByName(id)
        let result: unknown
        if (op === "where") result = await object.where()
        else if (op === "look" || kind === "BARE") result = await object.look()
        else {
          const change: Change = {
            id, seq: 0, event: "$set", identified: true, at: Date.now(),
            set: { plan: "pro" }, setOnce: {}, unset: [], explicit: true,
          }
          const profile = object as DurableObjectStub<Profile>
          await profile.apply([change])
          await profile.confirm([id])
        }
        out.push({ kind, id, ms: performance.now() - start, result })
      }
    return Response.json({ colo: request.cf?.colo, out })
  },
} satisfies ExportedHandler<Env>

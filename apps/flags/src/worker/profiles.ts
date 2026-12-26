import * as Effect from "effect/Effect"
import type { Condition, Config, Json } from "@waystone/core/types"
import type { CaptureRow } from "@waystone/protocol"
import type { Change, Applied } from "@waystone/protocol/profile"
import { profileName, type TraitChange } from "@waystone/protocol/traits"
import { dbCall, fault, type Env, type Reads } from "./common.js"
import { scopeKey } from "@waystone/alchemy-product/Contracts"
import type { Cell } from "@waystone/alchemy-product/Identity"
import { bridges } from "./ingestion.js"

// One object per user owns the traits that flags target and copies them to D1,
// where evaluations read them. Ingestion has both for a connected environment.
// Without a collector this Worker keeps its own.
export interface Profiles {
  idFromName(name: string): { toString(): string }
  getByName(name: string): {
    apply(changes: Change[]): Promise<Applied>
    confirm(ids: string[]): Promise<void>
    erase(): Promise<void>
  }
}

const isConnected = (env: Env, name: string) => bridges(env).pipe(Effect.map((targets) => targets.has(name)))

const open = Effect.fn("Profiles.open")(function* (env: Env, name: string) {
  const connected = yield* isConnected(env, name)
  const objects = env.PROFILES
  if (!objects || (connected && !env.PRODUCT_DB)) return yield* fault(503, "Storage unavailable")
  return { objects, connected }
})

export interface Needs {
  traits: string[]
  audiences: boolean
}
const known = new WeakMap<Config, Needs>()
// What a release can ask about a person. Most releases ask about few stored
// traits and many about no audience. What nobody asks about is not read.
export function needs(config: Config): Needs {
  const prior = known.get(config)
  if (prior) return prior
  const traits = new Set<string>()
  let audiences = false
  const add = (path: string) => {
    const [root, key] = path.split(".")
    if (root !== "attributes") return
    if (key === "audiences") audiences = true
    else if (key) traits.add(key)
  }
  const visit = (c: Condition): void => {
    if ("all" in c) c.all.forEach(visit)
    else if ("any" in c) c.any.forEach(visit)
    else if ("not" in c) visit(c.not)
    else if ("path" in c) add(c.path)
  }
  Object.values(config.segments).forEach(visit)
  for (const flag of config.flags)
    for (const rule of flag.rules) {
      visit(rule.when)
      if (rule.bucketBy) add(rule.bucketBy)
    }
  const result = { traits: [...traits], audiences }
  known.set(config, result)
  return result
}

export const storedTraits = Effect.fn("Profiles.read")(function* (
  env: Env,
  name: string,
  id: string,
  reads: Reads,
) {
  const { objects, connected } = yield* open(env, name)
  if (connected) {
    const stored = yield* dbCall(() =>
      reads
        .PRODUCT_DB!.prepare("SELECT traits FROM profiles WHERE scope=? AND subject=?")
        .bind(scopeKey({ project: name, tenant: name }), id)
        .first<string>("traits"),
    )
    const cells: [string, Cell][] = JSON.parse(stored ?? "[]")
    return Object.fromEntries(
      cells.filter(([, cell]) => cell.op !== "unset").map(([k, cell]) => [k, cell.value as Json]),
    )
  }
  const db = reads.DB
  // Working out the ID is local. The object itself stays asleep.
  const object = objects.idFromName(profileName(name, id)).toString()
  const stored = yield* dbCall(() =>
    db.prepare("SELECT traits FROM profiles WHERE object=?").bind(object).first<string>("traits"),
  )
  return stored ? (JSON.parse(stored) as Record<string, Json>) : {}
})

// A profile may hold 128 KiB. An evaluation context may not.
const MAX_TRAIT_BYTES = 4096

export function pickTraits(traits: Record<string, Json>, keys: string[]) {
  const found: Record<string, Json> = {}
  let room = MAX_TRAIT_BYTES
  for (const key of keys) {
    if (!Object.hasOwn(traits, key)) continue
    const size = JSON.stringify(traits[key]).length
    if (size > room) continue
    room -= size
    found[key] = traits[key]
  }
  return found
}

const explicit = ["$identify", "$create_alias", "$set"]

// Runs after the capture commits. The caller retries a failure with the same
// event, and an object ignores a change it already has.
export const applyTraits = Effect.fn("Profiles.apply")(function* (
  env: Env,
  name: string,
  row: CaptureRow,
  traits: TraitChange,
) {
  const { event, uuid, source, timestamp, distinct_id } = row
  if (!Object.keys(traits.set).length && !Object.keys(traits.setOnce).length && !traits.unset.length)
    return true
  if (yield* isConnected(env, name)) return true
  const profile = (yield* open(env, name)).objects.getByName(profileName(name, distinct_id))
  const { changes, refused } = yield* dbCall(() =>
    profile.apply([
      {
        id: source + ":" + uuid + ":traits",
        seq: 0,
        event,
        identified: true,
        at: timestamp,
        set: traits.set,
        setOnce: traits.setOnce,
        unset: traits.unset,
        explicit: explicit.includes(event),
      },
    ]),
  )
  // The outbox keeps the event itself. Nothing else waits for this report.
  if (changes.length) yield* dbCall(() => profile.confirm(changes.map((change) => change.id)))
  return !refused.length
})

// Ingestion empties its own objects. This also clears what an environment
// stored before it was connected.
export const eraseTraits = (env: Env, name: string, ids: string[]) =>
  dbCall(async () => {
    if (env.PROFILES)
      await Promise.all(ids.map((id) => env.PROFILES!.getByName(profileName(name, id)).erase()))
  })

import { bindings, primary } from "@waystone/alchemy-product/Cloudflare/Bindings"
import { ProductCoordinator } from "@waystone/alchemy-product/Cloudflare/ProductCoordinator"
import { CaptureError, type Delta } from "@waystone/alchemy-product/Cloudflare/ProfileStore"
import { change, scopeKey } from "@waystone/alchemy-product/Contracts"
import { validateCaptureRow } from "@waystone/protocol/validation"
import type { CaptureRow, Fact } from "@waystone/protocol"
import type { Env } from "./common.js"
import type { Message } from "./ingestion.js"

export const scope = (name: string) => ({ project: name, tenant: name })

export function runtime(env: Env, name: string, arm: (at: number) => Promise<void>) {
  const warehouse = env.WAREHOUSE ?? ""
  const [accountId, ...bucket] = warehouse.split("_")
  const token = env.SQL_TOKEN ?? ""
  const local = env.BASIN_SQL
  const lake = bindings(
    {
      ACCOUNT: accountId,
      BUCKET: bucket.join("_"),
      WAREHOUSE: warehouse,
      SQL_TOKEN: token,
      events_v1: env.events_v1!,
      changes_v1: env.changes_v1!,
    },
    local
      ? (_, query, signal) =>
          local.fetch("https://basin.internal/query", {
            method: "POST",
            headers: { Authorization: "Bearer " + token },
            signal,
            body: JSON.stringify({ warehouse, query }),
          })
      : undefined,
  )
  return ProductCoordinator(
    primary({ PRODUCT_DB: env.PRODUCT_DB! }),
    scope(name),
    {
      ...lake,
      visibilityDelayMs: local ? 1000 : lake.visibilityDelayMs,
    },
    { arm, wake: () => arm(Date.now() + 100) },
  )
}

export function product(env: Env, name: string) {
  return runtime(env, name, async (at) => {
    if (env.PRODUCT_ALARMS) await env.PRODUCT_ALARMS.getByName(name).arm(name, at)
  })
}

// The flags API has already authorized these writes against its measurement blocks.
// A new identity inherits that decision once. A recorded withdrawal always wins.
export async function accept(env: Env, name: string, message: Message) {
  const app = product(env, name)
  const db = env.PRODUCT_DB!
  const key = scopeKey(scope(name))
  const owner = (id: string) =>
    db
      .prepare("SELECT owner FROM identity_claims WHERE scope=? AND member=?")
      .bind(key, id)
      .first<string>("owner")
  const grant = async (id: string) => {
    if (!(await app.consent(id))) await app.permission(id, 0, "grant")
  }
  if ("batch" in message) {
    for (const row of message.batch as CaptureRow[]) {
      const e = validateCaptureRow(row, Date.now())
      const subject = e.distinctId
      await grant(subject)
      const member = e.anonymousId ?? e.alias
      const traits: NonNullable<Delta["traits"]> = Object.create(null)
      for (const [op, values] of [
        ["once", e.setOnce],
        ["set", e.set],
      ] as const)
        for (const [k, value] of Object.entries(values)) traits[k] = { op, value, at: e.timestamp }
      for (const k of e.unset) traits[k] = { op: "unset", at: e.timestamp }
      const delta: Delta = Object.keys(traits).length ? { traits } : {}
      if (member && member !== subject && ((await owner(member)) ?? subject) === subject) {
        await grant(member)
        delta.member = member
      }
      await app.capture(
        {
          source: row.source,
          name: e.event,
          at: e.timestamp,
          uuid: e.uuid,
          subject,
          properties: e.properties,
        },
        delta,
      )
    }
    return { accepted: message.batch.length }
  }
  if ("facts" in message) {
    for (const f of message.facts as Fact[]) {
      if (f.project_id !== name) throw new CaptureError({ status: 400 })
      await app.appendFact({
        ...change(scope(name), "fact", f.fact_id, f.subject, f.version, f.occurred_at_ms),
        metric: f.metric,
        value: f.value,
        unit: f.unit,
        payload_json: JSON.stringify(f),
      })
    }
    return { accepted: message.facts.length }
  }
  const { id } = message
  if ("allowEvents" in message) {
    const current = await app.consent(id)
    if (current?.permission === "erase") throw new CaptureError({ status: 409 })
    await app.permission(
      id,
      current?.revision ?? 0,
      message.allowEvents ? "grant" : "withdraw",
      "analytics",
      message.revision,
    )
    return { ids: [id] }
  }
  if (await owner(id)) throw new CaptureError({ status: 409 })
  const erase = async (subject: string) => {
    const current = await app.consent(subject)
    if (current?.permission !== "erase") await app.permission(subject, current?.revision ?? 0, "erase")
  }
  // Fence the owner first so concurrent captures cannot add another member
  // between the membership scan and the erasure.
  if (message.op === "prepare") await erase(id)
  const members = await db
    .prepare("SELECT member FROM identity_claims WHERE scope=? AND owner=? ORDER BY member")
    .bind(key, id)
    .all<{ member: string }>()
  const ids = [id, ...members.results.map((r) => r.member)]
  if (message.op === "prepare") {
    for (const { member } of members.results) await erase(member)
  } else {
    const values = JSON.stringify(ids)
    await db.batch([
      db
        .prepare("DELETE FROM profiles WHERE scope=? AND subject IN (SELECT value FROM json_each(?))")
        .bind(key, values),
      db.prepare("DELETE FROM identity_claims WHERE scope=? AND owner=?").bind(key, id),
      db
        .prepare(
          `UPDATE append_log SET kind='redacted',logical_id='redacted',body='{}',epoch=epoch+1
        WHERE scope=? AND kind <> 'denial' AND json_extract(body,'$.distinct_id') IN (SELECT value FROM json_each(?))`,
        )
        .bind(key, values),
      db.prepare("UPDATE append_cursors SET manifest=NULL,lease_until=0 WHERE scope=?").bind(key),
    ])
  }
  return { ids }
}

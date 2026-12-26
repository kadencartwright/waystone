import { Effect } from "effect"
import { inProcess } from "@waystone/alchemy-product/Server"
import { Exposure, observationWindow } from "@waystone/alchemy-product/Experiments"
import { projectHits, projection } from "@waystone/alchemy-product/Audiences"
import { Management, ReviewGate } from "@waystone/alchemy-product/ReviewGate"
import { relay } from "@waystone/alchemy-product/Domain/Governance"
import {
  CheckoutPaid,
  CheckoutShown,
  OrderPaid,
  buyers,
  initial,
  promotion,
  regulars,
  windows,
} from "./product.ts"

async function snapshot(db: D1Database) {
  // Pin the first release so editing the declaration cannot silently re-bucket shoppers.
  let row = await db
    .prepare("SELECT version,config FROM releases ORDER BY version DESC LIMIT 1")
    .first<{ version: number; config: string }>()
  if (!row) {
    await db
      .prepare("INSERT OR IGNORE INTO releases VALUES ('shop',1,NULL,?,'Pilot')")
      .bind(JSON.stringify(initial))
      .run()
    row = await db
      .prepare("SELECT version,config FROM releases ORDER BY version DESC LIMIT 1")
      .first<{ version: number; config: string }>()
  }
  return { version: row!.version, config: JSON.parse(row!.config) }
}

// A local Management adapter keeps ReviewGate and the approval relay on the same database.
async function propose(db: D1Database) {
  const revision = await db
    .prepare("SELECT evidence_revision FROM experiments")
    .first<number>("evidence_revision")
  const pilot = await db.prepare("SELECT config FROM releases WHERE version=1").first<string>("config")
  const { proposal, target } = promotion(revision!, JSON.parse(pilot!))
  const management = Management.of({
    request: <T>(_target: unknown, path: string, write?: { requestKey?: string }) =>
      Effect.promise(async () => {
        if (path === "config" && !write) return (await snapshot(db)) as T
        if (path !== "reviews" || !write?.requestKey) throw Error("Expected review")
        const id = write.requestKey + "-" + revision
        await db
          .prepare(`INSERT OR IGNORE INTO reviews VALUES ('shop',?,'editor',?,'pending',?,?,?,NULL)`)
          .bind(id, target.version, proposal.evidence, target.configJson, target.message)
          .run()
        return { id } as T
      }),
  })
  return Effect.runPromise(ReviewGate.reconcile(target).pipe(Effect.provideService(Management, management)))
}

async function approve(db: D1Database, id: string, reviewer: string) {
  const evidence = await db
    .prepare("SELECT evidence FROM reviews WHERE id=?")
    .bind(id)
    .first<string>("evidence")
  if (!evidence || !["editor", "peer"].includes(reviewer))
    return new Response("Unknown review or reviewer", { status: 400 })
  const { fence } = JSON.parse(evidence)
  try {
    const receipt = await relay(
      db,
      {
        env: "shop",
        id,
        author: "editor",
        reviewer,
        version: 1,
        evidence,
        fence,
        audiences: [],
      },
      [
        db.prepare("UPDATE reviews SET status='approved',decided_id=? WHERE id=?").bind(reviewer, id),
        db
          .prepare("INSERT INTO releases SELECT env,version+1,id,config,message FROM reviews WHERE id=?")
          .bind(id),
      ],
    )
    return Response.json(receipt)
  } catch (error) {
    if (String(error).includes("review_mismatch")) return new Response("Review conflict", { status: 409 })
    throw error
  }
}

export async function checkout(request: Request, db: D1Database, now = Date.now(), maintenance = false) {
  const { pathname, searchParams } = new URL(request.url)
  const shopper = searchParams.get("shopper")?.trim()
  const current = await snapshot(db)
  const sql = (query: string) => db.prepare(query)
  if (request.method === "GET" && pathname === "/report") {
    return Response.json(
      await sql(`SELECT (SELECT count(*) FROM evaluations) evaluations,
      count(*) enrollments, (${buyers.count}) buyers, count(converted) credited FROM enrollments`).first(),
    )
  }
  if (request.method !== "POST") return new Response("POST required", { status: 405 })
  if (pathname === "/propose") {
    return Response.json(await propose(db))
  }
  if (pathname === "/approve")
    return approve(db, searchParams.get("id") ?? "", searchParams.get("reviewer") ?? "")
  if (!shopper) return new Response("Missing shopper", { status: 400 })

  const { version, decisions } = inProcess(current).evaluate({ id: shopper, attributes: { maintenance } })
  const decision = decisions.checkout_flow
  if (pathname === "/checkout") {
    if (decisions.pause_checkout.value) return new Response("Maintenance", { status: 503 })
    const view = crypto.randomUUID()
    await sql("INSERT INTO evaluations VALUES (?,?,?,?)").bind(view, shopper, version, decision.variant).run()
    const refs = await sql(`SELECT ${projection} FROM (SELECT 'shop' env,?2 subject) s`)
      .bind(now, shopper)
      .first<string>("refs")
    return Response.json({
      view,
      version,
      variant: decision.variant,
      eligible: !!decision.experiment,
      audiences: JSON.parse(refs!),
    })
  }

  if (pathname === "/render") {
    const view = searchParams.get("view") ?? ""
    const variant = searchParams.get("variant")
    const saved = await sql("SELECT version FROM evaluations WHERE id=? AND shopper=? AND variant=?")
      .bind(view, shopper, variant)
      .first<number>("version")
    if (!saved || !variant) return new Response("Unknown view", { status: 409 })
    const shown = CheckoutShown.parse({ variant })
    const receipt = Exposure.rendered(
      {
        ...decision,
        version: saved,
        verifiedVersion: version,
        renderedVariant: String(shown.variant),
      },
      view,
    )
    if (!receipt) return new Response("Ineligible or stale view", { status: 409 })
    const enrolled = await sql(`INSERT OR IGNORE INTO enrollments(unit,variant,first_ms)
      SELECT ?,?,? WHERE COALESCE((SELECT MAX(version) FROM releases),1)=?`)
      .bind(receipt.unit, receipt.variant, now, version)
      .run()
    if (!enrolled.meta.changes && (await snapshot(db)).version !== version)
      return new Response("Stale view", { status: 409 })
    return Response.json(receipt)
  }

  if (pathname === "/start" || pathname === "/purchase") {
    const start = pathname === "/start"
    const orderId = searchParams.get("orderId")?.trim()
    if (!start && !orderId) return new Response("Missing orderId", { status: 400 })
    const { eligibility, params } = observationWindow(windows, start, now)
    const column = start ? "activated_ms" : "converted"
    const writes: D1PreparedStatement[] = []
    const receipt = crypto.randomUUID()
    if (!start) {
      const event = CheckoutPaid.project(OrderPaid.make({ shopper, orderId: orderId! }), now)
      writes.push(
        sql("INSERT OR IGNORE INTO events VALUES (?,?,?,?,?,?)").bind(
          event.uuid,
          event.subject,
          event.name,
          CheckoutPaid.source,
          event.at,
          receipt,
        ),
        sql("INSERT OR IGNORE INTO audiences VALUES ('shop','regulars@1','rolling',?,?,?,0,?,NULL)").bind(
          regulars.event,
          regulars.minCount,
          regulars.windowMs,
          Number.MAX_SAFE_INTEGER,
        ),
        ...projectHits(db, "shop", shopper, event.uuid, event.name, now, now),
      )
    }
    // Only the first insert of an order may receive credit, even if activation happens later.
    writes.push(
      sql(`UPDATE enrollments AS e SET ${column}=? WHERE unit=? AND ${column} IS NULL
      AND ${eligibility} ${start ? "" : "AND EXISTS (SELECT 1 FROM events WHERE uuid=? AND receipt=?)"}`).bind(
        start ? now : orderId,
        shopper,
        ...params,
        ...(start ? [] : [orderId, receipt]),
      ),
    )
    return Response.json({ recorded: (await db.batch(writes)).at(-1)!.meta.changes === 1 })
  }
  return new Response("Unknown endpoint", { status: 404 })
}

export default {
  fetch: (request: Request, env: { DB: D1Database; MAINTENANCE?: string }) =>
    checkout(request, env.DB, Date.now(), env.MAINTENANCE === "true"),
}

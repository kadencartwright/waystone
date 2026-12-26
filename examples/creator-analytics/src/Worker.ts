import { DashboardEmbedView } from "@waystone/alchemy-product/Charts"
import { createProduct, creators, type Creator } from "./product.ts"

type Product = Awaited<ReturnType<typeof createProduct>>
const headers = { "cache-control": "no-store", "referrer-policy": "no-referrer" }
const json = (value: unknown, status = 200) => Response.json(value, { status, headers })
const forbidden = () => json({ error: "Forbidden" }, 403)
const html = (body: string) =>
  new Response(
    `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>Creator analytics</title>
<style>body{max-width:46rem;margin:8vh auto;padding:1rem;font:18px system-ui;color:#152f48;background:#f4f8fb}
figure,form{background:white;padding:1.5rem;margin:1rem 0;border-radius:1rem}button{font:inherit;padding:.5rem 1rem}</style>
${body}`,
    { headers: { ...headers, "content-type": "text/html; charset=utf-8" } },
  )

export function worker(product: Product) {
  const sessions = new Map<string, Creator>()
  return {
    async fetch(request: Request) {
      const { pathname, searchParams: params } = new URL(request.url)
      const post = request.method === "POST"
      const tenant = creators.find((t) => t === params.get("tenant"))
      if (pathname === "/")
        return html(`<h1>Creator analytics</h1>
        ${creators.map((t) => `<form method="post" action="/session?tenant=${t}"><button>Open ${t} studio</button></form>`).join("")}`)
      if (pathname === "/session" && post && tenant) {
        // Local demo login. In production, resolve membership from your identity provider.
        const id = crypto.randomUUID()
        sessions.set(id, tenant)
        return new Response(null, {
          status: 303,
          headers: {
            ...headers,
            location: "/studio",
            "set-cookie": "creator=" + id + "; Path=/; HttpOnly; SameSite=Strict",
          },
        })
      }
      if (pathname === "/embed" && tenant) {
        const answer = await product
          .embed(tenant, params.get("series") ?? "", {
            expiry: Number(params.get("expiry")),
            signature: params.get("signature") ?? "",
          })
          .catch(() => null)
        if (!answer) return forbidden()
        if (answer.status !== "ok") return json(answer, 503)
        return html(`<h1>${tenant} studio</h1><p>Last seven complete days · America/Chicago</p>
          ${DashboardEmbedView([{ title: "Daily unique listeners", kind: "trend", data: answer.value }])}
          <p>Yesterday · ${answer.value.at(-1)!.value} listeners</p>`)
      }
      const session = sessions.get(
        request.headers.get("cookie")?.match(/(?:^|; *)creator=([^;]+)/)?.[1] ?? "",
      )
      if (!session) return forbidden()
      if (pathname === "/studio" || (pathname === "/grant" && post)) {
        const grant = await product.issue(session)
        const url =
          "/embed?" +
          new URLSearchParams({
            tenant: session,
            series: "weekly",
            expiry: String(grant.expiry),
            signature: grant.signature,
          })
        return pathname === "/studio"
          ? new Response(null, { status: 303, headers: { ...headers, location: url } })
          : json({ url })
      }
      if (pathname === "/listeners") {
        const answer = await product
          .listeners(session, params.get("tenant") ?? session, params.get("series") ?? "weekly")
          .catch(() => null)
        return answer ? json(answer, answer.status === "ok" ? 200 : 503) : forbidden()
      }
      if (post && (pathname === "/digest" || pathname === "/alert")) {
        const status = await product
          .tick(session, pathname === "/digest" ? "digest" : "alert")
          .catch(() => "unavailable")
        return json({ status }, status === "forbidden" ? 403 : status === "unavailable" ? 503 : 200)
      }
      if (post && pathname === "/revoke") {
        product.revoke(session)
        return json({ revoked: true })
      }
      return json({ error: "Not found" }, 404)
    },
    async scheduled() {
      const failures: unknown[] = []
      for (const tenant of creators) {
        for (const kind of ["alert", "digest"] as const) {
          try {
            await product.tick(tenant, kind)
          } catch (error) {
            failures.push(error)
          }
        }
      }
      if (failures.length) throw new AggregateError(failures, "Creator delivery failed")
    },
  }
}

let instance: Promise<ReturnType<typeof worker>> | undefined
const app = () => (instance ??= createProduct().then(worker))
export default {
  async fetch(request: Request) {
    return (await app()).fetch(request)
  },
  async scheduled() {
    await (await app()).scheduled()
  },
}

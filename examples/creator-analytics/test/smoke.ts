import assert from "node:assert/strict"
import { createProduct } from "../src/product.ts"
import { worker } from "../src/Worker.ts"

const product = await createProduct({ now: () => Date.parse("2026-03-09T12:00Z") })
const app = worker(product)
const get = (path: string, cookie = "", method = "GET") =>
  app.fetch(new Request("http://localhost" + path, { method, headers: { cookie } }))
const login = await get("/session?tenant=north", "", "POST")
assert.equal(login.status, 303)
const cookie = login.headers.get("set-cookie")!.split(";")[0]
const post = (path: string) => get(path, cookie, "POST")
const { url } = (await (await post("/grant")).json()) as { url: string }
const page = await (await get(url)).text()
assert.match(page, /<svg/)
assert.match(page, / · 0<\/title>/)
const reads = product.cache.reads
assert.equal((await get(url.replace("north", "south"))).status, 403)
assert.equal((await get("/listeners?tenant=south", cookie)).status, 403)
assert.equal((await post("/revoke")).status, 200)
assert.equal((await get(url)).status, 403)
assert.equal(product.cache.reads, reads)
const answer = (await (await get("/listeners", cookie)).json()) as { value: { value: number }[] }
assert.deepEqual(
  answer.value.map((row) => row.value),
  [4, 6, 0, 5, 7, 8, 2],
)
for (const route of ["/alert", "/digest"]) {
  assert.deepEqual(await (await post(route)).json(), { status: "sent" })
  assert.deepEqual(await (await post(route)).json(), { status: "duplicate" })
}
assert.equal(product.outbox.messages.size, 2)
console.log(
  "PASS session, signed SVG, tenant isolation, revocation, seven daily counts, alert and weekly digest",
)

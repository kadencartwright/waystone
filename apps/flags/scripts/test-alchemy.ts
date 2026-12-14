import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { randomUUID } from "node:crypto"
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert/strict"
import { local } from "./local.ts"

const token = randomUUID()
const runtime = await local({ admin: token, secret: randomUUID() })
const dir = await mkdtemp(join(tmpdir(), "flagstone-test-"))
const stage = "test" + randomUUID().slice(0, 8)
try {
  const origin = (await runtime.ready).origin
  const endpoint = origin + "/v1/staging/"
  const api = async (path: string, body?: unknown) => {
    const response = await fetch(endpoint + path, {
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      method: body ? "PUT" : "GET",
      body: body ? JSON.stringify(body) : undefined,
    })
    assert(response.ok)
    return (await response.json()) as { version: number; reviews: { id: string; state: string }[] }
  }
  const file = join(dir, "release.json")
  const spec = JSON.parse(await readFile("examples/release.json", "utf8"))
  const apply = async () => {
    await writeFile(file, JSON.stringify(spec))
    const { stdout, stderr } = await promisify(execFile)(
      "alchemy",
      ["deploy", "alchemy.flags.local.ts", "--stage", stage, "--no-input", "--yes"],
      {
        env: { ...process.env, FLAGSTONE_ORIGIN: origin, FLAGSTONE_TOKEN: token, FLAGSTONE_RELEASE: file },
        timeout: 45000,
      },
    )
    assert(!(stdout + stderr).includes(token))
  }
  await apply()
  assert.equal((await api("config")).version, 1)
  await apply()
  assert.equal((await api("config")).version, 1)
  spec.config.flags[0].enabled = false
  await assert.rejects(apply, /Expected v0|Rebase the release/)
  assert.equal((await api("config")).version, 1)
  spec.version = 1
  await apply()
  assert.equal((await api("config")).version, 2)
  await api("policy", { requireApproval: true })
  spec.review = true
  spec.version = 2
  spec.config.flags[0].enabled = true
  await apply()
  await apply()
  assert.equal((await api("config")).version, 2)
  const { reviews } = await api("reviews")
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0].state, "pending")
  console.log(
    "Alchemy applied revisions, skipped duplicate publishes and reviews, and rejected stale desired state.",
  )
} finally {
  await runtime.dispose()
  await rm(dir, { recursive: true, force: true })
}

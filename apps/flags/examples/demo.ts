// Local smoke test. Never send the dev credential or synthetic events off this machine.
import { createClient, variablesFor } from "@waystone/server"
import { sampleConfig, sampleContext } from "@waystone/core/sample"

const origin = "http://localhost:1337"
const environment = "demo"
const base = origin + "/v1/" + environment + "/"
const headers = {
  Authorization: "Bearer " + process.env.FLAGSTONE_LOCAL_ADMIN,
  "Content-Type": "application/json",
}
async function admin(path: string, body?: unknown) {
  const response = await fetch(base + path, {
    headers,
    redirect: "error",
    ...(body === undefined ? {} : { method: "PUT", body: JSON.stringify(body) }),
  })
  if (!response.ok) throw new Error(await response.text())
  return response
}
const current = (await (await admin("config")).json()) as { version: number }
if (!current.version) await admin("config", { version: 0, config: sampleConfig, message: "Sample release" })
const { key } = (await (await admin("key")).json()) as { key: string }
const flags = createClient({ origin, environment, key })
await flags.refresh()
const evaluation = flags.local(sampleContext, { explain: true })
const { decisions } = evaluation
console.log(decisions)
const offer = variablesFor(evaluation)
console.log({
  label: offer.variableValue("checkout-label", "Subscribe"),
  days: offer.variableValue("trial-days", 0),
  badge: offer.variable("show-badge", false),
  style: offer.variableValue("badge-style", {}),
})
const search = decisions["search-layout"]
if (search?.experiment === "search-layout-v1" && search.unit) {
  const exposed = await flags.expose("search-layout", sampleContext, search)
  // In a real application, call track only when the action happens.
  const converted = await flags.track(search.experiment, "task-completed", search.unit)
  console.log({ newExposure: exposed, newConversion: converted })
  console.log(await (await admin("experiments/" + search.experiment)).json())
}

import type { SendClient, SendEmailMessage } from "@alchemy.run/cloudflare/Email/Send"
import { deliveryId, evaluateAlert, type AlertRule, type AlertState } from "./internal/delivery.ts"
import type { Result } from "./internal/studio.ts"
export * from "./internal/delivery.ts"

export type Delivery = { id: string; result: Result }
export type Transport = (message: Delivery) => Promise<void>
export type DeliveryState = AlertState & { occurrence: number; pending?: Delivery }
type Options = {
  id: string
  allowed: () => Promise<boolean>
  sample: () => Promise<Result>
  send: Transport
  // A scheduler must serialize ticks for a subscription. Persist before sending.
  store?: { load: () => Promise<DeliveryState | undefined>; save: (state: DeliveryState) => Promise<void> }
}
function schedule(config: Options, rule?: AlertRule) {
  let state: DeliveryState = { history: [], firing: false, occurrence: -1 }
  async function save(next: DeliveryState) {
    await config.store?.save(next)
    state = next
  }
  async function tick(occurrence: number) {
    if (!Number.isSafeInteger(occurrence) || occurrence < 0) throw Error("Invalid occurrence")
    state = (await config.store?.load()) ?? state
    if (!state.pending) {
      if (occurrence <= state.occurrence) return "duplicate"
      if (!(await config.allowed())) return "forbidden"
      const result = await config.sample()
      if (result.stale || result.truncated || result.ignored?.length) throw Error("No complete sample")
      const evaluation = rule ? evaluateAlert(rule, result, state) : undefined
      const pending =
        evaluation?.notify === false ? undefined : { id: deliveryId({ id: config.id, occurrence }), result }
      await save({ ...(evaluation?.state ?? state), occurrence, pending })
    }
    const { pending, ...next } = state
    if (!pending) return "quiet"
    if (!(await config.allowed())) return "forbidden"
    await config.send(structuredClone(pending))
    await save(next)
    return "sent"
  }
  let tail = Promise.resolve()
  return {
    get state() {
      return structuredClone(state)
    },
    tick(occurrence: number) {
      const run = tail.then(() => tick(occurrence))
      tail = run.then(
        () => {},
        () => {},
      )
      return run
    },
  }
}
export const InsightAlert = {
  define: (config: Options & { rule: AlertRule }) => schedule(config, config.rule),
}
export const DashboardDigest = { define: (config: Options) => schedule(config) }
export const Transport = {
  outbox() {
    const messages = new Map<string, Delivery>()
    return {
      messages,
      send: async (message: Delivery) => {
        messages.set(message.id, message)
      },
    }
  },
  email(
    client: Pick<SendClient, "send">,
    run: (effect: ReturnType<SendClient["send"]>) => Promise<unknown>,
    address: Pick<SendEmailMessage, "from" | "to" | "subject">,
  ): Transport {
    return async ({ id, result }) => {
      await run(
        client.send({ ...address, text: JSON.stringify(result.rows), headers: { "X-Delivery-Id": id } }),
      )
    }
  },
  webhook(url: string, post = fetch): Transport {
    return async (message) => {
      const response = await post(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": message.id },
        body: JSON.stringify(message),
        redirect: "error",
      })
      if (!response.ok) throw Error("Webhook delivery failed")
    }
  },
}

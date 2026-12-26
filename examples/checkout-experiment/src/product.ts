import * as Domain from "@alchemy.run/domain"
import * as S from "effect/Schema"
import { ProductEvent } from "@waystone/alchemy-product/Events"
import { Metric } from "@waystone/alchemy-product/Metrics"
import { Audience } from "@waystone/alchemy-product/Audiences"
import { Study } from "@waystone/alchemy-product/Experiments"
import { Flag } from "@waystone/alchemy-product/Flags"
import { Flagship } from "@waystone/alchemy-product/Cloudflare/Flagship"
import { Release } from "@waystone/alchemy-product/Domain/Governance"
import { properties } from "@waystone/alchemy-product/ReviewGate"

export class OrderPaid extends Domain.Event("OrderPaid", {
  shopper: S.NonEmptyString,
  orderId: S.NonEmptyString,
}) {}

// Domain events become trusted server outcomes. Keep the order ID as the retry key.
export const CheckoutPaid = {
  name: OrderPaid.tag,
  source: "server" as const,
  project: ProductEvent.from(OrderPaid, {
    tenant: () => "shop",
    subject: (e) => e.shopper,
    id: (e) => e.orderId,
    allow: [],
  }),
}
export const CheckoutShown = ProductEvent.browser("CheckoutShown", { variant: S.NonEmptyString })
export const buyers = Metric.people(CheckoutPaid, { key: "buyers", revision: 1, within: 24 })
export const regulars = Audience.atLeast(3, CheckoutPaid).within(7 * 24)

export const study = Study.define({
  id: "checkout_v1",
  control: "control",
  minPerArm: 100,
  primary: {
    key: buyers.definition.key,
    definition: buyers.definition,
    direction: "increase",
    threshold: 0.02,
  },
  windowHours: buyers.spec.windowHours,
  measurement: {
    exposure: "shown",
    activation: "started",
    outcomes: { buyers: "paid" },
    latenessMinutes: 5,
  },
})
export const windows = Study.window(Study.fromExperiment(study))
export const flow = Flag.define({
  key: "checkout_flow",
  enabled: true,
  fallback: study.control,
  salt: "checkout_v1",
  variants: Flag.variants(
    { key: "control", value: "multi-step", weight: 5000 },
    { key: "treatment", value: "one-page", weight: 5000 },
  ),
  rules: [{ name: "pilot", when: { all: [] }, rollout: 6000 }],
  experiment: study,
})
export const killSwitch = Flag.define({
  key: "pause_checkout",
  enabled: true,
  fallback: "off",
  variants: Flag.variants({ key: "off", value: false, weight: 10000 }, { key: "on", value: true, weight: 0 }),
  rules: [
    { name: "maintenance", when: { path: "attributes.maintenance", op: "eq", value: true }, variant: "on" },
  ],
})
export const fastPath = (appId: string) => Flagship.compile(appId, killSwitch)

export const initial = Flag.plan({
  segments: {},
  flags: [flow, killSwitch],
  events: {
    shown: { event: CheckoutShown.name, source: "browser" },
    started: { event: "CheckoutStarted", source: "server" },
    paid: buyers.spec.rule,
  },
})

export function promotion(revision: number, pilot: typeof initial) {
  const flag = pilot.flags.find((f) => f.key === flow.key)!
  const study = flag.experiment!
  const fence = { id: study.id, revision, cutoff: null }
  const proposal = Release.propose({ experiment: study, fence }).requireIndependentReview()
  const target = properties("http://localhost", {
    environment: "shop",
    version: 1,
    review: true,
    message: "Promote one-page checkout",
    config: { ...pilot, flags: pilot.flags.map((f) => (f === flag ? Flag.promote(f, "treatment") : f)) },
  })
  return { proposal, target }
}

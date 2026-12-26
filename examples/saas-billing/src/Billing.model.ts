import * as Domain from "@alchemy.run/domain";
import {
  ProjectRegistry,
  RecentEvents,
} from "@waystone/alchemy-product/Domain/ProjectControl";
import * as Effect from "effect/Effect";
import * as S from "effect/Schema";

const fields = {
  orderId: S.String,
  tenantId: S.String,
  customerId: S.String,
  plan: S.String,
  amountCents: S.Int,
  cardLast4: S.String,
  billingNote: S.String,
};
export class OrderPaid extends Domain.Event("OrderPaid", fields) {}
export class Pay extends Domain.Command("Pay", {
  input: fields,
  events: [OrderPaid],
}) {}
export class Order extends Domain.Aggregate("Order", {
  id: S.String,
  state: S.Boolean,
  initial: false,
  commands: [Pay],
  keyOf: (c) => JSON.stringify([c.tenantId, c.orderId]),
  decide: {
    Pay: (paid, c) =>
      Effect.succeed(
        paid
          ? []
          : [
              new OrderPaid({
                orderId: c.orderId,
                tenantId: c.tenantId,
                customerId: c.customerId,
                plan: c.plan,
                cardLast4: c.cardLast4,
                amountCents: c.amountCents,
                billingNote: c.billingNote,
              }),
            ],
      ),
  },
  evolve: { OrderPaid: () => true },
}) {}
export class Payments extends Domain.Projection("Payments", {
  from: [Order],
  key: Order,
  on: [OrderPaid],
}) {}
export class Billing extends Domain.Model("Billing", {
  aggregates: [ProjectRegistry, Order],
  projections: [Payments],
  queries: [RecentEvents],
}) {}
export class BillingApi extends Domain.Api("ProductApi", {
  model: Billing,
  commands: [],
  queries: ["RecentEvents"],
  views: [],
  streams: [],
}) {}

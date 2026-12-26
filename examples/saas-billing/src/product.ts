import { Identity, ProductEvent } from "@waystone/alchemy-product";
import { define } from "@waystone/alchemy-product/Cloudflare";
import { renderTrendSvg } from "@waystone/alchemy-product/Charts";
import { Insight } from "@waystone/alchemy-product/Insights";
import {
  AnalyticsEndpoint,
  QueryCache,
  WarehouseSource,
  type Coverage,
  type StripeEvent,
} from "@waystone/alchemy-product/Warehouse";
import * as S from "effect/Schema";
import { OrderPaid } from "./Billing.model.ts";

const ids = Identity.namespaces("customer");
export const customer = ids.customer("42");
export const pricing = ProductEvent.browser("pricing_viewed", {
  plan: S.String,
});
export const product = define({
  project: "billing",
  tenant: "A",
  events: [pricing],
});

// Keep the exported shape narrow even though ProductEvent.from uses Object.fromEntries.
type PublicFields = Pick<OrderPaid, "plan" | "amountCents">;
const allow = [
  "plan",
  "amountCents",
] as const satisfies readonly (keyof PublicFields)[];
const decodePublic = S.decodeUnknownSync(
  S.Struct({ plan: S.String, amountCents: S.Int }),
);
const project = ProductEvent.from(OrderPaid, {
  allow,
  tenant: (e) => e.tenantId,
  subject: (e) => ids.customer(e.customerId),
  id: (e) => e.orderId,
});
export function payment(event: OrderPaid, at: number) {
  const row = project(event, at);
  return {
    ...row,
    properties: decodePublic(row.properties, { onExcessProperty: "error" }),
  };
}
export const funnel = Insight.define({
  kind: "funnel",
  events: [pricing.name, OrderPaid.tag],
  days: 30,
  timezone: "UTC",
});

type Invoice = {
  id: string;
  tenantId: string;
  amount_paid: number;
  day: string;
  deleted?: boolean;
};
export function invoices() {
  const source = WarehouseSource.fromStripe<Invoice>();
  return {
    rows: source.state.rows,
    // Input is a verified, normalized delivery. A void removes the invoice from revenue.
    ingest(event: StripeEvent<Invoice>) {
      if (event.type !== "invoice.paid" && event.type !== "invoice.voided")
        throw Error("Unexpected delivery");
      return source.ingest({
        ...event,
        data: {
          object: {
            ...event.data.object,
            deleted: event.type === "invoice.voided",
          },
        },
      });
    },
  };
}

export const days = ["2026-06-01", "2026-06-02", "2026-06-03"] as const;
export function snapshot() {
  const source = invoices();
  const coverage = new Map<string, Coverage>();
  for (const tenantId of ["A", "B"]) {
    const complete: Coverage = {};
    for (const [index, day] of days.entries()) {
      const id = tenantId + index;
      const amount_paid = (tenantId === "A" ? 2400 : 9900) * (index + 1);
      source.ingest({
        id: "evt_" + id,
        type: "invoice.paid",
        created: Date.parse(day) / 1000,
        data: { object: { id, tenantId, day, amount_paid } },
      });
      complete[day] = "complete";
    }
    coverage.set(tenantId, complete);
  }
  return { source, coverage, dataAt: Date.now() };
}

type Session = { tenantId: string };
const input = S.Struct({ tenantId: S.NonEmptyString });
const output = S.Array(S.Struct({ day: S.String, amountCents: S.Int }));
export function dailyRevenue(
  data: ReturnType<typeof snapshot>,
  cache = new QueryCache(),
) {
  return AnalyticsEndpoint.define({
    name: "daily-revenue",
    input: { parse: S.decodeUnknownSync(input) },
    output: { parse: S.decodeUnknownSync(output) },
    cache,
    maxAgeMs: 60000,
    requireComplete: true,
    calendar: () => ({ from: days[0], through: days[2] }),
    authorize: (session: Session, input: Session) =>
      session.tenantId === input.tenantId
        ? {
            tenant: session.tenantId,
            authScope: "billing",
            revision: 1,
            dataCutoff: data.dataAt,
            privacyRevision: 0,
          }
        : false,
    async query(_, scope) {
      const totals = new Map<string, number>();
      for (const row of data.source.rows.values()) {
        if (row.deleted || row.value.tenantId !== scope.tenant) continue;
        const { day, amount_paid } = row.value;
        totals.set(day, (totals.get(day) ?? 0) + amount_paid);
      }
      const coverage = { ...data.coverage.get(scope.tenant) };
      for (const day of days) if (!totals.has(day)) coverage[day] = "failed";
      return {
        coverage,
        dataAt: data.dataAt,
        value: days.map((day) => ({ day, amountCents: totals.get(day) })),
      };
    },
  });
}

export async function usage(
  endpoint: ReturnType<typeof dailyRevenue>,
  session: Session,
  tenantId: string,
) {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    const answer = await endpoint.read(session, { tenantId });
    if (answer.status !== "ok")
      return Response.json(answer, { status: 503, headers });
    const svg = renderTrendSvg(
      answer.value.map(({ day, amountCents }) => ({
        label: day,
        value: amountCents / 100,
      })),
      "Daily revenue (USD)",
    );
    return Response.json({ ...answer, svg }, { headers });
  } catch (error) {
    const forbidden = error instanceof Error && error.message === "Forbidden";
    return Response.json(
      { status: forbidden ? "forbidden" : "unavailable" },
      { status: forbidden ? 403 : 503, headers },
    );
  }
}

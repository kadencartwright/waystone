import * as S from "effect/Schema";
import {
  DashboardEmbed,
  AnalyticsEndpoint,
  QueryCache,
  type Coverage,
} from "@waystone/alchemy-product/Warehouse";
import {
  DashboardDigest,
  InsightAlert,
  Transport,
  type Delivery,
} from "@waystone/alchemy-product/Delivery";
import { episodes, series, type Row } from "../catalog/content.ts";
const day = 86400000;
const chicago = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "America/Chicago",
});
const label = (n: number) => new Date(n).toISOString().slice(0, 10);
export function calendar(now: number) {
  const today = Date.parse(chicago.format(now));
  const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * day;
  return {
    today,
    monday,
    dates: Array.from({ length: 7 }, (_, i) => label(today - (7 - i) * day)),
  };
}
export function snapshot(rows: Row[], now: number) {
  const coverage: Coverage = Object.fromEntries(
    calendar(now).dates.map((d) => [d, "complete"]),
  );
  return { coverage, rows, dataAt: now };
}
const input = S.Struct({ series: S.String, today: S.Int });
const output = S.Array(S.Struct({ label: S.String, value: S.Int }));
export async function creator(
  data: ReturnType<typeof snapshot>,
  now: () => number,
) {
  const outbox = Transport.outbox();
  const endpoint = AnalyticsEndpoint.define<
    string,
    typeof input.Type,
    typeof output.Type
  >({
    name: "daily-listeners",
    cache: new QueryCache(),
    now,
    maxAgeMs: 1200000,
    requireComplete: true,
    input: { parse: S.decodeUnknownSync(input) },
    output: { parse: S.decodeUnknownSync(output) },
    authorize: (tenant, q) =>
      tenant === q.series && series.some((s) => s === tenant)
        ? {
            tenant,
            authScope: "listeners",
            revision: 1,
            dataCutoff: q.today,
            privacyRevision: 0,
          }
        : false,
    calendar: ({ today }) => ({
      from: label(today - 7 * day),
      through: label(today - day),
    }),
    async query(q) {
      const ids = new Set(
        episodes.filter((e) => e.series === q.series).map((e) => e.id),
      );
      const buckets = new Map<string, Set<string>>();
      for (const r of data.rows)
        if (ids.has(r.episode) && r.name === "EpisodeStarted") {
          const d = chicago.format(r.at);
          if (!buckets.has(d)) buckets.set(d, new Set());
          buckets.get(d)!.add(r.listener);
        }
      return {
        value: calendar(now()).dates.map((label) => ({
          label,
          value: buckets.get(label)?.size ?? 0,
        })),
        coverage: data.coverage,
        dataAt: data.dataAt,
      };
    },
  });
  const read = (tenant: string) =>
    endpoint.read(
      tenant,
      { series: tenant, today: calendar(now()).today },
      true,
    );
  const key = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const epochs = new Map<string, number>();
  const board = DashboardEmbed.define({
    key,
    now,
    epoch: (t) => epochs.get(t) ?? 0,
    read: (v) => read(v.tenant),
  });
  const viewer = (tenant: string) => ({
    tenant,
    boardRevision: 1,
    variables: { series: tenant },
  });
  const jobs = new Map(
    series.map((tenant) => {
      const common = {
        allowed: async () => true,
        async sample() {
          const result = await read(tenant);
          if (result.status !== "ok") throw Error("Incomplete snapshot");
          return {
            columns: ["label", "value"],
            rows: [...result.value],
            cached: false,
            stale: false,
            truncated: false,
            dataAt: result.dataAt,
            executedAt: now(),
          };
        },
        send: (m: Delivery) => outbox.send(m),
      };
      return [
        tenant,
        {
          digest: DashboardDigest.define({ ...common, id: tenant + "-weekly" }),
          alert: InsightAlert.define({
            ...common,
            id: tenant + "-drop",
            rule: {
              column: "value",
              reduction: "last",
              comparison: "below",
              threshold: 25,
            },
          }),
        },
      ];
    }),
  );
  return {
    outbox,
    issue: (s: string) => board.issue(viewer(s), now() + 300000),
    embed: (s: string, grant: { expiry: number; signature: string }) =>
      board.read(grant, viewer(s)),
    revoke: (s: string) => epochs.set(s, (epochs.get(s) ?? 0) + 1),
    tick(s: (typeof series)[number], kind: "digest" | "alert") {
      const c = calendar(now());
      return jobs.get(s)![kind].tick(kind === "digest" ? c.monday : c.today);
    },
  };
}

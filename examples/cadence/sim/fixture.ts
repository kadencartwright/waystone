import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { BasinProviderLocal } from "@alchemy.run/cloudflare/Basin/Local";
import { statement } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { browser } from "@waystone/alchemy-product/Browser";
import { mount } from "@waystone/alchemy-product/Cloudflare/Mount";
import {
  ProductCoordinator,
  type Lake,
} from "@waystone/alchemy-product/Cloudflare/ProductCoordinator";
import { rollingSeconds, schemas } from "@waystone/alchemy-product/Contracts";
import { localDatabase } from "@waystone/alchemy-product/Local";
import { Effect } from "effect";
import { audiences } from "../src/catalog/audiences.ts";
import {
  events,
  activation,
  SubscriptionActivated,
} from "../src/catalog/events.ts";
import { initial } from "../src/catalog/flags.ts";

export const epoch = Date.UTC(2026, 11, 15, 12);
export const roll = rollingSeconds * 1000;
export const verify = roll + 30_000;
export const scope = { project: "cadence", tenant: "cadence" };
export const settings = { ...scope, events, flags: initial, audiences };
export const origin = "https://cadence.invalid";
const directory = new URL(
  "./migrations/",
  import.meta.resolve("@waystone/alchemy-product/package.json"),
);
const migrations = readdirSync(directory)
  .filter((name) => name.endsWith(".sql"))
  .sort()
  .map((name) => readFileSync(new URL(name, directory), "utf8"));

export const paid = (subject: string, id: string, at: number) =>
  activation(
    new SubscriptionActivated({
      listener: subject,
      id,
      plan: "Pro",
      email: "never-export@example.invalid",
      paymentSecret: "never-export",
    }),
    at,
  );

export function fixture(pageSize?: number, delay = roll) {
  let time = epoch,
    alarmAt = Infinity;
  const now = () => time;
  const arm = async (at: number) => {
    alarmAt = Math.min(alarmAt, at);
  };
  const alarm = { arm, wake: () => arm(now()) };
  const db = localDatabase(":memory:", migrations);
  const lake = BasinProviderLocal({ schemas, delay, now });
  // Model the production wait independently from the actual local commit delay.
  const sink: Lake = { ...lake, visibilityDelayMs: verify };
  const build = (tenant = scope.tenant) =>
    ProductCoordinator(
      db,
      { ...scope, tenant },
      sink,
      alarm,
      "repairSweep",
      now,
      pageSize,
      settings,
    );
  let app = build();
  const inspect = async (sql: string, ...args: (number | string)[]) =>
    (await db.batch([statement(sql, ...args)]))[0];
  const pending = async () => {
    const rows = await inspect(
      "SELECT lane, count(*) AS n FROM append_log GROUP BY lane",
    );
    return Object.fromEntries(
      rows.map((r) => [String(r.lane), Number(r.n)]),
    ) as Record<string, number>;
  };
  const advance = async (ms: number) => {
    const end = time + ms;
    assert(ms >= 0 && Number.isFinite(end));
    while (alarmAt <= end) {
      time = Math.max(alarmAt, time);
      alarmAt = Infinity;
      await app.drain();
      assert(alarmAt > time, "alarm must make progress");
    }
    time = end;
  };
  const settle = async () => {
    const start = time;
    for (let i = 0; Number.isFinite(alarmAt); i++) {
      assert(i < 500, "outbox failed to settle");
      await advance(alarmAt - time);
    }
    assert.deepEqual(await pending(), {});
    return time - start;
  };
  function request(subject: string, path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set("origin", origin);
    return mount(
      settings,
      app,
      new Request(origin + path, { ...init, headers }),
      { subject, operator: false, attributes: { persona: "Free" } },
    );
  }
  const client = (
    subject: string,
    send: Parameters<typeof browser>[0] = (path, init) =>
      request(subject, path, init),
  ) => browser(send, now);
  const query = async (sql: string, maxRows = 400) =>
    (await Effect.runPromise(sink.sql.queryBounded(sql, { maxRows }))).rows;
  return {
    db,
    lake,
    sink,
    build,
    now,
    advance,
    settle,
    request,
    client,
    inspect,
    pending,
    query,
    get app() {
      return app;
    },
    restart() {
      app = build();
    },
    [Symbol.dispose]() {
      db.close();
      lake.close();
    },
  };
}
export type Fixture = ReturnType<typeof fixture>;

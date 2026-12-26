// Run with Bun because BasinProviderLocal uses bun:sqlite.
import assert from "node:assert/strict";
import * as Basin from "@alchemy.run/cloudflare/Basin";
import { BasinProviderLocal } from "@alchemy.run/cloudflare/Basin/Local";
import * as D1 from "@alchemy.run/cloudflare/D1";
import * as Workers from "@alchemy.run/cloudflare/Workers";
import { compileForBasin, defaultBasinViewSchema } from "@alchemy.run/ontology/BasinView";
import { LocalFaults } from "@alchemy.run/test/LocalFaults";
import { makeD1Client } from "alchemy/Workers/Workerd/D1";

const db: D1.QueryDatabaseClient = makeD1Client({}, "db");
for (const primitive of [
  Basin.Sql,
  Basin.Channel,
  Basin.CommitBarrier,
  Basin.CatalogHead,
  Basin.checkQuota,
  D1.AppendOutbox,
  db.withSession,
  Workers.BoundedUpload,
  Workers.DemandScheduler,
  LocalFaults,
])
  assert.ok(primitive);
BasinProviderLocal({ schemas: {} }).close();

const schema = {
  ...defaultBasinViewSchema,
  columns: ["message"],
  events: "logs",
  changes: "updates",
  project: "app",
  tenant: "org",
  source: "origin",
  id: "request_id",
  occurred: "sent_at",
  received: "seen_at",
} as const;
const view = { project: "a", tenant: "b", from: 1, uniqueBefore: 2 };
const query = compileForBasin(view, ["message"], schema);
assert.deepEqual(query.problems, []);
assert.match(query.sql, /FROM "logs" WHERE app='a' AND org='b'/);
assert.match(query.sql, /FROM "updates"/);
assert.match(query.sql, /PARTITION BY origin,request_id ORDER BY seen_at,sent_at/);
assert.match(query.sql, /p.request_id=suffix.request_id/);
assert.match(query.sql, /e.sent_at>=1/);
assert.equal(compileForBasin(view, ["message"], { ...schema, events: "bad;" }).sql, "");

const sink: Basin.BarrierSink = {
  batchLimit: 7,
  async send() {},
  async visible() {
    return [];
  },
};
await Basin.CommitBarrier(
  {
    async batch([page]) {
      assert.equal(page.args.at(-1), 7);
      return [[]];
    },
  },
  "scope",
  "lane",
  "reader",
  sink,
  0,
);

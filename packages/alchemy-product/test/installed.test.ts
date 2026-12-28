import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { it } from "@alchemy.run/test";
import { statement } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { BasinProviderLocal } from "@alchemy.run/cloudflare/Basin/Local";
import { Audience } from "../src/Audiences.ts";
import { migrations } from "../src/Cloudflare/Schema.ts";
import { ProductCoordinator } from "../src/Cloudflare/ProductCoordinator.ts";
import { schemas } from "../src/Contracts.ts";
import { localDatabase } from "../src/Local.ts";

it("installs the same operational schema via D1 migrations and local bootstrap", () => {
  const deployed = new Database(":memory:");
  const local = new Database(":memory:");
  const directory = new URL("../migrations/", import.meta.url);
  try {
    const files = readdirSync(directory)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    const [first, ...rest] = files;
    deployed.exec(readFileSync(new URL(first, directory), "utf8"));
    deployed.run(
      "INSERT INTO consent_fences VALUES ('scope','person','analytics',3,'grant')",
    );
    for (const file of rest)
      deployed.exec(readFileSync(new URL(file, directory), "utf8"));
    for (const sql of migrations) local.exec(sql);
    const schema = (db: Database) =>
      db
        .query<{ sql: string }, []>(
          "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name",
        )
        .all()
        .map(({ sql }) => sql.replace(/\s+/g, " ").trim());
    assert.deepEqual(schema(deployed), schema(local));
    assert.deepEqual(
      deployed.query("SELECT revision FROM consent_fences").values(),
      [[3]],
    );
  } finally {
    deployed.close();
    local.close();
  }
});

it("rolls back a trusted receipt and both outboxes when membership fails mid-transaction", async () => {
  const db = localDatabase();
  const lake = BasinProviderLocal({ schemas });
  const event = {
    subject: "listener",
    uuid: "inv1",
    name: "Paid",
    at: 1000,
    source: "domain" as const,
    properties: {},
  };
  const app = ProductCoordinator(
    db,
    { project: "p", tenant: "t" },
    lake,
    { arm: async () => {}, wake: async () => {} },
    "repairSweep",
    () => 1000,
    undefined,
    {
      audiences: [
        {
          key: "paid",
          ...Audience.atLeast(1, "Paid", { source: "domain" }).within(1),
        },
      ],
    },
  );
  const counts = async () =>
    (
      await db.batch([
        statement(`SELECT
    (SELECT count(*) FROM capture_receipts) AS receipts,
    (SELECT count(*) FROM append_log) AS pending,
    (SELECT count(*) FROM audience_hits) AS hits,
    (SELECT count(*) FROM audience_members) AS members`),
      ])
    )[0][0];
  try {
    await app.permission(event.subject, 0, "grant");
    await app.drain();
    await db.batch([
      statement(
        "CREATE TRIGGER fail_projection BEFORE INSERT ON audience_hits BEGIN SELECT RAISE(ABORT, 'projection failed'); END",
      ),
    ]);
    await assert.rejects(app.capture(event), /projection failed/);
    assert.deepEqual(await counts(), {
      receipts: 0,
      pending: 0,
      hits: 0,
      members: 0,
    });
    await db.batch([statement("DROP TRIGGER fail_projection")]);
    const outcomes = await Promise.all([
      app.capture(event),
      app.capture(event),
    ]);
    assert.equal(outcomes.filter((result) => result.realtimeUpdated).length, 1);
    assert.equal(outcomes.filter((result) => result.replay).length, 1);
    assert.deepEqual(await counts(), {
      receipts: 1,
      pending: 2,
      hits: 1,
      members: 1,
    });
    await app.drain();
    assert.equal(await lake.head("events_v1"), "1");
    assert.equal(await lake.head("changes_v1"), "2");
  } finally {
    db.close();
    lake.close();
  }
});

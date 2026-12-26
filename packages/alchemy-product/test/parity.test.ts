import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { BasinProviderLocal, icebergLocal } from "@alchemy.run/cloudflare/Basin/Local";
import { compileForBasin } from "@alchemy.run/ontology/BasinView";
import { it } from "@alchemy.run/test";
import * as Effect from "effect/Effect";
import type { Lake } from "../src/Cloudflare/ProductCoordinator.ts";
import { productBasinViewSchema, schemas, change, type EventRow } from "../src/Contracts.ts";

const scope = { project: "test", tenant: "demo" };
const event = (uuid: string, subject: string, t: number, received = t): EventRow => ({
  project_id: "test",
  tenant_id: "demo",
  uuid,
  subject,
  distinct_id: subject,
  source: "browser",
  is_identified: false,
  event: "visit",
  session_id: "s",
  device_id: subject,
  occurred_at_ms: t,
  received_at_ms: received,
  wire_rev: 1,
  properties_json: "{}",
  payload_digest: uuid + t,
});
const input = [
  event("a", "x", 1),
  event("a", "x", 70, 80),
  event("b", "y", 3),
  event("c", "z", 10, 10),
  event("c", "z", 8, 10),
  event("d", "erased", 4),
];
const link = (id: string, owner: string, version: number) =>
  change(scope, "link", id + version, id, version, 1, { person_id: owner });
const links = [link("x", "person", 1), link("y", "old", 1), link("y", "erased", 2)];
const projection = ["uuid", "person_id", "occurred_at_ms"] as const;
const reference = await Bun.file(new URL("fixtures/reference.sql", import.meta.url)).text();
async function compare(lake: Lake, denied: string[]) {
  const legacy = new Database(":memory:");
  legacy.exec(`ATTACH DATABASE ':memory:' AS waymark;
    CREATE TABLE waymark.events(project_id,source,subject,uuid,event,distinct_id,is_identified,session_id,device_id,occurred_at_ms,received_at_ms,properties_json);
    CREATE TABLE waymark.links(project_id,distinct_id,person_id,version,is_identified);
    CREATE TABLE waymark.denials(project_id,distinct_id,reason,denied,revision,at_ms);`);
  for (const e of input)
    legacy.run("INSERT INTO waymark.events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", [
      e.project_id,
      e.source,
      e.subject,
      e.uuid,
      e.event,
      e.distinct_id,
      0,
      e.session_id,
      e.device_id,
      e.occurred_at_ms,
      e.received_at_ms,
      e.properties_json,
    ]);
  for (const l of links)
    legacy.run("INSERT INTO waymark.links VALUES('test',?,?,?,1)", [
      l.distinct_id,
      l.person_id,
      l.version,
    ]);
  for (const id of denied)
    legacy.run("INSERT INTO waymark.denials VALUES('test',?,'erasure',1,1,0)", [id]);
  const expected = legacy
    .query<{ uuid: string; person_id: string; occurred_at_ms: number }, []>(reference)
    .all();
  legacy.close();
  await lake.send("events_v1", [
    ...input,
    { ...event("a", "pollution", 0), tenant_id: "other" },
    { ...event("extra", "x", 1), project_id: "other" },
  ]);
  await lake.send("changes_v1", [
    ...links,
    { ...link("x", "wrong", 99), tenant_id: "other" },
    ...denied.map((id) =>
      change(scope, "denial", id, id, 1, 0, { denied: true, denial_reason: "erase" }),
    ),
  ]);
  // Wait for the optional asynchronous Iceberg process to commit both tables.
  for (const table of ["events_v1", "changes_v1"] as const) {
    for (let i = 0; lake.head && (await lake.head(table)) === "0" && i < 100; i++)
      await Bun.sleep(30);
  }
  for (const inline of [undefined, denied]) {
    const query = compileForBasin(
      { ...scope, namespace: "product", denials: inline },
      projection,
      productBasinViewSchema,
    );
    assert.deepEqual(query.problems, []);
    const actual = await Effect.runPromise(
      lake.sql.queryBounded(query.sql, { maxRows: 20, orderBy: [{ column: "uuid" }] }),
    );
    assert.deepEqual(actual.rows, expected);
  }
  const window = compileForBasin(
    { ...scope, namespace: "product", from: 50, uniqueBefore: 2 },
    projection,
    productBasinViewSchema,
  );
  assert.deepEqual(
    (await Effect.runPromise(lake.sql.queryBounded(window.sql, { maxRows: 20 }))).rows,
    [],
  );
}
const denials = (n: number) =>
  Array.from({ length: n }, (_, i) => (i === 0 ? "erased" : "blocked" + i));
for (const n of [0, 64, 65])
  it(
    "matches Waystone on delayed duplicates, links, tenant scope and " + n + " denials",
    async () => {
      const db = BasinProviderLocal({ schemas });
      try {
        await compare(db, denials(n));
      } finally {
        db.close();
      }
    },
  );
it("prunes unused joins and refuses unsupported shapes", async () => {
  const q = compileForBasin({ ...scope, denials: [] }, ["event"], productBasinViewSchema);
  assert(!q.sql.includes("changes_v1"));
  assert(
    compileForBasin({ ...scope, namespace: "invalid name" }, ["event"], productBasinViewSchema)
      .problems.length,
  );
  const db = BasinProviderLocal({ schemas });
  try {
    await assert.rejects(
      Effect.runPromise(db.sql.queryBounded("select json_get_str('{}','x')", { maxRows: 1 })),
    );
  } finally {
    db.close();
  }
});
if (process.env.TEST_ICEBERG === "1")
  it("matches the same reference on real PyIceberg + DataFusion", async () => {
    const directory = mkdtempSync("/tmp/product-iceberg-");
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const lake = yield* icebergLocal({ schemas, directory, delay: 50 });
            yield* Effect.promise(() => compare(lake, denials(65)));
          }),
        ),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

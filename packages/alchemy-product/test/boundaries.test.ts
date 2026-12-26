import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkChannel, Router } from "@alchemy.run/cloudflare/Basin/Channel";
import { complete, CommitBarrier } from "@alchemy.run/cloudflare/Basin/CommitBarrier";
import { BasinProviderLocal } from "@alchemy.run/cloudflare/Basin/Local";
import { checkQuota } from "@alchemy.run/cloudflare/Basin/Quota";
import { makeSql } from "@alchemy.run/cloudflare/Basin/Sql";
import { AppendOutbox, statement } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { packed } from "@alchemy.run/cloudflare/Pipelines/Batch";
import type { Pipeline } from "@alchemy.run/cloudflare/Pipelines/Pipeline";
import { BoundedUpload } from "@alchemy.run/cloudflare/Workers/BoundedUpload";
import { DemandScheduler } from "@alchemy.run/cloudflare/Workers/DemandScheduler";
import { it } from "@alchemy.run/test";
import { localFaults } from "@alchemy.run/test/LocalFaults";
import * as Output from "alchemy/Output";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { makeD1Client } from "alchemy/Workers/Workerd/D1";
import * as E from "effect/Effect";
import * as S from "effect/Schema";
import { ProductCoordinator } from "../src/Cloudflare/ProductCoordinator.ts";
import { assets } from "../src/Cloudflare/Stack.ts";
import { schemas, reduceTraits, foldLinks } from "../src/index.ts";
import { localDatabase } from "../src/Local.ts";

const catalog = { accountId: "a", bucketName: "b", name: "a_b" };
it("detects silent 500-row caps, explicit truncation, partial reads, and missing metrics", async () => {
  for (const limit of [499, 500, 501]) {
    const client = makeSql(catalog, async (_, q) => {
      assert.match(q, /LIMIT 501$/);
      return Response.json({
        success: true,
        result: {
          rows: Array.from({ length: limit }, () => ({ id: 0 })),
          metrics: { rows_read: limit },
        },
      });
    });
    const result = E.runPromise(client.queryBounded("SELECT * FROM t", { maxRows: 500 }));
    if (limit === 499)
      assert.deepEqual((await result).usage, { bytesScanned: undefined, rowsRead: 499 });
    else await assert.rejects(result, { reason: "incomplete" });
  }
  const client = makeSql(catalog, async () =>
    Response.json({ success: true, result: { rows: [{ x: 1 }], truncated: true } }),
  );
  await assert.rejects(E.runPromise(client.queryBounded("select 1", { maxRows: 2 })), {
    reason: "incomplete",
  });
  assert.equal((await E.runPromise(client.sample("select 1", { maxRows: 2 }))).kind, "sample");
});
it("bounds streamed SQL bodies and aborts stalled reads without leaking SQL", async () => {
  const faults = localFaults();
  faults.inject("interrupted");
  let cancelled = false;
  for (const response of [
    new Response("x".repeat(4194305)),
    faults.response("private"),
    new Response("{}"),
    Response.json({ success: true, result: { rows: [null] } }),
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    ),
  ]) {
    await assert.rejects(
      E.runPromise(
        makeSql(catalog, async () => response).queryBounded("SELECT 'private'", {
          maxRows: 1,
          timeout: 80,
        }),
      ),
      (e: Error) => !e.message.includes("private"),
    );
  }
  assert(cancelled);
});
it("bounds expanded and compressed uploads, cancels rejected streams and validates UTF-8", async () => {
  const upload = (body: BodyInit, encoding = "identity") =>
    new Request("http://localhost/", {
      method: "POST",
      headers: { "content-encoding": encoding },
      body,
    });
  assert.equal(await E.runPromise(BoundedUpload(upload(Bun.gzipSync("ok"), "gzip"))), "ok");
  await assert.rejects(
    E.runPromise(BoundedUpload(upload(Bun.gzipSync("x".repeat(2 ** 21)), "gzip"))),
    { status: 413 },
  );
  await assert.rejects(E.runPromise(BoundedUpload(upload(new Uint8Array([255])))), { status: 400 });
  let closed = false;
  await assert.rejects(
    E.runPromise(
      BoundedUpload(
        upload(
          new ReadableStream({
            pull(c) {
              c.enqueue(new Uint8Array(12));
            },
            cancel() {
              closed = true;
            },
          }),
        ),
        { compressed: 10 },
      ),
    ),
    { status: 413 },
  );
  assert(closed);
});
it("uses UTF-8 wire sizes, checks schemas and reserves replacement headroom", () => {
  const row = { text: "é".repeat(1300000) };
  assert.equal(packed([row, row]).length, 2);
  assert.throws(() => packed([row, { text: "a".repeat(5000000) }]));
  assert.equal(checkChannel(schemas.events_v1).length, 15);
  assert.equal(checkChannel(schemas.changes_v1).length, 18);
  assert.throws(() => checkChannel(S.Struct({ a: S.Int }), S.Struct({ a: S.String })));
  assert.throws(() =>
    checkQuota(
      { streams: 18, pipelines: 18, sinks: 19 },
      { streams: 2, pipelines: 2, sinks: 2 },
      { streams: 20, pipelines: 20, sinks: 20 },
    ),
  );
  assert(!complete(["a", "b"], ["a", "a"]));
});
it("scopes D1 session bookmarks to their originating handle", async () => {
  const env = { db: { withSession: () => ({ getBookmark: () => "bookmark" }) } };
  const a = makeD1Client(env, "db"),
    b = makeD1Client(env, "db");
  const run = (effect: ReturnType<typeof a.withSession>) =>
    E.runPromise(
      effect.pipe(
        E.provideService(RuntimeContext, {
          Type: "test",
          id: "test",
          env,
          get: () => E.undefined,
          set: (key) => E.succeed(key),
        }),
      ),
    );
  const first = await run(a.withSession());
  await run(a.withSession(first.getBookmark()!));
  await assert.rejects(run(b.withSession(first.getBookmark()!)));
});
it("keeps independent cursor floors and never reuses a compacted sequence", async () => {
  const db = localDatabase(),
    box = AppendOutbox("test", "events");
  try {
    await db.batch([
      box.register("a"),
      box.register("b"),
      ...box.append("event", "1", "secret"),
      ...box.append("event", "2", "secret"),
    ]);
    for (const c of ["a", "b"]) {
      await db.batch([box.claim(c, 0, "claim", 1, 2), box.ack(c, 0, 3, "claim")]);
      assert.equal((await db.batch([box.page(c)]))[0].length, 2);
      await db.batch([box.ack(c, 0, 2, "claim"), box.compact()]);
      if (c === "a") {
        await db.batch(box.redact(2));
        const [page] = await db.batch([box.page("b")]);
        assert.equal(page[1].body, "{}");
      }
    }
    await db.batch(box.append("event", "3", "{}"));
    assert.equal((await db.batch([box.page("b")]))[0][0].seq, 3);
  } finally {
    db.close();
  }
});
it("pre-arms a durable alarm, fences stale writers and clears an idle permit", async () => {
  const db = localDatabase(),
    clock = localFaults(Date.now());
  let scheduled = 0,
    wakes = 0;
  const scheduler = DemandScheduler(db, "s", "preArmedPermit", {
    async arm(at) {
      scheduled = at;
    },
    async wake() {
      wakes++;
    },
  });
  const box = AppendOutbox("s", "x");
  try {
    const permit = await scheduler.before(clock.now());
    assert(scheduled > clock.now());
    await db.batch([...permit, box.register("lake"), ...box.append("event", "x", "{}")]);
    clock.advance(10000);
    await scheduler.repair([box.pending("lake")]);
    assert.equal(wakes, 1);
    await assert.rejects(db.batch([...permit, ...box.append("event", "y", "{}")]));
    clock.inject("busy");
    await assert.rejects(clock.batch(() => db.batch([box.page("lake")])));
    assert.equal((await db.batch([box.page("lake")]))[0].length, 1);
  } finally {
    db.close();
  }
});
it("spends 24 idle hours without waking the object or scanning the lake", async () => {
  const db = localDatabase(),
    clock = localFaults(),
    lake = BasinProviderLocal({ schemas });
  let wakes = 0;
  try {
    const coordinator = ProductCoordinator(
      db,
      { project: "test", tenant: "demo" },
      lake,
      {
        async arm() {
          wakes++;
        },
        async wake() {
          wakes++;
        },
      },
      "repairSweep",
      clock.now,
    );
    for (let hour = 0; hour < 24; hour++) {
      clock.advance(3600000);
      await coordinator.repair();
    }
    assert.equal(wakes, 0);
    assert.equal(lake.scans, 0);
    assert.equal(db.writes, 0);
  } finally {
    db.close();
    lake.close();
  }
});
it("preserves earliest once, tombstones, and component bounds", () => {
  const traits = reduceTraits(new Map(), [
    ["a", { at: 7, version: 3, op: "once", value: "new" }],
    ["a", { at: 6, version: 1, op: "once", value: "first" }],
    ["b", { at: 8, version: 4, op: "unset" }],
    ["b", { at: 7, version: 5, op: "set", value: 1 }],
  ]);
  assert.equal(traits.get("a")?.value, "first");
  assert.equal(traits.get("b")?.op, "unset");
  assert.throws(() =>
    reduceTraits(traits, [["x", { at: 9, version: 6, op: "set", value: "a".repeat(131072) }]]),
  );
  assert.throws(() =>
    foldLinks(
      Array.from({ length: 513 }, (_, seq) => ({ seq, member: String(seq), owner: "user" })),
    ),
  );
});

it("keeps both pipeline IDs as producer dependencies", () => {
  const route = (id: string) => ({
    pipeline: Output.of({
      Type: "Cloudflare.Pipelines.Pipeline",
      LogicalId: id,
      FQN: id,
    } as Pipeline) as unknown as Pipeline,
  });
  const refs = Output.references({ routes: Router(route("Events"), route("Changes")) });
  assert.deepEqual(
    refs.map(({ fqn, attr }) => [fqn, ...attr]),
    [
      ["Events", "pipelineId"],
      ["Changes", "pipelineId"],
    ],
  );
});

it("builds browser assets without server dependencies and stays under 3 KiB", async () => {
  const dir = mkdtempSync(join(tmpdir(), "product-assets-"));
  try {
    await assets(dir);
    const bytes = await Bun.file(join(dir, "_product/waymark.js")).arrayBuffer();
    assert(bytes.byteLength > 0 && Bun.gzipSync(new Uint8Array(bytes)).length < 3072);
    assert(Bun.file(join(dir, "_product/explorer.js")).size > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("does not scan or resend while the rolling sink is still publishing", async () => {
  const db = localDatabase(),
    box = AppendOutbox("s", "lane");
  let scans = 0,
    sends = 0;
  const run = (at: number) =>
    CommitBarrier(
      db,
      "s",
      "lane",
      "lake",
      {
        visibilityDelayMs: 330000,
        async send() {
          sends++;
        },
        async visible() {
          scans++;
          return ["a"];
        },
      },
      at,
    );
  try {
    await db.batch([box.register("lake"), ...box.append("event", "a", "{}")]);
    for (const at of [0, 2000, 30000, 300000]) assert((await run(at)).pending);
    assert.equal(scans, 0);
    assert.equal((await run(330000)).pending, false);
    assert.equal(scans, 1);
    assert.equal(sends, 1);
  } finally {
    db.close();
  }
});

it("keeps the pure core and SDK independent of cloud providers, SQL parsers and secrets", async () => {
  const build = await Bun.build({
    entrypoints: ["index", "Browser"].map(
      (name) => new URL("../src/" + name + ".ts", import.meta.url).pathname,
    ),
    target: "browser",
    metafile: true,
  });
  assert(build.success && build.metafile);
  const files = Object.keys(build.metafile.inputs);
  assert(files.some((file) => file.endsWith("Browser.ts")));
  for (const file of files)
    assert.doesNotMatch(
      file.replaceAll("\\", "/"),
      /(?:^|\/)(?:cloudflare|sql-parser|node-sql-parser|SecretsStore|Secret)(?:[./]|$)/i,
    );
});

it("accepts exactly 512 distinct links, ignores repeats and rejects conflicts in either input order", () => {
  const links = Array.from({ length: 512 }, (_, seq) => ({
    seq,
    member: "device-" + seq,
    owner: "alice",
  }));
  const reverse = [...links].reverse();
  assert.deepEqual(foldLinks([...reverse, links[0]]), foldLinks(links));
  assert.equal(foldLinks(links).size, 513);
  for (const edge of [
    { ...links[0], owner: "bob" },
    { seq: 513, member: "alice", owner: "bob" },
    { seq: 513, member: "bob", owner: "device-0" },
  ]) {
    assert.throws(() => foldLinks([...links, edge]), /Conflicting identity/);
    assert.throws(() => foldLinks([edge, ...reverse]), /Conflicting identity/);
  }
});

it("advances a repeat checkpoint only when every row on its page is visible, retrying missed sends", async () => {
  const db = localDatabase();
  const outbox = AppendOutbox("project", "changes_v1");
  const delivered: string[][] = [];
  const visible = new Set<string>();
  let offline = true;
  const run = (now: number) =>
    CommitBarrier(
      db,
      "project",
      "changes_v1",
      "lake",
      {
        batchLimit: 2,
        async send(rows) {
          if (offline) throw Error("offline");
          delivered.push(rows.map((r) => r.logical_id));
        },
        async visible() {
          return [...visible];
        },
      },
      now,
    );
  try {
    await db.batch([
      outbox.register("lake"),
      ...["a", "b", "c"].flatMap((id) => outbox.append("repeat", id, "{}")),
    ]);
    await assert.rejects(run(0), /offline/);
    offline = false;
    assert((await run(3000)).pending);
    assert.deepEqual(delivered, [["a", "b"]]);
    visible.add("a");
    assert((await run(8000)).pending);
    assert.deepEqual(delivered.at(-1), ["b"]);
    const [pending] = await db.batch([outbox.page("lake")]);
    assert.equal(pending[0].ack_seq, 0);
    visible.add("b");
    assert((await run(17000)).pending);
    const [last] = await db.batch([outbox.page("lake")]);
    assert.deepEqual(
      last.map((row) => row.logical_id),
      ["c"],
    );
    visible.add("c");
    assert.equal((await run(18000)).pending, false);
    assert.deepEqual(await db.batch([outbox.pending("lake")]), [[]]);
  } finally {
    db.close();
  }
});

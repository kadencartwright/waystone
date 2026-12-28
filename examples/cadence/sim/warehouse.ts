import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  describe,
  icebergLocal,
  icebergScript,
} from "@alchemy.run/cloudflare/Basin/Local";
import { Effect } from "effect";
import { compileForBasin } from "@alchemy.run/ontology/BasinView";
import {
  productBasinViewSchema,
  schemas,
} from "@waystone/alchemy-product/Contracts";
import { Insight } from "@waystone/alchemy-product/Insights";
import { funnel } from "../src/analytics/studio.ts";
import { fixture, paid, scope, verify } from "./fixture.ts";
import { singleReferenceFunnel } from "./funnel.ts";
import type { load } from "./load.ts";

/** Small, direct SDK → Iceberg handoff. Unlike the bulk run this exercises
 * Alchemy's actual loopback stream transport and catalog publication. */
export async function handoff(parent: string) {
  const directory = mkdtempSync(parent + "/direct-");
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const lake = yield* icebergLocal({ schemas, directory, delay: 1000 });
          return yield* Effect.promise(async () => {
            using f = fixture();
            Object.assign(f.sink, {
              send: lake.send,
              sql: lake.sql,
              head: lake.head,
            });
            const listener = "direct";
            await f.app.permission(listener, 0, "grant");
            const sdk = f.client(listener);
            await sdk.connect();
            await sdk.flags();
            const ep = { episode: "ep-2" };
            for (const event of [
              "LockedEpisodeClicked",
              "UpgradeModalOpened",
              "UpgradeModalInteracted",
            ]) {
              await sdk.capture(event, ep);
              assert.equal(sdk.size, 0);
              await f.advance(1);
            }
            assert.equal(
              sdk.flag("post_episode_experience", ""),
              "tailored-upgrade",
            );
            assert.equal(sdk.flag("offline_downloads", true), false);
            assert.equal(await lake.head("events_v1"), "0");
            await f.app.capture(paid(listener, "receipt", f.now()));
            await f.advance(0);
            assert.equal((await sdk.flags()).offline_downloads.value, true);
            const waitForRows = async (events: number, changes: number) => {
              const end = performance.now() + 15000;
              while (true) {
                const [counts] = await f.query(
                  "SELECT (SELECT COUNT(*) FROM product.events_v1) AS events, (SELECT COUNT(*) FROM product.changes_v1) AS changes",
                );
                if (counts.events === events && counts.changes === changes)
                  return;
                assert(
                  performance.now() < end,
                  "local catalog did not reach the expected snapshot",
                );
                await Bun.sleep(100);
              }
            };
            // The first wake sends the initial grant. Verification of that page
            // releases the later receipt. Advance the alarm only after publication.
            await waitForRows(4, 1);
            await f.advance(verify);
            await waitForRows(4, 2);
            await f.settle();
            const rows = await f.app.recent();
            assert.equal(rows.length, 4);
            assert(!JSON.stringify(rows).includes("never-export"));
            await f.app.permission(listener, 1, "withdraw");
            assert.equal((await f.app.recent()).length, 0);
            await f.advance(0);
            await waitForRows(4, 3);
            await f.settle();
            const view = compileForBasin(
              { ...scope, namespace: "product" },
              ["uuid"],
              productBasinViewSchema,
            );
            assert.deepEqual(view.problems, []);
            assert.deepEqual(await f.query(view.sql), []);
            return {
              decisionBeforePublication: true,
              committedEvents: rows.length,
              visibleAfterWithdrawal: 0,
            };
          });
        }),
      ),
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function warehouse(
  directory: string,
  input: Awaited<ReturnType<typeof load>>,
  full: boolean,
) {
  const view = compileForBasin(
    { ...scope, namespace: "product" },
    ["event", "person_id", "occurred_at_ms"],
    productBasinViewSchema,
  );
  if (view.problems.length) throw Error(JSON.stringify(view.problems));
  // Use the same event relation for the audit and the unmodified Cadence funnel.
  const projection = `SELECT event, person_id AS user_id, occurred_at_ms AS timestamp FROM (${view.sql}) AS scoped`;
  const report = Insight.compile({ ...funnel, asOf: input.asOf }, "basin").sql;
  const overEvents = (sql: string) =>
    `WITH events AS (${projection}) SELECT * FROM (${sql}) AS report`;
  const config = {
    script: icebergScript,
    schemas: describe(schemas),
    input,
    projection,
    report,
    history: full ? [0, 250000, 1000000, 4000000, 12000000] : [0, 250000],
    audit: `SELECT count(*) AS rows_total, count(DISTINCT user_id) AS people,
      sum(CASE WHEN event='UpgradeModalInteracted' THEN 1 ELSE 0 END) AS interactions,
      sum(CASE WHEN event='SubscriptionActivated' THEN 1 ELSE 0 END) AS activations
      FROM (${projection}) AS events`,
    funnel: overEvents(report),
    alternative: overEvents(singleReferenceFunnel(input.asOf)),
  };
  await Bun.write(directory + "/queries.json", JSON.stringify(config, null, 2));
  const process = Bun.spawn(
    [
      "uv",
      "run",
      "--offline",
      "--script",
      fileURLToPath(new URL("./iceberg.py", import.meta.url)),
      directory,
    ],
    {
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const code = await process.exited;
  if (code !== 0) throw Error("Offline Iceberg verification exited " + code);
  return Bun.file(directory + "/iceberg.json").json();
}

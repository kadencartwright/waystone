import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import { Insight } from "@waystone/alchemy-product/Insights";
import { Exposure } from "@waystone/alchemy-product/Experiments";
import {
  Flag,
  evaluate,
  type Config,
  type Decision,
} from "@waystone/alchemy-product/Flags";
import { DateTime } from "effect";
import {
  Review,
  Confirm,
  Release,
} from "@waystone/alchemy-product/Domain/Governance";
import {
  Management,
  properties,
  ReviewGate,
} from "@waystone/alchemy-product/ReviewGate";
import { initial, study } from "../catalog/flags.ts";
import type { Row } from "../catalog/content.ts";

export const funnel = Insight.define({
  kind: "funnel",
  events: [
    "LockedEpisodeClicked",
    "UpgradeModalOpened",
    "SubscriptionActivated",
  ],
  days: 14,
  timezone: "UTC",
});
export function conversion(rows: Row[], asOf: number) {
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE TABLE events(user_id TEXT,event TEXT,timestamp INTEGER,properties TEXT)",
    );
    const insert = db.prepare("INSERT INTO events VALUES(?,?,?,?)");
    db.transaction(() => {
      for (const r of rows)
        insert.run(
          r.listener,
          r.name,
          r.at,
          JSON.stringify({ episode: r.episode }),
        );
    })();
    const spec = { ...funnel, asOf };
    return {
      points: db
        .query<{ label: string; value: number }, []>(
          Insight.compile(spec, "sqlite").sql,
        )
        .all(),
      basin: Insight.compile(spec, "basin").sql,
    };
  } finally {
    db.close();
  }
}
export function scorecard(rows: Row[], config: Config, now = Date.now) {
  const enrolled = new Map<
    string,
    { variant: string; at: number; shared: boolean }
  >();
  let revision = 1;
  function observe(
    id: string,
    name: string,
    at: number,
    decision?: Decision,
    variant?: string,
    viewId = "",
  ) {
    const current = enrolled.get(id);
    if (
      name === "SharePromptRendered" &&
      !current &&
      decision &&
      Exposure.rendered(
        {
          ...decision,
          version: 1,
          verifiedVersion: 1,
          renderedVariant: variant ?? "",
        },
        viewId,
      )
    ) {
      enrolled.set(id, { variant: decision.variant, at, shared: false });
      revision++;
    }
    if (
      name === "ShareLinkCreated" &&
      current &&
      !current.shared &&
      at >= current.at &&
      at < current.at + 86400000
    ) {
      current.shared = true;
      revision++;
    }
  }
  for (const r of rows) {
    if (r.name === "SharePromptRendered") {
      const d = evaluate(initial, { id: r.listener }).share_prompt_variant;
      observe(r.listener, r.name, r.at, d, d.variant, String(r.at));
    } else if (r.name === "ShareLinkCreated") observe(r.listener, r.name, r.at);
  }
  const arms = () =>
    ["control", "test", "test-2"].map((variant) => {
      const group = [...enrolled.values()].filter((e) => e.variant === variant);
      return {
        variant,
        n: group.length,
        shares: group.filter((e) => e.shared).length,
      };
    });
  let pending:
    | {
        author: string;
        revision: number;
        winner: string;
        target: Config;
        state: typeof Review.definition.initial;
        id: string;
      }
    | undefined;
  let promoted: string | undefined;
  async function propose(author: string, winner: string) {
    if (promoted || !author || !arms().some((a) => a.variant === winner))
      return false;
    const fence = { id: study.id, revision, cutoff: null };
    const proposal = Release.propose({
      experiment: study,
      fence,
      winner,
      arms: arms(),
    }).requireIndependentReview();
    const target = Flag.plan({
      ...config,
      flags: config.flags.map((f) =>
        f.experiment?.id === study.id ? Flag.promote(f, winner) : f,
      ),
    });
    const props = properties("http://localhost", {
      environment: "cadence",
      version: 1,
      review: true,
      message: "Promote " + winner,
      config: target,
    });
    const management = Management.of({
      request: <T>(
        _target: unknown,
        path: string,
        write?: { requestKey?: string },
      ) =>
        Effect.succeed(
          (path === "config"
            ? { version: 1, config }
            : { id: write?.requestKey }) as T,
        ),
    });
    const result = await Effect.runPromise(
      ReviewGate.reconcile(props).pipe(
        Effect.provideService(Management, management),
      ),
    );
    if (
      !result ||
      result.state !== "pending" ||
      !result.reviewId ||
      promoted ||
      revision !== fence.revision
    )
      return false;
    const id = result.reviewId;
    const decision = Review.predict(
      Review.definition.initial,
      proposal.command(id, author, 1),
      { now: DateTime.makeUnsafe(now()) },
    );
    if (decision._tag !== "Accepted" || !decision.events.length) return false;
    pending = { author, revision, winner, target, state: decision.state, id };
    return true;
  }
  function approve(reviewer: string, expected: number, id: string) {
    if (
      !pending ||
      !reviewer ||
      pending.id !== id ||
      pending.revision !== revision ||
      expected !== revision
    )
      return false;
    const confirm = new Confirm({
      id,
      reviewer,
      version: 2,
      evidence: pending.state.evidence,
    });
    const decision = Review.predict(pending.state, confirm, {
      now: DateTime.makeUnsafe(now()),
    });
    if (decision._tag !== "Accepted" || decision.state.status !== "published")
      return false;
    config.flags = pending.target.flags;
    promoted = pending.winner;
    pending = undefined;
    return true;
  }
  return {
    observe,
    propose,
    approve,
    erase: (id: string) => {
      if (enrolled.delete(id)) revision++;
    },
    report: () => ({
      arms: arms(),
      revision,
      promoted,
      pending: pending && {
        id: pending.id,
        author: pending.author,
        revision: pending.revision,
        winner: pending.winner,
      },
    }),
  };
}

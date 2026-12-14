// Workerd runs the production routes, SQLite storage, RPC and alarm handler.
// The three private pipeline bindings alone are replaced by a controllable sink.
import {
  Journal as RealJournal,
  openReceipts,
  type Env,
} from "../../src/journal.ts";
import handler from "../../src/worker.ts";
type LocalEnv = Env & { SINK: Fetcher };
function stream(env: LocalEnv, name: string) {
  return {
    async send(records: unknown[]) {
      const result = await env.SINK.fetch("https://local.invalid/" + name, {
        method: "POST",
        body: JSON.stringify(records),
      });
      if (!result.ok) throw new Error("Offline");
    },
  };
}
export default {
  fetch(request: Request, env: LocalEnv) {
    return handler.fetch(request, { ...env, FACTS: stream(env, "facts") });
  },
};
export class Journal extends RealJournal {
  // A test-only DO endpoint to stage prior UTC days without manipulating
  // the host clock. The deployed class has no such endpoint.
  override async fetch(request: Request) {
    const today = Math.floor(Date.now() / 86400000);
    const sql = this.ctx.storage.sql;
    if (request.method === "POST") {
      const old = openReceipts(sql, today - 4);
      sql.exec(old.record, "expired", 0);
      const recent = openReceipts(sql, today - 3);
      sql.exec(recent.record, "protected", 0);
    }
    const old = sql
      .exec(
        "SELECT name FROM sqlite_master WHERE name=?",
        "receipts_" + (today - 4),
      )
      .toArray();
    return Response.json({ expired: old.length });
  }
  constructor(ctx: DurableObjectState, env: LocalEnv) {
    super(ctx, {
      ...env,
      EVENTS: stream(env, "events"),
      IDENTITIES: stream(env, "identities"),
    });
  }
}

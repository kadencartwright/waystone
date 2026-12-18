// Workerd runs the production routes, SQLite storage, RPC and alarm handler.
// Only the private pipeline bindings and Basin SQL are replaced.
import { Control as RealControl } from "../../src/control.ts";
import worker, { type Env } from "../../src/worker.ts";
import { Profile as RealProfile } from "@waystone/protocol/profile";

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
const bound = (env: LocalEnv) => ({
  ...env,
  EVENTS: stream(env, "events"),
  IDENTITY_FACTS: stream(env, "identity_facts"),
  IDENTITIES: stream(env, "identities"),
  LINKS: stream(env, "links"),
  DENIALS: stream(env, "denials"),
  REPEATS: stream(env, "repeats"),
  FACTS: stream(env, "facts"),
});

export default {
  fetch(request: Request, env: LocalEnv, ctx: ExecutionContext) {
    return worker.fetch(request, bound(env), ctx);
  },
  scheduled(event: ScheduledController, env: LocalEnv) {
    return worker.scheduled(event, bound(env));
  },
};
// Test-only doors into an object, as JSON. The deployed classes have none.
// `?slow=` holds back the next writes to D1 by that many milliseconds each.
const slow: number[] = [];
export class Profile extends RealProfile {
  constructor(ctx: DurableObjectState, env: LocalEnv) {
    super(ctx, {
      DB: {
        prepare: (sql: string) => ({
          bind: (...values: unknown[]) => ({
            async run() {
              await scheduler.wait(slow.shift() ?? 0);
              return env.DB.prepare(sql)
                .bind(...values)
                .run();
            },
          }),
        }),
      } as unknown as D1Database,
    });
  }
  override async fetch(request: Request) {
    const wait = new URL(request.url).searchParams.get("slow");
    if (wait) slow.push(...wait.split(",").map(Number));
    if (request.method === "DELETE")
      return this.erase().then(
        () => new Response(),
        () => new Response(null, { status: 503 }),
      );
    const changes = (await request.json()) as Parameters<
      RealProfile["apply"]
    >[0];
    return Response.json(
      changes.length ? await this.apply(changes) : this.read(),
    );
  }
}
export class Control extends RealControl {
  constructor(ctx: DurableObjectState, env: LocalEnv) {
    super(ctx, bound(env));
  }
}

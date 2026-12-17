import type { EventRow, IdentityFact } from "@waystone/protocol/contract";
import type { Collector } from "../src/handler.ts";
import type { Change } from "@waystone/protocol/profile";

// A collector with no runtime behind it, for tests of what SDKs really send.
export function stubbed(projects: unknown[]) {
  const events: EventRow[] = [];
  const identityFacts: IdentityFact[] = [];
  const background: Promise<unknown>[] = [];
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected call");
  };
  const env: Collector = {
    PROJECTS: JSON.stringify(projects),
    FACTS: { send: unexpected },
    EVENTS: {
      async send(rows) {
        events.push(...rows);
      },
    },
    IDENTITY_FACTS: {
      async send(rows) {
        identityFacts.push(...rows);
      },
    },
    PROFILES: {
      getByName: () => ({
        async apply(changes: Change[]) {
          return { changes, refused: [] };
        },
        async confirm() {},
        erase: unexpected,
      }),
    },
    CONTROL: {
      getByName: () => ({
        async denials() {
          return { revision: 0, consent: [], erased: [] };
        },
        consent: unexpected,
        erase: unexpected,
        status: unexpected,
        resolve: unexpected,
        fold: unexpected,
        list: unexpected,
      }),
    },
  };
  const ctx = {
    waitUntil: (work: Promise<unknown>) => void background.push(work),
  };
  return { env, ctx, events, identityFacts };
}

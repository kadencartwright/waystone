import type { Pipeline } from "cloudflare:pipelines";
import type {
  EventRow,
  FactRow,
  IdentityFact,
} from "@waystone/protocol/contract";
import type { Control, ControlEnv } from "./control.ts";
import handler from "./handler.ts";
import type { Profile } from "@waystone/protocol/profile";
export { Control } from "./control.ts";
export { Profile } from "@waystone/protocol/profile";

export interface Env extends ControlEnv {
  PROJECTS: string;
  EVENTS: Pipeline<EventRow>;
  IDENTITY_FACTS: Pipeline<IdentityFact>;
  FACTS: Pipeline<FactRow>;
  PROFILES: DurableObjectNamespace<Profile>;
  DB: D1Database;
  CONTROL: DurableObjectNamespace<Control>;
}
export default handler satisfies ExportedHandler<Env>;

import * as Domain from "@alchemy.run/domain";
import * as Effect from "effect/Effect";
import * as S from "effect/Schema";

export const RecentRow = S.Struct({
  event: S.String,
  source: S.String,
  uuid: S.String,
  subject: S.String,
  person_id: S.String,
  occurred_at_ms: S.Int,
  properties_json: S.String,
  consent: S.String,
});
export class RecentEvents extends Domain.Query("RecentEvents", {
  input: {},
  success: S.Array(RecentRow),
}) {}
export class ProjectRegistered extends Domain.Event("ProjectRegistered", { project: S.String }) {}
export class RegisterProject extends Domain.Command("RegisterProject", {
  input: { project: S.String },
  events: [ProjectRegistered],
}) {}
export class ProjectRegistry extends Domain.Aggregate("ProjectRegistry", {
  id: S.String,
  state: S.Struct({ registered: S.Boolean }),
  initial: { registered: false },
  commands: [RegisterProject],
  keyOf: (c) => c.project,
  decide: {
    RegisterProject: (s, c) =>
      Effect.succeed(s.registered ? [] : [ProjectRegistered.make({ project: c.project })]),
  },
  evolve: { ProjectRegistered: () => ({ registered: true }) },
}) {}
export class ProductControl extends Domain.Model("ProductControl", {
  aggregates: [ProjectRegistry],
  queries: [RecentEvents],
}) {}
/** All mutation APIs stay on the server. Mount the read API behind the host's authorization. */
export class ProductApi extends Domain.Api("ProductApi", {
  model: ProductControl,
  commands: [],
  views: [],
  streams: [],
  queries: ["RecentEvents"],
}) {}

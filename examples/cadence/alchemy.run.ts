import * as Alchemy from "alchemy";
import * as Command from "alchemy/Command";
import { Effect } from "effect";
export default Alchemy.Stack(
  "Cadence",
  { providers: Command.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    if (!(yield* Alchemy.AlchemyContext).dev)
      throw Error("Cadence requires local dev mode");
    const local = yield* Command.Dev("CadenceWorker", {
      command: "bun src/worker/index.ts",
      port: 8787,
    });
    return { url: local.url };
  }),
);

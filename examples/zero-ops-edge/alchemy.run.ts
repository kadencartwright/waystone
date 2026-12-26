import * as CF from "@alchemy.run/cloudflare";
import { providers, stackProps } from "@waystone/alchemy-product/Cloudflare/Stack";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "ZeroOpsEdge",
  {
    providers: providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    const props = yield* stackProps("./src/Worker.ts", { mode: "preArmedPermit" });
    const worker = yield* CF.Worker("Docs", {
      ...props,
      env: {
        ...Object.fromEntries(Object.entries(props.env).filter(([, value]) => value !== undefined)),
        COORDINATOR: CF.DurableObject("Coordinator"),
      },
    });
    return { url: worker.url };
  }),
);

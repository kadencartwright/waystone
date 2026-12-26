import { providers } from "@waystone/alchemy-product/Cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import Worker from "./src/Worker.ts";

export default Alchemy.Stack(
  "SaasBilling",
  { providers: providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const worker = yield* Worker;
    return { url: worker.url.as<string>() };
  }),
);

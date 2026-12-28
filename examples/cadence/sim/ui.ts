import assert from "node:assert/strict";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { createClient } from "../src/ui/client.ts";
import { Cadence, Msg, Run } from "../src/ui/shell.ts";
import { local } from "../test/local.ts";
import { stats } from "./load.ts";

// Effect's headless HTML scene renders the real view tree. It has no browser
// layout, paint, or network, so these are local interaction timings only.
async function interaction() {
  await using f = await local();
  let flagGets = 0;
  const client = createClient(
    (path, init) => {
      if (path === "/_product/flags") flagGets++;
      return f.send(path, init);
    },
    () => {},
  );
  const episode = "ep-2";
  return await Effect.gen(function* () {
    const scene = yield* HtmlScene.make(Cadence, { selected: episode });
    const button = (name: string) => HtmlLocator.role("button", { name });
    const finish = Effect.fn(function* (action: string, value = "") {
      scene.expectExact(Run.make({ action, value, episode, query: "" }));
      const result = yield* Effect.promise(() =>
        client.perform(action, value, "", episode),
      );
      scene.resolve(
        Run,
        Msg.Done({ ...result, data: JSON.stringify(result.data) }),
      );
    });
    yield* finish("init");
    scene.expect(button("Explore Pro · ep-2")).toHaveText("Explore Pro");
    scene.click(button("Explore Pro · ep-2"));
    yield* finish("locked", episode);
    const before = flagGets;
    const start = performance.now();
    scene.click(button("Show my upgrade offer"));
    yield* finish("interact");
    scene
      .expect(HtmlLocator.role("heading", { name: "Unlock the full series" }))
      .toHaveText("Unlock the full series");
    scene.expect(button("Explore Pro · ep-2")).toHaveText("Explore Pro");
    const elapsed = performance.now() - start;
    assert.equal(flagGets, before);
    assert.equal(f.responses.length, 1);
    scene.click(button("Activate Pro"));
    yield* finish("subscription");
    scene.expect(button("Finish episode")).toHaveText("Finish episode");
    return elapsed;
  }).pipe(Effect.scoped, Effect.runPromise);
}

export async function ui(runs: number) {
  const times = [];
  for (let i = 0; i < runs; i++) times.push(await interaction());
  return stats(times);
}

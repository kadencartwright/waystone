import assert from "node:assert/strict";
import { browser } from "@waystone/alchemy-product/Browser";
import { createRuntime } from "../src/worker/runtime.ts";
export async function local() {
  let time = Date.parse("2026-03-09T12:00Z");
  const runtime = await createRuntime(() => time);
  let cookie = "";
  const origin = "http://localhost";
  const responses: Response[] = [];
  async function send(path: string, init?: RequestInit) {
    const headers = new Headers(init?.headers);
    headers.set("origin", origin);
    headers.set("cookie", cookie);
    const r = await runtime.fetch(
      new Request(origin + path, { ...init, headers }),
    );
    if (r.headers.has("set-cookie"))
      cookie = r.headers.get("set-cookie")!.split(";")[0];
    if (
      path === "/_product/e" &&
      r.ok &&
      String(init?.body).includes("UpgradeModalInteracted")
    )
      responses.push(r.clone());
    return r;
  }
  async function call<T = Record<string, unknown>>(
    path: string,
    body?: object,
    status = 200,
  ) {
    const r = await send(
      path,
      body ? { method: "POST", body: JSON.stringify(body) } : {},
    );
    const text = await r.text();
    assert.equal(r.status, status, path + " " + text.slice(0, 160));
    return JSON.parse(text) as T;
  }
  const sdk = browser(send);
  await sdk.connect();
  await sdk.flags();
  return {
    runtime,
    sdk,
    send,
    call,
    responses,
    advance: (ms: number) => {
      time += ms;
    },
    [Symbol.asyncDispose]: runtime.close,
  };
}

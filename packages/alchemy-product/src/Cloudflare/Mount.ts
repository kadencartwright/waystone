import { BoundedUpload, UploadError } from "@alchemy.run/cloudflare/Workers/BoundedUpload";
import * as Effect from "effect/Effect";
import { page } from "../Console/Page.ts";
import { Capture } from "../Events.ts";
import type { Config, Json } from "../Flags.ts";
import type {
  ProductCoordinator,
  RollingAudienceDefinition,
} from "./ProductCoordinator.ts";
import { CaptureError } from "./ProfileStore.ts";

export type Runtime = ReturnType<typeof ProductCoordinator>;
export type Session = {
  subject: string;
  operator: boolean;
  attributes?: Record<string, Json>;
};
export type Settings = {
  batchLimit?: number;
  events: Parameters<typeof Capture.browser>[0];
  project: string;
  tenant: string;
  flags?: Config;
  audiences?: readonly RollingAudienceDefinition[];
};
export const denied = () =>
  new Response("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="Product"', "Cache-Control": "no-store" },
  });
const response = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
/** The host derives the session from trusted authentication, never from the capture body. */
export async function mount(
  options: Settings,
  app: Runtime,
  request: Request,
  session: Session | null,
) {
  if (!session) return denied();
  const { pathname, origin } = new URL(request.url);
  if (request.method === "POST" && request.headers.get("origin") !== origin)
    return response(null, 403);
  if (pathname === "/_product/console" && request.method === "GET") {
    if (!session.operator) return response(null, 403);
    return new Response(page, {
      headers: {
        "Content-Type": "text/html;charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      },
    });
  }
  if (pathname === "/_product/flags" && request.method === "GET") {
    return response(await app.evaluate(session.subject, session.attributes));
  }
  const current = await app.consent(session.subject);
  if (pathname === "/_product/session" && request.method === "GET") {
    return response({
      session:
        current?.permission === "grant" ? JSON.stringify([session.subject, current.revision]) : "",
      revision: current?.revision ?? 0,
    });
  }
  if (request.method !== "POST") return response(null, 404);
  try {
    const data: unknown = JSON.parse(await Effect.runPromise(BoundedUpload(request)));
    if (pathname === "/_product/consent") {
      if (
        !data ||
        typeof data !== "object" ||
        !("permission" in data) ||
        !("revision" in data) ||
        typeof data.revision !== "number" ||
        (data.permission !== "grant" && data.permission !== "withdraw")
      )
        return response(null, 400);
      if ((current?.revision ?? 0) !== data.revision) return response(null, 409);
      return response(await app.permission(session.subject, data.revision, data.permission));
    }
    if (pathname !== "/_product/e") return response(null, 404);
    if (
      current?.permission !== "grant" ||
      request.headers.get("x-product-session") !==
        JSON.stringify([session.subject, current.revision])
    )
      return response(null, 403);
    let event;
    try {
      event = Capture.browser(options.events, data, session.subject);
    } catch {
      return response(null, 400);
    }
    const result = await app.capture(event, {}, current.revision);
    if (options.flags && result.realtimeUpdated) {
      const flags = await app.evaluate(session.subject, session.attributes);
      return response({ ...result, flags });
    }
    return response(result);
  } catch (error) {
    if (error instanceof CaptureError || error instanceof UploadError)
      return response(null, error.status);
    if (error instanceof SyntaxError) return response(null, 400);
    return response(null, 503);
  }
}

import { browser, type FlagDecision } from "@waystone/alchemy-product/Browser";
import type { explore } from "../analytics/explorer.ts";
import type { conversion, scorecard } from "../analytics/studio.ts";
import type { createRuntime } from "../worker/runtime.ts";
import type { Episode } from "../catalog/content.ts";
import { callTool } from "./mcp.ts";

type Bootstrap = {
  subject: string;
  personas: string[];
  episodes: Episode[];
  listeners: number;
  events: number;
  consent: { permission: string; revision: number };
};
type Ops = Awaited<
  ReturnType<Awaited<ReturnType<typeof createRuntime>>["ops"]>
>;
type Studio = ReturnType<ReturnType<typeof scorecard>["report"]> & {
  funnel: ReturnType<typeof conversion>;
};
export type Snapshot = {
  boot: Bootstrap;
  ops: Ops;
  studio: Studio;
  explorer: ReturnType<typeof explore>;
  flags: Record<string, FlagDecision>;
  follow: string;
};
// Each listener owns a queue and a decision snapshot, including in the offline simulator.
export function createClient(
  send: (path: string, init?: RequestInit) => Promise<Response> = fetch,
  scrollToTop = () => window.scrollTo({ top: 0, behavior: "smooth" }),
) {
  const sdk = browser(send);
  let flags: Snapshot["flags"] = {};
  sdk.onFlags((next) => {
    flags = next;
  });
  async function api<T>(path: string, body?: object): Promise<T> {
    const response = await send(
      path,
      body
        ? {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
        : {},
    );
    const value = await response.json();
    if (!response.ok)
      throw Error(
        (value as { error?: string })?.error ??
          "Request failed · " + response.status,
      );
    return value as T;
  }
  async function load(query: string): Promise<Snapshot> {
    const [boot, ops, studio, explorer] = await Promise.all([
      api<Bootstrap>("/api/bootstrap"),
      api<Ops>("/api/ops"),
      api<Studio>("/api/studio"),
      api<Snapshot["explorer"]>("/api/explorer?" + query),
    ]);
    return {
      boot,
      ops,
      studio,
      explorer,
      flags,
      follow: sdk.flag("post_episode_experience", "standard-share"),
    };
  }
  async function connect() {
    await sdk.connect();
    const current = await sdk.flags();
    if (!current.share_prompt_variant)
      throw Error("Unable to load the flag catalog");
  }
  async function perform(
    action: string,
    value: string,
    query: string,
    episode: string,
  ) {
    let notice = "",
      link = "";
    const capture = async (name: string, extra = {}) => {
      await sdk.capture(name, { episode, ...extra });
      if (sdk.size) throw Error("Event queued. Retry when connected.");
    };
    switch (action) {
      case "init":
      case "persona":
        sdk.reset();
        if (action === "persona") await api("/api/persona", { persona: value });
        await connect();
        await sdk.capture("PageViewed", { path: "/" });
        break;
      case "grant":
      case "withdraw": {
        sdk.reset();
        const { revision } = await api<{ revision: number }>(
          "/_product/session",
        );
        await api("/_product/consent", { revision, permission: action });
        await connect();
        break;
      }
      case "erase":
      case "subscription":
        await api("/api/" + action, {});
        sdk.reset();
        await connect();
        break;
      case "play":
        scrollToTop();
        await capture("EpisodeStarted");
        break;
      case "locked":
        await capture("LockedEpisodeClicked");
        await capture("UpgradeModalOpened");
        break;
      case "interact":
        scrollToTop();
        await capture("UpgradeModalInteracted");
        break;
      case "dismiss":
        await capture("UpgradeModalDismissed");
        break;
      case "finish":
        await capture("EpisodeCompleted");
        notice = "Lesson complete";
        break;
      case "share": {
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
        if (document.getElementById("share-prompt"))
          await capture("SharePromptRendered", {
            variant: flags.share_prompt_variant.variant,
          });
        break;
      }
      case "link":
        await capture("ShareLinkCreated");
        link = location.origin + "/?episode=" + encodeURIComponent(episode);
        notice = "Share this episode";
        break;
      case "beats": {
        const before = await api<Ops>("/api/ops");
        for (let i = 1; i <= 50; i++)
          await capture("PlaybackHeartbeat", { seconds: i });
        const after = await api<Ops>("/api/ops");
        notice =
          after.rows -
          before.rows +
          " rows · " +
          (after.writes - before.writes) +
          " D1 writes";
        break;
      }
      case "simulate": {
        const result = await api<{ rows: number; writes: number }>(
          "/api/simulate",
          {},
        );
        notice = result.rows + " rows · " + result.writes + " D1 writes";
        break;
      }
      case "propose":
        await api("/api/review/propose", { winner: value });
        notice = "Awaiting independent review";
        break;
      case "approve":
        await api("/api/review/approve", {
          ...JSON.parse(value),
          reviewer: "reviewer",
        });
        await sdk.flags();
        notice = "Published";
        break;
      case "embed":
        link = (
          await api<{ url: string }>("/api/embed/grant", { series: value })
        ).url;
        notice = "Creator report · valid for five minutes";
        break;
      case "revoke":
        await api("/api/embed/revoke", { series: value });
        notice = "Grants revoked";
        break;
      case "digest":
      case "alert":
        notice =
          action +
          " · " +
          (await api<{ status: string }>("/api/" + action, { series: value }))
            .status;
        break;
      case "mcp":
        notice = await callTool(send);
        break;
      case "refresh":
        await connect();
        break;
    }
    return { data: await load(query), notice, link };
  }
  return { load, perform };
}
export const { load, perform } = createClient();

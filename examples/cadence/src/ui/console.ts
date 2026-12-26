import { Effect, Layer, Schema as S } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html, BrowserHost } from "effect/ui/html";
const messages = UiSchema.TaggedEnum({
  Loaded: { rows: S.String },
  Search: { value: S.String },
});
const load = Command.make("Recent", {}, () =>
  Effect.promise(async () =>
    messages.Loaded({
      rows: await fetch("/api/recent").then((r) => (r.ok ? r.text() : "[]")),
    }),
  ),
);
const panel = Html.component({
  name: "RecentEvents",
  props: S.Struct({}),
  model: S.Struct({ rows: S.String, search: S.String }),
  message: messages,
}).make({
  init: ($) => $.set({ rows: "[]", search: "" }).run(load.make()),
  update: {
    Loaded: ($, { rows }) => $.evolve({ rows }),
    Search: ($, { value }) => $.evolve({ search: value }),
  },
  view: (h, m) =>
    h.main(
      h.header(
        h.h1("Cadence · Recent events"),
        h.a.attr("href", "/").children("Studio"),
      ),
      h.input
        .attr("placeholder", "Filter events")
        .value(m.search)
        .on("input", ({ value }) => messages.Search({ value })),
      ...(JSON.parse(m.rows) as Record<string, string>[])
        .filter((r) => r.event.toLowerCase().includes(m.search.toLowerCase()))
        .map((r) =>
          h.article(
            h.strong(r.event),
            h.code(r.subject),
            h.span(r.source),
            h.time(new Date(Number(r.occurred_at_ms)).toISOString()),
            h.details(h.summary("Properties"), h.pre(r.properties_json)),
          ),
        ),
    ),
});
BrowserHost.mount(panel, {}, document.getElementById("app")!).pipe(
  Layer.launch,
  Effect.runFork,
);

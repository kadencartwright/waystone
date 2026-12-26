import * as DomainUI from "@alchemy.run/domain/EffectUI";
import * as Effect from "effect/Effect";
import * as Fetch from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as S from "effect/Schema";
import { Component, UiSchema } from "effect/ui";
import { Html, BrowserHost } from "effect/ui/html";
import { ProductApi } from "../Domain/ProjectControl.ts";

const ui = DomainUI.make(ProductApi);
const messages = UiSchema.TaggedEnum({ Filter: { value: S.String } });
const panel = Html.component({
  name: "ProductExplorer",
  props: S.Struct({}),
  model: S.Struct({ search: S.String }),
  message: messages,
  queries: { recent: { query: ui.RecentEvents, args: () => ({ input: {} }) } },
})
  .make({
    init: () => ({ search: "" }),
    update: { Filter: ($, { value }) => $.evolve({ search: value }) },
    view: (h, model) => {
      const result = h.queries.recent;
      const rows = AsyncResult.value(result);
      const search = model.search.toLowerCase();
      return h.main(
        h.header(
          h.div(h.small("PRODUCT  /  PRIVATE"), h.h1("Event explorer")),
          h.a.attr("href", "/_product/console").children("Refresh ↻"),
        ),
        h.input
          .attrs({
            "aria-label": "Filter recent events",
            placeholder: "Filter by event, person or source",
          })
          .value(model.search)
          .on("input", ({ value }) => messages.Filter({ value })),
        rows._tag === "None"
          ? h.p(
              AsyncResult.isFailure(result)
                ? "Events unavailable. Refresh to retry."
                : "Loading recent events…",
            )
          : h.section(
              h.p(`${rows.value.length} recent events · newest first`),
              ...rows.value
                .filter((row) =>
                  [row.event, row.person_id, row.source].some((s) =>
                    s.toLowerCase().includes(search),
                  ),
                )
                .map((row) =>
                  h.article(
                    h.strong(row.event),
                    h.code(row.person_id),
                    h.span(row.source),
                    h.span(row.consent),
                    h.time(new Date(row.occurred_at_ms).toISOString()),
                    h.details(h.summary("Properties"), h.pre(row.properties_json)),
                  ),
                ),
              rows.value.length === 0 &&
                h.p("No visible events yet. Capture an event and refresh after the lake commits."),
            ),
      );
    },
  })
  .pipe(Component.provide(ui.layer));
BrowserHost.mount(panel, {}, document.getElementById("app")!).pipe(
  Layer.provide(ProductApi.layerClientHttp(location.origin + "/_product/rpc")),
  Layer.provide(Fetch.layer),
  Layer.launch,
  Effect.runFork,
);

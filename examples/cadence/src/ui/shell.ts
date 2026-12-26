import { Effect, Schema as S } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { perform, type Snapshot } from "./client.ts";

const fields = { action: S.String, value: S.String };
export const Msg = UiSchema.TaggedEnum({
  Tab: { page: S.String },
  Act: fields,
  Done: { data: S.String, notice: S.String, link: S.String },
  Failed: { notice: S.String },
  Close: {},
  Detail: { id: S.String },
});
export const Run = Command.make(
  "CadenceAction",
  { args: { ...fields, query: S.String, episode: S.String } },
  ({ action, value, query, episode }) =>
    Effect.tryPromise(() => perform(action, value, query, episode)).pipe(
      Effect.match({
        onSuccess: (r) => Msg.Done({ ...r, data: JSON.stringify(r.data) }),
        onFailure: (e) => Msg.Failed({ notice: String(e.cause) }),
      }),
    ),
);
const model = S.Struct({
  page: S.String,
  data: S.String,
  query: S.String,
  episode: S.String,
  modal: S.String,
  busy: S.Boolean,
  notice: S.String,
  link: S.String,
  detail: S.String,
});
const pages = ["Listen", "Growth studio", "Live ops"];
export function filter(query: string, key: string, value: string) {
  const params = new URLSearchParams(query);
  if (key === "min") params.delete("max");
  if (key === "max") params.delete("min");
  if (key === "tag") {
    if (params.getAll(key).includes(value)) params.delete(key, value);
    else params.append(key, value);
  } else if (value && params.get(key) !== value) params.set(key, value);
  else params.delete(key);
  return params.toString();
}
export const Cadence = Html.component({
  name: "Cadence",
  props: S.Struct({ selected: S.String }),
  model,
  message: Msg,
}).make({
  init: ($) =>
    $.set({
      page: pages[0],
      episode: $.props.selected,
      data: "",
      query: "",
      modal: "",
      notice: "",
      link: "",
      detail: "",
      busy: true,
    }).run(
      Run.make({
        action: "init",
        value: "",
        query: "",
        episode: $.props.selected,
      }),
    ),
  update: {
    Tab: ($, { page }) => $.evolve({ page, modal: "", notice: "", link: "" }),
    Close: ($) => $.evolve({ modal: "", link: "", notice: "" }),
    Detail: ($, { id }) =>
      $.evolve({ detail: id === $.model.detail ? "" : id }),
    Act: ($, { action, value }) => {
      const m = $.model;
      if (m.busy) return $;
      if (action === "confirmErase") return $.evolve({ modal: "erase" });
      const query = action.startsWith("filter-")
        ? filter(m.query, action.slice(7), value)
        : action === "clear"
          ? ""
          : m.query;
      const episode =
        action === "persona"
          ? "ep-1"
          : ["play", "locked"].includes(action)
            ? value
            : m.episode;
      const modal =
        action === "locked" ? "upgrade" : action === "share" ? "share" : "";
      return $.evolve({
        busy: true,
        query,
        episode,
        modal,
        notice: "",
        link: "",
      }).run(Run.make({ action, value, query, episode }));
    },
    Done: ($, { data, notice, link }) =>
      $.evolve({ busy: false, data, notice, link }),
    Failed: ($, { notice }) => $.evolve({ busy: false, notice, modal: "" }),
  },
  view: (h, m) => {
    const button = (
      label: string,
      action: string,
      value = "",
      selected = false,
    ) =>
      h.button
        .class(selected && "selected")
        .attr(
          "aria-label",
          action === "locked" || action === "play"
            ? label.trim() + " · " + value
            : label,
        )
        .disabled(m.busy)
        .on("click", Msg.Act({ action, value }))
        .children(label);
    const heading = h.header(
      h.div.class("brand").children(h.b("ıIıIı"), "Cadence"),
      h.nav(
        ...pages.map((page) =>
          h.button
            .class(m.page === page && "selected")
            .on("click", Msg.Tab({ page }))
            .children(page),
        ),
      ),
    );
    if (!m.data)
      return h.main(
        heading,
        h.p(m.notice || "Loading your library…"),
        !m.busy && button("Retry", "init"),
      );
    const { boot, ops, studio, explorer, flags, follow } = JSON.parse(
      m.data,
    ) as Snapshot;
    const { episodes } = boot;
    const paid = !!flags.offline_downloads?.value;
    const locked = (e: (typeof episodes)[number]) =>
      !paid && e.access === "Pro";
    const ep = episodes.find((e) => e.id === m.episode) ?? episodes[0];
    const art = (i: number) =>
      h.div
        .class("art", "cover" + Math.floor(i / 4))
        .attr("aria-hidden", "true")
        .children(
          ...Array.from({ length: 17 }, (_, j) =>
            h.i
              .attr("style", "--i:" + j + ";--v:" + ((i * 7 + j * 13) % 15))
              .children(),
          ),
          h.span("C / " + String(i + 1).padStart(2, "0")),
        );
    const payload = flags.share_prompt_variant.value as {
      headline: string;
      cta: string;
      tone: string;
    };
    const listener = () =>
      h.section(
        h.div
          .class("line")
          .children(
            h.h1("Your listening room"),
            h.div
              .class("tabs")
              .children(
                ...boot.personas.map((p) =>
                  button(p, "persona", p, p === boot.subject),
                ),
              ),
          ),
        h.div.class("deck").children(
          art(episodes.indexOf(ep)),
          h.div(
            h.small(ep.series + "  /  " + ep.format),
            h.h2(ep.title),
            locked(ep)
              ? button("Explore Pro", "locked", ep.id)
              : h.div(
                  h.audio
                    .attrs({
                      controls: "controls",
                      src: "/assets/" + ep.id + ".mp3",
                      preload: "none",
                    })
                    .children(),
                  h.p(
                    "Audio preview · " +
                      Math.round(ep.duration / 60) +
                      " min full lesson",
                  ),
                  button("Finish episode", "finish"),
                  button("Share", "share"),
                  button("Emit 50 playback heartbeats · 0 D1 writes", "beats"),
                ),
          ),
          h.aside(
            h.small("After the episode"),
            boot.consent.permission !== "grant" &&
              h.p("Analytics off · Personalization events are paused."),
            follow === "tailored-upgrade" && !paid
              ? h.div(
                  h.h2("Unlock the full series"),
                  h.p("Get the complete catalog and offline listening."),
                  button("Activate Pro", "subscription"),
                )
              : h.div(
                  h.h2("Listen together"),
                  h.p("Send a favorite lesson to someone curious."),
                  button("Share episode", "share"),
                ),
            h.code(follow),
          ),
        ),
        flags.streak_celebration_toast.value === true &&
          h.p
            .class("notice")
            .children("Three lessons in 72 hours · Keep the streak going!"),
        h.div
          .class("line")
          .children(
            h.h2("Explore the library"),
            h.small("04 series  /  16 episodes"),
          ),
        h.div
          .class("grid")
          .children(
            ...episodes.map((e, i) =>
              h.article(
                art(i),
                h.small(
                  e.series + "  /  " + Math.round(e.duration / 60) + " min",
                ),
                h.h3(e.title),
                h.div
                  .class("line")
                  .children(
                    h.span(e.format),
                    button(
                      locked(e) ? "▣  Pro" : "▶  Preview",
                      locked(e) ? "locked" : "play",
                      e.id,
                    ),
                  ),
              ),
            ),
          ),
        h.footer(
          h.small("Analytics · " + boot.consent.permission),
          boot.consent.permission === "erase"
            ? h.p("Erased · Switch to another listener to continue.")
            : h.div(
                button("Grant", "grant"),
                button("Withdraw", "withdraw"),
                button("Erase listener", "confirmErase"),
              ),
        ),
        m.modal !== "" &&
          h.div.class("shade").children(
            h.div
              .attrs({
                role: "dialog",
                "aria-modal": "true",
                "aria-label": m.modal,
              })
              .class("modal")
              .children(
                m.modal === "erase"
                  ? h.div(
                      h.small("Listener privacy"),
                      h.h2("Erase " + boot.subject + "?"),
                      h.p(
                        "This removes the profile, rolling memberships and Vault key. This listener cannot grant consent again during this run.",
                      ),
                      button("Erase permanently", "erase"),
                      h.button.on("click", Msg.Close()).children("Cancel"),
                    )
                  : m.modal === "upgrade"
                    ? h.div(
                        h.small("Cadence Pro"),
                        h.h2("Continue with Pro"),
                        h.p(ep.title + " is a members-only lesson."),
                        button("Show my upgrade offer", "interact"),
                        button("Maybe later", "dismiss"),
                      )
                    : h.div
                        .attr("id", "share-prompt")
                        .class(
                          payload.tone,
                          String(flags.share_drawer_layout.value),
                        )
                        .children(
                          h.small(ep.title),
                          h.h2(payload.headline),
                          flags.share_drawer_layout.value === "expanded" &&
                            h.p(ep.series + " · " + ep.topic),
                          button(payload.cta, "link"),
                          h.button.on("click", Msg.Close()).children("Close"),
                        ),
              ),
          ),
      );
    const params = new URLSearchParams(m.query);
    const percent = (v: number | null) => (v === null ? "—" : v + "%");
    const table = (columns: string[], rows: (string | number)[][]) =>
      h.div
        .class("scroll")
        .children(
          h.table(
            h.thead(h.tr(...columns.map((c) => h.th(c)))),
            h.tbody(
              ...rows.map((row) => h.tr(...row.map((v) => h.td(String(v))))),
            ),
          ),
        );
    const studioView = () => {
      const creator = params.get("series") || episodes[0].series;
      const pending = studio.pending;
      return h.section(
        h.h1("Content shareability"),
        h.div
          .class("panel")
          .children(
            h.small("Tag match"),
            ...["AND", "OR"].map((t) =>
              button(t, "filter-mode", t, (params.get("mode") || "AND") === t),
            ),
            ...[...new Set(episodes.flatMap((e) => e.tags))].map((t) =>
              button(t, "filter-tag", t, params.getAll("tag").includes(t)),
            ),
            ...(["series", "topic", "format", "access"] as const).map((k) =>
              h.div(
                h.small(k),
                ...[...new Set(episodes.map((e) => e[k]))].map((v) =>
                  button(v, "filter-" + k, v, params.get(k) === v),
                ),
              ),
            ),
            h.small("Duration"),
            button("≤ 15 min", "filter-max", "900", params.has("max")),
            button("Over 15 min", "filter-min", "901", params.has("min")),
            button("Clear filters", "clear"),
          ),
        h.div.class("compare").children(
          ...(
            [
              ["Matching", explorer.matching],
              ["Remaining", explorer.remaining],
            ] as const
          ).map(([title, a]) =>
            h.article(
              h.small(title + " · " + a.episodes + " episodes"),
              h.h2(percent(a.share) + " shared"),
              h.p(
                percent(a.completion) +
                  " completed · " +
                  percent(a.assist) +
                  " upgrade assist",
              ),
              h.code(a.starts + " starts"),
            ),
          ),
          h.article(
            h.small("Matching shares · 7 days"),
            h.img.attrs({
              src: "data:image/svg+xml," + encodeURIComponent(explorer.svg),
              alt: explorer.week.map((d) => d.label + " " + d.value).join(", "),
            }),
          ),
        ),
        h.div
          .class("line")
          .children(
            h.h2("Episode detail"),
            h.a
              .attr("href", "/api/explorer.csv?" + m.query)
              .children("Download CSV ↓"),
          ),
        h.div
          .class("scroll")
          .children(
            h.table(
              h.thead(
                h.tr(
                  ...["Lesson", "Starts", "Completion", "Share", "Assist"].map(
                    (t) => h.th(t),
                  ),
                ),
              ),
              h.tbody(
                ...explorer.episodes.map((e) =>
                  h.tr(
                    h.td(
                      h.button
                        .on("click", Msg.Detail({ id: e.id }))
                        .children(e.title),
                      m.detail === e.id &&
                        h.p(
                          [
                            e.series,
                            e.format,
                            e.topic,
                            e.access,
                            e.duration + " s",
                            ...e.tags,
                          ].join(" · "),
                        ),
                    ),
                    h.td(String(e.starts)),
                    h.td(percent(e.completion)),
                    h.td(percent(e.share)),
                    h.td(percent(e.assist)),
                  ),
                ),
              ),
            ),
          ),
        h.p(
          "Shares and completions per start · Assisted subscriptions per locked click · 14 days",
        ),
        h.h2("Conversion funnel"),
        table(
          ["Step", "Listeners"],
          studio.funnel.points.map((p) => [p.label, p.value]),
        ),
        h.details(h.summary("Basin SQL"), h.pre(studio.funnel.basin)),
        h.h2("Share prompt experiment"),
        table(
          ["Arm", "Rendered listeners", "Shared within 24h", "Share rate"],
          studio.arms.map((a) => [
            a.variant,
            a.n,
            a.shares,
            a.n ? Math.round((a.shares / a.n) * 100) + "%" : "—",
          ]),
        ),
        h.div
          .class("panel")
          .children(
            h.small("Evidence " + studio.revision + " · 80% pilot"),
            studio.promoted
              ? h.p("Published " + studio.promoted)
              : h.div(
                  ...studio.arms.map((a) =>
                    button("Propose " + a.variant, "propose", a.variant),
                  ),
                  pending &&
                    button(
                      "Approve " + pending.winner + " as reviewer",
                      "approve",
                      JSON.stringify(pending),
                    ),
                ),
          ),
        h.h2("Creator delivery"),
        h.p(creator + " · Select a series above to change the report."),
        button("Issue signed creator embed link", "embed", creator),
        button("Revoke links", "revoke", creator),
        button("Weekly digest", "digest", creator),
        button("Drop alert", "alert", creator),
      );
    };
    const live = () =>
      h.section(
        h.h1("Live operations"),
        h.p(
          "Local Basin and D1 adapters · Totals include persona setup. Run a burst to measure the change.",
        ),
        h.div
          .class("compare")
          .children(
            h.article(h.small("Basin · Iceberg rows"), h.h1(String(ops.rows))),
            h.article(
              h.small("D1 · operational writes"),
              h.h1(String(ops.writes)),
            ),
            h.article(
              h.small("Domain Vault"),
              h.h3(ops.stage),
              h.p(ops.shredded ? "Key shredded" : "Key available"),
            ),
          ),
        button("Run traffic burst", "simulate"),
        button("Call hosted MCP tool", "mcp"),
        button("Refresh", "refresh"),
        h.a.attr("href", "/_product/console").children("Event console ↗"),
        h.h2("Rolling cohorts"),
        h.code(ops.cohorts.join(" · ") || "No active memberships"),
        h.h2("Evaluated flags"),
        table(
          ["Key", "Variant", "Payload"],
          Object.entries(ops.decisions).map(([key, d]) => [
            key,
            d.variant,
            JSON.stringify(d.value),
          ]),
        ),
        h.p(
          boot.listeners +
            " synthetic listeners · " +
            boot.events +
            " historical events excluded from live meters",
        ),
      );
    return h.main(
      heading,
      (m.notice || m.busy) &&
        h.div
          .class("notice")
          .attr("role", "status")
          .children(
            m.busy ? "Working…" : m.notice,
            m.link !== "" &&
              h.a
                .attr("href", m.link)
                .attr("target", "_blank")
                .children(m.link),
          ),
      m.page === pages[0]
        ? listener()
        : m.page === pages[1]
          ? studioView()
          : live(),
    );
  },
});

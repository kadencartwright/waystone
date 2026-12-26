import { renderTrendSvg } from "@waystone/alchemy-product/Charts";
import { episodes, type Row, type Episode } from "../catalog/content.ts";
export function explore(rows: Row[], params: URLSearchParams, now: number) {
  const tags = params.getAll("tag");
  const selected = episodes.filter(
    (e) =>
      ["topic", "format", "access", "series"].every(
        (k) => !params.get(k) || params.get(k) === e[k as keyof Episode],
      ) &&
      e.duration >= Number(params.get("min") || 0) &&
      e.duration <= Number(params.get("max") || Infinity) &&
      (!tags.length ||
        tags[params.get("mode") === "OR" ? "some" : "every"]((t) =>
          e.tags.includes(t),
        )),
  );
  function stats(group: Episode[]) {
    const ids = new Set(group.map((e) => e.id));
    const counts = new Map<string, number>();
    for (const r of rows)
      if (ids.has(r.episode)) counts.set(r.name, (counts.get(r.name) ?? 0) + 1);
    const count = (k: string) => counts.get(k) ?? 0;
    const rate = (k: string, d = "EpisodeStarted") =>
      count(d) ? Math.round((1000 * count(k)) / count(d)) / 10 : null;
    return {
      episodes: group.length,
      starts: count("EpisodeStarted"),
      completion: rate("EpisodeCompleted"),
      share: rate("ShareLinkCreated"),
      assist: rate("SubscriptionActivated", "LockedEpisodeClicked"),
    };
  }
  const week = Array.from({ length: 7 }, (_, i) => {
    const start = now - (7 - i) * 86400000;
    return {
      label: new Date(start).toISOString().slice(5, 10),
      value: rows.filter(
        (r) =>
          r.at >= start &&
          r.at < start + 86400000 &&
          r.name === "ShareLinkCreated" &&
          selected.some((e) => e.id === r.episode),
      ).length,
    };
  });
  return {
    matching: stats(selected),
    remaining: stats(episodes.filter((e) => !selected.includes(e))),
    episodes: selected.map((e) => ({ ...e, ...stats([e]) })),
    week,
    svg: renderTrendSvg(week, "Shares · last seven days"),
  };
}
export function csv(result: ReturnType<typeof explore>) {
  const escape = (x: unknown) => {
    const s = String(x ?? "");
    return (
      '"' +
      (/^\s*[=+@-]|^[\t\r\n]/.test(s) ? "'" : "") +
      s.replaceAll('"', '""') +
      '"'
    );
  };
  return [
    [
      "Episode",
      "Series",
      "Topic",
      "Format",
      "Access",
      "Seconds",
      "Starts",
      "Completion %",
      "Share %",
      "Upgrade assist %",
    ],
    ...result.episodes.map((e) => [
      e.title,
      e.series,
      e.topic,
      e.format,
      e.access,
      e.duration,
      e.starts,
      e.completion,
      e.share,
      e.assist,
    ]),
  ]
    .map((row) => row.map(escape).join(","))
    .join("\r\n");
}

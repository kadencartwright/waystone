export const series = [
  "Deep Work",
  "Field Notes",
  "The Sound Lab",
  "Studio Practice",
] as const;
const lessons: [string, string, string, number, string][] = [
  ["The attention reset", "Focus", "Lesson", 724, "habits practice"],
  [
    "Design a distraction-free morning",
    "Focus",
    "Workshop",
    1120,
    "habits design",
  ],
  ["What sleep does for memory", "Science", "Interview", 1540, "mind science"],
  ["The two-minute ritual", "Focus", "Lesson", 385, "habits mind"],
  [
    "Reading a forest by ear",
    "Nature",
    "Field recording",
    902,
    "listening science",
  ],
  ["Inside a dawn chorus", "Nature", "Interview", 1342, "listening nature"],
  ["Mapping the night sky", "Science", "Lesson", 658, "nature science"],
  [
    "A slow walk through wetlands",
    "Nature",
    "Field recording",
    1720,
    "mind nature",
  ],
  ["A room has a voice", "Audio", "Lesson", 543, "design listening"],
  ["Build a portable sound kit", "Audio", "Workshop", 1530, "design practice"],
  ["Editing for silence", "Audio", "Workshop", 1240, "listening practice"],
  ["Why rhythm sticks", "Science", "Interview", 963, "mind science"],
  ["Start a daily sketchbook", "Creativity", "Workshop", 743, "habits design"],
  [
    "Better creative feedback",
    "Creativity",
    "Interview",
    1600,
    "mind practice",
  ],
  ["A season of small bets", "Creativity", "Lesson", 692, "habits practice"],
  ["From rough cut to release", "Audio", "Workshop", 1890, "design practice"],
];
export const episodes = lessons.map(
  ([title, topic, format, duration, tags], i) => ({
    id: "ep-" + (i + 1),
    title,
    topic,
    format,
    duration,
    tags: tags.split(" "),
    series: series[Math.floor(i / 4)],
    access: i % 4 === 0 || i % 4 === 3 ? "Free" : "Pro",
  }),
);
export type Episode = (typeof episodes)[number];
export type Row = {
  listener: string;
  episode: string;
  at: number;
  name: string;
  seconds?: number;
};
export function workload(now: number) {
  const rows: Row[] = [];
  let seed = 42;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 120; i++) {
    let paid = i % 5 === 0;
    for (let day = 14; day > 0; day--) {
      const ep = episodes[Math.floor(random() * episodes.length)];
      let at = now - day * 86400000 + Math.floor(random() * 72000000);
      const emit = (name: string, seconds?: number) =>
        rows.push({
          listener: "fan-" + i,
          episode: ep.id,
          at: (at += 1000),
          name,
          seconds,
        });
      emit("PageViewed");
      if (!paid && ep.access === "Pro") {
        emit("LockedEpisodeClicked");
        if (random() < 0.85) {
          emit("UpgradeModalOpened");
          if (random() < 0.55) {
            emit("UpgradeModalInteracted");
            if (random() < 0.24) {
              emit("SubscriptionActivated");
              paid = true;
            }
          }
        }
        continue;
      }
      emit("EpisodeStarted");
      emit("PlaybackHeartbeat", 30);
      if (random() < 0.94 - ep.duration / 4000) {
        emit("EpisodeCompleted");
        if (random() < 0.65) {
          emit("SharePromptRendered");
          if (random() < (ep.tags.includes("practice") ? 0.42 : 0.21))
            emit("ShareLinkCreated");
        }
      }
    }
  }
  return rows.sort((a, b) => a.at - b.at);
}

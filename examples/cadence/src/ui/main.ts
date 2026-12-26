import "@fontsource-variable/dm-sans";
import "@fontsource/instrument-serif/latin-400.css";
import "@fontsource/instrument-serif/latin-400-italic.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "./styles.css";
import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { Cadence } from "./shell.ts";
const id = new URLSearchParams(location.search).get("episode") ?? "";
BrowserHost.mount(
  Cadence,
  { selected: /^ep-([1-9]|1[0-6])$/.test(id) ? id : "ep-1" },
  document.getElementById("app")!,
).pipe(Layer.launch, Effect.runFork);

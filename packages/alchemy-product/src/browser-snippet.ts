import { browser } from "./Browser.ts";
const client = browser();
window.addEventListener("online", () => void client.flush());
window.addEventListener("pagehide", client.reset);
Object.assign(window, { waymark: client });

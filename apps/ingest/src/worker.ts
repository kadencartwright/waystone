import handler from "./handler.ts";
import type { Env } from "./journal.ts";
export { Journal } from "./journal.ts";
export default handler satisfies ExportedHandler<Env>;

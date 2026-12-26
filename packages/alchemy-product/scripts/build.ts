import { assets } from "../src/Cloudflare/Stack.ts";

await assets("dist");
const snippet = await Bun.file("dist/_product/waymark.js").bytes();
console.log(`waymark.js: ${Bun.gzipSync(snippet).length} bytes gzipped`);

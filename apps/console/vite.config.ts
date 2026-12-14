import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

// A dedicated embed document never loads the signed-in application.
export default defineConfig({
  build: {
    rolldownOptions: {
      // Keep the regex engine cacheable across edits to Waystone's schema validators.
      output: {
        codeSplitting: { groups: [{ name: "re2", test: /[\\/]node_modules[\\/]re2js[\\/]/ }] },
      },
      input: ["index", "shared"].map((name) => fileURLToPath(new URL(name + ".html", import.meta.url))),
    },
  },
})

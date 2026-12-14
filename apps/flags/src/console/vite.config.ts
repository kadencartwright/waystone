import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

// A dedicated embed document never loads the signed-in application.
export default defineConfig({
  build: {
    rolldownOptions: {
      input: ["index", "shared"].map((name) => fileURLToPath(new URL(name + ".html", import.meta.url))),
    },
  },
})

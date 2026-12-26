import { defineConfig } from "vite";
export default defineConfig({
  build: {
    rollupOptions: {
      input: { main: "index.html", explorer: "src/ui/console.ts" },
      output: {
        entryFileNames: (chunk) =>
          chunk.name === "explorer"
            ? "_product/explorer.js"
            : "assets/[name]-[hash].js",
      },
    },
  },
});

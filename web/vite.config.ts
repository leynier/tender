import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The daemon serves the built panel from dist/panel: at / on the panel port, at /panel/ on the API port.
export default defineConfig({
  // Relative, so the same build works at / (the panel port) and at /panel/ (the API port).
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  build: { outDir: path.resolve(import.meta.dirname, "../dist/panel"), emptyOutDir: true, chunkSizeWarningLimit: 800 },
  // `bun run dev` here talks to a local daemon's API (set TENDER_API_TOKEN in the browser).
  server: { proxy: { "/api": "http://127.0.0.1:47790" } },
});

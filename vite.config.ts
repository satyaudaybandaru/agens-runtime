import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const api = "http://127.0.0.1:7788";

export default defineConfig({
  root: ".",
  base: "./",
  plugins: [react()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src/ui", import.meta.url)),
    },
  },
  build: {
    outDir: "dist-ui",
    emptyOutDir: true,
    rollupOptions: {
      input: fileURLToPath(new URL("./index.html", import.meta.url)),
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5198,
    strictPort: true,
    proxy: {
      "/api": { target: api, changeOrigin: false },
    },
  },
  preview: {
    host: "127.0.0.1",
    port: 5198,
    strictPort: true,
    proxy: {
      "/api": { target: api, changeOrigin: false },
    },
  },
});

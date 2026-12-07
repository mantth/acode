import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: resolve(import.meta.dirname, "ui/gui"),
  plugins: [react()],
  build: {
    outDir: resolve(import.meta.dirname, "dist/ui/gui/public"),
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3789",
        changeOrigin: false,
        ws: true,
      },
    },
  },
});

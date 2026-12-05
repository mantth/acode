import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { defineConfig } from "vite";

const nodeExternals = new Set([...builtinModules, ...builtinModules.map((mod) => `node:${mod}`)]);

export default defineConfig({
  resolve: {
    conditions: ["node", "import", "default"],
  },
  ssr: {
    target: "node",
    noExternal: true,
  },
  build: {
    ssr: resolve(import.meta.dirname, "src/cli.ts"),
    outDir: resolve(import.meta.dirname, "dist"),
    emptyOutDir: false,
    target: "node22",
    sourcemap: false,
    minify: false,
    rollupOptions: {
      external: (id) => nodeExternals.has(id) || id.startsWith("node:"),
      output: {
        entryFileNames: "desktop-backend.mjs",
        format: "esm",
        codeSplitting: false,
      },
    },
  },
});

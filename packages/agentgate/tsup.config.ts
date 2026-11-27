import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    protocol: "src/protocol.ts",
    express: "src/adapters/express.ts",
    hono: "src/adapters/hono.ts",
    sqlite: "src/store/sqlite.ts",
  },
  format: ["esm"],
  target: "node22",
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: true,
  external: ["express", "hono", "node:sqlite"],
});

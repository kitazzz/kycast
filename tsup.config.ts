import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/decision.ts"],
  format: ["cjs", "esm"],
  // Declarations are bundled by scripts/build-dts.mjs (see rollup.dts.config.mjs)
  dts: false,
  sourcemap: true,
  clean: true,
});

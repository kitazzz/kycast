// Bundle the type declarations into one file.
//
// tsup's own dts bundling treats every file under a path containing
// "node_modules" as an external library. When kycast is installed from Git,
// pnpm builds it inside its store, and some stores live under node_modules
// (e.g. pnpm/action-setup on CI). tsup then emitted an empty index.d.ts that
// re-exported missing files. respectExternal: true makes only `kysely` external.
import { dts } from "rollup-plugin-dts";

export default ["index", "decision"].map(entry => ({
  input: `src/${entry}.ts`,
  output: { file: `dist/${entry}.d.ts`, format: "es" },
  external: [/^kysely($|\/)/],
  plugins: [dts({ respectExternal: true, tsconfig: "tsconfig.json" })],
}));

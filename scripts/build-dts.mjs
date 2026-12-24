#!/usr/bin/env node
// Build dist/index.d.ts with rollup-plugin-dts, copy it to dist/index.d.mts, and
// fail if the result does not declare the public API (a silently empty
// declaration file is what broke Git installs before).
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const rollup = join(root, "node_modules", ".bin", "rollup");
execFileSync(rollup, ["-c", "rollup.dts.config.mjs", "--silent"], { cwd: root, stdio: "inherit" });

const dts = join(root, "dist", "index.d.ts");
for (const name of ["index", "decision"]) {
  copyFileSync(join(root, "dist", `${name}.d.ts`), join(root, "dist", `${name}.d.mts`));
}

const text = readFileSync(dts, "utf8");
const required = ["declare function defineKycast", "declare function kycast", "declare function kycastLogger", "declare function replay", "interface KycastRecording", "declare class RecordNotFoundError", "interface TableEnv"];
const missing = required.filter((s) => !text.includes(s));
const localImports = text.match(/from ['"]\.{1,2}\//g);
if (missing.length || localImports) {
  console.error(text.slice(0, 2000));
  throw new Error(
    `dist/index.d.ts is incomplete: ${missing.length ? `missing ${missing.join(", ")}` : ""}${localImports ? " has relative imports" : ""}`
  );
}
console.log(`DTS dist/index.d.ts, dist/index.d.mts ${text.length} B`);

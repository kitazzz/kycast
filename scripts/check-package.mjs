#!/usr/bin/env node
// Verify kycast from clean consumer projects: ESM import + CJS require at runtime,
// and NodeNext type resolution for both.
//
//   node scripts/check-package.mjs              install the packed tarball
//   node scripts/check-package.mjs --from-git   install as a Git dependency, following README:
//                                               `pnpm add <spec>`, and if pnpm refuses to run
//                                               `prepare`, add the allowBuilds entry it prints
//                                               and install again.
//
//   GIT_SPEC=github:owner/kycast#<sha>   spec for --from-git. Defaults to the local HEAD
//                                        (git+file://...), which needs a clean working tree.
//   CONSUMER_PNPM=12.21.0                pnpm version for the consumer installs (via npx)
//                                        instead of the pnpm on PATH.
//   EXPECT_ALLOWLIST=true|false          --from-git: fail unless pnpm did / did not require
//                                        the allowBuilds entry, so README stays accurate.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const kyselyVersion = process.env.KYSELY_VERSION ?? pkg.devDependencies.kysely;
const tsVersion = pkg.devDependencies.typescript;
const keep = process.argv.includes("--keep");
const fromGit = process.argv.includes("--from-git");

const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });

/** Run pnpm in a consumer; returns { ok, output } with stdout and stderr combined. */
function consumerPnpm(args, cwd) {
  const [cmd, pre] = process.env.CONSUMER_PNPM
    ? ["npx", ["-y", `pnpm@${process.env.CONSUMER_PNPM}`]]
    : ["pnpm", []];
  try {
    const output = execFileSync(cmd, [...pre, ...args, "--reporter=append-only"], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    return { ok: true, output };
  } catch (error) {
    return { ok: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

/**
 * The allowBuilds key pnpm suggests in its hint. pnpm wraps long lines, so join the
 * wrapped pieces; keys contain no whitespace.
 */
function suggestedAllowBuildsKey(output) {
  const match = output.match(/allowBuilds:\s*\n([\s\S]*?):\s*true/);
  return match ? match[1].replace(/\s+/g, "") : null;
}

const work = mkdtempSync(join(tmpdir(), "kycast-check-"));
try {
  let source;
  if (fromGit) {
    if (process.env.GIT_SPEC) {
      source = process.env.GIT_SPEC;
    } else {
      // A Git dependency only sees committed files
      if (run("git", ["status", "--porcelain"], root).trim()) {
        throw new Error("--from-git installs HEAD, but the working tree has uncommitted changes");
      }
      const sha = run("git", ["rev-parse", "HEAD"], root).trim();
      source = `git+file://${root}#${sha}`;
    }
  } else {
    run("pnpm", ["pack", "--pack-destination", work], root);
    source = join(work, readdirSync(work).find((f) => f.endsWith(".tgz")));

    const listing = run("tar", ["-tzf", source], work).split("\n").filter(Boolean);
    for (const f of ["dist/index.js", "dist/index.mjs", "dist/index.d.ts", "dist/index.d.mts", "dist/decision.js", "dist/decision.mjs", "dist/decision.d.ts", "dist/decision.d.mts", "LICENSE"]) {
      if (!listing.includes(`package/${f}`)) throw new Error(`tarball is missing ${f}`);
    }
  }
  console.log(`installing kycast from ${source}`);

  // Shared consumer source: kycast(db) and kycast(tx) must type-check.
  const types = `
interface DB { orders: { id: string; status: string } }
function check(db: Kysely<DB>, tx: Transaction<DB>) {
  const a = kycast(db);
  const b = kycast(tx);
  return [a.table("orders"), b.table("orders"), a.query, b.query, kycastLogger()] as const;
}
const db = new Kysely<DB>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (d) => new SqliteIntrospector(d),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});
if (typeof check(db, db as unknown as Transaction<DB>)[0] !== "function") throw new Error("table() is not callable");
console.log("ok");
`;
  const kyselyNames = "DummyDriver, Kysely, SqliteAdapter, SqliteIntrospector, SqliteQueryCompiler, type Transaction";

  const consumers = {
    esm: `import { ${kyselyNames} } from "kysely";\nimport { kycast, kycastLogger, defineKycast } from "kycast";\nimport { accept } from "kycast/decision";\nvoid defineKycast;\nvoid accept(1);\n${types}`,
    cjs: `import { ${kyselyNames} } from "kysely";\nimport { kycast, kycastLogger, defineKycast } from "kycast";\nimport { accept } from "kycast/decision";\nvoid defineKycast;\nvoid accept(1);\n${types}`,
  };

  for (const [kind, code] of Object.entries(consumers)) {
    const dir = join(work, kind);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: `consumer-${kind}`, private: true, type: kind === "esm" ? "module" : "commonjs" }, null, 2),
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "NodeNext",
          moduleResolution: "NodeNext",
          target: "ES2022",
          // TS defaults for ES2022 plus AsyncDisposable, which Kysely 0.28's declarations need
          lib: ["ES2022", "DOM", "ESNext.Disposable"],
          strict: true,
          outDir: "out",
          rootDir: "src",
          // Check kycast's published declarations too, not just their use
          skipLibCheck: false,
        },
        include: ["src"],
      }),
    );
    writeFileSync(join(dir, "src", "index.ts"), code);
    const addArgs = ["add", source, `kysely@${kyselyVersion}`, `typescript@${tsVersion}`];
    let result = consumerPnpm(addArgs, dir);
    let allowlisted = false;
    if (!result.ok && fromGit && result.output.includes("ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED")) {
      // README: copy the entry pnpm prints into pnpm-workspace.yaml and install again
      const key = suggestedAllowBuildsKey(result.output);
      if (!key) throw new Error(`could not find the allowBuilds hint in pnpm output:\n${result.output}`);
      writeFileSync(join(dir, "pnpm-workspace.yaml"), `allowBuilds:\n  ${JSON.stringify(key)}: true\n`);
      console.log(`  ${kind}: pnpm required allowBuilds entry ${key}`);
      allowlisted = true;
      result = consumerPnpm(addArgs, dir);
    }
    if (!result.ok) throw new Error(`${kind}: pnpm add failed:\n${result.output}`);
    if (fromGit && process.env.EXPECT_ALLOWLIST) {
      const expected = process.env.EXPECT_ALLOWLIST === "true";
      if (allowlisted !== expected) {
        throw new Error(
          `${kind}: expected pnpm ${expected ? "to" : "not to"} require an allowBuilds entry, but it ${allowlisted ? "did" : "did not"}. Update README's pnpm note.`
        );
      }
    }
    try {
      run(join(dir, "node_modules", ".bin", "tsc"), ["-p", "."], dir);
    } catch (error) {
      // Show how kycast was installed and built; the cause is usually there, not in tsc
      console.error(`--- ${kind}: pnpm add output ---\n${result.output}\n--- end ---`);
      const dist = join(dir, "node_modules", "kycast", "dist");
      console.error(`--- ${kind}: ${dist} ---\n${run("ls", ["-la", dist], dir)}`);
      throw error;
    }
    const out = run("node", [join(dir, "out", "index.js")], dir).trim();
    if (out !== "ok") throw new Error(`${kind} consumer printed: ${out}`);

    // The emitted code must actually use the intended entry point.
    const emitted = readFileSync(join(dir, "out", "index.js"), "utf8");
    const usesRequire = emitted.includes('require("kycast")');
    if ((kind === "cjs") !== usesRequire) throw new Error(`${kind} consumer did not load kycast via ${kind === "cjs" ? "require" : "import"}`);
    console.log(`✓ ${kind}: install, NodeNext typecheck, runtime load`);
  }
  console.log(`✓ package check passed (${fromGit ? "git dependency" : "tarball"}, kysely ${kyselyVersion})`);
} finally {
  if (keep) console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}

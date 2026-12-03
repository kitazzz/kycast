// テスト専用: 同じテストを SQLite と PostgreSQL（PGlite）の両方で回すためのヘルパー
import { PGlite } from "@electric-sql/pglite";
import Database from "better-sqlite3";
import { Kysely, SqliteDialect, sql } from "kysely";
import type { Generated } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { kycastLogger } from "./logger.js";

export interface Order {
  id: string;
  status: string;
  amount: number;
  createdAt: Generated<string>;
}

/** createdAt を持たないテーブル */
export interface Tag {
  id: string;
  name: Generated<string>;
}

/** id を DB 側で生成するテーブル */
export interface Event {
  id: Generated<string>;
  name: string;
}

/** 列名にカンマと空白を含むテーブル */
export interface Weird {
  id: string;
  a: string | null;
  b: string | null;
  "a, b": string | null;
}

export interface TestDB {
  orders: Order;
  tags: Tag;
  events: Event;
  weird: Weird;
}

export interface TestContext {
  db: Kysely<TestDB>;
  /** kycast 経由かどうかに関わらず、発行された SQL */
  sqls: string[];
  reset(): Promise<void>;
  destroy(): Promise<void>;
}

type Ddl = { orders: string; tags: string; events: string; weird: string };

const DDL: Record<"sqlite" | "postgres", Ddl> = {
  sqlite: {
    orders: `CREATE TABLE orders (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, amount INTEGER NOT NULL,
      createdAt TEXT NOT NULL DEFAULT (datetime('now')))`,
    tags: `CREATE TABLE tags (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT 'default')`,
    events: `CREATE TABLE events (
      id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))), name TEXT NOT NULL)`,
    weird: `CREATE TABLE weird (id TEXT PRIMARY KEY, a TEXT, b TEXT, "a, b" TEXT)`,
  },
  postgres: {
    orders: `CREATE TABLE orders (
      id TEXT PRIMARY KEY, status TEXT NOT NULL, amount INTEGER NOT NULL,
      "createdAt" TEXT NOT NULL DEFAULT (now()::text))`,
    tags: `CREATE TABLE tags (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT 'default')`,
    events: `CREATE TABLE events (
      id TEXT PRIMARY KEY DEFAULT (gen_random_uuid()::text), name TEXT NOT NULL)`,
    weird: `CREATE TABLE weird (id TEXT PRIMARY KEY, a TEXT, b TEXT, "a, b" TEXT)`,
  },
};

async function createContext(kind: "sqlite" | "postgres"): Promise<TestContext> {
  const sqls: string[] = [];
  const db = new Kysely<TestDB>({
    dialect:
      kind === "sqlite"
        ? new SqliteDialect({ database: new Database(":memory:") })
        : new PGliteDialect(new PGlite()),
    log: kycastLogger((e) => void sqls.push(e.sql)),
  });
  const ddl = DDL[kind];
  return {
    db,
    sqls,
    async reset() {
      for (const t of ["orders", "tags", "events", "weird"] as const) {
        await sql.raw(`DROP TABLE IF EXISTS ${t}`).execute(db);
        await sql.raw(ddl[t]).execute(db);
      }
      sqls.length = 0;
    },
    destroy: () => db.destroy(),
  };
}

export const DIALECTS = [
  { name: "SQLite", create: () => createContext("sqlite") },
  { name: "PostgreSQL (PGlite)", create: () => createContext("postgres") },
] as const;

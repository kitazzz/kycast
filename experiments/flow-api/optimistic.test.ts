import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import SQLite from "better-sqlite3";
import { Kysely, SqliteDialect } from "kysely";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WriteConflict } from "./binding.js";
import { cast, type DB } from "./orders.js";
import { placeExplicit, placeOptimistic } from "./optimistic.js";

const request = { id: "o1", stockId: "east", customerId: "c", quantity: 30 };
let dir: string;
let local: SQLite.Database;
let other: SQLite.Database;
let db: Kysely<DB>;
let afterRead: (() => void) | undefined;
let statements: string[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kycast-optimistic-"));
  const file = join(dir, "orders.db");
  local = new SQLite(file);
  local.pragma("journal_mode = WAL");
  local.exec(`
    create table stocks (id text primary key, available integer, safety integer, version integer);
    create table orders (id text primary key, customerId text, quantity integer);
    insert into stocks values ('east',35,5,7), ('west',18,3,1);
  `);
  other = new SQLite(file);
  statements = [];
  afterRead = undefined;
  db = new Kysely<DB>({
    dialect: new SqliteDialect({ database: local }),
    log(event) {
      if (event.level !== "query") return;
      statements.push(event.query.sql);
      if (event.query.sql.startsWith("select")) {
        const intervene = afterRead;
        afterRead = undefined;
        intervene?.();
      }
    },
  });
});

afterEach(async () => {
  await db.destroy();
  other.close();
  rmSync(dir, { recursive: true, force: true });
});

const stock = () => other.prepare("select available, version from stocks where id = 'east'").get();
const orders = () => other.prepare("select quantity from orders").all();
const intervene = "update stocks set available = 34, version = version + 1 where id = 'east'";

describe.each([placeOptimistic, placeExplicit].map(flow => ({ id: flow.id, flow })))("$id", ({ flow }) => {
  const run = () => cast.atomic(db, tx => flow(tx, request));

  it("checks and increments in a single SQL update without a lock", async () => {
    expect(await run()).toMatchObject({ kind: "accepted" });
    expect(stock()).toEqual({ available: 5, version: 8 });
    expect(orders()).toEqual([{ quantity: 30 }]);
    const updates = statements.filter(s => s.startsWith("update"));
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatch(/"version" = "version" \+ 1 .*"id" = \? and "version" = \?/);
    expect(statements.join(" ")).not.toMatch(/for update/i);
  });

  it.each([intervene, "delete from stocks where id = 'east'"])(
    "detects a stale or deleted row after an intervening statement in the same transaction: %s",
    async sql => {
      afterRead = () => local.exec(sql);
      await expect(run()).rejects.toMatchObject({ table: "stocks", id: "east", expected: 7 });
      expect(stock()).toEqual({ available: 35, version: 7 });
      expect(orders()).toEqual([]);
    }
  );

  it("keeps a concurrent WAL snapshot failure separate and retries from fresh facts", async () => {
    afterRead = () => other.exec(intervene);
    await expect(run()).rejects.toMatchObject({ code: "SQLITE_BUSY_SNAPSHOT" });
    expect(stock()).toEqual({ available: 34, version: 8 });
    expect(await run()).toMatchObject({ kind: "rejected", code: "InsufficientStock" });
    expect(orders()).toEqual([]);
  });
});

it("isolates observations by row and binding and consumes each read once", async () => {
  await db.transaction().execute(async trx => {
    const a = cast(trx);
    const b = cast(trx);
    await a.run(["stocks"], async ({ stocks }) => stocks.get("east"));
    const save = (tx: typeof a, id: string) =>
      tx.run(["stocks"], async (_, { stocks }) => stocks.update(id, { available: 10 }));
    await expect(save(a, "west")).rejects.toThrow(/Read stocks/);
    await expect(save(b, "east")).rejects.toThrow(/Read stocks/);
    await save(a, "east");
    await expect(save(a, "east")).rejects.toThrow(/Read stocks/);
  });
  expect(stock()).toEqual({ available: 10, version: 8 });
});

it("cannot replace an earlier observation by rereading a newer version", async () => {
  await expect(db.transaction().execute(async trx => {
    const tx = cast(trx);
    const read = () => tx.run(["stocks"], async ({ stocks }) => stocks.getOrThrow("east"));
    await read();
    local.exec(intervene);
    await read();
  })).rejects.toBeInstanceOf(WriteConflict);
});

it("requires an explicit matching expectation for a detached update", async () => {
  const save = (version: number) => db.transaction().execute(trx =>
    cast(trx).run(["stocks"], async (_, { stocks }) =>
      stocks.update("east", { available: 9 }, { expect: { version } })));
  await expect(save(6)).rejects.toBeInstanceOf(WriteConflict);
  await save(7);
  expect(stock()).toEqual({ available: 9, version: 8 });
});

it("applies the same binding guard to memory", async () => {
  const memory = cast.memory({ stocks: [{ id: "east", available: 35, safety: 5, version: 7 }] });
  await cast.atomic(memory, tx => placeOptimistic(tx, request));
  await expect(memory.transaction(tx => tx.run(["stocks"], async (_, { stocks }) =>
    stocks.update("east", { available: 9 }, { expect: { version: 7 } })))).rejects.toBeInstanceOf(WriteConflict);
  expect(memory.rows("stocks")[0]).toMatchObject({ available: 5, version: 8 });
});

it("does not retain a version for use across autocommit statements", async () => {
  await expect(placeOptimistic(cast(db), request)).rejects.toThrow(/transaction/);
  expect(stock()).toEqual({ available: 35, version: 7 });
});

it("rejects a projection without the managed version before a write", async () => {
  await expect(db.transaction().execute(trx => cast(trx).run(["stocks"], async ({ stocks }) =>
    stocks.find({ select: ["id", "available"] })))).rejects.toThrow(/Read id and version/);
});

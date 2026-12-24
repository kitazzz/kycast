// 2つの独立した接続で、forUpdate が他の接続の書き込みを実際に待たせることを確かめる。
// PGlite は接続を1つしか持てないので、KYCAST_PG_URL の PostgreSQL に対してだけ実行する（CI で設定）。
import { randomUUID } from "node:crypto";
import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accept, defineKycast, kycast, reject, WriteConflict, type VersionRules } from "./index.js";

// 接続先の既存テーブルや並行して実行中のテストには触れない。
const table = `kycast_locking_${randomUUID().replace(/-/g, "")}` as const;
const stocks = `kycast_stocks_${randomUUID().replace(/-/g, "")}` as const;
const orders = `kycast_orders_${randomUUID().replace(/-/g, "")}` as const;
type DB = Record<typeof table, { id: string; name: string }>
  & Record<typeof stocks, { id: string; available: number; safety: number; version: number }>
  & Record<typeof orders, { id: string; stockId: string; quantity: number }>;

const url = process.env.KYCAST_PG_URL;

describe.skipIf(!url)("forUpdate across two PostgreSQL connections", () => {
  const connect = () =>
    new Kysely<DB>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) });
  let inside: Kysely<DB>;
  let outside: Kysely<DB>;
  let observer: Kysely<DB>;
  let created = false;

  beforeAll(async () => {
    [inside, outside, observer] = [connect(), connect(), connect()];
    await observer.transaction().execute(async (tx) => {
      await tx.schema.createTable(table)
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("name", "text", (column) => column.notNull())
        .execute();
      await tx.schema.createTable(stocks)
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("available", "integer", (column) => column.notNull())
        .addColumn("safety", "integer", (column) => column.notNull())
        .addColumn("version", "integer", column => column.notNull().defaultTo(1))
        .execute();
      await tx.schema.createTable(orders)
        .addColumn("id", "text", (column) => column.primaryKey())
        .addColumn("stockId", "text", (column) => column.notNull())
        .addColumn("quantity", "integer", (column) => column.notNull())
        .execute();
    });
    created = true;
    await observer.insertInto(table).values({ id: "1", name: "first" }).execute();
  });
  afterAll(async () => {
    try {
      if (created) {
        for (const name of [orders, stocks, table]) await observer.schema.dropTable(name).execute();
      }
    } finally {
      await Promise.all([inside, outside, observer].map((db) => db.destroy()));
    }
  });

  const pid = async (db: Kysely<DB>) =>
    (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(db)).rows[0].pid;

  const expectBlocked = async (outsidePid: number, insidePid: number) => {
    // 時間ではなく、外の接続がこのトランザクションを待っていることをサーバーに確かめてから進む
    await expect
      .poll(
        async () =>
          (await sql<{ pids: number[] }>`SELECT pg_blocking_pids(${outsidePid}::int) AS pids`.execute(observer))
            .rows[0].pids,
        { timeout: 5_000 }
      )
      .toEqual([insidePid]);
  };

  it("makes an outside update wait from the locking read until commit, so neither write is lost", async () => {
    const outsidePid = await pid(outside);
    const rename = kycast(outside).table(table);
    let outsideUpdate: Promise<{ name: string }> | undefined;

    const saved = await inside.transaction().execute(async (tx) => {
      const insidePid = await pid(tx);
      const rows = kycast(tx).table(table);
      const row = await rows(({ getOrThrow }) => getOrThrow("1", { forUpdate: true }));

      outsideUpdate = rename(({ update }) => update("1", { name: "outside" }));
      outsideUpdate.catch(() => undefined);
      await expectBlocked(outsidePid, insidePid);

      return rows(({ update }) => update("1", { name: `${row.name}!` }));
    });

    expect(saved.name).toBe("first!");
    expect((await outsideUpdate!).name).toBe("outside");
    const { name } = await observer.selectFrom(table).select("name").executeTakeFirstOrThrow();
    expect(name).toBe("outside");
  });

  it.each([
    { forUpdate: true, secondRead: 5, committed: 30 },
    { forUpdate: false, secondRead: 35, committed: 60 },
  ])("READ COMMITTED with forUpdate=$forUpdate commits $committed units", async ({
    forUpdate, secondRead, committed,
  }) => {
    const stockId = forUpdate ? "locked" : "unlocked";
    await observer.insertInto(stocks).values({ id: stockId, available: 35, safety: 5, version: 1 }).execute();

    const placeOrder = (db: Kysely<DB>, id: string, afterRead?: () => Promise<void>) =>
      db.transaction().setIsolationLevel("read committed").execute(async (tx) => {
        await sql`set local lock_timeout = '5s'`.execute(tx);
        return kycast(tx).table(stocks, orders)(async (tables) => {
          const inventory = tables[stocks];
          const row = forUpdate
            ? await inventory.getOrThrow(stockId, { forUpdate: true })
            : await inventory.getOrThrow(stockId);
          await afterRead?.();
          const remaining = row.available - 30;
          if (remaining < row.safety) return { seen: row.available, accepted: false };
          await inventory.update(stockId, { available: remaining });
          await tables[orders].create({ id, stockId, quantity: 30 });
          return { seen: row.available, accepted: true };
        });
      });

    const [insidePid, outsidePid] = await Promise.all([pid(inside), pid(outside)]);
    let second: ReturnType<typeof placeOrder> | undefined;
    try {
      const first = await placeOrder(inside, stockId + "-a", async () => {
        second = placeOrder(outside, stockId + "-b");
        second.catch(() => undefined); // Await the result after the first transaction releases its lock.
        if (forUpdate) await expectBlocked(outsidePid, insidePid);
        else await second; // Commit B before A writes its stale balance.
      });
      expect(first).toEqual({ seen: 35, accepted: true });
      expect(await second).toEqual({ seen: secondRead, accepted: !forUpdate });
    } finally {
      await second?.catch(() => undefined);
    }

    // The balance alone is identical. Check committed orders from a third connection.
    const stock = await observer.selectFrom(stocks)
      .select("available").where("id", "=", stockId).executeTakeFirstOrThrow();
    const saved = await observer.selectFrom(orders).select("quantity").where("stockId", "=", stockId).execute();
    expect(stock.available).toBe(5);
    expect(saved.reduce((sum, row) => sum + row.quantity, 0)).toBe(committed);
  }, 12_000);

  it("commits one unlocked order and rejects the stale write under READ COMMITTED", async () => {
    const stockId = "guarded";
    await observer.insertInto(stocks).values({ id: stockId, available: 35, safety: 5, version: 7 }).execute();
    const rules: VersionRules<DB> = {};
    rules[stocks] = { version: "version" };
    const cast = defineKycast<DB>().tables(rules);
    const observed: number[] = [];
    const placeOrder = cast.flow("guardedOrder").table(stocks, orders)
      .read("load", async (tables, input: { id: string; afterRead?: () => Promise<void> }) => {
        const stock = await tables[stocks].findOne({
          select: ["available", "safety"],
          condition: eb => eb("id", "=", stockId),
        });
        if (!stock) throw new Error("Missing fixture");
        expect(Object.keys(stock).sort()).toEqual(["available", "safety"]);
        const { available, safety } = stock;
        observed.push(available);
        await input.afterRead?.();
        return { id: input.id, available, safety };
      })
      .decide("plan", ({ id, available, safety }) => {
        const remaining = available - 30;
        return remaining < safety ? reject("InsufficientStock") : accept({ id, remaining });
      })
      .write("save", async (tables, { id, remaining }) => {
        await tables[stocks].update(stockId, { available: remaining });
        return tables[orders].create({ id, stockId, quantity: 30 });
      });

    const run = (db: Kysely<DB>, id: string, afterRead?: () => Promise<void>) =>
      db.transaction().setIsolationLevel("read committed").execute(async tx => {
        await sql`set local lock_timeout = '5s'`.execute(tx);
        return placeOrder(cast(tx), { id, afterRead });
      });

    await expect(run(inside, "guarded-a", async () => {
      expect(await run(outside, "guarded-b")).toMatchObject({ kind: "accepted" });
    })).rejects.toBeInstanceOf(WriteConflict);
    expect(observed).toEqual([35, 35]);
    expect(await observer.selectFrom(stocks).select(["available", "version"])
      .where("id", "=", stockId).executeTakeFirstOrThrow()).toEqual({ available: 5, version: 8 });
    expect(await observer.selectFrom(orders).select(["id", "quantity"])
      .where("stockId", "=", stockId).execute()).toEqual([{ id: "guarded-b", quantity: 30 }]);
  }, 12_000);

  it("rejects an explicit version carried from a preview before the next transaction", async () => {
    const id = "preview";
    await observer.insertInto(stocks).values({ id, available: 35, safety: 5, version: 1 }).execute();
    const preview = await inside.selectFrom(stocks).select("version").where("id", "=", id).executeTakeFirstOrThrow();
    await outside.updateTable(stocks).set({ available: 34, version: 2 }).where("id", "=", id).execute();
    const rules: VersionRules<DB> = {};
    rules[stocks] = { version: "version" };
    const cast = defineKycast<DB>().tables(rules);
    const save = cast.flow("savePreview").table(stocks)
      .decide("plan", (version: number) => accept(version))
      .write("save", (tables, version) =>
        tables[stocks].update(id, { available: 5 }, { expect: { version } }));
    await expect(cast.atomic(inside, tx => save(tx, preview.version))).rejects.toBeInstanceOf(WriteConflict);
    expect(await observer.selectFrom(stocks).select(["available", "version"]).where("id", "=", id)
      .executeTakeFirstOrThrow()).toEqual({ available: 34, version: 2 });
  });
});

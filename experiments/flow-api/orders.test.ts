import { PGlite } from "@electric-sql/pglite";
import { Kysely, sql } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineKycast } from "./binding.js";
import { accept, reject } from "./flow.js";
import { cast, checkout, consumeQuota, placeBasket, placeOrder, splitOrder, type DB, type OrderStore } from "./orders.js";

const seed = {
  stocks: [
    { id: "east", available: 35, safety: 5, version: 7 },
    { id: "west", available: 18, safety: 3, version: 1 },
  ],
  quotas: [{ id: "buyer", remaining: 25 }],
};
const request = { id: "o1", customerId: "buyer", stockId: "east", quantity: 30 };
const split = { id: "o1", customerId: "buyer", primaryId: "east", backupId: "west", quantity: 40 };
const basket = { id: "o1", customerId: "buyer" };
type Transaction = ReturnType<typeof cast.memory>["transaction"];
type Snapshot = { [K in keyof DB]: DB[K][] };

function inMemory() {
  const memory = cast.memory(seed);
  return {
    store: memory,
    transaction: memory.transaction,
    snapshot: async (): Promise<Snapshot> => ({
      stocks: memory.rows("stocks"), orders: memory.rows("orders"),
      quotas: memory.rows("quotas"), allocations: memory.rows("allocations"),
    }),
  };
}

const statements: string[] = [];
let db: Kysely<DB>;
beforeAll(async () => {
  db = new Kysely<DB>({
    dialect: new PGliteDialect(new PGlite()),
    log: event => { if (event.level === "query") statements.push(event.query.sql); },
  });
  await sql`create table stocks (id text primary key, available int, safety int, version int not null)`.execute(db);
  await sql`create table orders (id text primary key, "customerId" text, quantity int)`.execute(db);
  await sql`create table allocations (id text primary key, "orderId" text, "stockId" text, quantity int)`.execute(db);
  await sql`create table quotas (id text primary key, remaining int)`.execute(db);
}, 30_000);
afterAll(() => db.destroy());

async function inPostgres() {
  await sql`truncate stocks, orders, allocations, quotas`.execute(db);
  await db.insertInto("stocks").values(seed.stocks).execute();
  await db.insertInto("quotas").values(seed.quotas).execute();
  statements.length = 0;
  const transaction: Transaction = work => db.transaction().execute(tx => work(cast(tx)));
  return {
    store: db,
    transaction,
    snapshot: async (): Promise<Snapshot> => ({
      stocks: await db.selectFrom("stocks").selectAll().orderBy("id").execute(),
      orders: await db.selectFrom("orders").selectAll().orderBy("id").execute(),
      quotas: await db.selectFrom("quotas").selectAll().orderBy("id").execute(),
      allocations: await db.selectFrom("allocations").selectAll().orderBy("id").execute(),
    }),
  };
}

describe.each([
  { label: "kycastMemory", create: inMemory },
  { label: "PGlite", create: inPostgres },
])("$label", ({ create }) => {
  let store: OrderStore;
  let transaction: Transaction;
  let snapshot: () => Promise<Snapshot>;
  beforeEach(async () => { ({ store, transaction, snapshot } = await create()); });

  it("accepts equality at the reserve boundary and advances the managed version", async () => {
    expect(await cast.atomic(store, tx => placeOrder(tx, request))).toEqual({
      kind: "accepted", value: { ...basket, quantity: 30 },
    });
    const state = await snapshot();
    expect(state.stocks[0]).toMatchObject({ available: 5, version: 8 });
    expect(state.orders).toEqual([{ ...basket, quantity: 30 }]);
  });

  it("initializes a managed column and advances it for every write", async () => {
    const createStock = cast.flow("createStock").table("stocks")
      .decide("plan", (id: string) => accept({ id, safety: 0, available: 10 }))
      .write("save", ({ stocks }, row) => stocks.create(row));
    const adjust = cast.flow("adjust").table("stocks")
      .read("stock", ({ stocks }, id: string) => stocks.getOrThrow(id))
      .decide("plan", stock => accept(stock))
      .write("save", ({ stocks }, stock) => stocks.update(stock.id, { available: stock.available - 1 }));
    await transaction(async tx => {
      expect(await createStock(tx, "north")).toMatchObject({ value: { version: 1 } });
      await adjust(tx, "north");
      await adjust(tx, "north");
    });
    expect((await snapshot()).stocks.find(s => s.id === "north")?.version).toBe(3);
  });

  it("returns typed shortage detail and performs no write", async () => {
    const before = await snapshot();
    const result = await cast.atomic(store, tx => placeOrder(tx, { ...request, quantity: 31 }));
    expect(result).toEqual(reject("InsufficientStock", { stockId: "east", shortBy: 1 }));
    expect(await snapshot()).toEqual(before);
  });

  it("uses the backup only for the shortfall and preserves both reserves", async () => {
    expect((await cast.atomic(store, tx => splitOrder(tx, split))).kind).toBe("accepted");
    const state = await snapshot();
    expect(state.stocks.map(s => s.available)).toEqual([5, 8]);
    expect(state.allocations.map(a => [a.stockId, a.quantity])).toEqual([["east", 30], ["west", 10]]);
  });

  it("rejects the entire split before saving a partial reservation", async () => {
    const before = await snapshot();
    expect(await cast.atomic(store, tx => splitOrder(tx, { ...split, quantity: 47 })))
      .toEqual(reject("InsufficientStock", { shortBy: 2 }));
    expect(await snapshot()).toEqual(before);
  });

  it("cannot count the same warehouse twice", async () => {
    expect(await cast.atomic(store, tx => splitOrder(tx, { ...split, backupId: split.primaryId })))
      .toEqual(reject("DuplicateWarehouse"));
    expect((await snapshot()).orders).toHaveLength(0);
  });

  it("tracks repeated SKUs in line order and writes only the accepted totals", async () => {
    const lines = [
      { stockId: "east", quantity: 20 }, { stockId: "east", quantity: 11 },
      { stockId: "missing", quantity: 1 }, { stockId: "east", quantity: 10 },
      { stockId: "west", quantity: 0 },
    ];
    const result = await cast.atomic(store, tx => placeBasket(tx, { ...basket, lines }));
    if (result.kind === "rejected") throw new Error(result.code);
    expect(result.value.declined).toEqual([
      { line: 2, reason: reject("InsufficientStock", { stockId: "east", shortBy: 1 }) },
      { line: 3, reason: reject("UnknownStock", { stockId: "missing" }) },
      { line: 5, reason: reject("InvalidQuantity") },
    ]);
    const state = await snapshot();
    expect(state.orders).toEqual([{ ...basket, quantity: 30 }]);
    expect(state.allocations.map(a => a.quantity)).toEqual([20, 10]);
    expect(state.stocks[0]).toMatchObject({ available: 5, version: 8 });
    expect(state.stocks[1]).toEqual(seed.stocks[1]);
  });

  it("rejects empty or wholly declined baskets with line detail and no writes", async () => {
    const before = await snapshot();
    expect(await cast.atomic(store, tx => placeBasket(tx, { ...basket, lines: [] })))
      .toEqual(reject("NoAcceptedLines", []));
    const lines = [{ stockId: "east", quantity: 32 }];
    expect(await cast.atomic(store, tx => placeBasket(tx, { ...basket, lines }))).toEqual(reject("NoAcceptedLines", [
      { line: 1, reason: reject("InsufficientStock", { stockId: "east", shortBy: 2 }) },
    ]));
    expect(await snapshot()).toEqual(before);
  });

  it("commits both flows when the quota admits the order", async () => {
    const result = await checkout(store, { ...request, quantity: 25 });
    expect(result).toEqual(accept({ ...basket, quantity: 25 }));
    const state = await snapshot();
    expect(state.stocks[0].available).toBe(10);
    expect(state.quotas[0].remaining).toBe(0);
    expect(state.orders).toHaveLength(1);
  });

  it("rolls back order, balance and version when the second flow rejects", async () => {
    const before = await snapshot();
    expect(await checkout(store, request)).toEqual(reject("QuotaExceeded", { shortBy: 5 }));
    expect(await snapshot()).toEqual(before);
  });

  it("returns the first rejection without calling the second flow", async () => {
    const before = await snapshot();
    const result = await checkout(store, { ...request, customerId: "missing", quantity: 31 });
    expect(result).toEqual(reject("InsufficientStock", { stockId: "east", shortBy: 1 }));
    expect(await snapshot()).toEqual(before);
  });

  async function compose(tx: ReturnType<typeof cast>) {
    const order = await placeOrder(tx, request);
    if (order.kind === "rejected") return order;
    return consumeQuota(tx, order.value);
  }

  it("control: a plain transaction commits the first flow despite the quota rejection", async () => {
    const result = await transaction(compose);
    expect(result).toEqual(reject("QuotaExceeded", { shortBy: 5 }));
    const state = await snapshot();
    expect(state.orders).toHaveLength(1);
    expect(state.stocks[0]).toMatchObject({ available: 5, version: 8 });
    expect(state.quotas).toEqual(seed.quotas);
  });

  it("commits after rejection only when explicitly requested in atomic", async () => {
    const result = await cast.atomic(store, compose, { onRejection: "commit" });
    expect(result).toEqual(reject("QuotaExceeded", { shortBy: 5 }));
    const state = await snapshot();
    expect(state.orders).toEqual([{ ...basket, quantity: 30 }]);
    expect(state.stocks[0]).toMatchObject({ available: 5, version: 8 });
    expect(state.quotas).toEqual(seed.quotas);
  });

  it("returns the original rejected value with detail after rolling back", async () => {
    const before = await snapshot();
    const rejection = reject("Late", { line: 2, shortBy: 1 });
    const outcome = await cast.atomic(store, async tx => {
      await placeOrder(tx, request);
      return rejection;
    });
    expect(outcome).toBe(rejection);
    expect(await snapshot()).toEqual(before);
  });

  it("rolls back an invalid result even if an untyped caller opts into commit", async () => {
    const before = await snapshot();
    await expect(cast.atomic(store, async tx => {
      await placeOrder(tx, request);
      return JSON.parse('{"kind":"rejected"}');
    }, { onRejection: "commit" })).rejects.toThrow(TypeError);
    expect(await snapshot()).toEqual(before);
  });

  it("never converts a thrown error to a rejection, even with explicit commit", async () => {
    const before = await snapshot();
    const failure = new TypeError("QuotaExceeded");
    await expect(cast.atomic(store, async tx => {
      await placeOrder(tx, request);
      throw failure;
    }, { onRejection: "commit" })).rejects.toBe(failure);
    expect(await snapshot()).toEqual(before);
  });

  it("propagates unexpected failures and rolls back the first flow", async () => {
    const before = await snapshot();
    await expect(checkout(store, { ...request, customerId: "missing" })).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });
});

it("skips the backup query when the first warehouse suffices", async () => {
  const { store } = await inPostgres();
  await cast.atomic(store, tx => splitOrder(tx, { ...split, quantity: 20 }));
  expect(statements.filter(s => /select .* from "stocks"/i.test(s))).toHaveLength(1);
  expect(statements.some(s => s.endsWith("for update"))).toBe(true);
});

it("isolates factory settings on one cached Kysely transaction", async () => {
  await inPostgres();
  // Control only: a second factory with no version management for this table.
  const alternate = defineKycast<DB>().tables({});
  const other = alternate.flow("other").table("stocks")
    .decide("plan", (id: string) => accept(id))
    .write("save", ({ stocks }, id) => stocks.update(id, { available: 25 }));
  await db.transaction().execute(async tx => {
    await placeOrder(cast(tx), { ...request, quantity: 5 });
    const saved = await other(alternate(tx), "east");
    expect(saved).toMatchObject({ kind: "accepted", value: { available: 25, safety: 5, version: 8 } });
    expect(() => placeOrder(alternate(tx) as unknown as ReturnType<typeof cast>, request)).toThrow(/factory/);
  });
});

it("refuses an existing SQL transaction rather than pretending to own its commit", async () => {
  await db.transaction().execute(async tx => {
    await expect(cast.atomic(tx, async () => accept(0))).rejects.toThrow(/open transaction/);
  });
});

it("requires the memory store to use the same factory, even for a decision-only callback", async () => {
  const another = defineKycast<DB>().tables({ stocks: { version: "version" } });
  await expect(cast.atomic(another.memory(), async () => accept(0))).rejects.toThrow(/same factory/);
});

it("propagates a transaction failure that replaces the rollback signal", async () => {
  const memory = cast.memory(seed);
  const failure = new Error("Rollback on rejection");
  const broken = {
    ...memory,
    transaction: async <R>(work: (tx: ReturnType<typeof cast>) => Promise<R>) => {
      try {
        return await memory.transaction(work);
      } catch {
        throw failure;
      }
    },
  };
  await expect(checkout(broken, request)).rejects.toBe(failure);
});

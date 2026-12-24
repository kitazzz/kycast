// 同じハンドラーを SQLite・PostgreSQL（PGlite）・kycastMemory() で動かし、
// 同じ行・同じ結果・同じエラーになることを確かめる
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KycastConstraintError, KycastInputError, RecordNotFoundError } from "./errors.js";
import { kycast, type Kycast } from "./kycast.js";
import { kycastMemory } from "./memory.js";
import { DIALECTS, type TestContext, type TestDB } from "./test-dialects.js";

const SEED = {
  orders: [
    { id: "1", status: "PENDING", amount: 100, createdAt: "2024-01-01" },
    { id: "2", status: "DONE", amount: 200, createdAt: "2024-01-02" },
    { id: "3", status: "DONE", amount: 50, createdAt: "2024-01-03" },
  ],
  weird: [
    { id: "w1", a: "x", b: "x", "a, b": null },
    { id: "w2", a: null, b: "y", "a, b": "z" },
    { id: "w3", a: "y", b: null, "a, b": null },
  ],
  tags: [{ id: "t1", name: "red" }],
};

type Table = "orders" | "weird" | "tags" | "events";

interface Backend {
  cast: Kycast<TestDB>;
  transaction<R>(fn: (cast: Kycast<TestDB>) => Promise<R>): Promise<R>;
  /** id 順の全行 */
  rows(table: Table): Promise<unknown[]>;
}

interface BackendFactory {
  name: string;
  kind: "sqlite" | "postgres" | "memory";
  start(): Promise<void>;
  stop(): Promise<void>;
  open(): Promise<Backend>;
}

const byId = (rows: any[]) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));

const sqlBackends: BackendFactory[] = DIALECTS.map(({ name, create }) => {
  let ctx: TestContext;
  return {
    name,
    kind: name === "SQLite" ? "sqlite" : "postgres",
    start: async () => void (ctx = await create()),
    stop: () => ctx.destroy(),
    async open() {
      await ctx.reset();
      for (const [table, rows] of Object.entries(SEED)) {
        await ctx.db.insertInto(table as "orders").values(rows as any).execute();
      }
      return {
        cast: kycast(ctx.db),
        transaction: (fn) => ctx.db.transaction().execute((tx) => fn(kycast(tx))),
        rows: async (table) => byId(await ctx.db.selectFrom(table).selectAll().execute()),
      };
    },
  };
});

let nextId = 0;
const memoryBackend: BackendFactory = {
  name: "memory",
  kind: "memory",
  start: async () => {},
  stop: async () => {},
  async open() {
    // テスト用のテーブル定義（test-dialects.ts の DDL）と同じ制約と既定値
    const memory = kycastMemory<TestDB>(SEED, {
      generateId: () => `generated-${++nextId}`,
      constraints: { orders: { required: ["status", "amount"] }, tags: { required: ["name"] } },
      defaults: { orders: { createdAt: () => new Date().toISOString() }, tags: { name: "default" } },
    });
    return {
      cast: memory.cast,
      transaction: (fn) => memory.transaction(fn),
      rows: async (table) => byId(memory.rows(table)),
    };
  },
};

const BACKENDS = [...sqlBackends, memoryBackend];

describe.each(BACKENDS)("$name: contract", (backend) => {
  let b: Backend;
  beforeAll(() => backend.start());
  afterAll(() => backend.stop());
  beforeEach(async () => {
    b = await backend.open();
  });

  const orders = () => b.cast.table("orders");
  const weird = () => b.cast.table("weird");
  const ids = (rows: { id?: string }[]) => rows.map((r) => r.id).sort();

  /** DB では一意制約・NOT NULL の違反、メモリでは KycastConstraintError */
  async function expectViolation(promise: Promise<unknown>, constraint: "unique" | "required") {
    if (backend.kind === "memory") {
      await expect(promise).rejects.toBeInstanceOf(KycastConstraintError);
      await expect(promise).rejects.toMatchObject({ constraint });
    } else {
      await expect(promise).rejects.toThrow(/unique|duplicate|not.null/i);
    }
  }

  describe("reads", () => {
    it("get / getOrThrow return rows, null or RecordNotFoundError with table and id", async () => {
      expect(await orders()(({ get }) => get("1"))).toEqual(SEED.orders[0]);
      expect(await orders()(({ get }) => get("missing"))).toBeNull();
      const missing = orders()(({ getOrThrow }) => getOrThrow("missing"));
      await expect(missing).rejects.toBeInstanceOf(RecordNotFoundError);
      await expect(missing).rejects.toMatchObject({
        table: "orders",
        id: "missing",
        message: 'Record not found in table "orders" with id: missing',
      });
    });

    it.each([
      ["=", (eb: any) => eb("status", "=", "PENDING"), ["1"]],
      ["<>", (eb: any) => eb("status", "<>", "PENDING"), ["2", "3"]],
      ["!=", (eb: any) => eb("status", "!=", "DONE"), ["1"]],
      [">", (eb: any) => eb("amount", ">", 100), ["2"]],
      [">=", (eb: any) => eb("amount", ">=", 100), ["1", "2"]],
      ["<", (eb: any) => eb("amount", "<", 100), ["3"]],
      ["<=", (eb: any) => eb("amount", "<=", 100), ["1", "3"]],
      ["in", (eb: any) => eb("id", "in", ["1", "3", "9"]), ["1", "3"]],
      ["not in", (eb: any) => eb("id", "not in", ["1", "3"]), ["2"]],
      ["like %", (eb: any) => eb("status", "like", "PEN%"), ["1"]],
      ["like _", (eb: any) => eb("status", "like", "D_NE"), ["2", "3"]],
      ["not like", (eb: any) => eb("status", "not like", "%N%"), []],
      ["between", (eb: any) => eb.between("amount", 60, 200), ["1", "2"]],
      ["and", (eb: any) => eb.and([eb("status", "=", "DONE"), eb("amount", ">", 100)]), ["2"]],
      ["or", (eb: any) => eb.or([eb("id", "=", "1"), eb("amount", "<", 100)]), ["1", "3"]],
      ["not", (eb: any) => eb.not(eb("status", "=", "DONE")), ["1"]],
      ["object and", (eb: any) => eb.and({ status: "DONE", amount: 50 }), ["3"]],
      ["empty and", (eb: any) => eb.and([]), ["1", "2", "3"]],
      ["qualified column", (eb: any) => eb("orders.status", "=", "PENDING"), ["1"]],
      ["value expression", (eb: any) => eb("amount", "=", eb.val(200)), ["2"]],
    ])("find() with %s", async (_label, condition, expected) => {
      expect(ids(await orders()(({ find }) => find({ condition })))).toEqual(expected);
    });

    it.each([
      ["= null matches nothing", (eb: any) => eb("a", "=", null), []],
      ["is null", (eb: any) => eb("a", "is", null), ["w2"]],
      ["is not null", (eb: any) => eb("a", "is not", null), ["w1", "w3"]],
      ["<> skips nulls", (eb: any) => eb("a", "<>", "x"), ["w3"]],
      ["not in with a null candidate", (eb: any) => eb("a", "not in", ["x", null]), []],
      ["in with a null candidate", (eb: any) => eb("a", "in", ["x", null]), ["w1"]],
      ["not of unknown", (eb: any) => eb.not(eb("a", "=", "x")), ["w3"]],
      ["or with unknown", (eb: any) => eb.or([eb("a", "=", "x"), eb("b", "=", "y")]), ["w1", "w2"]],
      ["column to column", (eb: any) => eb("a", "=", eb.ref("b")), ["w1"]],
      ["column with comma", (eb: any) => eb("a, b", "=", "z"), ["w2"]],
    ])("SQL null semantics: %s", async (_label, condition, expected) => {
      expect(ids(await weird()(({ find }) => find({ condition })))).toEqual(expected);
    });

    it("find() sorts by several keys, limits and projects", async () => {
      const rows = await orders()(({ find }) =>
        find({
          orderBy: [{ column: "status" }, { column: "amount", direction: "desc" }],
          limit: 2,
          select: ["id", "amount"],
        })
      );
      expect(rows).toEqual([
        { id: "2", amount: 200 },
        { id: "3", amount: 50 },
      ]);
      expect(await orders()(({ find }) => find({ limit: 0 }))).toEqual([]);
    });

    it("findOne() returns the first match in order, or null", async () => {
      const latest = await orders()(({ findOne }) =>
        findOne({
          condition: (eb) => eb("status", "=", "DONE"),
          orderBy: [{ column: "createdAt", direction: "desc" }],
          select: ["id"],
        })
      );
      expect(latest).toEqual({ id: "3" });
      expect(await orders()(({ findOne }) => findOne({ condition: (eb) => eb("id", "=", "9") }))).toBeNull();
    });

    it("rejects locking reads outside a transaction", async () => {
      await expect(orders()(({ get }) => get("1", { forUpdate: true }))).rejects.toBeInstanceOf(KycastInputError);
      await expect(orders()(({ find }) => find({ forUpdate: true }))).rejects.toBeInstanceOf(KycastInputError);
    });
  });

  describe("writes", () => {
    it("create() stores the row and returns it or the requested columns", async () => {
      const created = await orders()(({ create }) =>
        create({ id: "4", status: "NEW", amount: 1, createdAt: "2024-02-01" }, { returning: ["id", "status"] })
      );
      expect(created).toEqual({ id: "4", status: "NEW" });
      expect(await b.rows("orders")).toContainEqual({ id: "4", status: "NEW", amount: 1, createdAt: "2024-02-01" });
    });

    it("create() applies column defaults", async () => {
      expect(await b.cast.table("tags")(({ create }) => create({ id: "t2" }))).toEqual({ id: "t2", name: "default" });
      const order = await orders()(({ create }) => create({ id: "4", status: "NEW", amount: 1 }));
      expect(typeof order.createdAt).toBe("string");
    });

    it("create() rejects a duplicate id and a missing required column", async () => {
      await expectViolation(orders()(({ create }) => create({ id: "1", status: "NEW", amount: 1 })), "unique");
      await expectViolation(orders()(({ create }) => create({ id: "4", status: "NEW" } as any)), "required");
      expect(await b.rows("orders")).toHaveLength(3);
    });

    it("update() merges the columns, ignores undefined and throws RecordNotFoundError when missing", async () => {
      const updated = await orders()(({ update }) => update("1", { status: "SHIPPED", amount: undefined }));
      expect(updated).toEqual({ ...SEED.orders[0], status: "SHIPPED" });
      const missing = orders()(({ update }) => update("missing", { status: "X" }));
      await expect(missing).rejects.toBeInstanceOf(RecordNotFoundError);
      await expect(missing).rejects.toMatchObject({ table: "orders", id: "missing" });
      await expectViolation(orders()(({ update }) => update("1", { status: null as any })), "required");
    });

    it("upsert() inserts a new row and updates an existing one", async () => {
      await orders()(({ upsert }) => upsert({ id: "4", status: "NEW", amount: 1, createdAt: "2024-02-01" }));
      const updated = await orders()(({ upsert }) => upsert({ id: "1", status: "DONE", amount: 999 }));
      expect(updated).toEqual({ ...SEED.orders[0], status: "DONE", amount: 999 });
      expect(await orders()(({ get }) => get("4"))).toMatchObject({ status: "NEW" });
      await expect(orders()(({ upsert }) => upsert({ id: "1" } as any))).rejects.toBeInstanceOf(KycastInputError);
    });

    it("bulkUpsert() inserts and updates in one call and validates the column sets", async () => {
      const rows = await orders()(({ bulkUpsert }) =>
        bulkUpsert(
          [
            { id: "1", status: "BULK", amount: 1 },
            { id: "5", status: "BULK", amount: 5 },
          ],
          { returning: ["id", "status", "amount"] }
        )
      );
      expect(byId(rows)).toEqual([
        { id: "1", status: "BULK", amount: 1 },
        { id: "5", status: "BULK", amount: 5 },
      ]);
      expect(await orders()(({ bulkUpsert }) => bulkUpsert([]))).toEqual([]);
      await expect(
        orders()(({ bulkUpsert }) => bulkUpsert([{ id: "1", status: "A", amount: 1 }, { id: "2", status: "B" } as any]))
      ).rejects.toBeInstanceOf(KycastInputError);
    });

    describe("bulkUpsert() around the 500-row statement boundary", () => {
      const tags = () => b.cast.table("tags");
      /** size 件の行。duplicateOf を渡すと、最後の行がその位置の行と同じ id になる */
      const input = (size: number, duplicateOf?: number) =>
        Array.from({ length: size }, (_, i) => ({
          id: `n${i === size - 1 && duplicateOf !== undefined ? duplicateOf : i}`,
          name: String(i),
        }));
      const stored = async () =>
        new Map(((await b.rows("tags")) as { id: string; name: string }[]).filter((r) => r.id !== "t1").map((r) => [r.id, r.name]));

      it.each([499, 500, 501])("stores and returns %i distinct rows", async (size) => {
        const rows = input(size);
        expect(byId(await tags()(({ bulkUpsert }) => bulkUpsert(rows)))).toEqual(byId(rows));
        expect((await stored()).size).toBe(size);
      });

      it.each([499, 500])("treats a duplicate among %i rows as one statement", async (size) => {
        const call = tags()(({ bulkUpsert }) => bulkUpsert(input(size, 0)));
        if (backend.kind === "sqlite") {
          // SQLite は1文の中で同じ行を2度更新できる
          expect(await call).toHaveLength(size);
          expect((await stored()).get("n0")).toBe(String(size - 1));
          return;
        }
        await expect(call).rejects.toThrow(/second time|same conflict key/);
        expect((await stored()).size).toBe(0);
      });

      it("updates the row again when the duplicate is in the next statement", async () => {
        const results = await tags()(({ bulkUpsert }) => bulkUpsert(input(501, 0)));
        expect(results).toHaveLength(501);
        expect(results.filter((r) => r.id === "n0").map((r) => r.name).sort()).toEqual(["0", "500"]);
        const rows = await stored();
        expect(rows.size).toBe(500);
        expect(rows.get("n0")).toBe("500");
      });

      it("keeps earlier statements when a later one fails, unless a transaction rolls them back", async () => {
        const rows = [...input(500), { id: "last", name: null as unknown as string }];
        await expect(b.transaction((cast) => cast.table("tags")(({ bulkUpsert }) => bulkUpsert(rows)))).rejects.toThrow();
        expect((await stored()).size).toBe(0);
        await expectViolation(tags()(({ bulkUpsert }) => bulkUpsert(rows)), "required");
        expect((await stored()).size).toBe(500);
      });
    });

    it("delete() is idempotent", async () => {
      await orders()(({ delete: del }) => del("1"));
      await orders()(({ delete: del }) => del("1"));
      expect(ids(await b.rows("orders") as { id: string }[])).toEqual(["2", "3"]);
    });
  });

  describe("transactions", () => {
    it("commits writes when the callback resolves", async () => {
      const result = await b.transaction(async (cast) => {
        const t = cast.table("orders");
        const order = await t(({ getOrThrow }) => getOrThrow("1", { forUpdate: backend.kind !== "sqlite" }));
        await t(({ update }) => update(order.id, { status: "SHIPPED" }));
        // トランザクションの中では自分の書き込みが見える
        return t(({ get }) => get("1"));
      });
      expect(result?.status).toBe("SHIPPED");
      expect(await orders()(({ get }) => get("1"))).toMatchObject({ status: "SHIPPED" });
    });

    it("discards every write when the callback throws", async () => {
      const before = await b.rows("orders");
      await expect(
        b.transaction(async (cast) => {
          await cast.table("orders")(({ update }) => update("1", { status: "SHIPPED" }));
          await cast.table("orders")(({ delete: del }) => del("2"));
          await cast.table("orders")(({ create }) => create({ id: "9", status: "NEW", amount: 1 }));
          throw new Error("rollback");
        })
      ).rejects.toThrow("rollback");
      expect(await b.rows("orders")).toEqual(before);
    });
  });

  describe("joins", () => {
    beforeEach(async () => {
      await b.cast.table("weird")(({ create }) => create({ id: "w4", a: "red", b: null, "a, b": null }));
    });

    it.each([
      ["innerJoin", [["w4", "t1"]]],
      ["leftJoin", [["w1", null], ["w2", null], ["w3", null], ["w4", "t1"]]],
      ["rightJoin", [["w4", "t1"]]],
      ["fullJoin", [["w1", null], ["w2", null], ["w3", null], ["w4", "t1"]]],
    ] as const)("%s matches equal values and fills the missing side with null", async (kind, expected) => {
      // 4種類の結合を1つのテストで回すため、最も広い戻り値の型（fullJoin）に揃える
      const join = b.cast[kind] as Kycast<TestDB>["fullJoin"];
      const rows = await join("weird.a", "tags.name")(({ find }) =>
        find({ select: { weird: ["id"], tags: ["id", "name"] } })
      );
      const pairs = rows.map((r: any) => [r.weird?.id ?? null, r.tags?.id ?? null]).sort((x, y) =>
        String(x[0]).localeCompare(String(y[0]))
      );
      expect(pairs).toEqual(expected);
      expect(rows.find((r: any) => r.tags)).toMatchObject({ tags: { id: "t1", name: "red" } });
    });

    it("returns every column of both tables without select", async () => {
      const rows = await b.cast.innerJoin("weird.a", "tags.name")(({ find }) => find());
      expect(rows).toEqual([
        { weird: { id: "w4", a: "red", b: null, "a, b": null }, tags: { id: "t1", name: "red" } },
      ]);
    });
  });
});

// SQLite は NULL を昇順の先頭に置き、ILIKE を持たない。PostgreSQL と同じになるかだけを確かめる
describe.each(BACKENDS.filter((b) => b.kind !== "sqlite"))("$name: PostgreSQL behaviour", (backend) => {
  let b: Backend;
  beforeAll(() => backend.start());
  afterAll(() => backend.stop());
  beforeEach(async () => {
    b = await backend.open();
  });

  it("places nulls last in ascending order and first in descending order", async () => {
    const order = (direction: "asc" | "desc") =>
      b.cast.table("weird")(({ find }) => find({ orderBy: [{ column: "a", direction }], select: ["id"] }));
    expect((await order("asc")).map((r) => r.id)).toEqual(["w1", "w3", "w2"]);
    expect((await order("desc")).map((r) => r.id)).toEqual(["w2", "w3", "w1"]);
  });

  it("matches ilike case-insensitively", async () => {
    const rows = await b.cast.table("orders")(({ find }) =>
      find({ condition: (eb) => eb("status", "ilike", "pen%"), select: ["id"] })
    );
    expect(rows).toEqual([{ id: "1" }]);
  });
});

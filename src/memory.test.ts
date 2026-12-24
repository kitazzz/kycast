import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql, type ColumnType } from "kysely";
import { afterAll, beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import { KycastConstraintError, KycastInputError } from "./errors.js";
import { kycast, type Kycast } from "./kycast.js";
import { kycastMemory } from "./memory.js";
import { parseRecordings, type KycastRecording } from "./record.js";
import { replay } from "./replay.js";
import { DIALECTS, type TestContext, type TestDB } from "./test-dialects.js";

interface DB {
  orders: { id: string; customerId: string; status: string; placedAt: Date | null };
  customers: { id: string; email: string; creditHold: boolean };
  members: { id: string; groupId: string; seat: number | null };
  blobs: { id: string; data: Uint8Array };
  counters: { id: string; seq: bigint };
  docs: { id: string; meta: { tags: string[] } };
}

const seed = () =>
  kycastMemory<DB>({
    orders: [{ id: "o1", customerId: "c1", status: "APPROVED", placedAt: new Date("2024-01-01T00:00:00Z") }],
    customers: [{ id: "c1", email: "a@example.com", creditHold: false }],
  });

/** README の例と同じ形のハンドラー。本番では kycast(tx) を受け取る */
async function confirmShipment(cast: Kycast<DB>, orderId: string) {
  return cast.table("orders", "customers")(async ({ orders, customers }) => {
    const order = await orders.getOrThrow(orderId, { forUpdate: true });
    const customer = await customers.getOrThrow(order.customerId);
    if (customer.creditHold) throw new Error("Customer is on credit hold");
    return orders.update(order.id, { status: "SHIPPED" }, { returning: ["id", "status"] });
  });
}

describe("kycastMemory()", () => {
  it("runs a handler typed against Kycast<DB> and exposes the rows it changed", async () => {
    const memory = seed();
    expectTypeOf(memory.cast).toEqualTypeOf<Kycast<DB>>();
    expect(await memory.transaction((cast) => confirmShipment(cast, "o1"))).toEqual({ id: "o1", status: "SHIPPED" });
    expect(memory.rows("orders")).toMatchObject([{ id: "o1", status: "SHIPPED" }]);
    expect(Object.keys(memory.snapshot()).sort()).toEqual(["customers", "orders"]);
  });

  it("returns copies, and keeps no reference to the caller's input", async () => {
    const memory = seed();
    const input = { id: "c2", email: "b@example.com", creditHold: false };
    const created = await memory.cast.table("customers")(({ create }) => create(input));
    input.email = "changed@example.com";
    created.email = "changed@example.com";
    const read = await memory.cast.table("orders")(({ getOrThrow }) => getOrThrow("o1"));
    read.placedAt!.setFullYear(1999);
    memory.rows("customers")[0].email = "changed@example.com";

    expect(memory.rows("customers").map((c) => c.email)).toEqual(["a@example.com", "b@example.com"]);
    expect(memory.rows("orders")[0].placedAt).toEqual(new Date("2024-01-01T00:00:00Z"));
  });

  it("generates ids only when generateId is given", async () => {
    const input = { email: "x@example.com", creditHold: false } as DB["customers"];
    await expect(seed().cast.table("customers")(({ create }) => create(input))).rejects.toThrow(/has no id/);
    let n = 0;
    const memory = kycastMemory<DB>({}, { generateId: () => `id-${++n}` });
    expect(await memory.cast.table("customers")(({ create }) => create(input))).toMatchObject({ id: "id-1" });
    expect(memory.rows("customers").map((c) => c.id)).toEqual(["id-1"]);
  });

  it("seed() inserts or replaces by id without recording", async () => {
    const recordings: KycastRecording[] = [];
    const memory = kycastMemory<DB>({}, { record: { write: (r) => void recordings.push(r) } });
    memory.seed("customers", [{ id: "c1", email: "a", creditHold: false }, { id: "c2", email: "b", creditHold: true }]);
    memory.seed("customers", [{ id: "c1", email: "a2", creditHold: false }]);
    expect(memory.rows("customers").map((c) => [c.id, c.email])).toEqual([["c1", "a2"], ["c2", "b"]]);
    expect(recordings).toEqual([]);
  });

  describe("declared constraints", () => {
    const memory = () =>
      kycastMemory<DB>(
        {
          customers: [{ id: "c1", email: "a@example.com", creditHold: false }],
          members: [{ id: "m1", groupId: "g", seat: 1 }, { id: "m2", groupId: "g", seat: null }],
        },
        { constraints: { customers: { unique: ["email"], required: ["email"] }, members: { unique: [["groupId", "seat"]] } } }
      );

    it("rejects duplicates of single and composite unique columns, but not rows with null", async () => {
      const m = memory();
      const create = m.cast.table("customers")(({ create }) => create({ id: "c2", email: "a@example.com", creditHold: false }));
      await expect(create).rejects.toBeInstanceOf(KycastConstraintError);
      await expect(create).rejects.toMatchObject({ table: "customers", columns: ["email"], constraint: "unique" });
      const members = m.cast.table("members");
      await expect(members(({ create }) => create({ id: "m3", groupId: "g", seat: 1 }))).rejects.toMatchObject({
        columns: ["groupId", "seat"],
      });
      await members(({ create }) => create({ id: "m3", groupId: "g", seat: null }));
      await members(({ update }) => update("m1", { seat: 1 }));
      await expect(members(({ update }) => update("m3", { seat: 1 }))).rejects.toBeInstanceOf(KycastConstraintError);
    });

    it("rejects a missing or null required column", async () => {
      const customers = memory().cast.table("customers");
      await expect(customers(({ create }) => create({ id: "c2", creditHold: false } as any))).rejects.toMatchObject({
        constraint: "required",
        columns: ["email"],
      });
      await expect(customers(({ update }) => update("c1", { email: null as any }))).rejects.toBeInstanceOf(
        KycastConstraintError
      );
    });

    it("upserts on a declared unique column and rejects undeclared conflict targets", async () => {
      const m = memory();
      const customers = m.cast.table("customers");
      const row = await customers(({ upsert }) =>
        upsert({ id: "c1", email: "a@example.com", creditHold: true }, { conflictColumns: ["email"] })
      );
      expect(row).toEqual({ id: "c1", email: "a@example.com", creditHold: true });
      // SQL と同じく、競合キー以外の列は id も含めて入力の値で上書きされる
      await customers(({ upsert }) =>
        upsert({ id: "c9", email: "a@example.com", creditHold: true }, { conflictColumns: ["email"] })
      );
      expect(m.rows("customers").map((c) => c.id)).toEqual(["c9"]);
      await expect(
        customers(({ upsert }) => upsert({ id: "c1", email: "x", creditHold: true }, { conflictColumns: ["creditHold"] }))
      ).rejects.toThrow(/must be "id" or a unique constraint/);
    });

    it("rejects bulkUpsert input that would change the same row twice and applies nothing", async () => {
      const m = memory();
      await expect(
        m.cast.table("customers")(({ bulkUpsert }) =>
          bulkUpsert([
            { id: "c9", email: "new@example.com", creditHold: false },
            { id: "c9", email: "new2@example.com", creditHold: false },
          ])
        )
      ).rejects.toThrow(/same conflict key/);
      expect(m.rows("customers")).toHaveLength(1);
    });

    it("rejects bulkUpsert input whose rows update the same row under different ids", async () => {
      const m = memory();
      await expect(
        m.cast.table("customers")(({ bulkUpsert }) =>
          bulkUpsert(
            [
              { id: "x1", email: "a@example.com", creditHold: true },
              { id: "x2", email: "a@example.com", creditHold: false },
            ],
            { conflictColumns: ["email"] }
          )
        )
      ).rejects.toThrow(/same conflict key/);
      expect(m.rows("customers")).toEqual([{ id: "c1", email: "a@example.com", creditHold: false }]);
    });

    it("resolves upsert conflicts on the insert candidate, with defaults applied and required columns checked", async () => {
      const m = kycastMemory<DB>(
        { customers: [{ id: "c1", email: "a@example.com", creditHold: false }] },
        {
          generateId: () => "generated",
          constraints: { customers: { unique: ["email"], required: ["email"] } },
          defaults: { customers: { email: "a@example.com" } },
        }
      );
      // 省略した競合キーに既定値が入り、それが既存の行と競合するので更新になる（PostgreSQL と同じ）
      const row = await m.cast.table("customers")(({ upsert }) =>
        upsert({ creditHold: true } as DB["customers"], { conflictColumns: ["email"] })
      );
      expect(row).toEqual({ id: "c1", email: "a@example.com", creditHold: true });

      // 既定値のない必須の列を欠く候補は、競合する行があっても拒否される
      const strict = memory();
      await expect(
        strict.cast.table("customers")(({ upsert }) => upsert({ id: "c1", creditHold: true } as DB["customers"]))
      ).rejects.toMatchObject({ constraint: "required", columns: ["email"] });
    });

    it("keeps the constraint error for duplicate bigint keys", async () => {
      const m = kycastMemory<DB>({ counters: [{ id: "k1", seq: 5n }] }, { constraints: { counters: { unique: ["seq"] } } });
      const duplicate = m.cast.table("counters")(({ create }) => create({ id: "k2", seq: 5n }));
      await expect(duplicate).rejects.toBeInstanceOf(KycastConstraintError);
      await expect(duplicate).rejects.toThrow("seq=5n");
    });
  });

  it("keeps Buffer values as Buffer, as copies", async () => {
    const memory = kycastMemory<DB>();
    const data = Buffer.from([1, 2, 3, 4]);
    const created = await memory.cast.table("blobs")(({ create }) => create({ id: "b1", data }));
    const stored = memory.rows("blobs")[0].data;
    expect(Buffer.isBuffer(created.data)).toBe(true);
    expect(Buffer.isBuffer(stored)).toBe(true);
    expect((stored as Buffer).readUInt32BE(0)).toBe(0x01020304);
    data[0] = 9;
    expect(memory.rows("blobs")[0].data[0]).toBe(1);
  });

  it("copies values returned by default factories", async () => {
    const shared = { tags: ["a"] };
    const memory = kycastMemory<DB>({}, { defaults: { docs: { meta: () => shared } } });
    await memory.cast.table("docs")(({ create }) => create({ id: "d1" } as DB["docs"]));
    shared.tags.push("b");
    expect(memory.rows("docs")[0].meta).toEqual({ tags: ["a"] });
  });

  it('keeps a column named "__proto__" like any other column', async () => {
    type ProtoDB = { things: { id: string; __proto__: string | null; name: string | null } };
    const input = JSON.parse('{"id":"t1","__proto__":"a"}');
    const memory = kycastMemory<ProtoDB>(
      {},
      { defaults: { things: { name: "n" } }, constraints: { things: { unique: ["__proto__"], required: ["__proto__"] } } }
    );
    const things = memory.cast.table("things");

    const created = await things(({ create }) => create(input));
    expect(Object.keys(created).sort()).toEqual(["__proto__", "id", "name"]);
    expect(Object.getOwnPropertyDescriptor(created, "__proto__")?.value).toBe("a");

    await expect(things(({ create }) => create(JSON.parse('{"id":"t2","__proto__":"a"}')))).rejects.toThrow(
      KycastConstraintError
    );
    await expect(things(({ create }) => create({ id: "t3" } as any))).rejects.toThrow(/"__proto__".*required/);

    await things(({ update }) => update("t1", JSON.parse('{"__proto__":"b"}')));
    const found = await things(({ find }) =>
      find({ condition: (eb: any) => eb("__proto__", "=", "b"), orderBy: [{ column: "__proto__" }], select: ["__proto__"] })
    );
    expect(found.map((row) => Object.getOwnPropertyDescriptor(row, "__proto__")?.value)).toEqual(["b"]);
  });

  it('reads a missing "__proto__" column as null, not as the object prototype', async () => {
    type ProtoDB = { things: { id: string; __proto__: string | null } };
    const things = kycastMemory<ProtoDB>({ things: [{ id: "t1" } as any] }).cast.table("things");
    const found = await things(({ find }) =>
      find({ condition: (eb: any) => eb("__proto__", "is", null), select: ["__proto__"] })
    );
    expect(found).toHaveLength(1);
    expect(Object.getOwnPropertyDescriptor(found[0], "__proto__")?.value).toBeNull();
  });

  describe("conditions", () => {
    const find = (condition: (eb: any) => any) =>
      seed().cast.table("orders")(({ find }) => find({ condition, select: ["id"] }));

    it("rejects unsupported conditions even when the table is empty", async () => {
      const empty = kycastMemory<DB>().cast.table("orders");
      await expect(empty(({ find }) => find({ condition: (eb) => eb(eb.fn("lower", ["status"]), "=", "x") })))
        .rejects.toThrow(/FunctionNode/);
      await expect(empty(({ find }) => find({ condition: (eb: any) => eb("customers.id", "=", "c1") })))
        .rejects.toThrow(/refers to "customers.id"/);
    });

    it.each(["in", "not in"] as const)("rejects %s with an empty list, which PostgreSQL rejects", async (operator) => {
      const empty = kycastMemory<DB>().cast.table("orders");
      await expect(empty(({ find }) => find({ condition: (eb) => eb("id", operator, []) }))).rejects.toThrow(
        `"${operator}" with an empty list`
      );
    });

    it("keeps __proto__ keys when comparing JSON values", async () => {
      const meta = JSON.parse('{"__proto__":{"tags":["x"]}}');
      const m = kycastMemory<DB>(
        { docs: [{ id: "d1", meta }, { id: "d2", meta: {} as DB["docs"]["meta"] }] },
        { constraints: { docs: { unique: ["meta"] } } }
      );
      const ids = await m.cast.table("docs")(async ({ find }) =>
        (await find({ condition: (eb) => eb("meta", "=", {} as any), select: ["id"] })).map((r) => r.id)
      );
      expect(ids).toEqual(["d2"]);
      expect(Object.keys(m.rows("docs")[0].meta)).toEqual(["__proto__"]);
    });

    it.each([-1, 1.5, NaN])("rejects limit %s instead of guessing what it means", async (limit) => {
      await expect(seed().cast.table("orders")(({ find }) => find({ limit }))).rejects.toThrow(
        "limit must be a non-negative integer"
      );
    });

    it("treats NaN as equal to itself and greater than every number, as PostgreSQL does", async () => {
      const members = kycastMemory<DB>({
        members: [
          { id: "m1", groupId: "g", seat: 1 },
          { id: "m2", groupId: "g", seat: NaN },
          { id: "m3", groupId: "g", seat: null },
        ],
      }).cast.table("members");
      const ids = (condition: (eb: any) => any) =>
        members(async ({ find }) => (await find({ condition, select: ["id"] })).map((r) => r.id));
      expect(await ids((eb) => eb("seat", "=", 1))).toEqual(["m1"]);
      expect(await ids((eb) => eb("seat", "=", NaN))).toEqual(["m2"]);
      expect(await ids((eb) => eb("seat", ">", 1000))).toEqual(["m2"]);
      const sorted = await members(({ find }) => find({ orderBy: [{ column: "seat" }], select: ["id"] }));
      expect(sorted.map((r) => r.id)).toEqual(["m1", "m2", "m3"]);
    });

    it("compares Date values by time, including ISO strings", async () => {
      expect(await find((eb) => eb("placedAt", ">=", new Date("2024-01-01T00:00:00Z")))).toEqual([{ id: "o1" }]);
      expect(await find((eb) => eb("placedAt", "<", "2023-12-31T00:00:00Z"))).toEqual([]);
    });

    it.each([
      ["a subquery", (eb: any) => eb.exists(eb.selectFrom("customers").select("id")), /SelectQueryNode|ExistsNode|operator "exists"/],
      ["a function", (eb: any) => eb(eb.fn("lower", ["status"]), "=", "x"), /FunctionNode/],
      ["raw SQL", () => sql<boolean>`status = 'x'`, /RawNode/],
      ["a value of another type", (eb: any) => eb("status", "=", 1), /Cannot compare a string/],
      ["another table's column", (eb: any) => eb("customers.id", "=", "c1"), /refers to "customers.id"/],
      ["a non-boolean condition", (eb: any) => eb.ref("status"), /must be boolean/],
    ])("rejects %s with KycastInputError", async (_label, condition, message) => {
      const promise = find(condition);
      await expect(promise).rejects.toBeInstanceOf(KycastInputError);
      await expect(promise).rejects.toThrow(message);
    });
  });

  describe("transactions", () => {
    it("hides uncommitted writes from code outside the transaction", async () => {
      const memory = seed();
      let release!: () => void;
      const paused = new Promise<void>((resolve) => (release = resolve));
      const running = memory.transaction(async (cast) => {
        await cast.table("orders")(({ update }) => update("o1", { status: "SHIPPED" }));
        await paused;
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(memory.rows("orders")[0].status).toBe("APPROVED");
      expect((await memory.cast.table("orders")(({ get }) => get("o1")))?.status).toBe("APPROVED");
      release();
      await running;
      expect(memory.rows("orders")[0].status).toBe("SHIPPED");
    });

    it("keeps autocommit writes made while a transaction runs", async () => {
      const memory = seed();
      await memory.transaction(async (cast) => {
        await memory.cast.table("customers")(({ create }) => create({ id: "c2", email: "b", creditHold: false }));
        await cast.table("customers")(({ update }) => update("c1", { creditHold: true }));
      });
      expect(memory.rows("customers").map((c) => [c.id, c.creditHold])).toEqual([["c1", true], ["c2", false]]);
    });

    it.each([
      ["the same id", { id: "c2", email: "outside@example.com", creditHold: false }, ["id"]],
      ["the same unique key", { id: "c3", email: "inside@example.com", creditHold: false }, ["email"]],
    ])("rejects the commit when an autocommit write took %s meanwhile", async (_label, outside, columns) => {
      const memory = kycastMemory<DB>(
        { customers: [{ id: "c1", email: "a@example.com", creditHold: false }] },
        { constraints: { customers: { unique: ["email"] } } }
      );
      const commit = memory.transaction(async (cast) => {
        await cast.table("orders")(({ create }) =>
          create({ id: "o9", customerId: "c2", status: "NEW", placedAt: null })
        );
        await cast.table("customers")(({ create }) =>
          create({ id: "c2", email: "inside@example.com", creditHold: false })
        );
        await memory.cast.table("customers")(({ create }) => create(outside));
      });
      await expect(commit).rejects.toBeInstanceOf(KycastConstraintError);
      await expect(commit).rejects.toMatchObject({ columns });
      // どのテーブルにも反映されず、外の書き込みはそのまま残る
      expect(memory.rows("customers").map((c) => c.id)).toEqual(["c1", outside.id]);
      expect(memory.rows("customers")[1].email).toBe(outside.email);
      expect(memory.rows("orders")).toEqual([]);
    });

    it.each([
      ["updates", (cast: Kycast<DB>) => cast.table("customers")(({ update }) => update("c1", { creditHold: true }))],
      ["deletes", (cast: Kycast<DB>) => cast.table("customers")(({ delete: del }) => del("c1"))],
    ])("rejects the commit when the transaction %s a row that changed outside it", async (_label, write) => {
      const memory = kycastMemory<DB>({ customers: [{ id: "c1", email: "a@example.com", creditHold: false }] });
      const commit = memory.transaction(async (cast) => {
        await write(cast);
        await memory.cast.table("customers")(({ update }) => update("c1", { email: "outside@example.com" }));
      });
      await expect(commit).rejects.toBeInstanceOf(KycastInputError);
      await expect(commit).rejects.toThrow(/changed outside this memory transaction/);
      // 外の更新は消えずに残る
      expect(memory.rows("customers")).toEqual([{ id: "c1", email: "outside@example.com", creditHold: false }]);
    });

    it("does not lock rows: an outside update between a locking read and the first write is overwritten", async () => {
      // データベースなら外の更新はコミットまで待つ（locking.test.ts）。メモリでは待たせられないという制限を固定する
      const memory = kycastMemory<TestDB>({ tags: [{ id: "1", name: "first" }] });
      await memory.transaction(async (cast) => {
        const tags = cast.table("tags");
        const row = await tags(({ getOrThrow }) => getOrThrow("1", { forUpdate: true }));
        await memory.cast.table("tags")(({ update }) => update("1", { name: "outside" }));
        await tags(({ update }) => update("1", { name: `${row.name}!` }));
      });
      expect(memory.rows("tags")).toEqual([{ id: "1", name: "first!" }]);
    });

    it("leaves a row created outside alone when the transaction created and deleted the same id", async () => {
      const memory = kycastMemory<DB>();
      await memory.transaction(async (cast) => {
        const customers = cast.table("customers");
        await customers(({ create }) => create({ id: "c2", email: "temp", creditHold: false }));
        await customers(({ delete: del }) => del("c2"));
        await memory.cast.table("customers")(({ create }) => create({ id: "c2", email: "outside", creditHold: false }));
      });
      expect(memory.rows("customers")).toEqual([{ id: "c2", email: "outside", creditHold: false }]);
    });

    it("runs transactions one at a time", async () => {
      const memory = seed();
      const log: string[] = [];
      const step = (name: string) => memory.transaction(async () => {
        log.push(`${name} start`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        log.push(`${name} end`);
      });
      await Promise.all([step("a"), step("b")]);
      expect(log).toEqual(["a start", "a end", "b start", "b end"]);
    });

    it("keeps working after a transaction fails", async () => {
      const memory = seed();
      await expect(memory.transaction(async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
      await expect(memory.transaction(async () => "ok")).resolves.toBe("ok");
    });

    it("rejects use of a transaction's cast after it finished", async () => {
      const memory = seed();
      let leaked!: Kycast<DB>;
      await memory.transaction(async (cast) => void (leaked = cast));
      await expect(leaked.table("orders")(({ get }) => get("o1"))).rejects.toThrow(/already finished/);
    });

    it("rejects forUpdate outside a transaction, as a database would", async () => {
      const memory = seed();
      await expect(confirmShipment(memory.cast, "o1")).rejects.toBeInstanceOf(KycastInputError);
      expect(memory.rows("orders")[0].status).toBe("APPROVED");
    });
  });

  it("rejects cast.query()", async () => {
    await expect(seed().cast.query(({ selectFrom }) => selectFrom("orders").selectAll().execute())).rejects.toThrow(
      "query() is not available in memory mode"
    );
  });

  it('applies the dialect: "tailordb" input rules', async () => {
    const memory = kycastMemory<DB>({}, { dialect: "tailordb" });
    await expect(
      memory.cast.table("customers")(({ upsert }) =>
        upsert({ id: "c1", email: "a", creditHold: false }, { conflictColumns: ["id", "email"] })
      )
    ).rejects.toThrow("TailorDB upserts require one conflict column");
    await expect(memory.cast.innerJoin("orders.customerId", "customers.id")(({ find }) => find())).rejects.toThrow(
      "TailorDB joins require an explicit select"
    );
    await expect(
      memory.cast.innerJoin("orders.customerId", "customers.id")(({ find }) => find({ select: { orders: ["id"] } }))
    ).resolves.toEqual([]);
  });

  it("depends on nothing but kysely, so it can run in a browser", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const [, spec] of readFileSync(join(here, file), "utf8").matchAll(/from "([^"]+)"/g)) {
        if (spec.startsWith("./")) visit(spec.slice(2).replace(/\.js$/, ".ts"));
        else expect(spec).toBe("kysely");
      }
    };
    visit("memory.ts");
    expect(seen.size).toBeGreaterThan(3);
  });
});

describe("kycastMemory() recordings", () => {
  let ctx: TestContext;
  const pg = DIALECTS.find((d) => d.name !== "SQLite")!;

  // PGlite の起動とスキーマ作成は時間がかかるので、テスト本体のタイムアウトに含めない
  beforeAll(async () => {
    ctx = await pg.create();
    await ctx.reset();
  }, 30_000);
  afterAll(() => ctx.destroy());

  async function handler(cast: Kycast<TestDB>) {
    const orders = cast.table("orders");
    const pending = await orders(({ find }) =>
      find({ condition: (eb) => eb("status", "=", "PENDING"), orderBy: [{ column: "id" }], select: ["id", "amount"] })
    );
    for (const order of pending) {
      await orders(({ update }) => update(order.id!, { status: "DONE" }, { returning: ["id", "status"] }));
    }
    await orders(({ getOrThrow }) => getOrThrow("missing")).catch(() => null);
    return pending.length;
  }

  const strip = (recordings: KycastRecording[]) => recordings.map(({ durationMs: _, seq: __, ...rest }) => rest);

  it("writes the same recordings as a database run, and they replay", async () => {
    const rows = [
      { id: "1", status: "PENDING", amount: 100, createdAt: "2024-01-01" },
      { id: "2", status: "DONE", amount: 200, createdAt: "2024-01-02" },
      { id: "3", status: "PENDING", amount: 300, createdAt: "2024-01-03" },
    ];
    await ctx.db.insertInto("orders").values(rows).execute();

    const fromDb: KycastRecording[] = [];
    const fromMemory: KycastRecording[] = [];
    const record = (into: KycastRecording[]) => ({ name: "ship", write: (r: KycastRecording) => void into.push(r) });
    await handler(kycast(ctx.db, { record: record(fromDb) }));
    await handler(kycastMemory<TestDB>({ orders: rows }, { record: record(fromMemory) }).cast);

    expect(fromMemory).toHaveLength(4);
    expect(strip(fromMemory)).toEqual(strip(fromDb));
    await replay<TestDB>(fromMemory, (cast) => handler(cast));
  });
});

describe("kycastMemory() recording a stateful condition", () => {
  it("evaluates it once, so recording does not change the row it reads", async () => {
    const recordings: KycastRecording[] = [];
    const read = (cast: Kycast<TestDB>) => {
      const ids = ["A", "B"];
      return cast.table("tags")(({ find }) => find({ condition: (eb) => eb("id", "=", ids.shift()!) }));
    };
    const tags = [{ id: "A", name: "a" }, { id: "B", name: "b" }];

    expect(await read(kycastMemory<TestDB>({ tags }).cast)).toEqual([tags[0]]);
    const recorded = kycastMemory<TestDB>({ tags }, { record: { write: (r) => void recordings.push(r) } });
    expect(await read(recorded.cast)).toEqual([tags[0]]);
    expect(recordings[0].calls[0]).toMatchObject({ args: [{ condition: { parameters: ["A"] } }] });
  });
});

describe("columns whose insert and select types differ", () => {
  interface VisitDB {
    visits: { id: string; at: ColumnType<Date, string, string>; leftAt: ColumnType<Date | null, string | null, string | null> };
  }
  const T1 = "2026-01-01T00:00:00.000Z";
  const T2 = "2026-01-02T00:00:00.000Z";
  const convert = { visits: { at: (v: string) => new Date(v), leftAt: (v: string) => new Date(v) } };

  it("returns the written value as is without convert, unlike the declared type", async () => {
    const memory = kycastMemory<VisitDB>({ visits: [{ id: "1", at: T1, leftAt: null }] });
    const row = await memory.cast.table("visits")(({ getOrThrow }) => getOrThrow("1"));
    expectTypeOf(row.at).toEqualTypeOf<Date>();
    expect(row.at).toBe(T1);
  });

  it("converts every kind of write with convert, and leaves null alone", async () => {
    const memory = kycastMemory<VisitDB>({ visits: [{ id: "1", at: T1, leftAt: null }] }, { convert });
    const visits = memory.cast.table("visits");
    const seeded = await visits(({ getOrThrow }) => getOrThrow("1"));
    expect(seeded.at.getTime()).toBe(Date.parse(T1));
    expect(seeded.leftAt).toBeNull();

    const at = new Date(T2);
    expect(await visits(({ update }) => update("1", { at: T2 }))).toMatchObject({ at });
    expect(await visits(({ create }) => create({ id: "2", at: T2, leftAt: T2 }))).toMatchObject({ at, leftAt: at });
    expect(await visits(({ upsert }) => upsert({ id: "2", at: T1, leftAt: null }))).toMatchObject({ at: new Date(T1) });
    const rows = [{ id: "2", at: T2, leftAt: null }, { id: "3", at: T2, leftAt: null }];
    expect(await visits(({ bulkUpsert }) => bulkUpsert(rows))).toMatchObject([{ at }, { at }]);
    expect(memory.rows("visits").every((row) => row.at instanceof Date)).toBe(true);
  });

  it("converts each input only once when an upsert updates an existing row", async () => {
    let conversions = 0;
    const memory = kycastMemory<VisitDB>(
      { visits: [{ id: "1", at: T1, leftAt: null }] },
      { convert: { visits: { at: (v) => new Date(Date.parse(v) + conversions++) } } }
    );
    const visits = memory.cast.table("visits");
    const input = { id: "1", at: T2, leftAt: null };
    conversions = 0;

    const row = await visits(({ upsert }) => upsert(input));
    expect(row.at).toEqual(new Date(T2));
    expect(conversions).toBe(1);

    const [updated] = await visits(({ bulkUpsert }) => bulkUpsert([input]));
    expect(updated.at.getTime()).toBe(Date.parse(T2) + 1);
    expect(conversions).toBe(2);
    expect(memory.rows("visits")).toEqual([updated]);
  });

  it("matches unique keys on converted values", async () => {
    const memory = kycastMemory<VisitDB>(
      { visits: [{ id: "1", at: T1, leftAt: null }] },
      { convert, constraints: { visits: { unique: ["at"] } } }
    );
    await memory.cast.table("visits")(({ upsert }) =>
      upsert({ id: "2", at: "2026-01-01T00:00:00Z", leftAt: T2 }, { conflictColumns: ["at"] })
    );
    expect(memory.rows("visits")).toHaveLength(1);
  });

  it("types the converter from the insert and select types", () => {
    kycastMemory<VisitDB>({}, { convert: { visits: { at: (value) => {
      expectTypeOf(value).toEqualTypeOf<string>();
      return new Date(value);
    } } } });
    // @ts-expect-error a converter must return the select type
    kycastMemory<VisitDB>({}, { convert: { visits: { at: (value) => value } } });
  });
});

describe("replaying KycastConstraintError", () => {
  const create = (lines: string[]) =>
    kycastMemory<TestDB>(
      { tags: [{ id: "A", name: "a" }] },
      {
        constraints: { tags: { required: ["name"] } },
        record: { write: (r) => void lines.push(JSON.stringify(r)) },
      }
    );
  /** 制約違反から回復するハンドラー。どの制約に反したかで結果を変える */
  const add = (id: string, name: string | null) => (cast: Kycast<TestDB>) =>
    cast.table("tags")(async ({ create }) => {
      try {
        await create({ id, name: name as string });
        return "created";
      } catch (error) {
        if (!(error instanceof KycastConstraintError)) throw error;
        return [error.table, error.columns, error.constraint];
      }
    });

  it.each([
    ["unique", add("A", "again"), ["tags", ["id"], "unique"]],
    ["required", add("B", null), ["tags", ["name"], "required"]],
  ] as const)("restores the class and details of a %s violation", async (_kind, handler, expected) => {
    const lines: string[] = [];
    expect(await handler(create(lines).cast)).toEqual(expected);
    await replay<TestDB>(parseRecordings(lines.join("\n")), handler);
  });

  it("still reads recordings written without the constraint details", async () => {
    const lines: string[] = [];
    const handler = (cast: Kycast<TestDB>) => cast.table("tags")(({ create }) => create({ id: "A", name: "again" }));
    await handler(create(lines).cast).catch(() => undefined);
    const old = JSON.parse(lines[0], (key, value) =>
      key === "columns" || key === "constraint" ? undefined : value
    ) as KycastRecording;
    expect(old.calls[0].error).not.toHaveProperty("constraint");

    let caught: unknown;
    await replay<TestDB>(old, (cast) =>
      handler(cast).catch((error: unknown) => {
        caught = error;
        throw error;
      })
    );
    expect(caught).toMatchObject({ name: "KycastConstraintError" });
  });
});

describe("README: In-memory mode", () => {
  interface ShopDB {
    orders: { id: string; customerId: string; status: string };
    customers: { id: string; creditHold: boolean };
  }
  type ShippingFacts = { orderStatus: string; creditHold: boolean };
  const canShip = ({ orderStatus, creditHold }: ShippingFacts) => orderStatus === "APPROVED" && !creditHold;

  const confirmShipment = (cast: Kycast<ShopDB>, orderId: string) =>
    cast.table("orders", "customers")(async ({ orders, customers }) => {
      const order = await orders.getOrThrow(orderId, { forUpdate: true });
      const customer = await customers.getOrThrow(order.customerId, { forUpdate: true });

      if (!canShip({ orderStatus: order.status, creditHold: customer.creditHold })) {
        throw new Error(`Order ${order.id} cannot ship`);
      }
      return orders.update(order.id, { status: "SHIPPED" });
    });

  const create = () =>
    kycastMemory<ShopDB>({
      orders: [{ id: "o1", customerId: "c1", status: "APPROVED" }],
      customers: [{ id: "c1", creditHold: false }],
    });

  it("ships the order and shows the changed rows", async () => {
    const memory = create();
    const shipped = await memory.transaction((cast) => confirmShipment(cast, "o1"));
    expect(shipped).toEqual({ id: "o1", customerId: "c1", status: "SHIPPED" });
    expect(memory.rows("orders")).toEqual([{ id: "o1", customerId: "c1", status: "SHIPPED" }]);
  });

  it("fails like the database outside a transaction, and keeps no writes from a failed transaction", async () => {
    const memory = create();
    await expect(confirmShipment(memory.cast, "o1")).rejects.toBeInstanceOf(KycastInputError);
    memory.seed("customers", [{ id: "c1", creditHold: true }]);
    await expect(memory.transaction((cast) => confirmShipment(cast, "o1"))).rejects.toThrow("Order o1 cannot ship");
    expect(memory.rows("orders")[0].status).toBe("APPROVED");
  });
});

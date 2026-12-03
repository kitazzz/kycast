import { NoResultError } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import { KycastInputError, RecordNotFoundError } from "./errors.js";
import { kycast } from "./kycast.js";
import { DIALECTS, type TestContext } from "./test-dialects.js";

const ORDERS = [
  { id: "1", status: "PENDING", amount: 100, createdAt: "2024-01-01" },
  { id: "2", status: "DONE", amount: 200, createdAt: "2024-01-02" },
];

describe.each(DIALECTS)("$name", ({ create, name }) => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await create();
  });
  afterAll(async () => {
    await ctx.destroy();
  });
  beforeEach(async () => {
    await ctx.reset();
    await ctx.db.insertInto("orders").values(ORDERS).execute();
    ctx.sqls.length = 0;
  });

  const cast = () => kycast(ctx.db);
  const allOrders = () => ctx.db.selectFrom("orders").selectAll().orderBy("id").execute();

  it("rejects locking reads outside a transaction before executing SQL", async () => {
    await expect(cast().table("orders")(({ get }) => get("1", { forUpdate: true })))
      .rejects.toBeInstanceOf(KycastInputError);
    expect(ctx.sqls).toEqual([]);
  });

  it("applies FOR UPDATE to each requested read inside the transaction", async () => {
    const run = ctx.db.transaction().execute(async tx => {
      const orders = kycast(tx).table("orders");
      await orders(async ({ get, getOrThrow, find, findOne }) => {
        expect(await get("missing", { forUpdate: true })).toBeNull();
        expect((await getOrThrow("1", { forUpdate: true })).status).toBe("PENDING");
        const [row] = await find({ select: ["id"], limit: 1, forUpdate: true });
        expectTypeOf(row).toEqualTypeOf<{ id: string }>();
        expect(await findOne({ condition: eb => eb("id", "=", row.id), forUpdate: true })).toMatchObject(row);
      });
    });
    if (name === "SQLite") {
      await expect(run).rejects.toThrow(/syntax error/i);
    } else {
      await run;
      expect(ctx.sqls.filter(sql => /for update$/i.test(sql))).toHaveLength(4);
    }
  });

  describe("cast.query()", () => {
    it("selectFrom でレコードを取得できる", async () => {
      const rows = await cast().query(({ selectFrom }) =>
        selectFrom("orders").selectAll().where("id", "=", "1").execute()
      );
      expect(rows.map((r) => r.id)).toEqual(["1"]);
    });

    it("insertInto / updateTable / deleteFrom が使える", async () => {
      const c = cast();
      await c.query(({ insertInto }) =>
        insertInto("orders").values({ id: "3", status: "NEW", amount: 1 }).execute()
      );
      await c.query(({ updateTable }) =>
        updateTable("orders").set({ status: "DONE" }).where("id", "=", "3").execute()
      );
      expect((await allOrders()).find((o) => o.id === "3")?.status).toBe("DONE");
      await c.query(({ deleteFrom }) => deleteFrom("orders").where("id", "=", "3").execute());
      expect(await allOrders()).toHaveLength(2);
    });

    it("steps が順番に適用される", async () => {
      const result = await cast().query(
        ({ selectFrom }) => selectFrom("orders").selectAll().orderBy("id").execute(),
        [(rows) => rows.filter((r) => r.amount > 100), (rows) => rows.map((r) => ({ ...r, status: "X" }))]
      );
      expect(result.map((r) => [r.id, r.status])).toEqual([["2", "X"]]);
    });
  });

  describe("cast.table() 読み取り", () => {
    it("get() は存在すれば行、なければ null", async () => {
      const t = cast().table("orders");
      expect((await t(({ get }) => get("1")))?.id).toBe("1");
      expect(await t(({ get }) => get("999"))).toBeNull();
    });

    it("getOrThrow() は存在しなければ RecordNotFoundError（NoResultError）", async () => {
      const promise = cast().table("orders")(({ getOrThrow }) => getOrThrow("999"));
      await expect(promise).rejects.toBeInstanceOf(RecordNotFoundError);
      await expect(promise).rejects.toBeInstanceOf(NoResultError);
      await expect(promise).rejects.toThrow('Record not found in table "orders" with id: 999');
      await expect(promise).rejects.toMatchObject({ table: "orders", id: "999" });
    });

    it("find() - 条件・並び順・件数", async () => {
      const t = cast().table("orders");
      expect(await t(({ find }) => find())).toHaveLength(2);
      const pending = await t(({ find }) => find({ condition: (eb) => eb("status", "=", "PENDING") }));
      expect(pending.map((o) => o.id)).toEqual(["1"]);
      const top = await t(({ find }) =>
        find({ orderBy: [{ column: "amount", direction: "desc" }], limit: 1 })
      );
      expect(top.map((o) => o.id)).toEqual(["2"]);
    });

    it("find() - select した列だけを返し、型も絞られる", async () => {
      const rows = await cast().table("orders")(({ find }) =>
        find({ select: ["id", "status"], orderBy: [{ column: "id" }] })
      );
      expect(rows).toEqual([
        { id: "1", status: "PENDING" },
        { id: "2", status: "DONE" },
      ]);
      expectTypeOf(rows).toEqualTypeOf<{ id: string; status: string }[]>();
      // @ts-expect-error select していない列にはアクセスできない
      rows[0].amount;
    });

    it("findOne() - orderBy に従い 1 行だけ取得する（LIMIT 1）", async () => {
      const latest = await cast().table("orders")(({ findOne }) =>
        findOne({
          condition: (eb) => eb("amount", ">", 0),
          orderBy: [{ column: "createdAt", direction: "desc" }],
        })
      );
      expect(latest?.id).toBe("2");
      expect(ctx.sqls[ctx.sqls.length - 1]).toMatch(/limit/i);
    });

    it("find() / create() - 実行時に決まる列リストでは、候補の列が省略可能な型になる", async () => {
      const columns: ("id" | "amount")[] = ["id"];
      const rows = await cast().table("orders")(({ find }) =>
        find({ select: columns, orderBy: [{ column: "id" }] })
      );
      expect(rows[0]).toEqual({ id: "1" });
      expectTypeOf(rows).toEqualTypeOf<{ id?: string; amount?: number }[]>();
      // 型だけを検査する（実行すると TypeError になる、まさにその誤りをコンパイル時に止める）
      // @ts-expect-error amount は返らないことがある
      void (() => rows[0].amount.toFixed());

      const created = await cast().table("orders")(({ create }) =>
        create({ id: "3", status: "NEW", amount: 1 }, { returning: columns })
      );
      expect(created).toEqual({ id: "3" });
      expectTypeOf(created).toEqualTypeOf<{ id?: string; amount?: number }>();
    });

    it("findOne() - createdAt のないテーブルでも使える", async () => {
      await ctx.db.insertInto("tags").values({ id: "t1", name: "a" }).execute();
      const tag = await cast().table("tags")(({ findOne }) =>
        findOne({ condition: (eb) => eb("name", "=", "a") })
      );
      expect(tag).toEqual({ id: "t1", name: "a" });
    });

    it("findOne() - 該当なしは null、select で型が絞られる", async () => {
      const row = await cast().table("orders")(({ findOne }) =>
        findOne({ condition: (eb) => eb("status", "=", "NONE"), select: ["id"] })
      );
      expect(row).toBeNull();
      expectTypeOf(row).toEqualTypeOf<{ id: string } | null>();
    });
  });

  describe("cast.table() 書き込み", () => {
    it("create() - 作成した行を返す", async () => {
      const order = await cast().table("orders")(({ create }) =>
        create({ id: "3", status: "PENDING", amount: 300 })
      );
      expect(order).toMatchObject({ id: "3", status: "PENDING", amount: 300 });
      expect(typeof order.createdAt).toBe("string");
    });

    it("create() - DB が生成した id を返す", async () => {
      const event = await cast().table("events")(({ create }) => create({ name: "signup" }));
      expect(typeof event.id).toBe("string");
      expect(event.id.length).toBeGreaterThan(0);
    });

    it("create() / update() - returning で返す列と型を絞れる", async () => {
      const t = cast().table("orders");
      const created = await t(({ create }) =>
        create({ id: "3", status: "NEW", amount: 1 }, { returning: ["id"] })
      );
      expect(created).toEqual({ id: "3" });
      expectTypeOf(created).toEqualTypeOf<{ id: string }>();

      const updated = await t(({ update }) =>
        update("3", { amount: 2 }, { returning: ["amount"] })
      );
      expect(updated).toEqual({ amount: 2 });
    });

    it("update() - 更新した行を返す", async () => {
      const order = await cast().table("orders")(({ update }) => update("1", { status: "CANCELLED" }));
      expect(order.status).toBe("CANCELLED");
    });

    it("update() - 存在しなければ RecordNotFoundError（NoResultError）", async () => {
      const promise = cast().table("orders")(({ update }) => update("999", { status: "X" }));
      await expect(promise).rejects.toBeInstanceOf(RecordNotFoundError);
      await expect(promise).rejects.toBeInstanceOf(NoResultError);
    });

    it("delete() - 削除する。存在しなくても成功する（冪等）", async () => {
      const t = cast().table("orders");
      await t(({ delete: del }) => del("1"));
      await expect(t(({ delete: del }) => del("1"))).resolves.toBeUndefined();
      expect((await allOrders()).map((o) => o.id)).toEqual(["2"]);
    });

    it("upsert() - なければ insert、あれば update", async () => {
      const t = cast().table("orders");
      await t(({ upsert }) => upsert({ id: "3", status: "NEW", amount: 300 }));
      const updated = await t(({ upsert }) => upsert({ id: "1", status: "RESERVED", amount: 100 }));
      expect(updated.status).toBe("RESERVED");
      expect(await allOrders()).toHaveLength(3);
    });

    it("upsert() - 指定しなかった列（undefined を含む）は既存値を保つ", async () => {
      const row = await cast().table("orders")(({ upsert }) =>
        upsert({ id: "1", status: "RESERVED", amount: 100, createdAt: undefined })
      );
      expect(row.createdAt).toBe("2024-01-01");
    });

    it("upsert() / bulkUpsert() - 競合キーしかない入力は SQL を発行せずエラー", async () => {
      await ctx.db.insertInto("tags").values({ id: "t1", name: "a" }).execute();
      ctx.sqls.length = 0;
      const t = cast().table("tags");

      await expect(t(({ upsert }) => upsert({ id: "t1" }))).rejects.toBeInstanceOf(KycastInputError);
      await expect(t(({ bulkUpsert }) => bulkUpsert([{ id: "t1" }, { id: "t2" }]))).rejects.toThrow(
        /no columns to update besides the conflict columns \[id\]/
      );
      expect(ctx.sqls).toEqual([]);
    });

    it("bulkUpsert() - 同じ列を持つ複数行を insert / update する", async () => {
      const rows = await cast().table("orders")(({ bulkUpsert }) =>
        bulkUpsert([
          { id: "1", status: "BULK", amount: 101 },
          { id: "3", status: "NEW", amount: 300 },
        ])
      );
      expect(rows).toHaveLength(2);
      expect((await allOrders()).map((o) => [o.id, o.status, o.amount, o.createdAt.length > 0])).toEqual([
        ["1", "BULK", 101, true],
        ["2", "DONE", 200, true],
        ["3", "NEW", 300, true],
      ]);
      // 指定しなかった createdAt は既存値のまま
      expect((await allOrders())[0].createdAt).toBe("2024-01-01");
    });

    it("bulkUpsert() - 列が揃わない入力は、順序にかかわらず同じエラーで既存行も変わらない", async () => {
      const t = cast().table("orders");
      const a = { id: "1", status: "A", amount: 1 };
      const b = { id: "2", status: "B", amount: 2, createdAt: "2030-01-01" };
      const before = await allOrders();
      ctx.sqls.length = 0;

      const e1 = await t(({ bulkUpsert }) => bulkUpsert([a, b])).catch((e) => e);
      const e2 = await t(({ bulkUpsert }) => bulkUpsert([b, a])).catch((e) => e);

      expect(e1).toBeInstanceOf(KycastInputError);
      expect(e2.message).toBe(e1.message);
      expect(ctx.sqls).toEqual([]);
      expect(await allOrders()).toEqual(before);
    });

    it("bulkUpsert() - 列名にカンマと空白を含んでも、異なる列構成を区別する", async () => {
      await ctx.db.insertInto("weird").values({ id: "w1", a: "A", b: "B", "a, b": "AB" }).execute();
      ctx.sqls.length = 0;

      const promise = cast().table("weird")(({ bulkUpsert }) =>
        bulkUpsert([
          { id: "w1", a: "x", b: "y" },
          { id: "w2", "a, b": "z" },
        ])
      );

      await expect(promise).rejects.toBeInstanceOf(KycastInputError);
      expect(ctx.sqls).toEqual([]);
      expect(await ctx.db.selectFrom("weird").selectAll().execute()).toEqual([
        { id: "w1", a: "A", b: "B", "a, b": "AB" },
      ]);
    });

    it("bulkUpsert() - undefined の列は指定なしとして揃える", async () => {
      const rows = await cast().table("orders")(({ bulkUpsert }) =>
        bulkUpsert([
          { id: "1", status: "A", amount: 1, createdAt: undefined },
          { id: "2", status: "B", amount: 2 },
        ])
      );
      expect(rows).toHaveLength(2);
    });

    it("bulkUpsert() - 空配列は SQL を発行せず空配列を返す", async () => {
      expect(await cast().table("orders")(({ bulkUpsert }) => bulkUpsert([]))).toEqual([]);
      expect(ctx.sqls).toEqual([]);
    });

    it("bulkUpsert() - 500 行を超える入力を分割して全件処理する", async () => {
      const inputs = Array.from({ length: 1201 }, (_, i) => ({
        id: `b${i}`,
        status: "BULK",
        amount: i,
      }));
      const rows = await cast().table("orders")(({ bulkUpsert }) => bulkUpsert(inputs));

      expect(rows).toHaveLength(1201);
      expect(ctx.sqls.filter((s) => /^insert/i.test(s))).toHaveLength(3);
      expect(await allOrders()).toHaveLength(1203);
    });

    it("bulkUpsert() - 外部トランザクション内なら、後半のチャンクの失敗で全体がロールバックされる", async () => {
      const inputs = Array.from({ length: 600 }, (_, i) => ({
        id: `b${i}`,
        status: "BULK",
        // 2 つ目のチャンクの行で NOT NULL 制約違反を起こす
        amount: (i === 550 ? null : i) as number,
      }));

      await expect(
        ctx.db.transaction().execute((tx) =>
          kycast(tx).table("orders")(({ bulkUpsert }) => bulkUpsert(inputs))
        )
      ).rejects.toThrow();

      expect(await allOrders()).toHaveLength(2);
    });
  });

  describe("cast.table() 共通", () => {
    it("steps が順番に適用される", async () => {
      const result = await cast().table("orders")(
        ({ getOrThrow }) => getOrThrow("1"),
        [(o) => ({ ...o, status: "PROCESSED" }), (o) => ({ ...o, amount: o.amount * 2 })]
      );
      expect(result).toMatchObject({ status: "PROCESSED", amount: 200 });
    });

    it("tx を外から渡した場合も動作する", async () => {
      await ctx.db.transaction().execute(async (tx) => {
        const order = await kycast(tx).table("orders")(({ getOrThrow }) => getOrThrow("1"));
        expect(order.id).toBe("1");
      });
    });

    it("同じ db + テーブル名は同じ TableEnv インスタンスを返す（キャッシュ）", async () => {
      const envs: unknown[] = [];
      const t = cast().table("orders");
      await t(async (e) => void envs.push(e));
      await t(async (e) => void envs.push(e));
      expect(envs[0]).toBe(envs[1]);
    });
  });
});

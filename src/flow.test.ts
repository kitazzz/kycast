import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it } from "vitest";
import { RecordNotFoundError } from "./errors.js";
import { kycast } from "./kycast.js";
import { DIALECTS, type Order, type TestContext, type TestDB } from "./test-dialects.js";
import type { TableEnv } from "./types.js";
import type { Selectable } from "kysely";

type OrderRow = Selectable<Order>;

/** 純粋な判定: PENDING の注文だけを予約できる。保存する列だけを返す */
function reserve(order: OrderRow) {
  if (order.status !== "PENDING") throw new Error("Cannot reserve");
  return { status: "RESERVED" as const, amount: Math.round(order.amount * 1.1) };
}

describe.each(DIALECTS)("$name: { read, decide, write }", ({ create }) => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await create();
  });
  afterAll(async () => {
    await ctx.destroy();
  });
  beforeEach(async () => {
    await ctx.reset();
    await ctx.db
      .insertInto("orders")
      .values([
        { id: "1", status: "PENDING", amount: 100, createdAt: "2024-01-01" },
        { id: "2", status: "DONE", amount: 200, createdAt: "2024-01-02" },
      ])
      .execute();
    ctx.sqls.length = 0;
  });

  const statusOf = async (id: string) =>
    (await ctx.db.selectFrom("orders").select("status").where("id", "=", id).executeTakeFirstOrThrow())
      .status;

  /** README の予約例（Table API 版） */
  const reserveOrder = (id: string) =>
    kycast(ctx.db).table("orders")({
      read: ({ getOrThrow }) => getOrThrow(id),
      decide: reserve,
      write: ({ update }, patch) => update(id, patch),
    });

  /** README の予約例（並行予約に備えた条件付き更新版） */
  const reserveOrderSafely = (id: string, afterRead?: () => Promise<unknown>) =>
    kycast(ctx.db).query({
      read: async ({ selectFrom }) => {
        const row = await selectFrom("orders").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
        await afterRead?.(); // テスト用: 読み込み後に別の処理が割り込む
        return row;
      },
      decide: reserve,
      write: async ({ updateTable }, patch, current) => {
        const row = await updateTable("orders")
          .set(patch)
          .where("id", "=", id)
          // decide が使った列が、読んだ時点から変わっていないこと
          .where("status", "=", current.status)
          .where("amount", "=", current.amount)
          .returningAll()
          .executeTakeFirst();
        if (!row) throw new Error(`Order ${id} was changed by another request`);
        return row;
      },
    });

  it("PENDING の予約では、応答と DB の両方が RESERVED になる", async () => {
    const result = await reserveOrder("1");

    expect(result).toMatchObject({ id: "1", status: "RESERVED", amount: 110 });
    expect(await statusOf("1")).toBe("RESERVED");
  });

  it("decide が例外を投げたときは UPDATE が発行されない", async () => {
    await expect(reserveOrder("2")).rejects.toThrow("Cannot reserve");

    expect(ctx.sqls.some((s) => /^update/i.test(s))).toBe(false);
    expect(await statusOf("2")).toBe("DONE");
  });

  it("write の失敗は呼び出し元に伝わる", async () => {
    const promise = kycast(ctx.db).table("orders")({
      read: ({ getOrThrow }) => getOrThrow("1"),
      decide: reserve,
      write: ({ update }, patch) => update("999", patch),
    });
    await expect(promise).rejects.toBeInstanceOf(RecordNotFoundError);
  });

  it("read の失敗では decide も write も実行されない", async () => {
    let decided = false;
    await expect(
      kycast(ctx.db).table("orders")({
        read: ({ getOrThrow }) => getOrThrow("999"),
        decide: (o) => {
          decided = true;
          return o;
        },
        write: ({ update }, o) => update("1", o),
      })
    ).rejects.toBeInstanceOf(RecordNotFoundError);
    expect(decided).toBe(false);
  });

  it("同じ注文を並行して予約すると、条件付き更新により成功は 1 回になる", async () => {
    const results = await Promise.allSettled([reserveOrderSafely("1"), reserveOrderSafely("1")]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await statusOf("1")).toBe("RESERVED");
  });

  it("読み込み後に別の処理が金額を変えたら、上書きせず競合として失敗する", async () => {
    const promise = reserveOrderSafely("1", () =>
      ctx.db.updateTable("orders").set({ amount: 200 }).where("id", "=", "1").execute()
    );

    await expect(promise).rejects.toThrow("was changed by another request");
    const row = await ctx.db.selectFrom("orders").selectAll().where("id", "=", "1").executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: "PENDING", amount: 200 });
  });

  it("（対照）条件なしの更新では両方が成功してしまう = 上のテストは実際に競合を起こしている", async () => {
    const results = await Promise.allSettled([reserveOrder("1"), reserveOrder("1")]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
  });

  it("decide が Promise を返すと write の前に TypeError で止まる", async () => {
    type Env = TableEnv<TestDB, "orders">;
    // @ts-expect-error decide は同期関数でなければならない
    const promise = kycast(ctx.db).table("orders")({
      read: ({ getOrThrow }: Env) => getOrThrow("1"),
      decide: async (o: OrderRow) => o,
      write: ({ update }: Env, o: OrderRow) => update("1", o),
    });
    await expect(promise).rejects.toThrow(/decide\(\) must be synchronous/);
    expect(ctx.sqls.some((s) => /^update/i.test(s))).toBe(false);
  });

  it("read・decide・write の型が個別に推論される", async () => {
    const result = await kycast(ctx.db).table("orders")({
      read: ({ getOrThrow }) => getOrThrow("1"),
      decide: (order) => {
        expectTypeOf(order).toEqualTypeOf<OrderRow>();
        return { status: "RESERVED" };
      },
      write: ({ update }, patch, current) => {
        expectTypeOf(patch).toEqualTypeOf<{ status: string }>();
        expectTypeOf(current).toEqualTypeOf<OrderRow>();
        return update(current.id, patch, { returning: ["id", "status"] });
      },
    });
    expectTypeOf(result).toEqualTypeOf<{ id: string; status: string }>();
  });
});

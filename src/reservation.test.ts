import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { RecordNotFoundError } from "./errors.js";
import { kycast } from "./kycast.js";
import { DIALECTS, type Order, type TestContext } from "./test-dialects.js";
import type { Selectable } from "kysely";

type OrderRow = Selectable<Order>;

/** 純粋な判定: PENDING の注文だけを予約できる。保存する列だけを返す */
function reserve(order: OrderRow) {
  if (order.status !== "PENDING") throw new Error("Cannot reserve");
  return { status: "RESERVED" as const, amount: Math.round(order.amount * 1.1) };
}

describe.each(DIALECTS)("$name: order reservation", ({ create }) => {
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
    kycast(ctx.db).table("orders")(async ({ getOrThrow, update }) => {
      const current = await getOrThrow(id);
      return update(id, reserve(current));
    });

  const reserveOrderSafely = (id: string, afterRead?: () => Promise<unknown>) =>
    kycast(ctx.db).query(async ({ selectFrom, updateTable }) => {
      const current = await selectFrom("orders").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
      await afterRead?.();
      const row = await updateTable("orders")
        .set(reserve(current))
        .where("id", "=", id)
        .where("status", "=", current.status)
        .where("amount", "=", current.amount)
        .returningAll()
        .executeTakeFirst();
      if (!row) throw new Error(`Order ${id} was changed by another request`);
      return row;
    });

  it("PENDING の予約では、応答と DB の両方が RESERVED になる", async () => {
    const result = await reserveOrder("1");

    expect(result).toMatchObject({ id: "1", status: "RESERVED", amount: 110 });
    expect(await statusOf("1")).toBe("RESERVED");
  });

  it("reserve が例外を投げたときは UPDATE が発行されない", async () => {
    await expect(reserveOrder("2")).rejects.toThrow("Cannot reserve");

    expect(ctx.sqls.some((s) => /^update/i.test(s))).toBe(false);
    expect(await statusOf("2")).toBe("DONE");
  });

  it("取得に失敗したときは UPDATE が発行されない", async () => {
    await expect(reserveOrder("999")).rejects.toBeInstanceOf(RecordNotFoundError);
    expect(ctx.sqls.some(sql => /^update/i.test(sql))).toBe(false);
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
});

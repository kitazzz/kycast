// README のコード例が型チェックを通り、書かれたとおりに動くことを確かめる
import type { Selectable } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { kycast } from "./kycast.js";
import { DIALECTS, type Order as OrderTable, type TestContext } from "./test-dialects.js";

type Order = Selectable<OrderTable>;

function reserve(order: Order) {
  if (order.status !== "PENDING") throw new Error("Cannot reserve");
  return { status: "RESERVED", amount: Math.round(order.amount * 1.1) };
}

describe.each(DIALECTS)("$name: README examples", ({ create }) => {
  let ctx: TestContext;
  const orderId = "1";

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
      .values({ id: orderId, status: "PENDING", amount: 1000, createdAt: "2024-01-01" })
      .execute();
  });

  it("Motivation: preview (steps) と confirm (read → decide → write) が同じ金額規則を使う", async () => {
    const cast = kycast(ctx.db);
    const orders = cast.table("orders");
    const reservationAmount = (amount: number) => Math.round(amount * 1.1);

    const estimate = await orders(
      async ({ getOrThrow }) => (await getOrThrow(orderId)).amount,
      [reservationAmount]
    );
    expect(estimate).toBe(1100);
    // プレビューでは保存しない
    expect((await orders(({ getOrThrow }) => getOrThrow(orderId))).amount).toBe(1000);

    const reserveWithFee = (order: Order) => {
      if (order.status !== "PENDING") throw new Error("Cannot reserve");
      return { status: "RESERVED", amount: reservationAmount(order.amount) };
    };
    const reserved = await orders({
      read: ({ getOrThrow }) => getOrThrow(orderId),
      decide: reserveWithFee,
      write: ({ update }, patch) => update(orderId, patch),
    });
    expect(reserved).toMatchObject({ status: "RESERVED", amount: estimate });

    // 予約済みなら decide が update の前に例外を投げる
    await expect(
      orders({
        read: ({ getOrThrow }) => getOrThrow(orderId),
        decide: reserveWithFee,
        write: ({ update }, patch) => update(orderId, patch),
      })
    ).rejects.toThrow("Cannot reserve");
  });

  it("Motivation: read → decide → write", async () => {
    const cast = kycast(ctx.db);
    const reserved = await cast.table("orders")({
      read: ({ getOrThrow }) => getOrThrow(orderId),
      decide: reserve,
      write: ({ update }, patch, order) => update(order.id, patch),
    });
    expect(reserved).toMatchObject({ status: "RESERVED", amount: 1100 });
  });

  it("Fetch and transform", async () => {
    const cast = kycast(ctx.db);
    const toResponse = (order: Order): Order => ({ ...order, status: order.status.toLowerCase() });
    const order = await cast.table("orders")(({ getOrThrow }) => getOrThrow(orderId), [toResponse]);
    expect(order.status).toBe("pending");

    const fetched = await cast.table("orders")(({ getOrThrow }) => getOrThrow(orderId));
    const view = { ...fetched, displayName: `Order #${fetched.id}` };
    expect(view.displayName).toBe("Order #1");
  });

  it("Table API", async () => {
    const orders = kycast(ctx.db).table("orders");
    const id = "2";

    await orders(({ create }) => create({ id, status: "PENDING", amount: 1000 }));
    const list = await orders(({ find }) =>
      find({
        condition: (eb) => eb("status", "=", "PENDING"),
        orderBy: [{ column: "createdAt", direction: "desc" }],
        limit: 10,
        select: ["id", "status"],
      })
    );
    expect(list).toHaveLength(2);
    await orders(({ update }) => update(id, { status: "RESERVED" }));
    await orders(({ upsert }) => upsert({ id, status: "DONE", amount: 1000 }));
    await orders(({ bulkUpsert }) => bulkUpsert([{ id, status: "BULK", amount: 1 }]));
    await orders(({ delete: del }) => del(id));
    expect(await orders(({ get }) => get(id))).toBeNull();
  });

  it("Transactions", async () => {
    await ctx.db.transaction().execute(async (tx) => {
      const cast = kycast(tx);
      const order = await cast.table("orders")({
        read: ({ getOrThrow }) => getOrThrow(orderId),
        decide: reserve,
        write: ({ update }, patch) => update(orderId, patch),
      });
      await cast.table("orders")(({ create }) =>
        create({ id: `${order.id}-copy`, status: order.status, amount: order.amount })
      );
    });
    expect(await ctx.db.selectFrom("orders").selectAll().execute()).toHaveLength(2);
  });
});

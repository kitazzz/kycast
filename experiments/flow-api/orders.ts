import { defineKycast } from "./binding.js";
import { planFirstShare, planLines, planOrder, planQuota, planShares } from "./policy.js";
import { loadBackup, loadLines, loadPrimary, loadQuota, loadStock, type DB, type Request } from "./reads.js";

export type { DB } from "./reads.js";
export const cast = defineKycast<DB>().tables({ stocks: { version: "version" } });
export type OrderStore = Parameters<typeof cast.atomic>[0];

export const placeOrder = cast.flow("placeOrder").table("stocks", "orders")
  .read("stock", loadStock)
  .decide("plan", planOrder)
  .write("save", async ({ stocks, orders }, { order, stockId, remaining }) => {
    await stocks.update(stockId, { available: remaining });
    return orders.create(order);
  });

export const splitOrder = cast.flow("splitOrder").table("stocks", "orders", "allocations")
  .read("primary", loadPrimary)
  .decide("firstShare", planFirstShare)
  .read("backup", loadBackup)
  .decide("plan", planShares)
  .write("save", async ({ stocks, orders, allocations }, { order, shares }) => {
    await orders.create(order);
    for (const { stockId, quantity, available } of shares) {
      await stocks.update(stockId, { available });
      await allocations.create({ id: `${order.id}:${stockId}`, orderId: order.id, stockId, quantity });
    }
    return order;
  });

export const placeBasket = cast.flow("placeBasket").table("stocks", "orders", "allocations")
  .read("lines", loadLines)
  .decide("plan", planLines)
  .write("save", async ({ stocks, orders, allocations }, { order, accepted, declined, balances }) => {
    await orders.create(order);
    for (const [id, available] of balances) await stocks.update(id, { available });
    for (const row of accepted) await allocations.create(row);
    return { order, accepted, declined };
  });

export const consumeQuota = cast.flow("consumeQuota").table("quotas")
  .read("quota", loadQuota)
  .decide("plan", planQuota)
  .write("save", async ({ quotas }, { order, remaining }) => {
    await quotas.update(order.customerId, { remaining });
    return order;
  });

export function checkout(db: OrderStore, request: Request) {
  return cast.atomic(db, async tx => {
    const order = await placeOrder(tx, request);
    if (order.kind === "rejected") return order;
    return consumeQuota(tx, order.value);
  });
}

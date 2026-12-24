import { defineKycast } from "./binding.js";
import { accept, reject } from "./flow.js";

export interface DB {
  stocks: { id: string; available: number; safety: number; version: number };
  orders: { id: string; customerId: string; quantity: number };
  allocations: { id: string; orderId: string; stockId: string; quantity: number };
  quotas: { id: string; remaining: number };
}

export const cast = defineKycast<DB>().tables({ stocks: { version: "version" } });

type Order = DB["orders"];
type Request = Order & { stockId: string };
const usable = (s: DB["stocks"]) => Math.max(0, s.available - s.safety);
const valid = (n: number) => Number.isSafeInteger(n) && n > 0;

// 1. One stock row. The caller holds the transaction until both writes finish.
export const placeOrder = cast.flow("placeOrder").table("stocks", "orders")
  .read("stock", async ({ stocks }, { stockId, ...order }: Request) => ({
    order, stock: await stocks.get(stockId, { forUpdate: true }),
  }))
  .decide("plan", ({ order, stock }) => {
    if (!valid(order.quantity)) return reject("InvalidQuantity");
    if (!stock) return reject("UnknownStock");
    const shortBy = order.quantity - usable(stock);
    if (shortBy > 0) return reject("InsufficientStock", { stockId: stock.id, shortBy });
    return accept({ order, stockId: stock.id, remaining: stock.available - order.quantity });
  })
  .write("save", async ({ stocks, orders }, { order, stockId, remaining }) => {
    await stocks.update(stockId, { available: remaining });
    return orders.create(order);
  });

// 2. Allocate from a preferred warehouse, reading the backup only if needed.
type SplitOrder = Order & { primaryId: string; backupId: string };

export const splitOrder = cast.flow("splitOrder").table("stocks", "orders", "allocations")
  .read("primary", async ({ stocks }, { primaryId, backupId, ...order }: SplitOrder) => ({
    order, backupId, primary: await stocks.getOrThrow(primaryId, { forUpdate: true }),
  }))
  .decide("firstShare", ({ order, backupId, primary }) => {
    if (!valid(order.quantity)) return reject("InvalidQuantity");
    if (backupId === primary.id) return reject("DuplicateWarehouse");
    const take = Math.min(usable(primary), order.quantity);
    return accept({ order, backupId, primary, take, needed: order.quantity - take });
  })
  .read("backup", async ({ stocks }, { backupId, ...plan }) => ({
    ...plan,
    backup: plan.needed ? await stocks.get(backupId, { forUpdate: true }) : null,
  }))
  .decide("plan", ({ order, primary, take, needed, backup }) => {
    const shortBy = needed - (backup ? usable(backup) : 0);
    if (shortBy > 0) return reject("InsufficientStock", { shortBy });
    const share = (stock: DB["stocks"], quantity: number) => ({
      stockId: stock.id, quantity, available: stock.available - quantity,
    });
    const shares = take ? [share(primary, take)] : [];
    if (backup && needed) shares.push(share(backup, needed));
    return accept({ order, shares });
  })
  .write("save", async ({ stocks, orders, allocations }, { order, shares }) => {
    await orders.create(order);
    for (const { stockId, quantity, available } of shares) {
      await stocks.update(stockId, { available });
      await allocations.create({ id: `${order.id}:${stockId}`, orderId: order.id, stockId, quantity });
    }
    return order;
  });

// 3. A declined line has a reason. Only a rejection of the whole order skips write.
type Line = { stockId: string; quantity: number };
type Basket = Pick<Order, "id" | "customerId"> & { lines: readonly Line[] };

function planLines({ order, rows }: { order: Basket; rows: DB["stocks"][] }) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const balances = new Map<string, number>();
  const accepted: DB["allocations"][] = [];
  const declined: { line: number; reason: Extract<ReturnType<typeof decideLine>, { kind: "rejected" }> }[] = [];

  function decideLine({ stockId, quantity }: Line) {
    if (!valid(quantity)) return reject("InvalidQuantity");
    const stock = byId.get(stockId);
    if (!stock) return reject("UnknownStock", { stockId });
    const remaining = (balances.get(stockId) ?? stock.available) - quantity;
    if (remaining < stock.safety) return reject("InsufficientStock", { stockId, shortBy: stock.safety - remaining });
    return accept(remaining);
  }

  for (const [index, line] of order.lines.entries()) {
    const decision = decideLine(line);
    if (decision.kind === "rejected") {
      declined.push({ line: index + 1, reason: decision });
      continue;
    }
    balances.set(line.stockId, decision.value);
    accepted.push({ id: `${order.id}:${index + 1}`, orderId: order.id, stockId: line.stockId, quantity: line.quantity });
  }
  if (!accepted.length) return reject("NoAcceptedLines", declined);
  const quantity = accepted.reduce((n, row) => n + row.quantity, 0);
  return accept({ order: { id: order.id, customerId: order.customerId, quantity }, accepted, declined, balances: [...balances] });
}

export const placeBasket = cast.flow("placeBasket").table("stocks", "orders", "allocations")
  .read("lines", async ({ stocks }, order: Basket) => {
    const ids = [...new Set(order.lines.map(line => line.stockId))];
    const rows = ids.length ? await stocks.find({
      condition: eb => eb("id", "in", ids),
      orderBy: [{ column: "id", direction: "asc" }],
      forUpdate: true,
    }) : [];
    return { order, rows };
  })
  .decide("plan", planLines)
  .write("save", async ({ stocks, orders, allocations }, { order, accepted, declined, balances }) => {
    await orders.create(order);
    for (const [id, available] of balances) await stocks.update(id, { available });
    for (const row of accepted) await allocations.create(row);
    return { order, accepted, declined };
  });

// 4. The first flow's persisted order is the second flow's input.
export const consumeQuota = cast.flow("consumeQuota").table("quotas")
  .read("quota", async ({ quotas }, order: Order) => ({
    order, quota: await quotas.getOrThrow(order.customerId, { forUpdate: true }),
  }))
  .decide("plan", ({ order, quota }) => {
    const remaining = quota.remaining - order.quantity;
    return remaining < 0 ? reject("QuotaExceeded", { shortBy: -remaining }) : accept({ order, remaining });
  })
  .write("save", async ({ quotas }, { order, remaining }) => {
    await quotas.update(order.customerId, { remaining });
    return order;
  });

type QuotaRejection = Extract<Awaited<ReturnType<typeof consumeQuota>>, { kind: "rejected" }>;
class UndoOrder extends Error {
  constructor(readonly outcome: QuotaRejection) { super(outcome.code); }
}

type Transaction = <T>(work: (tx: ReturnType<typeof cast>) => Promise<T>) => Promise<T>;

export async function checkout(transaction: Transaction, request: Request) {
  try {
    return await transaction(async tx => {
      const order = await placeOrder(tx, request);
      if (order.kind === "rejected") return order;
      const result = await consumeQuota(tx, order.value);
      if (result.kind === "rejected") throw new UndoOrder(result);
      return result;
    });
  } catch (error) {
    if (error instanceof UndoOrder) return error.outcome;
    throw error;
  }
}

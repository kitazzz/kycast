import type { ReadTables } from "./binding.js";
import type { ValueOf } from "./decision.js";
import type { planFirstShare } from "./policy.js";

export interface DB {
  stocks: { id: string; available: number; safety: number; version: number };
  orders: { id: string; customerId: string; quantity: number };
  allocations: { id: string; orderId: string; stockId: string; quantity: number };
  quotas: { id: string; remaining: number };
}

type Order = DB["orders"];
export type Request = Order & { stockId: string };
type SplitOrder = Order & { primaryId: string; backupId: string };
export type Line = { stockId: string; quantity: number };
type Basket = Pick<Order, "id" | "customerId"> & { lines: readonly Line[] };
type Stocks = ReadTables<DB, "stocks">;

// The preview needs the facts used by the policy, not a managed DB version.
export function stockFacts({ id, available, safety }: DB["stocks"]) {
  return { id, available, safety };
}

export async function loadStock({ stocks }: Stocks, { stockId, ...order }: Request) {
  const stock = await stocks.get(stockId, { forUpdate: true });
  return { order, stock: stock && stockFacts(stock) };
}

export async function loadPrimary({ stocks }: Stocks, { primaryId, backupId, ...order }: SplitOrder) {
  const primary = await stocks.getOrThrow(primaryId, { forUpdate: true });
  return { order, backupId, primary: stockFacts(primary) };
}

export async function loadBackup({ stocks }: Stocks, { backupId, ...plan }: ValueOf<typeof planFirstShare>) {
  const backup = plan.needed ? await stocks.get(backupId, { forUpdate: true }) : null;
  return { ...plan, backup: backup && stockFacts(backup) };
}

export async function loadLines({ stocks }: Stocks, order: Basket) {
  const ids = [...new Set(order.lines.map(line => line.stockId))];
  const rows = ids.length ? await stocks.find({
    select: ["id", "available", "safety", "version"],
    condition: eb => eb("id", "in", ids),
    orderBy: [{ column: "id", direction: "asc" }],
    forUpdate: true,
  }) : [];
  return { order, rows: rows.map(stockFacts) };
}

export async function loadQuota({ quotas }: ReadTables<DB, "quotas">, order: Order) {
  const { remaining } = await quotas.getOrThrow(order.customerId, { forUpdate: true });
  return { order, remaining };
}

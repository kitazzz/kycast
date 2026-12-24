import { accept, reject, type FactsOf, type RejectionOf } from "./decision.js";
import type { Line, loadBackup, loadLines, loadPrimary, loadQuota, loadStock } from "./reads.js";

type Stock = FactsOf<typeof loadPrimary>["primary"];
const usable = (s: Stock) => Math.max(0, s.available - s.safety);
const valid = (n: number) => Number.isSafeInteger(n) && n > 0;

export function planOrder({ order, stock }: FactsOf<typeof loadStock>) {
  if (!valid(order.quantity)) return reject("InvalidQuantity");
  if (!stock) return reject("UnknownStock");
  const shortBy = order.quantity - usable(stock);
  if (shortBy > 0) return reject("InsufficientStock", { stockId: stock.id, shortBy });
  return accept({ order, stockId: stock.id, remaining: stock.available - order.quantity });
}

export function planFirstShare({ order, backupId, primary }: FactsOf<typeof loadPrimary>) {
  if (!valid(order.quantity)) return reject("InvalidQuantity");
  if (backupId === primary.id) return reject("DuplicateWarehouse");
  const take = Math.min(usable(primary), order.quantity);
  return accept({ order, backupId, primary, take, needed: order.quantity - take });
}

export function planShares({ order, primary, take, needed, backup }: FactsOf<typeof loadBackup>) {
  const shortBy = needed - (backup ? usable(backup) : 0);
  if (shortBy > 0) return reject("InsufficientStock", { shortBy });
  const share = (stock: Stock, quantity: number) => ({
    stockId: stock.id, quantity, available: stock.available - quantity,
  });
  const shares = take ? [share(primary, take)] : [];
  if (backup && needed) shares.push(share(backup, needed));
  return accept({ order, shares });
}

export function planLines({ order, rows }: FactsOf<typeof loadLines>) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const balances = new Map<string, number>();
  const accepted: { id: string; orderId: string; stockId: string; quantity: number }[] = [];
  const declined: { line: number; reason: RejectionOf<typeof decideLine> }[] = [];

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

export function planQuota({ order, remaining }: FactsOf<typeof loadQuota>) {
  const after = remaining - order.quantity;
  return after < 0 ? reject("QuotaExceeded", { shortBy: -after }) : accept({ order, remaining: after });
}

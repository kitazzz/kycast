import type { ReadTables } from "./binding.js";
import { accept, type FactsOf } from "./decision.js";
import { cast } from "./orders.js";
import { planOrder } from "./policy.js";
import { stockFacts, type DB, type Request } from "./reads.js";

type Stocks = ReadTables<DB, "stocks">;

// A. The binding keeps the observed version. The preview policy is unchanged.
async function loadUnlocked({ stocks }: Stocks, { stockId, ...order }: Request) {
  const stock = await stocks.get(stockId);
  return { order, stock: stock && stockFacts(stock) };
}

export const placeOptimistic = cast.flow("placeOptimistic").table("stocks", "orders")
  .read("stock", loadUnlocked)
  .decide("plan", planOrder)
  .write("save", async ({ stocks, orders }, { order, stockId, remaining }) => {
    await stocks.update(stockId, { available: remaining });
    return orders.create(order);
  });

// B. Carry the token through the decision and supply it to the same SQL guard.
async function loadVersioned({ stocks }: Stocks, { stockId, ...order }: Request) {
  const stock = await stocks.get(stockId);
  return { order, stock };
}

function planVersioned({ order, stock }: FactsOf<typeof loadVersioned>) {
  const plan = planOrder({ order, stock: stock && stockFacts(stock) });
  if (plan.kind === "rejected") return plan;
  if (!stock) throw new Error("Cannot save a plan without a stock version");
  return accept({ ...plan.value, version: stock.version });
}

export const placeExplicit = cast.flow("placeExplicit").table("stocks", "orders")
  .read("stock", loadVersioned)
  .decide("plan", planVersioned)
  .write("save", async ({ stocks, orders }, plan) => {
    await stocks.update(plan.stockId, { available: plan.remaining }, {
      expect: { version: plan.version },
    });
    return orders.create(plan.order);
  });

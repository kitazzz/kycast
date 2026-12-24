// Compile with tsc -p experiments/flow-api. These examples never run.
import { defineKycast } from "./binding.js";
import { accept, type FactsOf, type RejectionOf, type ValueOf } from "./flow.js";
import { cast, checkout, consumeQuota, placeBasket, placeOrder, type DB } from "./orders.js";
import { planFirstShare, planOrder } from "./policy.js";
import type { loadStock } from "./reads.js";

function check() {
  // @ts-expect-error the table does not exist
  defineKycast<DB>().tables({ unknown: { version: "version" } });
  // @ts-expect-error a string ID cannot act as a numeric counter
  defineKycast<DB>().tables({ stocks: { version: "id" } });
  // @ts-expect-error a column from another table
  defineKycast<DB>().tables({ orders: { version: "version" } });

  const start = cast.flow("check").table("stocks");
  const read = start.read("load", ({ stocks }, id: string) => stocks.getOrThrow(id));
  // @ts-expect-error only declared tables are visible
  start.read("other", ({ orders }, id: string) => orders.get(id));
  // @ts-expect-error no writing during read
  start.read("update", ({ stocks }, id: string) => stocks.update(id, { available: 1 }));
  // @ts-expect-error the decision must be synchronous
  read.decide("async", async stock => accept(stock));
  // @ts-expect-error a plain object is not a decision
  read.decide("plain", stock => stock);
  // @ts-expect-error a write must follow a decision
  read.write("save", async () => 0);

  read.decide("plan", stock => accept(stock.id)).write("save", async ({ stocks }, id) => {
    // @ts-expect-error write helpers do not include reads
    await stocks.get(id);
    // @ts-expect-error managed column in an object literal
    await stocks.update(id, { available: 5, version: 9 });
    const patch = { available: 5, version: 9 };
    // @ts-expect-error a pre-built variable cannot override the managed column either
    await stocks.update(id, patch);
    // @ts-expect-error creation initializes the version automatically
    await stocks.create({ id, safety: 1, available: 5, version: 9 });
    return stocks.update(id, { available: 5 });
  });

  // @ts-expect-error write is terminal
  placeOrder.read("again", async () => 0);
  const unconfigured = defineKycast<DB>().tables({});
  unconfigured.flow("control").table("stocks")
    .decide("plan", (id: string) => accept(id))
    .write("save", ({ stocks }, id) => stocks.update(id, { version: 8 }));
}

function checkDetail(result: Awaited<ReturnType<typeof placeOrder>>) {
  if (result.kind === "accepted") return result.value.quantity;
  if (result.code === "InsufficientStock") {
    const detail: { stockId: string; shortBy: number } = result.detail;
    return detail.shortBy;
  }
  // @ts-expect-error other rejections have no shortage detail
  return result.detail;
}

function checkComposition(db: Parameters<typeof checkout>[0]) {
  // @ts-expect-error a missing return cannot commit an atomic block
  cast.atomic(db, async () => {});
  // @ts-expect-error return an outcome, not an unwrapped order
  cast.atomic(db, async () => ({ quantity: 30 }));
  // @ts-expect-error only the explicit commit option keeps previous writes on rejection
  cast.atomic(db, async () => accept(1), { onRejection: "ignore" });

  const quota: RejectionOf<typeof consumeQuota> = { kind: "rejected", code: "QuotaExceeded", detail: { shortBy: 2 } };
  const later: RejectionOf<typeof checkout> = quota;
  const first: RejectionOf<typeof checkout> = { kind: "rejected", code: "UnknownStock" };
  // @ts-expect-error shortage detail is required
  const incomplete: RejectionOf<typeof checkout> = { kind: "rejected", code: "QuotaExceeded" };
  // @ts-expect-error no other flow can introduce a new reason
  const unknown: RejectionOf<typeof checkout> = { kind: "rejected", code: "Other" };
  const value: ValueOf<typeof checkout> = { id: "o1", customerId: "buyer", quantity: 1 };
  // @ts-expect-error a successful flow returns the saved order, not the plan
  value.remaining;
  // @ts-expect-error the synchronous policy also preserves its specific rejection codes
  const wrong: RejectionOf<typeof planOrder> = quota;
}

function checkFacts(facts: FactsOf<typeof loadStock>, share: ValueOf<typeof planFirstShare>) {
  const needed: number = share.needed;
  planOrder(facts);
  // @ts-expect-error the policy needs the facts returned by the read
  planOrder({ order: facts.order });
  // @ts-expect-error the read does not expose a DB version to the preview
  facts.stock?.version;
}

function checkPartial(result: ValueOf<typeof placeBasket>) {
  const reason = result.declined[0].reason;
  if (reason.code === "InsufficientStock") return reason.detail.shortBy;
  // @ts-expect-error invalid quantities and missing rows have no shortage amount
  return reason.detail.shortBy;
}

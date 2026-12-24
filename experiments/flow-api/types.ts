// Compile with tsc -p experiments/flow-api. These examples never run.
import { defineKycast } from "./binding.js";
import { accept } from "./flow.js";
import { cast, placeOrder, type DB } from "./orders.js";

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

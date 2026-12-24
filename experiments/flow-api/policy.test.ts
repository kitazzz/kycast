import { expect, it, vi } from "vitest";
import { accept, reject } from "./decision.js";
import { planFirstShare, planLines, planOrder, planQuota, planShares } from "./policy.js";

// Importing the preview must not load the binding, driver or actual reads.
vi.mock("kysely", () => { throw new Error("Unexpected Kysely import"); });
vi.mock("./binding.js", () => { throw new Error("Unexpected factory import"); });
vi.mock("./reads.js", () => { throw new Error("Unexpected runtime read import"); });

const east = Object.freeze({ id: "east", available: 35, safety: 5 });
const west = Object.freeze({ id: "west", available: 18, safety: 3 });
const order = Object.freeze({ id: "o1", customerId: "buyer", quantity: 30 });

it("previews equality, a shortage and an absent row from plain values", () => {
  expect(planOrder({ order, stock: east })).toEqual(accept({ order, stockId: "east", remaining: 5 }));
  expect(planOrder({ order, stock: { ...east, available: 34 } }))
    .toEqual(reject("InsufficientStock", { stockId: "east", shortBy: 1 }));
  expect(planOrder({ order, stock: null })).toEqual(reject("UnknownStock"));
  expect(planOrder({ order: { ...order, quantity: 0 }, stock: east })).toEqual(reject("InvalidQuantity"));
});

it("passes the shortfall to the second decision without a database", () => {
  const first = planFirstShare({ order: { ...order, quantity: 40 }, primary: east, backupId: "west" });
  if (first.kind === "rejected") throw new Error(first.code);
  expect(first.value.needed).toBe(10);
  const facts = { ...first.value, backup: west };
  expect(planShares(facts)).toEqual(accept({
    order: facts.order,
    shares: [
      { stockId: "east", quantity: 30, available: 5 },
      { stockId: "west", quantity: 10, available: 8 },
    ],
  }));
  expect(planShares({ ...facts, backup: null })).toEqual(reject("InsufficientStock", { shortBy: 10 }));
});

it("exposes a new declined line even when both basket results are accepted", () => {
  const basket = { id: "o1", customerId: "buyer", lines: [
    { stockId: "east", quantity: 20 }, { stockId: "east", quantity: 10 },
  ] };
  const before = planLines({ order: basket, rows: [east] });
  const after = planLines({ order: basket, rows: [{ ...east, safety: 6 }] });
  expect(before).toMatchObject({ kind: "accepted", value: { declined: [], order: { quantity: 30 } } });
  expect(after).toMatchObject({ kind: "accepted", value: {
    declined: [{ line: 2, reason: reject("InsufficientStock", { stockId: "east", shortBy: 1 }) }],
    order: { quantity: 20 },
  } });
});

it("reports the exact shortage without opening a transaction", () => {
  expect(planQuota({ order, remaining: 25 })).toEqual(reject("QuotaExceeded", { shortBy: 5 }));
  expect(planQuota({ order, remaining: 30 })).toEqual(accept({ order, remaining: 0 }));
});

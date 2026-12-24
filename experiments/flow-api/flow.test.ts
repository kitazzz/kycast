import { expect, it } from "vitest";
import { accept, reject } from "./flow.js";
import { cast, placeOrder, splitOrder } from "./orders.js";

it("keeps the ordered IDs on the definition without registering a global name", () => {
  expect(splitOrder.id).toBe("splitOrder");
  expect(splitOrder.stages.map(s => [s.kind, s.id])).toEqual([
    ["read", "primary"], ["decide", "firstShare"], ["read", "backup"], ["decide", "plan"], ["write", "save"],
  ]);
  expect(() => cast.flow(" ")).toThrow(/Empty/);
  const first = cast.flow("placeOrder").table("orders").decide("plan", (id: string) => accept(id));
  expect(first.id).toBe(placeOrder.id);
  expect(() => first.read("plan", async () => 1)).toThrow(/Invalid stage/);
  expect(() => first.write("", async () => 1)).toThrow(/Invalid stage/);
});

it("restricts the helper objects at runtime, even when TypeScript is bypassed", async () => {
  const check = cast.flow("check").table("stocks")
    .read("load", async (tables, id: string) => {
      expect(Object.keys(tables)).toEqual(["stocks"]);
      expect(tables.stocks).not.toHaveProperty("update");
      return id;
    })
    .decide("plan", id => accept(id))
    .write("save", async ({ stocks }, id) => {
      expect(stocks).not.toHaveProperty("get");
      return id;
    });
  expect(check).not.toHaveProperty("read");
  expect(await cast.memory().transaction(tx => check(tx, "east"))).toEqual(accept("east"));
});

it("short-circuits immediately and propagates a TypeError with the same message", async () => {
  const input = cast.flow("check").table("stocks");
  const declined = input.decide("plan", (_: string) => reject("Invalid"))
    .read("unreachable", async () => { throw new Error("should not run"); });
  const broken = input.decide("plan", (_: string) => { throw new TypeError("Invalid"); });
  const memory = cast.memory();
  expect(await memory.transaction(tx => declined(tx, "a"))).toEqual(reject("Invalid"));
  await expect(memory.transaction(tx => broken(tx, "a"))).rejects.toBeInstanceOf(TypeError);
});

it("rejects a managed field supplied via an untyped patch", async () => {
  const memory = cast.memory({ stocks: [{ id: "a", available: 8, safety: 2, version: 3 }] });
  const unsafe = cast.flow("unsafe").table("stocks")
    .decide("plan", (id: string) => accept(id))
    .write("save", ({ stocks }, id) => {
      const patch: { available: number } = JSON.parse('{"available": 1, "version": 70}');
      return stocks.update(id, patch);
    });
  await expect(memory.transaction(tx => unsafe(tx, "a"))).rejects.toThrow(/Managed column/);
  expect(memory.rows("stocks")[0]).toMatchObject({ available: 8, version: 3 });
});

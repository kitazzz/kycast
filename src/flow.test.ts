import { expect, it } from "vitest";
import { accept, defineKycast, reject, StaleRead } from "./index.js";

type DB = {
  stocks: { id: string; available: number; version: number };
  orders: { id: string; quantity: number };
};
const cast = defineKycast<DB>().tables({ stocks: { version: "version" } });

const reserve = cast.flow("reserve").table("stocks")
  .read("stock", ({ stocks }, id: string) =>
    stocks.findOne({ select: ["available"], condition: eb => eb("id", "=", id) }))
  .decide("quantity", stock => {
    if (!stock) return reject("MissingStock");
    expect(stock).toEqual({ available: 35 });
    return accept(stock.available - 30);
  })
  .write("save", ({ stocks }, available) => stocks.update("east", { available }));

it("guards a projected memory read and rolls back earlier updates when composition rejects", async () => {
  const memory = cast.memory({ stocks: [{ id: "east", available: 35, version: 7 }] });
  const outcome = await cast.atomic(memory, async tx => {
    expect(await reserve(tx, "east")).toMatchObject({ kind: "accepted", value: { available: 5, version: 8 } });
    return reject("LaterRejection");
  });
  expect(outcome).toEqual(reject("LaterRejection"));
  expect(memory.rows("stocks")).toEqual([{ id: "east", available: 35, version: 7 }]);
});

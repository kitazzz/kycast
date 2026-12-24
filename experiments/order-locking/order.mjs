// A single SKU, two distinct orders, and an absolute (not atomic) stock update.
export const request = (id) => ({ id: "o" + id, stockId: "s1", quantity: 30 });

export const locked = (stocks, id) => stocks.get(id, { forUpdate: true });
export const unlocked = (stocks, id) => stocks.get(id);

export class InsufficientStock extends Error {
  name = "InsufficientStock";
}

export function placeOrder(cast, input, read, checkpoint) {
  return cast.table("stocks", "orders")(async ({ stocks, orders }) => {
    const stock = await read(stocks, input.stockId);
    if (!stock) throw new Error("Missing test row");
    await checkpoint?.("read", stock.available);

    const remaining = stock.available - input.quantity;
    if (remaining < stock.safety) throw new InsufficientStock();
    await checkpoint?.("decide", remaining);

    await stocks.update(stock.id, { available: remaining });
    return orders.create(input);
  });
}

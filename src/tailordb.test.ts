import { PGlite } from "@electric-sql/pglite";
import { TailordbDialect } from "@tailor-platform/function-kysely-tailordb";
import { Kysely } from "kysely";
import { beforeAll, afterAll, it, expect } from "vitest";
import { kycast, KycastInputError } from "./index.js";

interface DB {
  Customer: { id: string; name: string };
  Order: { id: string; customerId: string };
}

// Exercise the official dialect and its queryObject protocol without a hosted workspace.
const pg = new PGlite();
const statements: string[] = [];
const client = {
  connect: async () => { await pg.waitReady; },
  end: () => pg.close(),
  async queryObject(sql: string, args: unknown[]) {
    statements.push(sql);
    const { rows, affectedRows } = await pg.query(sql, args);
    return { rows, rowCount: affectedRows, command: sql.split(" ")[0].toUpperCase() };
  },
};
const db = new Kysely<DB>({ dialect: new TailordbDialect(client) });
const cast = kycast(db, { dialect: "tailordb" });

beforeAll(async () => {
  await pg.exec('create table "Customer" (id text primary key, name text); create table "Order" (id text primary key, "customerId" text)');
});
afterAll(() => db.destroy());

it("runs CRUD, multi-table reads, projected joins and transaction rollback through the dialect", async () => {
  const customers = cast.table("Customer");
  await customers(({ create }) => create({ id: "c", name: "before" }));
  await customers(({ update }) => update("c", { name: "updated" }));
  await customers(({ upsert }) => upsert({ id: "c", name: "after" }));
  await cast.table("Order")(({ bulkUpsert }) => bulkUpsert([{ id: "o", customerId: "c" }]));
  expect(await cast.table("Order", "Customer")(async ({ Order, Customer }) =>
    Customer.getOrThrow((await Order.getOrThrow("o")).customerId))).toEqual({ id: "c", name: "after" });

  const read = cast.leftJoin("Order.customerId", "Customer.id");
  expect(await read(({ find }) => find({ select: { Order: ["id"], Customer: ["name"] } })))
    .toEqual([{ Order: { id: "o" }, Customer: { name: "after" } }]);
  await expect(db.transaction().execute(async tx => {
    await kycast(tx, { dialect: "tailordb" }).table("Customer")(({ delete: del }) => del("c"));
    throw new Error("rollback");
  })).rejects.toThrow("rollback");
  expect(await customers(({ get }) => get("c"))).toMatchObject({ name: "after" });
});

it("sends a transactional locking read through the TailorDB driver", async () => {
  const count = statements.length;
  await db.transaction().execute(tx =>
    kycast(tx, { dialect: "tailordb" }).table("Customer")(({ get }) => get("c", { forUpdate: true }))
  );
  expect(statements.slice(count)).toEqual(["begin", expect.stringMatching(/for update$/i), "commit"]);
});

it("executes all four projected joins through the TailorDB driver", async () => {
  const select = { Order: ["id"], Customer: ["id"] } as const;
  const count = statements.length;
  await cast.innerJoin("Order.customerId", "Customer.id")(({ find }) => find({ select }));
  await cast.leftJoin("Order.customerId", "Customer.id")(({ find }) => find({ select }));
  await cast.rightJoin("Order.customerId", "Customer.id")(({ find }) => find({ select }));
  await cast.fullJoin("Order.customerId", "Customer.id")(({ find }) => find({ select }));
  expect(statements.slice(count)).toEqual(
    ["inner", "left", "right", "full"].map(kind => expect.stringContaining(kind + " join"))
  );
});

it("rejects metadata queries and composite conflict targets before contacting TailorDB", async () => {
  const count = statements.length;
  await expect(cast.fullJoin("Order.customerId", "Customer.id")(({ find }) => find())).rejects.toThrow(KycastInputError);
  await expect(cast.table("Customer")(({ upsert }) =>
    upsert({ id: "c", name: "new" }, { conflictColumns: ["id", "name"] }))).rejects.toThrow(KycastInputError);
  expect(statements).toHaveLength(count);
});

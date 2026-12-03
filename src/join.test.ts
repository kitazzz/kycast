import { CamelCasePlugin, type Kysely } from "kysely";
import { expect, expectTypeOf, it, describe, beforeAll, afterAll } from "vitest";
import { KycastInputError } from "./errors.js";
import type { JoinEnv } from "./join.js";
import type { TestDB } from "./test-dialects.js";
import { kycast } from "./kycast.js";
import { DIALECTS, type TestContext } from "./test-dialects.js";

describe.each(DIALECTS)("$name joins", ({ create }) => {
  let ctx: TestContext;
  beforeAll(async () => {
    ctx = await create();
    await ctx.reset();
    await ctx.db.insertInto("orders").values(["both", "left"].map(id => ({ id, status: "ok", amount: 1 }))).execute();
    await ctx.db.insertInto("tags").values(["both", "right"].map(id => ({ id, name: id }))).execute();
  });
  afterAll(() => ctx.destroy());

  it.each([
    ["innerJoin", [["both", "both"]]],
    ["leftJoin", [["both", "both"], ["left", null]]],
    ["rightJoin", [["both", "both"], [null, "right"]]],
    ["fullJoin", [["both", "both"], ["left", null], [null, "right"]]],
  ] as const)("%s returns the matching and preserved rows", async (kind, pairs) => {
    const cast = kycast(ctx.db);
    const read = ({ find }: JoinEnv<TestDB, "orders", "tags", "fullJoin">) =>
      find({ select: { orders: ["id"], tags: ["id"] } });
    const run: (fn: typeof read) => ReturnType<typeof read> = cast[kind]("orders.id", "tags.id");
    const rows = await run(read);
    expect(rows).toHaveLength(pairs.length);
    for (const [order, tag] of pairs) {
      expect(rows).toContainEqual({ orders: order && { id: order }, tags: tag && { id: tag } });
    }
  });

  it("infers nullable sides and reads all columns by default", async () => {
    const run = kycast(ctx.db).leftJoin("orders.id", "tags.id");
    const rows = await run(({ find }) => find());
    expectTypeOf(rows[0].tags).toEqualTypeOf<{ id: string; name: string } | null>();
    expect(rows).toContainEqual({ orders: expect.objectContaining({ id: "both", amount: 1 }), tags: { id: "both", name: "both" } });
    const projected = await run(({ find }) => find({ select: { tags: ["name"] } }));
    expectTypeOf(projected[0]).toEqualTypeOf<{ readonly tags: { name: string } | null }>();
    expect(projected).toContainEqual({ tags: null });
  });

  it("uses separate scoped CRUD helpers for two dependent reads", async () => {
    const count = ctx.sqls.length;
    const tag = await kycast(ctx.db).table("orders", "tags")(async ({ orders, tags }) => {
      const order = await orders.getOrThrow("both");
      return tags.getOrThrow(order.id);
    });
    expect(tag.name).toBe("both");
    expect(ctx.sqls.slice(count)).toHaveLength(2);
  });

  it("rejects select entries that are not column arrays", async () => {
    const run = kycast(ctx.db).innerJoin("orders.id", "tags.id");
    if (false as boolean) {
      // @ts-expect-error a selected table needs a column array
      void run(({ find }) => find({ select: { orders: undefined, tags: ["id"] } }));
      // @ts-expect-error select needs at least one table
      void run(({ find }) => find({ select: {} }));
    }
    await expect(run(({ find }) => find({ select: { orders: undefined } as any }))).rejects.toThrow(KycastInputError);
    await expect(run(({ find }) => find({ select: {} as any }))).rejects.toThrow(KycastInputError);
  });

  it("reads column metadata once per db instance", async () => {
    const run = kycast(ctx.db).innerJoin("orders.id", "tags.id");
    await run(({ find }) => find());
    const count = ctx.sqls.length;
    await run(({ find }) => find());
    expect(ctx.sqls.slice(count)).toHaveLength(1);
  });

  it("requires an explicit select when plugins are installed", async () => {
    const run = kycast(ctx.db.withPlugin(new CamelCasePlugin())).innerJoin("orders.id", "tags.id");
    await expect(run(({ find }) => find())).rejects.toThrow(KycastInputError);
    const rows = await run(({ find }) => find({ select: { tags: ["name"] } }));
    expect(rows).toEqual([{ tags: { name: "both" } }]);
  });

  it("table() rejects an empty list of names", () => {
    expect(() => (kycast(ctx.db).table as (...names: never[]) => unknown)()).toThrow(KycastInputError);
  });

  it("types conditionally chosen tables as a union of the possible choices", async () => {
    const cast = kycast(ctx.db);
    const pick = (flag: boolean) => (flag ? "tags" : "events");
    if (false as boolean) {
      void cast.table("orders", pick(true))(async env => {
        // @ts-expect-error tags is absent when events was chosen
        void env.tags.get("both");
        return "tags" in env ? env.tags.get("both") : env.events.get("both");
      });
      void cast.innerJoin("orders.id", `${pick(true)}.id`)(async ({ find }) => {
        const rows = await find();
        // @ts-expect-error tags is absent when events was joined
        void rows[0].tags.id;
        // @ts-expect-error only tables joined in every branch can be selected
        void find({ select: { tags: ["id"] } });
        return find({ select: { orders: ["id"] } });
      });
    }
    const name = await cast.table("orders", pick(true))(async env =>
      "tags" in env ? (await env.tags.getOrThrow("both")).name : null
    );
    expect(name).toBe("both");
    const rows = await cast.innerJoin("orders.id", `${pick(true)}.id`)(async ({ find }) => {
      const all = await find();
      return all.map(row => ("tags" in row ? row.tags.name : null));
    });
    expect(rows).toEqual(["both"]);
  });

  it("does not accept dotted column names as join keys", () => {
    type DotDB = { orders: { id: string; "a.b": string }; tags: { id: string } };
    if (false as boolean) {
      const cast = kycast(ctx.db as unknown as Kysely<DotDB>);
      // @ts-expect-error "orders.a.b" cannot be told apart from table "orders.a", column "b"
      void cast.innerJoin("orders.a.b", "tags.id");
      void cast.innerJoin("orders.id", "tags.id")(({ find }) => find({ select: { orders: ["a.b"] } }));
    }
  });
});

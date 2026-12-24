// 記録（record）と再生（replay）: 本番で記録した読み書きを使い、DB なしで同じ判断を再現する
import { PGlite } from "@electric-sql/pglite";
import { Kysely, NoResultError, type ExpressionBuilder, type Selectable } from "kysely";
import { PGliteDialect } from "kysely-pglite-dialect";
import { afterAll, beforeAll, beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  KycastInputError,
  KycastReplayError,
  RecordNotFoundError,
  kycast,
  parseRecordings,
  replay,
  type Kycast,
  type KycastRecording,
  type KycastRecordOptions,
} from "./index.js";
import { decode, encode } from "./record.js";
import { DIALECTS, type Order, type TestContext, type TestDB } from "./test-dialects.js";

type OrderRow = Selectable<Order>;
type Cast = Kycast<TestDB>;

/**
 * 記録を有効にして run を実行する。記録は本番ログと同じく JSON 文字列を経由させ、
 * ログに書いて読み戻しても再生できることを確かめる。
 */
async function capture<DB>(
  db: Kysely<DB>,
  run: (cast: Kycast<DB>) => Promise<unknown>,
  options: Omit<KycastRecordOptions, "write"> = {}
) {
  const lines: string[] = [];
  const cast = kycast(db, { record: { ...options, write: (r) => void lines.push(JSON.stringify(r)) } });
  const settled = await run(cast).then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );
  return { settled, recordings: parseRecordings(lines.join("\n")) };
}

/** 再生が食い違いで失敗することを確かめ、食い違いの一覧を返す */
async function mismatches(promise: Promise<void>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(KycastReplayError);
  return (error as KycastReplayError).mismatches.join("\n");
}

function reserve(order: OrderRow) {
  if (order.status !== "PENDING") throw new Error("Cannot reserve");
  return { status: "RESERVED", amount: Math.round(order.amount * 1.1) };
}

const reserveOrder = (cast: Cast, id: string, rule = reserve) =>
  cast.table("orders")(async ({ getOrThrow, update }) => {
    const order = await getOrThrow(id);
    return update(order.id, rule(order));
  });

/** 条件付き更新（cast.query 版）。checkAmount を外すと WHERE 句が変わる */
const reserveOrderSafely = (cast: Cast, id: string, checkAmount = true) =>
  cast.query(async ({ selectFrom, updateTable }) => {
    const current = await selectFrom("orders").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
    let update = updateTable("orders")
      .set(reserve(current))
      .where("id", "=", id)
      .where("status", "=", current.status);
    if (checkAmount) update = update.where("amount", "=", current.amount);
    const row = await update.returningAll().executeTakeFirst();
    if (!row) throw new Error(`Order ${id} was changed by another request`);
    return row;
  });

describe.each(DIALECTS)("$name: record and replay", ({ create }) => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await create();
  });
  afterAll(async () => {
    await ctx.destroy();
  });
  beforeEach(async () => {
    await ctx.reset();
    await ctx.db
      .insertInto("orders")
      .values([
        { id: "1", status: "PENDING", amount: 100, createdAt: "2024-01-01" },
        { id: "2", status: "DONE", amount: 200, createdAt: "2024-01-02" },
      ])
      .execute();
    await ctx.db.insertInto("tags").values({ id: "1", name: "rush" }).execute();
    ctx.sqls.length = 0;
  });

  describe("Table API", () => {
    it("読んだ行・書いた内容・結果を1回の呼び出しごとに記録する", async () => {
      const { settled, recordings } = await capture(ctx.db, (cast) => reserveOrder(cast, "1"), {
        name: "reserveOrder",
        input: { id: "1" },
      });

      expect(settled).toMatchObject({ value: { id: "1", status: "RESERVED", amount: 110 } });
      expect(recordings).toHaveLength(1);
      expect(recordings[0]).toMatchObject({
        kycast: "recording",
        version: 1,
        name: "reserveOrder",
        input: { id: "1" },
        scope: { kind: "table", tables: ["orders"] },
        calls: [
          {
            table: "orders",
            method: "getOrThrow",
            args: ["1"],
            result: { id: "1", status: "PENDING", amount: 100 },
          },
          {
            table: "orders",
            method: "update",
            args: ["1", { status: "RESERVED", amount: 110 }],
            result: { id: "1", status: "RESERVED", amount: 110 },
          },
        ],
        outcome: { result: { id: "1", status: "RESERVED", amount: 110 } },
      });
      expect(recordings[0].durationMs).toBeGreaterThanOrEqual(0);
    });

    it("同じコードは DB に触れずに再生できる", async () => {
      const { recordings } = await capture(ctx.db, (cast) => reserveOrder(cast, "1"));
      ctx.sqls.length = 0;

      await replay<TestDB>(recordings[0], (cast) => reserveOrder(cast, "1"));

      expect(ctx.sqls).toEqual([]);
    });

    it("規則が変わって書き込む値が変わると、記録との差分を報告する", async () => {
      const { recordings } = await capture(ctx.db, (cast) => reserveOrder(cast, "1"));
      const withHigherFee = (order: OrderRow) => ({ ...reserve(order), amount: order.amount * 2 });

      const report = await mismatches(
        replay<TestDB>(recordings[0], (cast) => reserveOrder(cast, "1", withHigherFee))
      );

      expect(report).toContain("Write differs from the recording.");
      expect(report).toContain('recorded: orders.update("1", {"status":"RESERVED","amount":110})');
      expect(report).toContain('replayed: orders.update("1", {"status":"RESERVED","amount":200})');
    });

    it("記録では成功した判断が失敗するようになったら、エラーと行われなかった書き込みを報告する", async () => {
      const { recordings } = await capture(ctx.db, (cast) => reserveOrder(cast, "1"));
      const reject = (): never => {
        throw new Error("Reservations are closed");
      };

      const report = await mismatches(
        replay<TestDB>(recordings[0], (cast) => reserveOrder(cast, "1", reject))
      );

      expect(report).toContain("The callback failed, but the recorded run succeeded.");
      expect(report).toContain("Error: Reservations are closed");
      expect(report).toContain('Recorded write was not performed: orders.update("1"');
    });

    it("エラーで終わった記録は、同じエラーで終われば一致とみなす", async () => {
      const { settled, recordings } = await capture(ctx.db, (cast) => reserveOrder(cast, "2"));
      expect(settled).toMatchObject({ error: { message: "Cannot reserve" } });
      expect(recordings[0].outcome).toEqual({ error: { name: "Error", message: "Cannot reserve" } });

      await replay<TestDB>(recordings[0], (cast) => reserveOrder(cast, "2"));
    });

    it("記録では拒否した注文を受け付けるようになったら、記録にない書き込みとして報告する", async () => {
      const { recordings } = await capture(ctx.db, (cast) => reserveOrder(cast, "2"));
      const acceptAll = (order: OrderRow) => ({ status: "RESERVED", amount: order.amount });

      const report = await mismatches(
        replay<TestDB>(recordings[0], (cast) => reserveOrder(cast, "2", acceptAll))
      );

      expect(report).toContain('Unexpected write orders.update("2", {"status":"RESERVED","amount":200})');
    });

    it("記録されたエラーは元のクラスで再現される", async () => {
      const { recordings } = await capture(ctx.db, (cast) => reserveOrder(cast, "999"));
      expect(recordings[0].outcome).toMatchObject({
        error: { name: "RecordNotFoundError", table: "orders", id: "999" },
      });

      let caught: unknown;
      await replay<TestDB>(recordings[0], (cast) =>
        reserveOrder(cast, "999").catch((error: unknown) => {
          caught = error;
          throw error;
        })
      );

      expect(caught).toBeInstanceOf(RecordNotFoundError);
      expect(caught).toMatchObject({ table: "orders", id: "999" });
    });

    it("記録にない読み取りは、記録された読み取りの一覧とともに報告する", async () => {
      const { recordings } = await capture(ctx.db, (cast) => reserveOrder(cast, "1"));

      const report = await mismatches(replay<TestDB>(recordings[0], (cast) => reserveOrder(cast, "2")));

      expect(report).toContain('No recorded result for the read orders.getOrThrow("2").');
      expect(report).toContain('recorded reads: orders.getOrThrow("1")');
    });

    it("読み取りの順序を入れ替えても、結果と書き込みが同じなら一致する", async () => {
      const summarize = (cast: Cast, tagFirst: boolean) =>
        cast.table("orders", "tags")(async ({ orders, tags }) => {
          const tag = tagFirst ? await tags.getOrThrow("1") : undefined;
          const order = await orders.getOrThrow("1");
          const name = (tag ?? (await tags.getOrThrow("1"))).name;
          return orders.update(order.id, { status: name });
        });
      const { recordings } = await capture(ctx.db, (cast) => summarize(cast, false));
      expect(recordings[0].scope).toEqual({ kind: "table", tables: ["orders", "tags"] });

      await replay<TestDB>(recordings[0], (cast) => summarize(cast, true));
    });

    it("condition は SQL 断片として記録され、条件が変わると記録にない読み取りになる", async () => {
      const list = (cast: Cast, status: string) =>
        cast.table("orders")(({ find }) =>
          find({
            condition: (eb) => eb("status", "=", status),
            orderBy: [{ column: "id" }],
            select: ["id"],
          })
        );
      const { recordings } = await capture(ctx.db, (cast) => list(cast, "PENDING"));
      expect(recordings[0].calls[0]).toMatchObject({
        method: "find",
        args: [{ condition: { $sql: '"status" = $1', parameters: ["PENDING"] }, select: ["id"] }],
        result: [{ id: "1" }],
      });

      await replay<TestDB>(recordings[0], (cast) => list(cast, "PENDING"));
      const report = await mismatches(replay<TestDB>(recordings[0], (cast) => list(cast, "DONE")));
      expect(report).toContain("No recorded result for the read orders.find(");
    });

    it("condition は記録の有無に関わらず一度だけ評価し、記録したパラメーターで読む", async () => {
      const read = async (cast: Cast) => {
        const ids = ["1", "2"];
        const condition = vi.fn((eb: ExpressionBuilder<TestDB, "orders">) => eb("id", "=", ids.shift()!));
        const rows = await cast.table("orders")(({ find }) => find({ condition, select: ["id"] }));
        expect(condition).toHaveBeenCalledTimes(1);
        return rows;
      };

      expect(await read(kycast(ctx.db))).toEqual([{ id: "1" }]);
      const { settled, recordings } = await capture(ctx.db, read);

      expect(settled).toEqual({ value: [{ id: "1" }] });
      expect(recordings[0].calls[0]).toMatchObject({
        args: [{ condition: { $sql: '"id" = $1', parameters: ["1"] } }],
        result: [{ id: "1" }],
      });
      await replay<TestDB>(recordings[0], read);
    });

    it("クラスで渡した条件も一度だけ評価し、継承した select を記録・再生する", async () => {
      class Options {
        private ids = ["1", "2"];
        get select() { return ["id"] as const; }
        condition = vi.fn((eb: ExpressionBuilder<TestDB, "orders">) => eb("id", "=", this.ids.shift()!));
      }
      const read = async (cast: Cast) => {
        const options = new Options();
        const row = await cast.table("orders")(({ findOne }) => findOne(options));
        expect(options.condition).toHaveBeenCalledTimes(1);
        return row;
      };

      expect(await read(kycast(ctx.db))).toEqual({ id: "1" });
      const { settled, recordings } = await capture(ctx.db, read);
      expect(settled).toEqual({ value: { id: "1" } });
      expect(recordings[0].calls[0]).toMatchObject({
        args: [{ select: ["id"], condition: { parameters: ["1"] } }],
      });
      await replay<TestDB>(recordings, read);
    });

    it("列挙できない forUpdate も記録し、トランザクション外なら拒否する", async () => {
      const read = (cast: Cast) => cast.table("orders")(({ find }) => {
        const options = { condition: (eb: ExpressionBuilder<TestDB, "orders">) => eb("id", "=", "1") };
        return find(Object.defineProperty(options, "forUpdate", { value: true }));
      });

      await expect(read(kycast(ctx.db))).rejects.toBeInstanceOf(KycastInputError);
      const { settled, recordings } = await capture(ctx.db, read);
      expect(settled).toEqual({ error: expect.any(KycastInputError) });
      expect(recordings[0].calls[0]).toMatchObject({ args: [{ forUpdate: true }] });
      await replay<TestDB>(recordings, read);
    });

    it("condition が投げた例外は、記録しても一度の評価でそのまま伝わる", async () => {
      const failure = new Error("no such filter");
      const condition = vi.fn((): never => {
        throw failure;
      });

      const { settled } = await capture(ctx.db, (cast) => cast.table("orders")(({ find }) => find({ condition })));

      expect((settled as { error: unknown }).error).toBe(failure);
      expect(condition).toHaveBeenCalledTimes(1);
    });

    it("結果の値が変わると報告する", async () => {
      const amountOf = (cast: Cast, scale: number) =>
        cast.table("orders")(async ({ getOrThrow }) => (await getOrThrow("1")).amount * scale);
      const { recordings } = await capture(ctx.db, (cast) => amountOf(cast, 1));

      const report = await mismatches(replay<TestDB>(recordings[0], (cast) => amountOf(cast, 2)));

      expect(report).toContain("Result differs from the recording.\n   recorded: 100\n   replayed: 200");
    });

    it("steps を通した後の値を結果として記録する", async () => {
      const preview = (cast: Cast) =>
        cast.table("orders")(async ({ getOrThrow }) => (await getOrThrow("1")).amount, [
          (amount) => Math.round(amount * 1.1),
        ]);
      const { recordings } = await capture(ctx.db, preview);
      expect(recordings[0].outcome).toEqual({ result: 110 });

      await replay<TestDB>(recordings[0], preview);
    });

    it("トランザクション内の呼び出しも記録でき、複数の記録は順に再生する", async () => {
      const copyOrder = async (cast: Cast) => {
        const order = await reserveOrder(cast, "1");
        await cast.table("tags")(({ create }) => create({ id: `order-${order.id}`, name: order.status }));
      };
      const lines: string[] = [];
      await ctx.db.transaction().execute((tx) =>
        copyOrder(kycast(tx, { record: { write: (r) => void lines.push(JSON.stringify(r)) } }))
      );
      const recordings = parseRecordings(lines.join("\n"));
      expect(recordings.map((r) => r.scope)).toEqual([
        { kind: "table", tables: ["orders"] },
        { kind: "table", tables: ["tags"] },
      ]);

      await replay<TestDB>(recordings, copyOrder);

      const partial = await mismatches(replay<TestDB>(recordings, (cast) => reserveOrder(cast, "1")));
      expect(partial).toContain('Recorded invocation was not replayed: table("tags")');
      // 番号があれば渡す順によらず呼び出し順に再生し、番号のない古い記録は渡した順に再生する
      await replay<TestDB>([...recordings].reverse(), copyOrder);
      const old = recordings.map(({ seq: _, ...rest }) => rest);
      await replay<TestDB>(old, copyOrder);
      const swapped = await mismatches(replay<TestDB>([...old].reverse(), copyOrder));
      expect(swapped).toContain('recorded: table("tags")\n   replayed: table("orders")');
    });
  });

  it("並行に動いたコールバックは、完了した順に関わらず呼び出し順に再生する", async () => {
    // orders は tags の完了を待つので、呼び出しは orders → tags、完了は tags → orders になる
    const concurrent = async (cast: Cast) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      return Promise.all([
        cast.table("orders")(async ({ getOrThrow }) => {
          await gate;
          return (await getOrThrow("1")).status;
        }),
        cast.table("tags")(async ({ getOrThrow }) => (await getOrThrow("1")).name).finally(release),
      ]);
    };
    const { settled, recordings } = await capture(ctx.db, concurrent);
    expect(settled).toEqual({ value: ["PENDING", "rush"] });
    expect(recordings.map((r) => r.scope)).toEqual([
      { kind: "table", tables: ["tags"] },
      { kind: "table", tables: ["orders"] },
    ]);
    expect(recordings[0].seq).toBeGreaterThan(recordings[1].seq!);

    await replay<TestDB>(recordings, concurrent);
  });

  it("Promise.all が先に失敗しても、残りのコールバックの書き込みを照合する", async () => {
    const start = (cast: Cast, name: string) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const first = cast.table("orders")(async () => { throw new Error("known"); });
      const second = cast.table("tags")(async ({ create }) => {
        await gate;
        return create({ id: "late", name });
      });
      const both = Promise.all([first, second]);
      // Promise.all の失敗が呼び出し側に伝わってから、後続の書き込みを進める
      void both.catch(() => undefined).then(release);
      return { both, second };
    };

    const { recordings } = await capture(ctx.db, (cast) => start(cast, "original").second);
    expect(recordings).toHaveLength(2);
    await replay<TestDB>(recordings, (cast) => start(cast, "original").both);
    const report = await mismatches(replay<TestDB>(recordings, (cast) => start(cast, "changed").both));
    expect(report).toContain("Write differs from the recording");
  });

  describe("cast.query()", () => {
    it("発行したクエリと結果を記録し、DB なしで再生できる", async () => {
      const { settled, recordings } = await capture(ctx.db, (cast) => reserveOrderSafely(cast, "1"));
      expect(settled).toMatchObject({ value: { status: "RESERVED", amount: 110 } });
      expect(recordings[0]).toMatchObject({
        scope: { kind: "query" },
        calls: [
          { write: false, parameters: ["1"], result: { rows: [{ id: "1", status: "PENDING" }] } },
          { write: true, result: { rows: [{ id: "1", status: "RESERVED", amount: 110 }] } },
        ],
      });
      // 方言に依存しない表記で記録する（SQLite でも $1 形式）
      expect(recordings[0].calls[0]).toMatchObject({ sql: 'select * from "orders" where "id" = $1' });
      ctx.sqls.length = 0;

      await replay<TestDB>(recordings[0], (cast) => reserveOrderSafely(cast, "1"));

      expect(ctx.sqls).toEqual([]);
    });

    it("更新の WHERE 句が変わると、書き込みの差分として報告する", async () => {
      const { recordings } = await capture(ctx.db, (cast) => reserveOrderSafely(cast, "1"));

      const report = await mismatches(
        replay<TestDB>(recordings[0], (cast) => reserveOrderSafely(cast, "1", false))
      );

      expect(report).toContain("Write differs from the recording.");
      expect(report).toContain('and "amount" = $5');
    });

    it("0 行更新による競合エラーも、同じ経路で再現される", async () => {
      const conflicting = (cast: Cast) =>
        cast.query(async ({ updateTable }) => {
          const row = await updateTable("orders")
            .set({ status: "RESERVED" })
            .where("id", "=", "1")
            .where("status", "=", "APPROVED")
            .returningAll()
            .executeTakeFirst();
          if (!row) throw new Error("Order 1 was changed by another request");
          return row;
        });
      const { recordings } = await capture(ctx.db, conflicting);
      expect(recordings[0].outcome).toMatchObject({ error: { message: "Order 1 was changed by another request" } });

      await replay<TestDB>(recordings[0], conflicting);
    });

    it("更新件数（bigint）と NoResultError を Kysely の振る舞いどおりに再現する", async () => {
      const countAndMiss = (cast: Cast) =>
        cast.query(async ({ selectFrom, updateTable }) => {
          const updated = await updateTable("orders").set({ status: "HELD" }).where("id", "=", "1").executeTakeFirst();
          expect(typeof updated.numUpdatedRows).toBe("bigint");
          if (updated.numUpdatedRows !== 1n) throw new Error("Expected one updated row");
          return selectFrom("orders").selectAll().where("id", "=", "missing").executeTakeFirstOrThrow();
        });
      const { settled, recordings } = await capture(ctx.db, countAndMiss);
      expect((settled as { error: unknown }).error).toBeInstanceOf(NoResultError);

      let caught: unknown;
      await replay<TestDB>(recordings[0], (cast) =>
        countAndMiss(cast).catch((error: unknown) => {
          caught = error;
          throw error;
        })
      );
      expect(caught).toBeInstanceOf(NoResultError);
    });

    it("コールバックを終わらせた DB エラーを記録し、再生でも同じエラーで終わる", async () => {
      const duplicate = (cast: Cast) =>
        cast.query(({ insertInto }) =>
          insertInto("orders").values({ id: "1", status: "PENDING", amount: 1 }).execute()
        );
      const { settled, recordings } = await capture(ctx.db, duplicate);
      const original = (settled as { error: Error }).error;
      expect(original).toBeInstanceOf(Error);
      expect(recordings[0].calls).toHaveLength(1);
      expect(recordings[0].calls[0].error).toMatchObject({ message: original.message });
      expect(recordings[0].outcome).toMatchObject({ error: { message: original.message } });

      await replay<TestDB>(recordings[0], duplicate);
    });

    it("compile() しただけのクエリは記録せず、再生もできる", async () => {
      const plan = (cast: Cast) =>
        cast.query(async ({ updateTable }) => {
          updateTable("tags").set({ name: "changed" }).where("id", "=", "1").compile();
          return "planned";
        });
      const { recordings } = await capture(ctx.db, plan);
      expect(ctx.sqls).toEqual([]);
      expect(recordings[0].calls).toEqual([]);

      await replay<TestDB>(recordings[0], plan);
    });

    it("compile() してから実行したクエリは1回、2度実行したクエリは2回記録する", async () => {
      const rename = (times: number) => (cast: Cast) =>
        cast.query(async ({ updateTable }) => {
          const query = updateTable("tags").set({ name: "changed" }).where("id", "=", "1");
          query.compile();
          for (let i = 0; i < times; i++) await query.execute();
        });
      for (const times of [1, 2]) {
        const { recordings } = await capture(ctx.db, rename(times));
        expect(recordings[0].calls).toHaveLength(times);
        expect(recordings[0].calls[0]).toMatchObject({ write: true, result: { rows: [] } });
        await replay<TestDB>(recordings[0], rename(times));
      }
    });

    it("捕まえた DB エラーも、名前とメッセージを付けて1回の書き込みとして記録する", async () => {
      let original: Error | undefined;
      const recover = (cast: Cast) =>
        cast.query(async ({ insertInto }) => {
          try {
            await insertInto("tags").values({ id: "1", name: "again" }).execute();
          } catch (error) {
            original ??= error as Error;
            return (error as Error).message;
          }
        });
      const { recordings } = await capture(ctx.db, recover);
      expect(recordings[0].calls).toHaveLength(1);
      expect(recordings[0].calls[0]).toMatchObject({ write: true, error: { message: original!.message } });
      expect(recordings[0].calls[0]).not.toHaveProperty("result");

      await replay<TestDB>(recordings[0], recover);
    });

    it("サブクエリは、それを含むクエリの一部としてだけ記録する", async () => {
      const taggedOrders = (cast: Cast) =>
        cast.query(({ selectFrom }) =>
          selectFrom("orders").select("id").where("id", "in", selectFrom("tags").select("id")).execute()
        );
      const { settled, recordings } = await capture(ctx.db, taggedOrders);
      expect(settled).toEqual({ value: [{ id: "1" }] });
      expect(recordings[0].calls).toHaveLength(1);

      await replay<TestDB>(recordings[0], taggedOrders);
    });

    it("await せずに終わったクエリは未完了として記録し、後から書き換えない", async () => {
      const written: KycastRecording[] = [];
      let pending: Promise<unknown> | undefined;
      await kycast(ctx.db, { record: { write: (r) => void written.push(r) } }).query(async ({ selectFrom }) => {
        pending = selectFrom("orders").selectAll().execute();
      });
      await pending;
      expect(written[0].calls).toHaveLength(1);
      expect(written[0].calls[0]).toMatchObject({ error: { message: expect.stringContaining("had not completed") } });
      expect(written[0].calls[0]).not.toHaveProperty("result");
    });

    it("トランザクション内のクエリも記録できる", async () => {
      const lines: string[] = [];
      await ctx.db.transaction().execute((tx) =>
        reserveOrderSafely(kycast(tx, { record: { write: (r) => void lines.push(JSON.stringify(r)) } }), "1")
      );
      const [recording] = parseRecordings(lines.join("\n"));
      expect(recording.calls).toHaveLength(2);
      expect(await ctx.db.selectFrom("orders").select("status").where("id", "=", "1").executeTakeFirstOrThrow())
        .toEqual({ status: "RESERVED" });

      await replay<TestDB>(recording, (cast) => reserveOrderSafely(cast, "1"));
    });
  });

  describe("JOIN ヘルパー", () => {
    const tagged = (cast: Cast, columns: readonly ("id" | "name")[] = ["name"]) =>
      cast.leftJoin("orders.id", "tags.id")(async ({ find }) => {
        const rows = await find({ select: { orders: ["id"], tags: columns } });
        return rows.filter((row) => row.tags !== null).map((row) => row.orders.id);
      });

    it("結合した行を記録し、再生できる", async () => {
      const { settled, recordings } = await capture(ctx.db, (cast) => tagged(cast));
      expect(settled).toEqual({ value: ["1"] });
      expect(recordings[0]).toMatchObject({
        scope: { kind: "leftJoin", on: ["orders.id", "tags.id"] },
        calls: [{ method: "find", args: [{ select: { orders: ["id"], tags: ["name"] } }] }],
      });
      expect(recordings[0].calls[0]).not.toHaveProperty("table");
      expect((recordings[0].calls[0] as { result: unknown[] }).result).toContainEqual({
        orders: { id: "2" },
        tags: null,
      });

      await replay<TestDB>(recordings[0], (cast) => tagged(cast));
    });

    it("select が変わると記録にない読み取りになり、結合の種類が変わると呼び出しの差分になる", async () => {
      const { recordings } = await capture(ctx.db, (cast) => tagged(cast));

      const projection = await mismatches(replay<TestDB>(recordings[0], (cast) => tagged(cast, ["id", "name"])));
      expect(projection).toContain("No recorded result for the read find(");

      const kind = await mismatches(
        replay<TestDB>(recordings[0], (cast) =>
          cast.innerJoin("orders.id", "tags.id")(({ find }) => find({ select: { orders: ["id"] } }))
        )
      );
      expect(kind).toContain('recorded: leftJoin("orders.id", "tags.id")\n   replayed: innerJoin("orders.id", "tags.id")');
    });
  });

  describe("記録の安全性", () => {
    it("送り先が例外を投げても reject しても、DB 操作の結果は変わらない", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        for (const write of [
          () => {
            throw new Error("sink is down");
          },
          () => Promise.reject(new Error("sink rejected")),
        ]) {
          const result = await reserveOrder(kycast(ctx.db, { record: { write } }), "1");
          expect(result).toMatchObject({ status: "RESERVED" });
          await ctx.db.updateTable("orders").set({ status: "PENDING", amount: 100 }).where("id", "=", "1").execute();
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(errors).toHaveBeenCalledTimes(2);
        expect(errors.mock.calls[0][0]).toBe("[kycast] recorder failed:");
      } finally {
        errors.mockRestore();
      }
    });

    it("既定では標準出力に JSON を1行で書き、parseRecordings がログから拾える", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await reserveOrder(kycast(ctx.db, { record: { name: "reserveOrder", input: { id: "1" } } }), "1");
        expect(log).toHaveBeenCalledTimes(1);
        const line = log.mock.calls[0][0] as string;
        expect(line).not.toContain("\n");

        const recordings = parseRecordings(
          ["2024-01-01 server started", '{"level":"info","msg":"other log"}', line, "{not json", ""].join("\n")
        );
        expect(recordings).toHaveLength(1);
        const input = recordings[0].input as { id: string };
        await replay<TestDB>(recordings[0], (cast) => reserveOrder(cast, input.id));
      } finally {
        log.mockRestore();
      }
    });

    it("record を指定しなければ記録しない", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await reserveOrder(kycast(ctx.db), "1");
        expect(log).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
      }
    });
  });
});

describe("replay() の入力と型", () => {
  it("記録でない値は KycastInputError で拒否する", async () => {
    const run = () => undefined;
    await expect(replay({ kycast: "other" } as unknown as KycastRecording, run)).rejects.toThrow(KycastInputError);
    await expect(replay([], run)).rejects.toThrow(KycastInputError);
  });

  describe("壊れた記録", () => {
    const valid = {
      kycast: "recording",
      version: 1,
      scope: { kind: "table", tables: ["tags"] },
      calls: [{ table: "tags", method: "find", args: [], result: [] }],
      outcome: { result: [] },
      durationMs: 0,
    };
    const error = { name: "Error", message: "failed" };

    it.each([
      ["tables のない table", { scope: { kind: "table" } }],
      ["tables が空", { scope: { kind: "table", tables: [] } }],
      ["on のない join", { scope: { kind: "leftJoin" } }],
      ["on が1つの join", { scope: { kind: "leftJoin", on: ["orders.id"] } }],
      ["未知の kind", { scope: { kind: "other" } }],
      ["null の呼び出し", { calls: [null] }],
      ["args のない呼び出し", { calls: [{ table: "tags", method: "find" }] }],
      ["parameters のないクエリ", { scope: { kind: "query" }, calls: [{ sql: "select 1", write: false }] }],
      ["message のない呼び出しのエラー", { calls: [{ table: "tags", method: "find", args: [], error: { name: "Error" } }] }],
      ["テーブル名のない table 呼び出し", { calls: [{ method: "find", args: [] }] }],
      ["scope 外の table 呼び出し", { calls: [{ table: "orders", method: "find", args: [] }] }],
      ["query に含まれる table 呼び出し", { scope: { kind: "query" } }],
      ["table に含まれる SQL", { calls: [{ sql: "select 1", parameters: [], write: false }] }],
      ["数値のエラーテーブル", { calls: [{
        table: "tags", method: "getOrThrow", args: ["1"],
        error: { name: "RecordNotFoundError", message: "missing", table: 42, id: "1" },
      }] }],
      ["配列でない columns", { outcome: { error: { ...error, columns: "id" } } }],
      ["未知の制約", { outcome: { error: { ...error, constraint: "other" } } }],
      ["null の結果エラー", { outcome: { error: null } }],
      ["配列の outcome", { outcome: [] }],
      ["数値でない seq", { seq: "1" }],
    ])("%s は parseRecordings が読み飛ばし、replay は KycastInputError にする", async (_name, broken) => {
      const recording = { ...valid, ...broken };
      expect(parseRecordings([recording, valid].map((r) => JSON.stringify(r)).join("\n"))).toEqual([valid]);
      await expect(
        replay<TestDB>(recording as unknown as KycastRecording, (cast) => cast.table("tags")(({ find }) => find()))
      ).rejects.toThrow(KycastInputError);
    });

    it.each([
      ["table", {}],
      ["join", { scope: { kind: "fullJoin", on: ["orders.id", "tags.id"] }, calls: [{ method: "find", args: [], error }] }],
      ["query", { scope: { kind: "query" }, calls: [{ sql: "select 1", parameters: [], write: false }], outcome: { error } }],
      ["結果のない outcome", { outcome: {} }],
    ])("正しい形の記録（%s）は受け付ける", (_name, change) => {
      expect(parseRecordings(JSON.stringify({ ...valid, ...change }))).toHaveLength(1);
    });
  });

  it("run が記録と無関係な例外を投げたら、その例外をそのまま伝える", async () => {
    const recording: KycastRecording = {
      kycast: "recording",
      version: 1,
      scope: { kind: "table", tables: ["orders"] },
      calls: [{ table: "orders", method: "get", args: ["1"], result: null }],
      outcome: { result: null },
      durationMs: 0,
    };

    await expect(
      replay<TestDB>(recording, async (cast) => {
        await cast.table("orders")(({ get }) => get("1"));
        throw new TypeError("bug after the callback");
      })
    ).rejects.toThrow(TypeError);
  });

  describe("記録どおりのエラーの後の例外", () => {
    const missing: KycastRecording = {
      kycast: "recording",
      version: 1,
      scope: { kind: "table", tables: ["tags"] },
      calls: [
        {
          table: "tags",
          method: "getOrThrow",
          args: ["missing"],
          error: { name: "RecordNotFoundError", message: 'Record not found in table "tags" with id: missing', table: "tags", id: "missing" },
        },
      ],
      outcome: {
        error: { name: "RecordNotFoundError", message: 'Record not found in table "tags" with id: missing', table: "tags", id: "missing" },
      },
      durationMs: 0,
    };
    const read = (cast: Cast) => cast.table("tags")(({ getOrThrow }) => getOrThrow("missing"));

    it("捕まえずに伝えた場合と、捕まえて同じエラーを投げ直した場合は成功する", async () => {
      await replay<TestDB>(missing, read);
      await replay<TestDB>(missing, async (cast) => {
        try {
          await read(cast);
        } catch (error) {
          throw error;
        }
      });
    });

    it("捕まえた後に投げた別の例外は隠さない", async () => {
      const unrelated = new TypeError("unrelated");
      const failure = await replay<TestDB>(missing, async (cast) => {
        await read(cast).catch(() => undefined);
        throw unrelated;
      }).catch((error: unknown) => error);

      expect(failure).toBe(unrelated);
    });
  });

  it("同じ読み取りを記録より多く繰り返すと、最後の記録を返し続ける", async () => {
    const recording: KycastRecording = {
      kycast: "recording",
      version: 1,
      scope: { kind: "table", tables: ["orders"] },
      calls: [
        { table: "orders", method: "get", args: ["1"], result: { id: "1", status: "PENDING" } },
        { table: "orders", method: "get", args: ["1"], result: { id: "1", status: "RESERVED" } },
      ],
      outcome: { result: ["PENDING", "RESERVED", "RESERVED"] },
      durationMs: 0,
    };

    await replay<TestDB>(recording, (cast) =>
      cast.table("orders")(async ({ get }) => [
        (await get("1"))?.status,
        (await get("1"))?.status,
        (await get("1"))?.status,
      ])
    );
  });

  it("kycast(db) の戻り値は Kycast<DB> で、replay のコールバックも同じ型を受け取る", () => {
    const db = undefined as unknown as Kysely<TestDB>;
    if (false as boolean) {
      expectTypeOf(kycast(db)).toEqualTypeOf<Kycast<TestDB>>();
      void replay<TestDB>({} as KycastRecording, (cast) => {
        expectTypeOf(cast).toEqualTypeOf<Kycast<TestDB>>();
      });
    }
  });

  it("JSON で表せない値は、ログを経由しても元の値に戻る", () => {
    const value = {
      at: new Date("2024-01-02T03:04:05.678Z"),
      count: 12345678901234567890n,
      ratio: Number.NaN,
      bytes: new Uint8Array([0, 15, 255]),
      nested: [{ when: new Date(0), missing: undefined }, null],
      looksTagged: { $date: "not a date" },
    };

    const restored = decode(JSON.parse(JSON.stringify(encode(value)))) as typeof value;

    expect(restored.at).toEqual(value.at);
    expect(restored.count).toBe(value.count);
    expect(restored.ratio).toBeNaN();
    expect(Array.from(restored.bytes)).toEqual([0, 15, 255]);
    expect(restored.nested).toEqual([{ when: new Date(0) }, null]);
    expect(restored.looksTagged).toEqual({ $date: "not a date" });
  });
});

// README の出荷確定の例: 2行をロックして判定し、記録を使って判断を再生する
describe("README: 出荷確定の記録と再生（PostgreSQL）", () => {
  interface ShipDB {
    orders: { id: string; customerId: string; status: string };
    customers: { id: string; creditHold: boolean };
  }
  type ShippingFacts = { orderStatus: string; creditHold: boolean };

  const canShip = ({ orderStatus, creditHold }: ShippingFacts) => orderStatus === "APPROVED" && !creditHold;

  const confirmShipment = (cast: Kycast<ShipDB>, orderId: string, policy = canShip) =>
    cast.table("orders", "customers")(async ({ orders, customers }) => {
      const order = await orders.getOrThrow(orderId, { forUpdate: true });
      const customer = await customers.getOrThrow(order.customerId, { forUpdate: true });

      if (!policy({ orderStatus: order.status, creditHold: customer.creditHold })) {
        throw new Error(`Order ${order.id} cannot ship`);
      }
      return orders.update(order.id, { status: "SHIPPED" });
    });

  let db: Kysely<ShipDB>;
  const log: string[] = [];

  beforeAll(async () => {
    db = new Kysely<ShipDB>({ dialect: new PGliteDialect(new PGlite()) });
    await db.schema.createTable("customers").addColumn("id", "text", (c) => c.primaryKey())
      .addColumn("creditHold", "boolean", (c) => c.notNull()).execute();
    await db.schema.createTable("orders").addColumn("id", "text", (c) => c.primaryKey())
      .addColumn("customerId", "text", (c) => c.notNull()).addColumn("status", "text", (c) => c.notNull()).execute();
    await db.insertInto("customers").values([{ id: "good", creditHold: false }, { id: "held", creditHold: true }]).execute();
    await db.insertInto("orders").values([
      { id: "o1", customerId: "good", status: "APPROVED" },
      { id: "o2", customerId: "held", status: "APPROVED" },
    ]).execute();

    // 本番: 注文ごとにトランザクションを開き、判断を記録する
    for (const orderId of ["o1", "o2"]) {
      await db.transaction().execute((tx) =>
        confirmShipment(
          kycast(tx, {
            record: { name: "confirmShipment", input: { orderId }, write: (r) => void log.push(JSON.stringify(r)) },
          }),
          orderId
        )
      ).catch(() => {});
    }
  });
  afterAll(() => db.destroy());

  const cases = () =>
    parseRecordings(log.join("\n")).filter((recording) => recording.name === "confirmShipment");

  it("出荷できた注文と、与信保留で拒否した注文の両方を記録する", () => {
    expect(cases().map((r) => [r.input, "error" in r.outcome ? r.outcome.error.message : "shipped"])).toEqual([
      [{ orderId: "o1" }, "shipped"],
      [{ orderId: "o2" }, "Order o2 cannot ship"],
    ]);
    expect(cases()[0].calls[0]).toMatchObject({
      table: "orders",
      method: "getOrThrow",
      args: ["o1", { forUpdate: true }],
    });
  });

  it("同じ規則なら、記録した判断をすべて再現する", async () => {
    for (const recording of cases()) {
      const { orderId } = recording.input as { orderId: string };
      await replay<ShipDB>(recording, (cast) => confirmShipment(cast, orderId));
    }
  });

  it("与信保留の確認を外すと、本番では拒否した注文の出荷を検出する", async () => {
    const ignoreCreditHold = ({ orderStatus }: ShippingFacts) => orderStatus === "APPROVED";
    const [shipped, rejected] = cases();

    await replay<ShipDB>(shipped, (cast) => confirmShipment(cast, "o1", ignoreCreditHold));
    const report = await mismatches(
      replay<ShipDB>(rejected, (cast) => confirmShipment(cast, "o2", ignoreCreditHold))
    );

    // README に載せているメッセージと同じ
    expect(report).toBe(
      'Unexpected write orders.update("o2", {"status":"SHIPPED"}): the recording has no further writes.\n' +
        "   the recorded run ended with Error: Order o2 cannot ship"
    );
  });

  it("README の記録例と同じ形で、拒否した注文を記録する", () => {
    const { durationMs, seq, ...rejected } = cases()[1];
    expect(seq).toBeGreaterThan(cases()[0].seq!);
    expect(durationMs).toBeGreaterThanOrEqual(0);
    expect(rejected).toEqual({
      kycast: "recording",
      version: 1,
      name: "confirmShipment",
      input: { orderId: "o2" },
      scope: { kind: "table", tables: ["orders", "customers"] },
      calls: [
        {
          table: "orders",
          method: "getOrThrow",
          args: ["o2", { forUpdate: true }],
          result: { id: "o2", customerId: "held", status: "APPROVED" },
        },
        {
          table: "customers",
          method: "getOrThrow",
          args: ["held", { forUpdate: true }],
          result: { id: "held", creditHold: true },
        },
      ],
      outcome: { error: { name: "Error", message: "Order o2 cannot ship" } },
    });
  });

  it("顧客の読み取りごと外すと、出荷できた記録は通り、拒否した記録だけが検出する", async () => {
    const withoutCustomer = (cast: Kycast<ShipDB>, orderId: string) =>
      cast.table("orders", "customers")(async ({ orders }) => {
        const order = await orders.getOrThrow(orderId, { forUpdate: true });
        return orders.update(order.id, { status: "SHIPPED" });
      });
    const [shipped, rejected] = cases();

    // 行われなくなった読み取りは、ロック付きでも食い違いにならない
    await replay<ShipDB>(shipped, (cast) => withoutCustomer(cast, "o1"));
    const report = await mismatches(replay<ShipDB>(rejected, (cast) => withoutCustomer(cast, "o2")));
    expect(report).toContain('Unexpected write orders.update("o2", {"status":"SHIPPED"})');
  });

  it("ロックの指定を外すと、記録にない読み取りとして検出する", async () => {
    const withoutLocks = (cast: Kycast<ShipDB>) =>
      cast.table("orders", "customers")(async ({ orders, customers }) => {
        const order = await orders.getOrThrow("o1");
        await customers.getOrThrow(order.customerId);
        return orders.update(order.id, { status: "SHIPPED" });
      });

    const error = await replay<ShipDB>(cases()[0], withoutLocks).then(() => undefined, (e: unknown) => e);

    expect(error).toBeInstanceOf(KycastReplayError);
    expect((error as Error).message).toContain('Replay of "confirmShipment" differs from the recording');
    expect((error as Error).message).toContain('No recorded result for the read orders.getOrThrow("o1").');
    expect((error as Error).message).toContain('recorded reads: orders.getOrThrow("o1", {"forUpdate":true})');
  });
});

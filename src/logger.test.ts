import Database from "better-sqlite3";
import { Kysely, SqliteDialect, sql } from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { kycast } from "./kycast.js";
import { kycastLogger } from "./logger.js";
import type { KycastLogEvent, KycastLoggerOptions } from "./logger.js";

interface Order {
  id: string;
  status: string;
  amount: number;
  createdAt: string;
}

interface DB {
  orders: Order;
}

const CREATE_ORDERS = sql`
  CREATE TABLE orders (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    amount INTEGER NOT NULL,
    createdAt TEXT NOT NULL
  )
`;

let raw: Database.Database;
let db: Kysely<DB>;
let logs: KycastLogEvent[];

async function setup(
  log: (event: KycastLogEvent) => void | Promise<void>,
  options?: KycastLoggerOptions
) {
  raw = new Database(":memory:");
  db = new Kysely<DB>({
    dialect: new SqliteDialect({ database: raw }),
    log: kycastLogger(log, options),
  });
  await CREATE_ORDERS.execute(db);
  await db
    .insertInto("orders")
    .values({ id: "1", status: "PENDING", amount: 100, createdAt: "2024-01-01" })
    .execute();
}

beforeEach(() => {
  logs = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  await db?.destroy();
});

describe("kycastLogger()", () => {
  describe("記録対象", () => {
    beforeEach(async () => {
      await setup((event) => {
        logs.push(event);
      });
      logs.length = 0; // セットアップクエリのログを捨てる
    });

    it("cast.table() のクエリが記録される", async () => {
      await kycast(db).table("orders")(({ getOrThrow }) => getOrThrow("1"));

      expect(logs).toHaveLength(1);
      expect(logs[0].level).toBe("query");
      expect(logs[0].sql).toContain("orders");
      expect(logs[0].durationMs).toBeGreaterThanOrEqual(0);
    });

    it("cast.query() のクエリが記録される", async () => {
      await kycast(db).query(({ selectFrom }) =>
        selectFrom("orders").selectAll().where("status", "=", "PENDING").execute()
      );

      expect(logs).toHaveLength(1);
      expect(logs[0].sql).toContain("orders");
    });

    it("複数クエリはそれぞれ記録される", async () => {
      const cast = kycast(db);
      await cast.table("orders")(({ get }) => get("1"));
      await cast.table("orders")(({ get }) => get("2"));

      expect(logs).toHaveLength(2);
    });

    it("既定ではバインド値を記録しない", async () => {
      await kycast(db).table("orders")(({ get }) => get("secret-id"));

      expect(logs[0]).not.toHaveProperty("parameters");
      expect(JSON.stringify(logs)).not.toContain("secret-id");
    });

    it("失敗したクエリを error レベルで記録し、元の DB エラーを返す", async () => {
      await expect(
        kycast(db).table("orders")(({ create }) =>
          create({ id: "1", status: "DUP", amount: 1, createdAt: "x" })
        )
      ).rejects.toThrow(/UNIQUE constraint failed/);

      expect(logs).toHaveLength(1);
      const event = logs[0];
      expect(event.level).toBe("error");
      if (event.level !== "error") throw new Error("unreachable");
      expect(event.error.name).toBe("SqliteError");
      expect(event.error.code).toBe("SQLITE_CONSTRAINT_PRIMARYKEY");
      expect(event.error).not.toHaveProperty("message");
    });
  });

  describe("オプトイン", () => {
    it("includeParameters でバインド値を記録する", async () => {
      await setup((e) => void logs.push(e), { includeParameters: true });
      logs.length = 0;
      await kycast(db).table("orders")(({ get }) => get("1"));

      expect(logs[0].parameters).toEqual(["1"]);
    });

    it("includeErrorMessage でエラーメッセージを記録する", async () => {
      await setup((e) => void logs.push(e), { includeErrorMessage: true });
      logs.length = 0;
      await expect(sql`select * from nope`.execute(db)).rejects.toThrow();

      const event = logs[0];
      if (event.level !== "error") throw new Error("expected error event");
      expect(event.error.message).toContain("no such table");
    });
  });

  describe("ロガーの失敗は DB 操作に影響しない", () => {
    it("同期ロガーが throw しても、成功した SQL は成功として返る", async () => {
      const onLoggerError = vi.fn();
      await setup(
        () => {
          throw new Error("sink down");
        },
        { onLoggerError }
      );

      const row = await kycast(db).table("orders")(({ getOrThrow }) => getOrThrow("1"));

      expect(row.id).toBe("1");
      expect(onLoggerError).toHaveBeenCalled();
    });

    it("非同期ロガーが reject しても、成功した SQL は成功として返る", async () => {
      const onLoggerError = vi.fn();
      await setup(() => Promise.reject(new Error("sink down")), { onLoggerError });

      const row = await kycast(db).table("orders")(({ getOrThrow }) => getOrThrow("1"));
      await new Promise((r) => setTimeout(r, 0));

      expect(row.id).toBe("1");
      expect(onLoggerError).toHaveBeenCalled();
    });

    it("ロガーが throw しても、失敗した SQL は元の DB エラーを返す", async () => {
      await setup(
        () => {
          throw new Error("sink down");
        },
        { onLoggerError: () => {} }
      );

      await expect(sql`select * from nope`.execute(db)).rejects.toThrow(/no such table/);
    });

    it("ロガーと通知先の両方が同期例外を投げても、INSERT は保存され成功として返る", async () => {
      await setup(
        () => {
          throw new Error("sink down");
        },
        {
          onLoggerError: () => {
            throw new Error("notifier down");
          },
        }
      );

      await expect(
        kycast(db).table("orders")(({ create }) =>
          create({ id: "2", status: "NEW", amount: 1, createdAt: "x" })
        )
      ).resolves.toMatchObject({ id: "2" });
      expect(raw.prepare("select id from orders order by id").all()).toEqual([{ id: "1" }, { id: "2" }]);
    });

    it("非同期ロガーと通知先の両方が reject しても、未処理の rejection を残さない", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => void unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        await setup(() => Promise.reject(new Error("sink down")), {
          onLoggerError: () => Promise.reject(new Error("notifier down")),
        });
        const row = await kycast(db).table("orders")(({ create }) =>
          create({ id: "2", status: "NEW", amount: 1, createdAt: "x" })
        );
        await new Promise((r) => setTimeout(r, 10));

        expect(row.id).toBe("2");
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    it("既定の通知先 console.error が壊れていても、DB 操作は成功する", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {
        throw new Error("stderr closed");
      });
      await setup(() => {
        throw new Error("sink down");
      });

      await expect(kycast(db).table("orders")(({ get }) => get("1"))).resolves.toMatchObject({ id: "1" });
    });

    it("onLoggerError を省略すると console.error に通知する", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      await setup(() => {
        throw new Error("sink down");
      });

      expect(errorSpy).toHaveBeenCalledWith("[kycast] logger failed:", expect.any(Error));
    });
  });

  describe("デフォルトロガー", () => {
    it("JSON を console.log に 1 行で出力する", async () => {
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      raw = new Database(":memory:");
      db = new Kysely<DB>({ dialect: new SqliteDialect({ database: raw }), log: kycastLogger() });
      await CREATE_ORDERS.execute(db);

      const output = JSON.parse(consoleSpy.mock.calls[0][0]);
      expect(output).toMatchObject({ kycast: true, level: "query" });
      expect(output.sql).toContain("CREATE TABLE");
      expect(typeof output.durationMs).toBe("number");
      expect(output).not.toHaveProperty("parameters");
    });

    it("bigint を含む INSERT が保存・応答ともに成功し、値は精度を保って出力される", async () => {
      const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
      raw = new Database(":memory:");
      db = new Kysely<DB>({
        dialect: new SqliteDialect({ database: raw }),
        log: kycastLogger(undefined, { includeParameters: true }),
      });
      await CREATE_ORDERS.execute(db);
      const big = 9007199254740993n; // Number.MAX_SAFE_INTEGER + 2

      await kycast(db).query(({ insertInto }) =>
        insertInto("orders")
          .values({ id: "big", status: "P", amount: big as unknown as number, createdAt: "x" })
          .execute()
      );

      expect(raw.prepare("select id from orders").all()).toEqual([{ id: "big" }]);
      const insertLog = consoleSpy.mock.calls
        .map((c) => JSON.parse(c[0]))
        .find((o) => String(o.sql).startsWith("insert"));
      expect(insertLog.parameters).toContainEqual({ $bigint: "9007199254740993" });
    });
  });
});

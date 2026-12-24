// 2つの独立した接続で、forUpdate が他の接続の書き込みを実際に待たせることを確かめる。
// PGlite は接続を1つしか持てないので、KYCAST_PG_URL の PostgreSQL に対してだけ実行する（CI で設定）。
import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { kycast } from "./kycast.js";

interface DB {
  kycast_locking: { id: string; name: string };
}

const url = process.env.KYCAST_PG_URL;

describe.skipIf(!url)("forUpdate across two PostgreSQL connections", () => {
  const connect = () =>
    new Kysely<DB>({ dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: url, max: 1 }) }) });
  let inside: Kysely<DB>;
  let outside: Kysely<DB>;
  let observer: Kysely<DB>;

  beforeAll(async () => {
    [inside, outside, observer] = [connect(), connect(), connect()];
    await sql`DROP TABLE IF EXISTS kycast_locking`.execute(observer);
    await sql`CREATE TABLE kycast_locking (id TEXT PRIMARY KEY, name TEXT NOT NULL)`.execute(observer);
    await observer.insertInto("kycast_locking").values({ id: "1", name: "first" }).execute();
  });
  afterAll(async () => {
    await sql`DROP TABLE IF EXISTS kycast_locking`.execute(observer);
    await Promise.all([inside, outside, observer].map((db) => db.destroy()));
  });

  const pid = async (db: Kysely<DB>) =>
    (await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(db)).rows[0].pid;

  it("makes an outside update wait from the locking read until commit, so neither write is lost", async () => {
    const outsidePid = await pid(outside);
    const rename = kycast(outside).table("kycast_locking");
    let outsideUpdate: Promise<{ name: string }> | undefined;

    const saved = await inside.transaction().execute(async (tx) => {
      const insidePid = await pid(tx);
      const rows = kycast(tx).table("kycast_locking");
      const row = await rows(({ getOrThrow }) => getOrThrow("1", { forUpdate: true }));

      outsideUpdate = rename(({ update }) => update("1", { name: "outside" }));
      outsideUpdate.catch(() => undefined);
      // 時間ではなく、外の接続がこのトランザクションを待っていることをサーバーに確かめてから進む
      await expect
        .poll(
          async () =>
            (await sql<{ pids: number[] }>`SELECT pg_blocking_pids(${outsidePid}::int) AS pids`.execute(observer))
              .rows[0].pids,
          { timeout: 5_000 }
        )
        .toEqual([insidePid]);

      return rows(({ update }) => update("1", { name: `${row.name}!` }));
    });

    expect(saved.name).toBe("first!");
    expect((await outsideUpdate!).name).toBe("outside");
    const { name } = await observer.selectFrom("kycast_locking").select("name").executeTakeFirstOrThrow();
    expect(name).toBe("outside");
  });
});

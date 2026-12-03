import { recordQueries, recordSession, type KycastRecordOptions } from "./record.js";
import { runner, sessionRunner } from "./runner.js";
import type { KyselyDb, QueryEnv } from "./types.js";

// メソッドを db にバインドしてデストラクチャ時の this 喪失を防ぐ
// as unknown as QueryEnv<DB>: bind() は Kysely のジェネリックを保持しないため
function queryEnv<DB>(db: KyselyDb<DB>): QueryEnv<DB> {
  const k = db as any;
  return {
    selectFrom: (from: any) => k.selectFrom(from),
    insertInto: (table: any) => k.insertInto(table),
    updateTable: (table: any) => k.updateTable(table),
    deleteFrom: (from: any) => k.deleteFrom(from),
  } as unknown as QueryEnv<DB>;
}

export function createQuery<DB>(db: KyselyDb<DB>, record?: KycastRecordOptions) {
  if (!record) return runner(queryEnv(db));

  // 呼び出しごとにプラグインを足した db を作り、その呼び出しが発行したクエリだけを集める
  return sessionRunner(() => {
    const session = recordSession(record, { kind: "query" });
    const queries = recordQueries(session.calls);
    return {
      env: queryEnv(db.withPlugin(queries.plugin) as KyselyDb<DB>),
      settle(outcome) {
        queries.finish(outcome);
        session.settle(outcome);
      },
    };
  });
}

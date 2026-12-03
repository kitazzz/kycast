import { runner } from "./runner.js";
import type { KyselyDb, QueryEnv } from "./types.js";

export function createQuery<DB>(db: KyselyDb<DB>) {
  // メソッドを db にバインドしてデストラクチャ時の this 喪失を防ぐ
  // as unknown as QueryEnv<DB>: bind() は Kysely のジェネリックを保持しないため
  const k = db as any;
  const env = {
    selectFrom: (from: any) => k.selectFrom(from),
    insertInto: (table: any) => k.insertInto(table),
    updateTable: (table: any) => k.updateTable(table),
    deleteFrom: (from: any) => k.deleteFrom(from),
  } as unknown as QueryEnv<DB>;

  return runner(env);
}

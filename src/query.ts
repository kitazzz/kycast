import { runFlow } from "./flow.js";
import type { Flow, KyselyDb, QueryEnv, Step } from "./types.js";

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

  /** 取得 → 変換。steps はクエリ実行後の結果変換として順に適用される */
  function query<T>(queryFn: (env: QueryEnv<DB>) => Promise<T>, steps?: Step<T>[]): Promise<T>;
  /** 読み込み → 判定 → 保存。decide が例外を投げれば write は実行されない */
  function query<R, P, W>(flow: Flow<QueryEnv<DB>, R, P, W>): Promise<W>;
  function query(def: any, steps?: Step<any>[]): Promise<unknown> {
    return runFlow(env, def, steps);
  }
  return query;
}

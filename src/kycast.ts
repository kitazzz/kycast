import { createJoin } from "./join.js";
import { createQuery } from "./query.js";
import type { KycastRecordOptions } from "./record.js";
import { createTable } from "./table.js";
import type { KyselyDb } from "./types.js";

export interface KycastOptions {
  /** TailorDB の SQL プロキシに合わせた制約を有効にする */
  dialect?: "tailordb";
  /**
   * コールバックごとに、読んだ値・書いた内容・結果を記録する。
   * 記録には行データが含まれるので、データの扱いが許される環境でだけ有効にする。
   * 記録は replay() に渡して、DB なしで同じ判断を再現できる。
   */
  record?: KycastRecordOptions;
}

export function kycast<DB>(db: KyselyDb<DB>, options: KycastOptions = {}) {
  const tailorDB = options.dialect === "tailordb";
  const { record } = options;
  return {
    innerJoin: createJoin(db, "innerJoin", tailorDB, record),
    leftJoin: createJoin(db, "leftJoin", tailorDB, record),
    rightJoin: createJoin(db, "rightJoin", tailorDB, record),
    fullJoin: createJoin(db, "fullJoin", tailorDB, record),
    query: createQuery(db, record),
    table: createTable(db, tailorDB, record),
  };
}

/** kycast(db) が返すオブジェクト。ハンドラーの引数の型や replay() のコールバックで使う */
export type Kycast<DB> = ReturnType<typeof kycast<DB>>;

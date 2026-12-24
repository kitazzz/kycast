import type { QueryNode } from "kysely";
import { KycastInputError, RecordNotFoundError } from "./errors.js";
import { recordSession, trackCalls, type KycastRecordOptions } from "./record.js";
import { runner, sessionRunner, type Runner } from "./runner.js";
import type { IdTable, KyselyDb, ReadLockOptions, TableEnv } from "./types.js";

const BULK_UPSERT_CHUNK_SIZE = 500;

/** bulkUpsert の入力を文ごとに分ける。重複の検出と自動コミットの単位になるので、メモリでも同じ分け方をする */
export function bulkUpsertChunks<T>(rows: readonly T[]): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += BULK_UPSERT_CHUNK_SIZE) {
    chunks.push(rows.slice(i, i + BULK_UPSERT_CHUNK_SIZE));
  }
  return chunks;
}

/**
 * WeakMap によるキャッシュ
 * 同じ db インスタンス + テーブル名なら同じ TableEnv インスタンスを返す
 */
const tableCache = new WeakMap<object, Map<string, unknown>>();
const tailorTableCache = new WeakMap<object, Map<string, unknown>>();

/** 実装側で受け取るオプション（型安全性は TableEnv の公開シグネチャで担保する） */
type AnyOptions = ReadLockOptions & {
  condition?: any;
  orderBy?: readonly { column: string; direction?: "asc" | "desc" }[];
  limit?: number;
  select?: readonly string[];
  returning?: readonly string[];
  conflictColumns?: readonly string[];
};

/** 値が undefined の列を取り除く（Kysely も undefined の値は無視する） */
export function definedColumns(input: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined));
}

export function updateColumns(
  method: string,
  tableName: string,
  columns: string[],
  conflictColumns: readonly string[]
): string[] {
  const updatable = columns.filter((c) => !conflictColumns.includes(c));
  if (updatable.length === 0) {
    throw new KycastInputError(
      `${method}() on table "${tableName}": no columns to update besides the conflict columns ` +
        `[${conflictColumns.join(", ")}]. Pass at least one other column, or use create()/get() instead.`
    );
  }
  return updatable;
}

/** upsert の競合キー。既定は ["id"]。TailorDB は1列だけ受け付ける */
export function conflictTarget(tailorDB: boolean, options?: { conflictColumns?: readonly string[] }) {
  const columns = options?.conflictColumns ?? ["id"];
  if (tailorDB && columns.length !== 1) {
    throw new KycastInputError("TailorDB upserts require one conflict column (id or a unique field).");
  }
  return columns;
}

/** bulkUpsert の全行が同じ列を指定していることを確かめる */
export function sameColumns(tableName: string, rows: readonly Record<string, unknown>[]): void {
  // 行ごとに列が違うと、列のない行は既定値・NULL で既存行を上書きしてしまう
  // 列名にカンマ等が含まれても区別できるよう、ソートした配列を JSON で比較する
  const signature = (r: Record<string, unknown>) => JSON.stringify(Object.keys(r).sort());
  const signatures = [...new Set(rows.map(signature))].sort();
  if (signatures.length > 1) {
    throw new KycastInputError(
      `bulkUpsert() on table "${tableName}": every row must specify the same columns ` +
        `(columns with undefined values count as unspecified). Found: ` +
        signatures.join(" / ")
    );
  }
}

export function getOrCreateTableEnv<DB, TTable extends IdTable<DB>>(
  db: KyselyDb<DB>,
  tableName: TTable,
  tailorDB = false
): TableEnv<DB, TTable> {
  const cache = tailorDB ? tailorTableCache : tableCache;
  let dbCache = cache.get(db as object);
  if (!dbCache) {
    dbCache = new Map();
    cache.set(db as object, dbCache);
  }

  const cached = dbCache.get(tableName);
  if (cached) return cached as TableEnv<DB, TTable>;

  const k = db as any;
  function selectRows(options?: ReadLockOptions) {
    const query = k.selectFrom(tableName);
    if (!options?.forUpdate) return query;
    if (!db.isTransaction) {
      throw new KycastInputError("forUpdate requires a transaction. Use kycast(tx) inside db.transaction().execute().");
    }
    return query.forUpdate();
  }
  const notFound = (id: string) => (node: QueryNode) =>
    new RecordNotFoundError(tableName, id, node);
  const withReturning = (query: any, returning?: readonly string[]) =>
    returning ? query.returning(returning) : query.returningAll();
  const withOrderBy = (
    query: any,
    orderBy?: readonly { column: string; direction?: "asc" | "desc" }[]
  ) => {
    for (const o of orderBy ?? []) query = query.orderBy(o.column, o.direction ?? "asc");
    return query;
  };

  // 実装は動的。公開型は TableEnv<DB, TTable> で付ける
  const env: Record<keyof TableEnv<DB, TTable>, (...args: any[]) => Promise<any>> = {
    async get(id: string, options?: ReadLockOptions) {
      const row = await selectRows(options).selectAll().where("id", "=", id).executeTakeFirst();
      return row ?? null;
    },

    async getOrThrow(id: string, options?: ReadLockOptions) {
      return selectRows(options)
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow(notFound(id));
    },

    async find(options?: AnyOptions) {
      let query = selectRows(options);
      query = options?.select ? query.select(options.select) : query.selectAll();
      if (options?.condition) query = query.where(options.condition);
      query = withOrderBy(query, options?.orderBy);
      if (options?.limit !== undefined) query = query.limit(options.limit);
      return query.execute();
    },

    async findOne(options: AnyOptions) {
      const { condition, orderBy, select } = options;
      let query = selectRows(options);
      query = select ? query.select(select) : query.selectAll();
      query = withOrderBy(query.where(condition), orderBy).limit(1);
      return (await query.executeTakeFirst()) ?? null;
    },

    async create(input: object, options?: AnyOptions) {
      const query = k.insertInto(tableName).values(input);
      return withReturning(query, options?.returning).executeTakeFirstOrThrow();
    },

    async update(id: string, data: object, options?: AnyOptions) {
      const query = k.updateTable(tableName).set(data).where("id", "=", id);
      return withReturning(query, options?.returning).executeTakeFirstOrThrow(notFound(id));
    },

    async upsert(input: object, options?: AnyOptions) {
      const conflictColumns = conflictTarget(tailorDB, options);
      const values = definedColumns(input);
      const columns = updateColumns("upsert", tableName, Object.keys(values), conflictColumns);
      const updateSet = Object.fromEntries(columns.map((c) => [c, values[c]]));
      const query = k
        .insertInto(tableName)
        .values(values)
        .onConflict((oc: any) => oc.columns(conflictColumns).doUpdateSet(updateSet));
      return withReturning(query, options?.returning).executeTakeFirstOrThrow();
    },

    async bulkUpsert(inputs: readonly object[], options?: AnyOptions) {
      if (inputs.length === 0) return [];

      const conflictColumns = conflictTarget(tailorDB, options);
      const rows = inputs.map(definedColumns);
      sameColumns(tableName, rows);

      const columns = updateColumns("bulkUpsert", tableName, Object.keys(rows[0]), conflictColumns);
      const updateSet = Object.fromEntries(
        columns.map((c) => [c, (eb: any) => eb.ref(`excluded.${c}`)])
      );

      const results: unknown[] = [];
      for (const chunk of bulkUpsertChunks(rows)) {
        const query = k
          .insertInto(tableName)
          .values(chunk)
          .onConflict((oc: any) => oc.columns(conflictColumns).doUpdateSet(updateSet));
        results.push(...(await withReturning(query, options?.returning).execute()));
      }
      return results;
    },

    async delete(id: string) {
      await k.deleteFrom(tableName).where("id", "=", id).execute();
    },
  };

  dbCache.set(tableName, env);
  return env as unknown as TableEnv<DB, TTable>;
}

/** 1つの名前（ユニオンなら選択肢ごと）を { 名前: TableEnv } に分配する */
export type OneTableEnv<DB, Name> = Name extends IdTable<DB> ? { [K in Name]: TableEnv<DB, K> } : never;

/**
 * table("orders", flag ? "customers" : "suppliers") のように名前がユニオンでも、
 * 実行時に渡りうる組み合わせごとの env のユニオンにする。
 * 選ばれなかったテーブルは型に現れず、利用側は `"customers" in env` で絞り込む。
 */
export type TableEnvs<DB, Names extends readonly unknown[]> = Names extends readonly [infer Head, ...infer Rest]
  ? OneTableEnv<DB, Head> & TableEnvs<DB, Rest>
  : unknown;

export function createTable<DB>(db: KyselyDb<DB>, tailorDB = false, record?: KycastRecordOptions) {
  return tableHelper<DB>((name) => getOrCreateTableEnv(db, name as IdTable<DB>, tailorDB), record);
}

/**
 * cast.table() を作る。テーブルごとの env の作り方（SQL / メモリ）だけを差し替えられる。
 * 記録（record）の包み方はどちらでも同じなので、記録の形式も同じになる。
 */
export function tableHelper<DB>(envFor: (name: string) => object, record?: KycastRecordOptions) {
  function table<T extends IdTable<DB>>(name: T): Runner<TableEnv<DB, T>>;
  function table<const Names extends readonly [IdTable<DB>, IdTable<DB>, ...IdTable<DB>[]]>(
    ...names: Names
  ): Runner<TableEnvs<DB, Names>>;
  function table(...names: IdTable<DB>[]): Runner<any> {
    if (names.length === 0) throw new KycastInputError("table() requires at least one table name.");
    const envs = names.map((name) => envFor(name));
    // 1テーブルなら env そのもの、複数なら { テーブル名: env }
    const shape = (list: object[]) =>
      names.length === 1 ? list[0] : Object.fromEntries(names.map((name, i) => [name, list[i]]));
    if (!record) return runner(shape(envs));

    return sessionRunner(() => {
      const session = recordSession(record, { kind: "table", tables: [...names] });
      const tracked = envs.map((env, i) => trackCalls(session.calls, env, names[i]));
      return { env: shape(tracked), settle: session.settle };
    });
  }
  return table;
}

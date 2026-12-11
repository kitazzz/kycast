import { sql, type TableMetadata } from "kysely";
import { KycastInputError } from "./errors.js";
import { recordSession, trackCalls, type KycastRecordOptions } from "./record.js";
import { runner, sessionRunner, type Runner } from "./runner.js";
import type { ColumnOf, IdTable, KyselyDb, PickedRow, Row } from "./types.js";

export type Kind = "innerJoin" | "leftJoin" | "rightJoin" | "fullJoin";
/**
 * 結合キーに使える列。"orders.a.b" はスキーマ付きテーブル "orders.a" の列 "b" と区別できないため、
 * "." を含む列名は結合キーから外す（select では指定できる）。
 */
type KeyColumn<DB, T extends keyof DB> = Exclude<ColumnOf<DB, T>, `${string}.${string}`>;
type Ref<DB> = { [T in IdTable<DB>]: `${T}.${KeyColumn<DB, T>}` }[IdTable<DB>];
type Owner<DB, R> = { [T in IdTable<DB>]: R extends `${T}.${KeyColumn<DB, T>}` ? T : never }[IdTable<DB>];

/**
 * 条件分岐で L や R がユニオンになったとき、実行時に起こりうる (左, 右) の組をすべて列挙する。
 * 戻り値の型はこの組ごとのユニオンにし、選ばれなかったテーブルが型に現れないようにする。
 */
type Pair<L, R> = L extends unknown ? R extends unknown ? [L, R] : never : never;
/** P のどれかの組に含まれない T を返す（どの組にも含まれれば never） */
type MissingIn<P, T> = P extends readonly unknown[] ? (T extends P[number] ? never : P) : never;
/** どの組でも結合されるテーブル。select で指定できるのはこれだけ */
type Common<P, Tables> = Tables extends unknown ? ([MissingIn<P, Tables>] extends [never] ? Tables : never) : never;

type Projection<DB, T extends keyof DB> = { [K in T]?: readonly ColumnOf<DB, K>[] };
/** select に書いたテーブルは列の配列を必須にし、空の select を拒否する */
type ValidProjection<S, Tables> = [keyof S] extends [never]
  ? never
  : Record<Exclude<keyof S, Tables>, never> & { [K in keyof S]-?: readonly string[] };
type NullableSide<L, T, J> =
  J extends "fullJoin" | (T extends L ? "rightJoin" : "leftJoin") ? null : never;
type AllRows<DB, P, J> = P extends [infer L extends keyof DB, infer R extends keyof DB]
  ? { [T in L | R]: Row<DB, T> | NullableSide<L, T, J> }[]
  : never;
type Joined<DB, P, J, S> = P extends [infer L, unknown] ? S extends unknown ? {
  [T in keyof S]: T extends keyof DB
    ? PickedRow<DB, T, Extract<S[T], readonly ColumnOf<DB, T>[]>> | NullableSide<L, T, J>
    : never;
}[] : never : never;
export interface JoinEnv<DB, L extends keyof DB, R extends keyof DB, J extends Kind> {
  find(): Promise<AllRows<DB, Pair<L, R>, J>>;
  find<const S extends Projection<DB, Common<Pair<L, R>, L | R>>>(
    options: { select: S & ValidProjection<S, Common<Pair<L, R>, L | R>> }
  ): Promise<Joined<DB, Pair<L, R>, J, S>>;
}

export type JoinSelect = Record<string, readonly string[]>;
export type JoinFind = (options?: { select: JoinSelect }) => Promise<Record<string, unknown>[]>;

/** "table.column" の参照から、結合する2つのテーブル名を取り出す */
export function joinTables(leftRef: string, rightRef: string): [string, string] {
  const [left, right] = [leftRef, rightRef].map(ref => ref.slice(0, ref.lastIndexOf(".")));
  if (left === right) throw new KycastInputError("Join helpers require two different tables.");
  return [left, right];
}

/** TailorDB はメタデータを読めないので、列の明示を求める */
export function requireJoinSelect(tailorDB: boolean, options?: { select?: JoinSelect }): void {
  if (tailorDB && !options?.select) {
    throw new KycastInputError("TailorDB joins require an explicit select. Specify the columns for each table.");
  }
}

/** select を検証し、[テーブル, 列] の組にする */
export function joinSides(tables: readonly string[], fields: JoinSelect): [string, readonly string[]][] {
  const sides = Object.entries(fields);
  if (!sides.length) throw new KycastInputError("Select columns from at least one joined table.");
  for (const [table, columns] of sides) {
    if (!tables.includes(table)) throw new KycastInputError(`Unknown joined table: ${table}`);
    if (!Array.isArray(columns)) {
      throw new KycastInputError(`select.${table} must be an array of column names.`);
    }
  }
  return sides;
}

/**
 * 結合ヘルパーを作る。find の実装（SQL / メモリ）だけを差し替えられる。
 * 記録の包み方はどちらでも同じなので、記録の形式も同じになる。
 */
export function joinHelper<DB, J extends Kind>(
  kind: J,
  makeFind: (tables: [string, string], refs: [string, string]) => JoinFind,
  record?: KycastRecordOptions
) {
  return function join<A extends Ref<DB>, B extends Exclude<Ref<DB>, `${Owner<DB, A>}.${string}`>>(
    leftRef: A, rightRef: B
  ): Runner<JoinEnv<DB, Owner<DB, A>, Owner<DB, B>, J>> {
    const find = makeFind(joinTables(leftRef, rightRef), [leftRef, rightRef]);
    type Env = JoinEnv<DB, Owner<DB, A>, Owner<DB, B>, J>;
    if (!record) return runner({ find } as unknown as Env);

    return sessionRunner(() => {
      const session = recordSession(record, { kind, on: [leftRef, rightRef] });
      return { env: trackCalls(session.calls, { find }) as unknown as Env, settle: session.settle };
    });
  };
}

export function createJoin<DB, J extends Kind>(
  db: KyselyDb<DB>, kind: J, tailorDB = false, record?: KycastRecordOptions
) {
  return joinHelper<DB, J>(kind, ([left, right], [leftRef, rightRef]) => async (options) => {
    requireJoinSelect(tailorDB, options);
    const tables = [left, right];
    const sides = joinSides(tables, options?.select ?? await allColumns(db, tables));
    let query = (db as any).selectFrom(left)[kind](right, leftRef, rightRef);
    // Read the id separately so a missing row differs from a row of selected NULLs.
    for (const [i, [table, columns]] of sides.entries()) {
      query = query.select(column(table, "id").as(`present${i}`));
      columns.forEach((name, j) => {
        query = query.select(column(table, name).as(`field${i}x${j}`));
      });
    }
    const rows: Record<string, unknown>[] = await query.execute();
    return rows.map(row => Object.fromEntries(sides.map(([table, columns], i) => [
      table, row[`present${i}`] == null ? null : Object.fromEntries(
        columns.map((name, j) => [name, row[`field${i}x${j}`]])
      ),
    ])));
  }, record);
}

/**
 * 列名を文字列参照として解析させず、識別子としてクォートする。
 * 列名に "." や " as " が含まれていても schema/table/column に分解されない。
 */
function column(table: string, name: string) {
  return sql<unknown>`${sql.id(...table.split("."), name)}`;
}

/** db インスタンスごとにテーブルメタデータを一度だけ読む */
const metadataCache = new WeakMap<object, Promise<TableMetadata[]>>();

function tableMetadata<DB>(db: KyselyDb<DB>) {
  let cached = metadataCache.get(db);
  if (!cached) {
    cached = db.introspection.getTables();
    metadataCache.set(db, cached);
    // 失敗した読み込みはキャッシュに残さず、次の呼び出しで再試行する
    cached.catch(() => metadataCache.delete(db));
  }
  return cached;
}

async function allColumns<DB>(db: KyselyDb<DB>, tables: string[]) {
  // introspection はプラグインを外して DB の実名を返す。CamelCasePlugin や WithSchemaPlugin が
  // あると、返る列名や参照するスキーマが型・実際のクエリと食い違うため、明示的な select を求める。
  if (db.getExecutor().plugins.length > 0) {
    throw new KycastInputError(
      "find() without select cannot read column names when Kysely plugins are installed. Pass select explicitly."
    );
  }
  const metadata = await tableMetadata(db);
  return Object.fromEntries(tables.map(table => {
    const matches = metadata.filter(t => t.name === table || `${t.schema}.${t.name}` === table);
    if (matches.length === 0) {
      throw new KycastInputError(`Table "${table}" was not found in the database metadata. Pass select explicitly.`);
    }
    if (matches.length > 1) {
      throw new KycastInputError(
        `Table "${table}" exists in several schemas (${matches.map(t => t.schema).join(", ")}). ` +
          `Use a schema-qualified reference such as "${matches[0].schema}.${table}.id", or pass select explicitly.`
      );
    }
    return [table, matches[0].columns.map(c => c.name)];
  }));
}

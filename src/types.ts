import type {
  Expression,
  ExpressionBuilder,
  Insertable,
  Kysely,
  Selectable,
  SqlBool,
  Transaction,
  Updateable,
} from "kysely";

// --- Base types ---

export type KyselyDb<DB> = Kysely<DB> | Transaction<DB>;

export type Step<T> = (value: T) => T | Promise<T>;

// --- Query API ---

/**
 * Kysely DSL の低レベルアクセス環境
 * Pick を使うことで、Transaction<DB> も含む KyselyDb<DB> から安全にキャストできる
 */
export type QueryEnv<DB> = Pick<
  Kysely<DB>,
  "selectFrom" | "insertInto" | "updateTable" | "deleteFrom"
>;

// --- Table API ---

/**
 * 読み取り型が string の `id` 列を持つテーブルのみ抽出する。
 * `Generated<string>` や `ColumnType<string, ...>` も対象になる。
 */
export type TableWithId<DB> = {
  [K in keyof DB]: Selectable<DB[K]> extends { id: string } ? K : never;
}[keyof DB];

/** Table API の対象にできるテーブル名 */
export type IdTable<DB> = TableWithId<DB> & keyof DB & string;

/** テーブルの読み取り行の型 */
export type Row<DB, TTable extends keyof DB> = Selectable<DB[TTable]>;

/** テーブルの列名 */
export type ColumnOf<DB, TTable extends keyof DB> = keyof Selectable<DB[TTable]> & string;

/**
 * 固定長のタプルから、選ばれる列名の組を求める。
 * - 末尾再帰で選択済みの列名を Acc に貯める（列数が多くても再帰上限に達しない）
 * - 要素がユニオン（例: ["id" | "amount"]）なら H で分配され、組ごとに分かれる。
 *   組どうしが混ざらないよう [Acc] で包んで返す（"id" | "amount" に潰れないように）
 */
type TupleKeySets<S extends readonly unknown[], Acc = never> = S extends readonly [
  infer H,
  ...infer Rest,
]
  ? H extends unknown // H がユニオンなら分配される
    ? TupleKeySets<Rest, Acc | H>
    : never
  : [Acc];

/** 列名の組ごとに一度だけ Pick する */
type PickKeySets<TRow, KeySets> = KeySets extends [infer K]
  ? Pick<TRow, K & keyof TRow>
  : never;

/**
 * select / returning の指定から戻り値の型を決める。
 * - 未指定: 全列
 * - 固定のタプル（リテラルで書いた配列）: その列だけ。条件分岐で複数のタプルがあり得るなら、
 *   それぞれの型のユニオン（例: { id: string } | { amount: number }）
 * - 実行時に決まる配列: 候補の列をすべて省略可能として扱う（どれが返るか型からは分からない）
 */
export type PickedRow<
  DB,
  TTable extends keyof DB,
  S extends readonly ColumnOf<DB, TTable>[],
> = [S] extends [never]
  ? Row<DB, TTable>
  : S extends unknown // S がタプルのユニオンなら分配される
    ? number extends S["length"]
      ? Partial<Pick<Row<DB, TTable>, S[number]>>
      : PickKeySets<Row<DB, TTable>, TupleKeySets<S>>
    : never;

/** 型安全な where 条件 */
export type FilterCondition<DB, TTable extends keyof DB & string> = (
  eb: ExpressionBuilder<DB, TTable>
) => Expression<SqlBool>;

export type OrderByDirection = "asc" | "desc";

export type OrderBy<DB, TTable extends keyof DB & string> = {
  column: ColumnOf<DB, TTable>;
  direction?: OrderByDirection;
};

export interface ReadLockOptions {
  /** Lock matching rows until the enclosing transaction ends (requires SELECT FOR UPDATE support). */
  forUpdate?: boolean;
}

export type FindOptions<
  DB,
  TTable extends keyof DB & string,
  S extends readonly ColumnOf<DB, TTable>[] = readonly ColumnOf<DB, TTable>[],
> = ReadLockOptions & {
  condition?: FilterCondition<DB, TTable>;
  orderBy?: OrderBy<DB, TTable>[];
  limit?: number;
  select?: S;
};

export type FindOneOptions<
  DB,
  TTable extends keyof DB & string,
  S extends readonly ColumnOf<DB, TTable>[] = readonly ColumnOf<DB, TTable>[],
> = ReadLockOptions & {
  condition: FilterCondition<DB, TTable>;
  /** 省略すると順序は保証されない。最新行が必要なら明示する */
  orderBy?: OrderBy<DB, TTable>[];
  select?: S;
};

export type MutationOptions<
  DB,
  TTable extends keyof DB & string,
  S extends readonly ColumnOf<DB, TTable>[] = readonly ColumnOf<DB, TTable>[],
> = {
  returning?: S;
};

export type UpsertOptions<
  DB,
  TTable extends keyof DB & string,
  S extends readonly ColumnOf<DB, TTable>[] = readonly ColumnOf<DB, TTable>[],
> = MutationOptions<DB, TTable, S> & {
  /** 既定は ["id"] */
  conflictColumns?: readonly ColumnOf<DB, TTable>[];
};

/** cast.table() の queryFn に渡される環境 */
export interface TableEnv<DB, TTable extends IdTable<DB>> {
  /** 存在しなければ null */
  get(id: string, options?: ReadLockOptions): Promise<Row<DB, TTable> | null>;
  /** 存在しなければ RecordNotFoundError（NoResultError のサブクラス） */
  getOrThrow(id: string, options?: ReadLockOptions): Promise<Row<DB, TTable>>;
  find<const S extends readonly ColumnOf<DB, TTable>[] = never>(
    options?: FindOptions<DB, TTable, S>
  ): Promise<PickedRow<DB, TTable, S>[]>;
  /** orderBy を省略すると、条件に合う行のうちどれが返るかは保証されない */
  findOne<const S extends readonly ColumnOf<DB, TTable>[] = never>(
    options: FindOneOptions<DB, TTable, S>
  ): Promise<PickedRow<DB, TTable, S> | null>;
  create<const S extends readonly ColumnOf<DB, TTable>[] = never>(
    input: Insertable<DB[TTable]>,
    options?: MutationOptions<DB, TTable, S>
  ): Promise<PickedRow<DB, TTable, S>>;
  /** 存在しなければ RecordNotFoundError（NoResultError のサブクラス） */
  update<const S extends readonly ColumnOf<DB, TTable>[] = never>(
    id: string,
    data: Updateable<DB[TTable]>,
    options?: MutationOptions<DB, TTable, S>
  ): Promise<PickedRow<DB, TTable, S>>;
  /**
   * 競合キー以外に更新する列がない入力は、SQL を発行せず KycastInputError になる。
   * 値が undefined の列は指定なしとして扱う。
   */
  upsert<const S extends readonly ColumnOf<DB, TTable>[] = never>(
    input: Insertable<DB[TTable]>,
    options?: UpsertOptions<DB, TTable, S>
  ): Promise<PickedRow<DB, TTable, S>>;
  /**
   * 全行が同じ列の組み合わせを指定している必要がある（値が undefined の列は指定なし扱い）。
   * 列が揃わない入力は SQL を発行せず KycastInputError になる。
   * 500 行ごとに分割して実行する。競合キーの重複は文ごとに扱われる: PostgreSQL とメモリでは同じ文の中の
   * 重複はエラーになり、別の文にまたがる重複は後の行で更新する。全体をまとめてロールバックしたい場合は
   * トランザクションを渡すこと。
   */
  bulkUpsert<const S extends readonly ColumnOf<DB, TTable>[] = never>(
    inputs: readonly Insertable<DB[TTable]>[],
    options?: UpsertOptions<DB, TTable, S>
  ): Promise<PickedRow<DB, TTable, S>[]>;
  /** 冪等。対象が存在しなくても成功する */
  delete(id: string): Promise<void>;
}

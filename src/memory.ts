// kycastMemory(): データベースの代わりにメモリ上の行を読み書きする Kycast<DB>。
// Node.js の API にも kysely 以外のパッケージにも依存しないので、ブラウザや Web Worker でも動く。
import type { Insertable } from "kysely";
import { compareForOrder, compileCondition, sameValue } from "./condition.js";
import { KycastConstraintError, KycastInputError, RecordNotFoundError } from "./errors.js";
import { joinHelper, joinSides, requireJoinSelect, type JoinFind, type Kind } from "./join.js";
import type { Kycast } from "./kycast.js";
import { coldDb, type KycastRecordOptions } from "./record.js";
import { conflictTarget, definedColumns, sameColumns, tableHelper, updateColumns } from "./table.js";
import type { ColumnOf, IdTable, ReadLockOptions, Row } from "./types.js";

type Values = Record<string, unknown>;
/** id → 行。Map の順序が挿入順になる */
type Rows = Map<string, Values>;

export interface KycastMemoryConstraints<DB, T extends IdTable<DB>> {
  /** 一意な列。複合の一意制約は列の配列で書く。null を含む組は重複とみなさない（SQL と同じ） */
  unique?: readonly (ColumnOf<DB, T> | readonly ColumnOf<DB, T>[])[];
  /** null にできない列。省略や null の書き込みを KycastConstraintError にする */
  required?: readonly ColumnOf<DB, T>[];
}

export type KycastMemoryDefaults<DB, T extends IdTable<DB>> = {
  [C in ColumnOf<DB, T>]?: Row<DB, T>[C] | (() => Row<DB, T>[C]);
};

export interface KycastMemoryOptions<DB> {
  /** kycast(db, { dialect: "tailordb" }) と同じ入力の制約を課す */
  dialect?: "tailordb";
  /** create / upsert / seed の入力に id がないとき呼ばれる。省略時は KycastInputError */
  generateId?: () => string;
  /** 再現する制約。省略時は id だけが一意で、必須の列はない */
  constraints?: { [T in IdTable<DB>]?: KycastMemoryConstraints<DB, T> };
  /** 入力で省略された列に入れる値（データベースの DEFAULT にあたる）。関数なら書き込みごとに呼ぶ */
  defaults?: { [T in IdTable<DB>]?: KycastMemoryDefaults<DB, T> };
  /** kycast(db, { record }) と同じ形式で記録する */
  record?: KycastRecordOptions;
}

export interface KycastMemory<DB> {
  /** トランザクションの外で使う cast。書き込みはすぐに反映される */
  cast: Kycast<DB>;
  /**
   * fn をトランザクションとして実行する。fn の中の書き込みは fn が解決したときに反映され、
   * fn が投げたら破棄されてエラーがそのまま伝わる。トランザクションは1つずつ順に実行する。
   */
  transaction<R>(fn: (cast: Kycast<DB>) => Promise<R>): Promise<R>;
  /** テーブルの行のコピー（挿入順） */
  rows<T extends IdTable<DB>>(table: T): Row<DB, T>[];
  /** テストの準備用。id で行を追加または置き換える（記録されない） */
  seed<T extends IdTable<DB>>(table: T, rows: readonly Insertable<DB[T]>[]): void;
  /** 行のあるすべてのテーブルのコピー。実行後の状態を見せるのに使う */
  snapshot(): { [T in IdTable<DB>]?: Row<DB, T>[] };
}

interface Context {
  tailorDB: boolean;
  generateId?: () => string;
  constraints: Record<string, { unique?: readonly (string | readonly string[])[]; required?: readonly string[] }>;
  defaults: Record<string, Record<string, unknown>>;
  record?: KycastRecordOptions;
}

const clone = <T>(value: T): T => structuredClone(value);

// --- 状態 ---

/** 読み書きする先。トランザクションの外ではストアそのもの、中では書き込みを溜めたコピー */
interface View {
  readonly inTransaction: boolean;
  read(table: string): Rows;
  /** rows で table を置き換える。touched は変わった id（トランザクションの確定に使う） */
  write(table: string, rows: Rows, touched: ReadonlySet<string>): void;
}

class Store implements View {
  readonly inTransaction = false;
  readonly tables = new Map<string, Rows>();

  read(table: string): Rows {
    return this.tables.get(table) ?? new Map();
  }

  write(table: string, rows: Rows): void {
    this.tables.set(table, rows);
  }
}

/**
 * トランザクション中の状態。最初に書き込んだときにテーブルを写し、以降はその写しを読み書きする。
 * 確定時は、このトランザクションが変えた行だけをストアに反映する。
 */
class TransactionView implements View {
  readonly inTransaction = true;
  readonly #copies = new Map<string, Rows>();
  readonly #touched = new Map<string, Set<string>>();
  #finished = false;

  constructor(private readonly store: Store) {}

  #check(): void {
    if (this.#finished) {
      throw new KycastInputError(
        "This memory transaction has already finished. Await every call inside memory.transaction()."
      );
    }
  }

  read(table: string): Rows {
    this.#check();
    return this.#copies.get(table) ?? this.store.read(table);
  }

  write(table: string, rows: Rows, touched: ReadonlySet<string>): void {
    this.#check();
    this.#copies.set(table, rows);
    const ids = this.#touched.get(table) ?? new Set();
    for (const id of touched) ids.add(id);
    this.#touched.set(table, ids);
  }

  commit(): void {
    this.#check();
    for (const [table, ids] of this.#touched) {
      const copy = this.#copies.get(table)!;
      const rows = new Map(this.store.read(table));
      for (const id of ids) {
        const row = copy.get(id);
        if (row) rows.set(id, row);
        else rows.delete(id);
      }
      this.store.write(table, rows);
    }
  }

  finish(): void {
    this.#finished = true;
  }
}

// --- テーブル ---

class MemoryTable {
  constructor(
    private readonly name: string,
    private readonly view: View,
    private readonly ctx: Context
  ) {}

  rows(): Values[] {
    return [...this.view.read(this.name).values()];
  }

  byId(id: string): Values | undefined {
    return this.view.read(this.name).get(id);
  }

  /** 1回の操作ぶんの書き込み。fn が投げたら何も反映しない */
  write<R>(fn: (draft: Rows, touch: (id: string) => void) => R): R {
    const draft = new Map(this.view.read(this.name));
    const touched = new Set<string>();
    const result = fn(draft, (id) => touched.add(id));
    if (touched.size > 0) this.view.write(this.name, draft, touched);
    return result;
  }

  notFound(id: string): RecordNotFoundError {
    const node = coldDb().selectFrom(this.name).selectAll().where("id", "=", id).toOperationNode();
    return new RecordNotFoundError(this.name, id, node);
  }

  lock(options?: ReadLockOptions): void {
    if (options?.forUpdate && !this.view.inTransaction) {
      throw new KycastInputError("forUpdate requires a transaction. Use the cast passed to memory.transaction().");
    }
  }

  /** 新しい行を作る（id の生成と既定値の適用を含む） */
  newRow(method: string, input: Values): Values {
    const row: Values = {};
    for (const [column, value] of Object.entries(this.ctx.defaults[this.name] ?? {})) {
      if (input[column] === undefined) row[column] = typeof value === "function" ? value() : clone(value);
    }
    Object.assign(row, clone(input));
    if (row.id === undefined) {
      if (!this.ctx.generateId) {
        throw new KycastInputError(
          `${method}() on table "${this.name}": the input has no id. Pass an id, or set generateId in kycastMemory() options.`
        );
      }
      row.id = this.ctx.generateId();
    }
    return row;
  }

  /** 制約を確かめる。replacing は置き換える前の行の id（新しい行なら undefined） */
  check(draft: Rows, row: Values, replacing?: string): void {
    if (typeof row.id !== "string") {
      throw new KycastInputError(`Table "${this.name}": id must be a string in memory mode, but got ${typeof row.id}.`);
    }
    const { required = [], unique = [] } = this.ctx.constraints[this.name] ?? {};
    for (const column of required) {
      if (row[column] === null || row[column] === undefined) {
        throw new KycastConstraintError(
          this.name, [column], "required",
          `Column "${column}" of table "${this.name}" is required, but the row has no value for it.`
        );
      }
    }
    if (row.id !== replacing && draft.has(row.id)) this.duplicate(["id"], row);
    for (const entry of unique) {
      const columns = typeof entry === "string" ? [entry] : [...entry];
      if (columns.some((c) => row[c] === null || row[c] === undefined)) continue;
      for (const other of draft.values()) {
        if (other.id === replacing || other.id === row.id) continue;
        if (columns.every((c) => sameValue(row[c], other[c]))) this.duplicate(columns, row);
      }
    }
  }

  duplicate(columns: string[], row: Values): never {
    const key = columns.map((c) => `${c}=${JSON.stringify(row[c])}`).join(", ");
    throw new KycastConstraintError(
      this.name, columns, "unique",
      `Duplicate key in table "${this.name}": a row with ${key} already exists.`
    );
  }

  insert(draft: Rows, touch: (id: string) => void, method: string, input: Values): Values {
    const row = this.newRow(method, input);
    this.check(draft, row);
    draft.set(row.id as string, row);
    touch(row.id as string);
    return row;
  }

  replace(draft: Rows, touch: (id: string) => void, existing: Values, data: Values): Values {
    const row = { ...existing, ...clone(data) };
    this.check(draft, row, existing.id as string);
    if (row.id !== existing.id) {
      draft.delete(existing.id as string);
      touch(existing.id as string);
    }
    draft.set(row.id as string, row);
    touch(row.id as string);
    return row;
  }

  /** upsert の競合キーは id か、宣言された一意制約でなければならない（データベースと同じ） */
  checkConflictTarget(method: string, columns: readonly string[]): void {
    if (columns.length === 1 && columns[0] === "id") return;
    const sorted = JSON.stringify([...columns].sort());
    const declared = (this.ctx.constraints[this.name]?.unique ?? []).some(
      (entry) => JSON.stringify((typeof entry === "string" ? [entry] : [...entry]).sort()) === sorted
    );
    if (!declared) {
      throw new KycastInputError(
        `${method}() on table "${this.name}": conflict columns [${columns.join(", ")}] must be "id" or a unique ` +
          `constraint declared in kycastMemory() options (constraints.${this.name}.unique).`
      );
    }
  }

  upsertRow(
    draft: Rows,
    touch: (id: string) => void,
    method: string,
    values: Values,
    conflictColumns: readonly string[],
    updatable: readonly string[]
  ): Values {
    const complete = conflictColumns.every((c) => values[c] !== null && values[c] !== undefined);
    const existing = complete
      ? [...draft.values()].find((row) => conflictColumns.every((c) => sameValue(row[c], values[c])))
      : undefined;
    if (!existing) return this.insert(draft, touch, method, values);
    return this.replace(draft, touch, existing, Object.fromEntries(updatable.map((c) => [c, values[c]])));
  }
}

function project(row: Values, columns?: readonly string[]): Values {
  if (!columns) return clone(row);
  return Object.fromEntries(columns.map((c) => [c, c in row ? clone(row[c]) : null]));
}

function sortRows(rows: Values[], orderBy?: readonly { column: string; direction?: "asc" | "desc" }[]): Values[] {
  if (!orderBy?.length) return rows;
  return [...rows].sort((a, b) => {
    for (const { column, direction } of orderBy) {
      const order = compareForOrder(a[column], b[column]);
      if (order !== 0) return direction === "desc" ? -order : order;
    }
    return 0;
  });
}

type FindOptions = ReadLockOptions & {
  condition?: (eb: any) => any;
  orderBy?: readonly { column: string; direction?: "asc" | "desc" }[];
  limit?: number;
  select?: readonly string[];
};
type WriteOptions = { returning?: readonly string[]; conflictColumns?: readonly string[] };

function tableEnv(table: MemoryTable, name: string, ctx: Context) {
  const filter = (options?: FindOptions) => {
    table.lock(options);
    let rows = table.rows();
    if (options?.condition) {
      const test = compileCondition(options.condition);
      rows = rows.filter((row) =>
        test((owner, column) => {
          if (owner !== undefined && owner !== name) {
            throw new KycastInputError(`The condition refers to "${owner}.${column}", but this reads table "${name}".`);
          }
          return row[column] ?? null;
        }) === true
      );
    }
    return sortRows(rows, options?.orderBy);
  };

  return {
    async get(id: string, options?: ReadLockOptions) {
      table.lock(options);
      const row = table.byId(id);
      return row ? clone(row) : null;
    },

    async getOrThrow(id: string, options?: ReadLockOptions) {
      table.lock(options);
      const row = table.byId(id);
      if (!row) throw table.notFound(id);
      return clone(row);
    },

    async find(options?: FindOptions) {
      const rows = filter(options);
      const limited = options?.limit === undefined ? rows : rows.slice(0, Math.max(0, options.limit));
      return limited.map((row) => project(row, options?.select));
    },

    async findOne(options: FindOptions) {
      const [row] = filter(options);
      return row ? project(row, options.select) : null;
    },

    async create(input: Values, options?: WriteOptions) {
      const row = table.write((draft, touch) => table.insert(draft, touch, "create", definedColumns(input)));
      return project(row, options?.returning);
    },

    async update(id: string, data: Values, options?: WriteOptions) {
      const values = definedColumns(data);
      if (Object.keys(values).length === 0) {
        throw new KycastInputError(`update() on table "${name}": pass at least one column to update.`);
      }
      const row = table.write((draft, touch) => {
        const existing = draft.get(id);
        if (!existing) throw table.notFound(id);
        return table.replace(draft, touch, existing, values);
      });
      return project(row, options?.returning);
    },

    async upsert(input: Values, options?: WriteOptions) {
      const conflictColumns = conflictTarget(ctx.tailorDB, options);
      const values = definedColumns(input);
      const updatable = updateColumns("upsert", name, Object.keys(values), conflictColumns);
      table.checkConflictTarget("upsert", conflictColumns);
      const row = table.write((draft, touch) =>
        table.upsertRow(draft, touch, "upsert", values, conflictColumns, updatable)
      );
      return project(row, options?.returning);
    },

    async bulkUpsert(inputs: readonly Values[], options?: WriteOptions) {
      if (inputs.length === 0) return [];
      const conflictColumns = conflictTarget(ctx.tailorDB, options);
      const rows = inputs.map(definedColumns);
      sameColumns(name, rows);
      const updatable = updateColumns("bulkUpsert", name, Object.keys(rows[0]), conflictColumns);
      table.checkConflictTarget("bulkUpsert", conflictColumns);
      const results = table.write((draft, touch) => {
        // PostgreSQL と同じく、1回の呼び出しで同じ行を2度書き換える入力は拒否する
        const affected = new Set<string>();
        return rows.map((values) => {
          const row = table.upsertRow(draft, touch, "bulkUpsert", values, conflictColumns, updatable);
          if (affected.has(row.id as string)) {
            throw new KycastInputError(
              `bulkUpsert() on table "${name}": two input rows have the same conflict key ` +
                `[${conflictColumns.join(", ")}]. Each row can be inserted or updated only once per call.`
            );
          }
          affected.add(row.id as string);
          return row;
        });
      });
      return results.map((row) => project(row, options?.returning));
    },

    async delete(id: string) {
      table.write((draft, touch) => {
        if (draft.delete(id)) touch(id);
      });
    },
  };
}

function joinFind(kind: Kind, view: View, ctx: Context, tables: [string, string], refs: [string, string]): JoinFind {
  const [left, right] = tables;
  const [leftColumn, rightColumn] = refs.map((ref) => ref.slice(ref.lastIndexOf(".") + 1));
  return async (options) => {
    requireJoinSelect(ctx.tailorDB, options);
    const sides = options?.select ? joinSides(tables, options.select) : undefined;
    const leftRows = [...view.read(left).values()];
    const rightRows = [...view.read(right).values()];
    const pairs: [Values | null, Values | null][] = [];
    const matchedRight = new Set<Values>();
    for (const l of leftRows) {
      const matches = rightRows.filter((r) => sameValue(l[leftColumn], r[rightColumn]));
      for (const r of matches) {
        pairs.push([l, r]);
        matchedRight.add(r);
      }
      if (matches.length === 0 && (kind === "leftJoin" || kind === "fullJoin")) pairs.push([l, null]);
    }
    if (kind === "rightJoin" || kind === "fullJoin") {
      for (const r of rightRows) if (!matchedRight.has(r)) pairs.push([null, r]);
    }
    return pairs.map(([l, r]) => {
      const byTable: Record<string, Values | null> = { [left]: l, [right]: r };
      if (!sides) return { [left]: l && project(l), [right]: r && project(r) };
      return Object.fromEntries(
        sides.map(([table, columns]) => [table, byTable[table] && project(byTable[table]!, columns)])
      );
    });
  };
}

function createCast<DB>(view: View, ctx: Context): Kycast<DB> {
  const envs = new Map<string, object>();
  const envFor = (name: string) => {
    let env = envs.get(name);
    if (!env) {
      env = tableEnv(new MemoryTable(name, view, ctx), name, ctx);
      envs.set(name, env);
    }
    return env;
  };
  const join = <J extends Kind>(kind: J) =>
    joinHelper<DB, J>(kind, (tables, refs) => joinFind(kind, view, ctx, tables, refs), ctx.record);
  const cast = {
    innerJoin: join("innerJoin"),
    leftJoin: join("leftJoin"),
    rightJoin: join("rightJoin"),
    fullJoin: join("fullJoin"),
    async query() {
      throw new KycastInputError(
        "query() is not available in memory mode. Use cast.table() or a join helper, or run this handler against a database."
      );
    },
    table: tableHelper<DB>(envFor, ctx.record),
  };
  return cast as unknown as Kycast<DB>;
}

/**
 * データベースなしで、メモリ上の行を読み書きする Kycast<DB> を作る。
 * 本番で kycast(tx) に渡すハンドラーを、そのまま単体テストやブラウザでのプレビューで動かせる。
 *
 * @example
 * ```ts
 * const memory = kycastMemory<DB>({ orders: [{ id: "o1", status: "APPROVED" }] })
 * await memory.transaction((cast) => confirmShipment(cast, "o1"))
 * memory.rows("orders") // [{ id: "o1", status: "SHIPPED" }]
 * ```
 */
export function kycastMemory<DB>(
  initial: { [T in IdTable<DB>]?: readonly Insertable<DB[T]>[] } = {},
  options: KycastMemoryOptions<DB> = {}
): KycastMemory<DB> {
  const ctx: Context = {
    tailorDB: options.dialect === "tailordb",
    generateId: options.generateId,
    constraints: (options.constraints ?? {}) as Context["constraints"],
    defaults: (options.defaults ?? {}) as Context["defaults"],
    record: options.record,
  };
  const store = new Store();
  let queue: Promise<unknown> = Promise.resolve();

  const memory: KycastMemory<DB> = {
    cast: createCast<DB>(store, ctx),

    transaction<R>(fn: (cast: Kycast<DB>) => Promise<R>): Promise<R> {
      const run = queue.then(async () => {
        const view = new TransactionView(store);
        try {
          const result = await fn(createCast<DB>(view, ctx));
          view.commit();
          return result;
        } finally {
          view.finish();
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },

    rows(table) {
      return [...store.read(table).values()].map((row) => clone(row)) as Row<DB, typeof table>[];
    },

    seed(table, rows) {
      const t = new MemoryTable(table, store, ctx);
      t.write((draft, touch) => {
        for (const input of rows) {
          const row = t.newRow("seed", definedColumns(input as object));
          const existing = draft.get(row.id as string);
          t.check(draft, row, existing ? (row.id as string) : undefined);
          draft.set(row.id as string, row);
          touch(row.id as string);
        }
      });
    },

    snapshot() {
      return Object.fromEntries(
        [...store.tables].filter(([, rows]) => rows.size > 0).map(([table, rows]) => [
          table,
          [...rows.values()].map((row) => clone(row)),
        ])
      ) as ReturnType<KycastMemory<DB>["snapshot"]>;
    },
  };

  for (const [table, rows] of Object.entries(initial)) {
    if (rows) memory.seed(table as IdTable<DB>, rows as readonly Insertable<DB[IdTable<DB>]>[]);
  }
  return memory;
}

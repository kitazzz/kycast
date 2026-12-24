// kycastMemory(): データベースの代わりにメモリ上の行を読み書きする Kycast<DB>。
// Node.js の API にも kysely 以外のパッケージにも依存しないので、ブラウザや Web Worker でも動く。
import type { Insertable, Updateable } from "kysely";
import { compareForOrder, compileCondition, display, sameValue } from "./condition.js";
import { KycastConstraintError, KycastInputError, RecordNotFoundError } from "./errors.js";
import { joinHelper, joinSides, requireJoinSelect, type JoinFind, type Kind } from "./join.js";
import type { Kycast } from "./kycast.js";
import { coldDb, type KycastRecordOptions } from "./record.js";
import { bulkUpsertChunks, conflictTarget, definedColumns, sameColumns, tableHelper, updateColumns } from "./table.js";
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

/** 列 C に書き込める値の型（挿入と更新で型が違えば両方） */
type InputOf<Table, C> =
  | (C extends keyof Insertable<Table> ? Insertable<Table>[C] : never)
  | (C extends keyof Updateable<Table> ? Updateable<Table>[C] : never);

export type KycastMemoryConversions<DB, T extends IdTable<DB>> = {
  [C in ColumnOf<DB, T>]?: (value: NonNullable<InputOf<DB[T], C>>) => Row<DB, T>[C];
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
  /**
   * 書き込む値を、読み取り時の型に変換する関数（ドライバーと列の型による変換にあたる）。
   * ColumnType<Date, string, string> のように書く型と読む型が違う列に指定する。指定しなければ
   * 書いた値がそのまま読まれるので、宣言された型と実際の値が食い違う。null は変換しない。
   */
  convert?: { [T in IdTable<DB>]?: KycastMemoryConversions<DB, T> };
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
  convert: Record<string, Record<string, (value: unknown) => unknown>>;
  record?: KycastRecordOptions;
}

/** 行が列を独自のプロパティとして持つか（"__proto__" のような名前でも継承したものを拾わない） */
function hasColumn(row: Values, column: string): boolean {
  return Object.prototype.hasOwnProperty.call(row, column);
}

/** 列の値。行が持たない列は undefined */
function field(row: Values, column: string): unknown {
  return hasColumn(row, column) ? row[column] : undefined;
}

/**
 * 行の値を複製する。Date と、Buffer を含むバイト列は同じクラスのまま複製する
 * （structuredClone は Buffer を Uint8Array に変えてしまう）。
 */
function clone<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (value instanceof Uint8Array) {
    const type = value.constructor as { from?: (bytes: Uint8Array) => Uint8Array };
    return (typeof type.from === "function" ? type.from(value) : Uint8Array.from(value)) as T;
  }
  if (Array.isArray(value)) return value.map(clone) as T;
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clone(v)])) as T;
  }
  return structuredClone(value);
}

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

/** 確定時の制約検査。idTaken は、このトランザクションが作った id をその間に別の書き込みが使ったこと */
type CommitCheck = (table: string, rows: Rows, row: Values, idTaken: boolean) => void;

/**
 * トランザクション中の状態。最初に書き込んだときにテーブルを写し、以降はその写しを読み書きする。
 * 確定時は、このトランザクションが変えた行だけをストアに反映する。
 */
class TransactionView implements View {
  readonly inTransaction = true;
  readonly #copies = new Map<string, Rows>();
  /** 最初に書き込む直前のテーブル。どの id をこのトランザクションが新しく作ったかの判定に使う */
  readonly #bases = new Map<string, Rows>();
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
    if (!this.#bases.has(table)) this.#bases.set(table, this.store.read(table));
    this.#copies.set(table, rows);
    const ids = this.#touched.get(table) ?? new Set();
    for (const id of touched) ids.add(id);
    this.#touched.set(table, ids);
  }

  /**
   * 変えた行をストアに反映する。トランザクションの外の書き込みと id や一意キーが衝突したら、
   * どのテーブルにも反映せずに投げる（データベースでは確定前に一意制約違反になる）。
   */
  commit(check: CommitCheck): void {
    this.#check();
    const results = new Map<string, Rows>();
    for (const [table, ids] of this.#touched) {
      const copy = this.#copies.get(table)!;
      const base = this.#bases.get(table)!;
      const current = this.store.read(table);
      const rows = new Map(current);
      for (const id of ids) {
        const row = copy.get(id);
        const before = base.get(id);
        // 既存の行を変えた・消したのに、その間に外で書き換えられていたら、行ごと上書きして外の変更を消してしまう
        if (before !== undefined && current.get(id) !== before) {
          throw new KycastInputError(
            `Row "${id}" in table "${table}" was changed outside this memory transaction before it committed. ` +
              "A database would make that write wait for the transaction's row lock, or deadlock when the " +
              "transaction awaits it. Do not write rows through memory.cast that a running transaction also writes."
          );
        }
        if (row) rows.set(id, row);
        // トランザクションの中で作って消した id は、外で作られた同じ id の行に触れない
        else if (before !== undefined) rows.delete(id);
      }
      for (const id of ids) {
        const row = copy.get(id);
        if (row) check(table, rows, row, !base.has(id) && current.has(id));
      }
      results.set(table, rows);
    }
    for (const [table, rows] of results) this.store.write(table, rows);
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

  /** 書き込む値を複製し、convert が指定された列を読み取り時の型にする */
  stored(input: Values): Values {
    const convert = this.ctx.convert[this.name] ?? {};
    return Object.fromEntries(
      Object.entries(input).map(([column, value]) => {
        const fn = hasColumn(convert, column) ? convert[column] : undefined;
        return [column, clone(fn && value != null ? fn(clone(value)) : value)];
      })
    );
  }

  /** 新しい行を作る（id の生成、既定値の適用、値の変換を含む） */
  newRow(method: string, input: Values): Values {
    // 代入や Object.assign は "__proto__" という列を落とすので、エントリーから組み立てる
    const defaults = Object.entries(this.ctx.defaults[this.name] ?? {})
      .filter(([column]) => field(input, column) === undefined)
      .map(([column, value]) => [column, clone(typeof value === "function" ? value() : value)]);
    const row: Values = Object.fromEntries([...defaults, ...Object.entries(this.stored(input))]);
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

  /** 必須の列と id の型を確かめる */
  checkRequired(row: Values): void {
    if (typeof row.id !== "string") {
      throw new KycastInputError(`Table "${this.name}": id must be a string in memory mode, but got ${typeof row.id}.`);
    }
    for (const column of this.ctx.constraints[this.name]?.required ?? []) {
      if (field(row, column) == null) {
        throw new KycastConstraintError(
          this.name, [column], "required",
          `Column "${column}" of table "${this.name}" is required, but the row has no value for it.`
        );
      }
    }
  }

  /** 制約を確かめる。replacing は置き換える前の行の id（新しい行なら undefined） */
  check(draft: Rows, row: Values, replacing?: string): void {
    this.checkRequired(row);
    const unique = this.ctx.constraints[this.name]?.unique ?? [];
    if (row.id !== replacing && draft.has(row.id as string)) this.duplicate(["id"], row);
    for (const entry of unique) {
      const columns = typeof entry === "string" ? [entry] : [...entry];
      if (columns.some((c) => field(row, c) == null)) continue;
      for (const other of draft.values()) {
        if (other.id === replacing || other.id === row.id) continue;
        if (columns.every((c) => sameValue(field(row, c), field(other, c)))) this.duplicate(columns, row);
      }
    }
  }

  duplicate(columns: string[], row: Values): never {
    const key = columns.map((c) => `${c}=${display(field(row, c))}`).join(", ");
    throw new KycastConstraintError(
      this.name, columns, "unique",
      `Duplicate key in table "${this.name}": a row with ${key} already exists.`
    );
  }

  insert(draft: Rows, touch: (id: string) => void, method: string, input: Values): Values {
    return this.add(draft, touch, this.newRow(method, input));
  }

  /** newRow() で作った行を追加する */
  add(draft: Rows, touch: (id: string) => void, row: Values): Values {
    this.check(draft, row);
    draft.set(row.id as string, row);
    touch(row.id as string);
    return row;
  }

  /** 変換済みの列だけを既存の行に反映する。 */
  replace(draft: Rows, touch: (id: string) => void, existing: Values, stored: Values): Values {
    const row = { ...existing, ...stored };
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

  /**
   * INSERT ... ON CONFLICT DO UPDATE と同じ順で処理する: 既定値と id を補った挿入候補を作り、
   * 必須の列を確かめてから、候補の値で競合する行を探す。競合したら入力の列だけで更新する。
   * affected を渡すと（bulkUpsert）、同じ文（500 行ごと）で既に書いた行を再び書き換える入力を拒否する。
   */
  upsertRow(
    draft: Rows,
    touch: (id: string) => void,
    method: string,
    values: Values,
    conflictColumns: readonly string[],
    updatable: readonly string[],
    affected?: Set<string>
  ): Values {
    const candidate = this.newRow(method, values);
    this.checkRequired(candidate);
    const complete = conflictColumns.every((c) => field(candidate, c) != null);
    const existing = complete
      ? [...draft.values()].find((row) => conflictColumns.every((c) => sameValue(field(row, c), field(candidate, c))))
      : undefined;
    if (existing && affected?.has(existing.id as string)) {
      throw new KycastInputError(
        `${method}() on table "${this.name}": two input rows have the same conflict key ` +
          `[${conflictColumns.join(", ")}]. Each row can be inserted or updated only once per statement (500 input rows).`
      );
    }
    const row = existing
      ? this.replace(draft, touch, existing, Object.fromEntries(updatable.map((c) => [c, field(candidate, c)])))
      : this.add(draft, touch, candidate);
    affected?.add(row.id as string);
    return row;
  }
}

function project(row: Values, columns?: readonly string[]): Values {
  if (!columns) return clone(row);
  return Object.fromEntries(columns.map((c) => [c, hasColumn(row, c) ? clone(row[c]) : null]));
}

function sortRows(rows: Values[], orderBy?: readonly { column: string; direction?: "asc" | "desc" }[]): Values[] {
  if (!orderBy?.length) return rows;
  return [...rows].sort((a, b) => {
    for (const { column, direction } of orderBy) {
      const order = compareForOrder(field(a, column), field(b, column));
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
      // 行がなくても、評価できない式や別テーブルの列は compileCondition の時点で拒否される
      const test = compileCondition(options.condition, (owner, column) => {
        if (owner !== undefined && owner !== name) {
          throw new KycastInputError(`The condition refers to "${owner}.${column}", but this reads table "${name}".`);
        }
      });
      rows = rows.filter((row) => test((_owner, column) => field(row, column) ?? null) === true);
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
      const limit = options?.limit;
      if (limit !== undefined && !(Number.isInteger(limit) && limit >= 0)) {
        // SQLite は負の値を「無制限」、PostgreSQL はエラーとして扱う。どちらかに黙って合わせない
        throw new KycastInputError(
          `find() on table "${name}": limit must be a non-negative integer, but got ${limit}. ` +
            "Omit limit to read every matching row."
        );
      }
      const limited = limit === undefined ? rows : rows.slice(0, limit);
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
        return table.replace(draft, touch, existing, table.stored(values));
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
      // SQL は 500 行ごとに1文を発行する。PostgreSQL と同じく、1文の中で同じ行を2度書き換える入力は拒否し、
      // 別の文なら後の行で更新する。失敗した文より前の文の書き込みは残る
      const results = bulkUpsertChunks(rows).flatMap((chunk) =>
        table.write((draft, touch) => {
          const affected = new Set<string>();
          return chunk.map((values) =>
            table.upsertRow(draft, touch, "bulkUpsert", values, conflictColumns, updatable, affected)
          );
        })
      );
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
      const matches = rightRows.filter((r) => sameValue(field(l, leftColumn), field(r, rightColumn)));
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
    convert: (options.convert ?? {}) as Context["convert"],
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
          view.commit((table, rows, row, idTaken) => {
            const t = new MemoryTable(table, store, ctx);
            if (idTaken) t.duplicate(["id"], row);
            t.check(rows, row, row.id as string);
          });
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

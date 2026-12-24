import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  expressionBuilder,
  sql,
  type CompiledQuery,
  type QueryExecutor,
} from "kysely";
import { KycastConstraintError, RecordNotFoundError } from "./errors.js";
import type { Outcome } from "./runner.js";

// --- 記録の形式（JSON にそのまま書ける値だけで構成する） ---

export type JoinKind = "innerJoin" | "leftJoin" | "rightJoin" | "fullJoin";

/** コールバックが何を対象に呼ばれたか */
export type KycastRecordingScope =
  | { kind: "table"; tables: string[] }
  | { kind: JoinKind; on: [string, string] }
  | { kind: "query" };

export interface KycastRecordedError {
  /** エラーのクラス名（例: "RecordNotFoundError", "DatabaseError"） */
  name: string;
  message: string;
  /** ドライバーが付与するエラーコード（例: PostgreSQL の "23505"） */
  code?: string;
  /** RecordNotFoundError と KycastConstraintError のとき */
  table?: string;
  /** RecordNotFoundError のとき */
  id?: string;
  /** KycastConstraintError のとき */
  columns?: string[];
  /** KycastConstraintError のとき */
  constraint?: "unique" | "required";
}

/** Table API と JOIN ヘルパーの呼び出し1回 */
export interface KycastRecordedTableCall {
  /** テーブル名。JOIN ヘルパーでは scope が両テーブルを表すので省略される */
  table?: string;
  method: string;
  /** 関数（condition など）は `{ $sql, parameters }` に置き換わる */
  args: unknown[];
  result?: unknown;
  error?: KycastRecordedError;
}

/** cast.query() が発行したクエリ1件 */
export interface KycastRecordedQuery {
  /** 照合キーとして使う、方言に依存しない表記の SQL（実際に DB へ送った文字列とは限らない） */
  sql: string;
  parameters: unknown[];
  /** SELECT 以外なら true */
  write: boolean;
  /** `{ rows, numAffectedRows?, ... }` */
  result?: unknown;
  error?: KycastRecordedError;
}

export type KycastRecordedCall = KycastRecordedTableCall | KycastRecordedQuery;

/** コールバック1回ぶんの記録。読んだ値・書いた内容・最終結果を含む */
export interface KycastRecording {
  kycast: "recording";
  version: 1;
  /**
   * コールバックを呼び出した順に増える番号。記録は完了した順に書かれるので、並行に動いた
   * コールバックを replay() が呼び出し順に並べ直すのに使う。この項目がない古い記録もある
   */
  seq?: number;
  name?: string;
  input?: unknown;
  scope: KycastRecordingScope;
  calls: KycastRecordedCall[];
  outcome: { result?: unknown } | { error: KycastRecordedError };
  durationMs: number;
}

export type KycastRecorder = (recording: KycastRecording) => void | Promise<void>;

export interface KycastRecordOptions {
  /** 再生するハンドラーを探すためのラベル（例: "confirmShipment"） */
  name?: string;
  /** ハンドラー自身の引数。テストから同じ引数で呼び直せるよう記録に含める */
  input?: unknown;
  /** 記録の送り先。既定は標準出力への JSON 1行 */
  write?: KycastRecorder;
}

// --- 値の変換 ---

const unserializable = () => ({ $unserializable: true });

/** 記録の失敗で DB 操作の結果を変えないよう、例外を既定値に置き換える */
function attempt<T>(fn: () => T, fallback: () => T): T {
  try {
    return fn();
  } catch {
    return fallback();
  }
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  // pg は bytea を Buffer で返す。Buffer がある環境では同じ型に戻す
  const NodeBuffer = (globalThis as { Buffer?: { from(bytes: Uint8Array): Uint8Array } }).Buffer;
  return NodeBuffer ? NodeBuffer.from(bytes) : bytes;
}

/**
 * 値を JSON に書ける形へ変換する。JSON で表せない値はタグ付きオブジェクトにする。
 * - Date → { $date }, bigint → { $bigint }, バイト列 → { $hex }, NaN/Infinity → { $number }
 * - 関数と Kysely の式 → { $sql, parameters }（引数の照合に使う。値には戻さない）
 * - undefined: オブジェクトのキーは省き、配列の要素は null にする（JSON.stringify と同じ）
 */
export function encode(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      return Number.isFinite(value) ? value : { $number: String(value) };
    case "bigint":
      return { $bigint: value.toString() };
    case "function":
      return expression(value);
    case "symbol":
      return unserializable();
  }
  if (value instanceof Date) {
    return { $date: Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString() };
  }
  if (value instanceof Uint8Array) return { $hex: toHex(value) };
  if (Array.isArray(value)) return value.map((item) => encode(item) ?? null);
  if (typeof (value as { toOperationNode?: unknown }).toOperationNode === "function") {
    return expression(value);
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const encoded = encode(item);
    // "__proto__" も通常のキーとして残す（代入だとプロトタイプの変更になり、キーが消える）
    if (encoded !== undefined) {
      Object.defineProperty(out, key, { value: encoded, enumerable: true, writable: true, configurable: true });
    }
  }
  // JSON 列の値が偶然タグと同じ形でも、復元時に取り違えないよう包む
  const keys = Object.keys(out);
  return keys.length === 1 && keys[0].startsWith("$") ? { $literal: out } : out;
}

/** encode の逆変換。記録された結果を、コールバックが受け取っていた値に戻す */
export function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value);
  if (entries.length === 1) {
    const [tag, inner] = entries[0];
    if (tag === "$date") return new Date(inner as string);
    if (tag === "$bigint") return BigInt(inner as string);
    if (tag === "$hex") return fromHex(inner as string);
    if (tag === "$number") return Number(inner);
    if (tag === "$literal") {
      return Object.fromEntries(Object.entries(inner as object).map(([k, v]) => [k, decode(v)]));
    }
  }
  return Object.fromEntries(entries.map(([k, v]) => [k, decode(v)]));
}

/** キーの順序に依存しない JSON 文字列。記録と再生の照合に使う */
export function stable(value: unknown): string | undefined {
  return JSON.stringify(value, (_key, item) =>
    typeof item === "object" && item !== null && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item
  );
}

/** 引数を照合用に変換する。末尾の省略された引数は取り除く（get(id) と get(id, undefined) を同じに扱う） */
export function describeArgs(args: readonly unknown[]): unknown[] {
  const encoded = args.map((arg) => encode(arg) ?? null);
  while (encoded.length > 0 && encoded[encoded.length - 1] === null) encoded.pop();
  return encoded;
}

/** 記録用の SQL と実際のクエリで、一度評価した条件式（または例外）を共有する。 */
function evaluateOnce(condition: unknown): unknown {
  if (typeof condition !== "function") return condition;
  let settled: { result: unknown } | { error: unknown } | undefined;
  return (...args: unknown[]) => {
    if (!settled) {
      try {
        settled = { result: condition(...args) };
      } catch (error) {
        settled = { error };
      }
    }
    if ("error" in settled) throw settled.error;
    return settled.result;
  };
}

/** find 系のオプションだけを取り出す。クラスの getter や列挙できない forUpdate も落とさない。 */
export function prepareArgs(table: string | undefined, method: string, args: unknown[]): unknown[] {
  const options = args[0];
  if (table === undefined || (method !== "find" && method !== "findOne")) return args;
  if (typeof options !== "object" || options === null) return args;

  const input = options as Record<string, unknown>;
  const { condition, forUpdate, orderBy, select } = input;
  const read = { condition: evaluateOnce(condition), forUpdate, orderBy, select };
  return [method === "find" ? { ...read, limit: input.limit } : read];
}

let cold: Kysely<any> | undefined;

/**
 * SQL の組み立てだけに使う、接続を持たない Kysely。
 * 記録時も再生時もこのコンパイラーで文字列化するので、本番の方言（SQLite / PostgreSQL / TailorDB）
 * に関係なく同じクエリは同じ文字列になる。
 */
export function coldDb(): Kysely<any> {
  return (cold ??= new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  }));
}

/** condition などの関数や Kysely の式を、比較できる SQL 断片にする */
function expression(value: unknown): unknown {
  const source = typeof value === "function" ? value(expressionBuilder()) : value;
  const compiled = sql`${source}`.compile(coldDb());
  return { $sql: compiled.sql, parameters: encode(compiled.parameters) };
}

export function describeError(error: unknown): KycastRecordedError {
  return attempt<KycastRecordedError>(
    () => {
      const e = (typeof error === "object" && error !== null ? error : {}) as {
        name?: unknown;
        code?: unknown;
        message?: unknown;
        constructor?: { name?: unknown };
      };
      // 再生時は Error に name を付けて復元するので、汎用の "Error" より name プロパティを優先する
      const className = e.constructor?.name;
      const name =
        typeof className === "string" && className !== "Object" && className !== "Error"
          ? className
          : typeof e.name === "string"
            ? e.name
            : typeof error;
      return {
        name,
        message: String(e.message ?? error),
        ...(typeof e.code === "string" || typeof e.code === "number" ? { code: String(e.code) } : {}),
        ...(error instanceof RecordNotFoundError ? { table: error.table, id: error.id } : {}),
        ...(error instanceof KycastConstraintError
          ? { table: error.table, columns: [...error.columns], constraint: error.constraint }
          : {}),
      };
    },
    () => ({ name: "Error", message: "The error could not be recorded." })
  );
}

// --- 記録 ---

function writeLine(recording: KycastRecording): void {
  console.log(JSON.stringify(recording));
}

function reportRecorderError(error: unknown): void {
  try {
    console.error("[kycast] recorder failed:", error);
  } catch {
    // 通知先が壊れている場合は諦める
  }
}

/** 記録の組み立てや送信が失敗しても、DB 操作の結果は変えない */
function deliver(write: KycastRecorder, build: () => KycastRecording): void {
  try {
    const result = write(build());
    if (typeof (result as { then?: unknown } | undefined)?.then === "function") {
      (result as Promise<void>).then(undefined, reportRecorderError);
    }
  } catch (error) {
    reportRecorderError(error);
  }
}

let lastSeq = 0;

/**
 * 呼び出し順の番号。現在時刻（マイクロ秒の桁）から始めるので、別のプロセスの記録とも
 * おおむね呼び出し順に並ぶ。同じプロセスでは、時計が戻っても必ず増える。
 */
function nextSeq(): number {
  return (lastSeq = Math.max(lastSeq + 1, Date.now() * 1000));
}

/** コールバック1回ぶんの記録を集め、結果が決まったら送り出す */
export function recordSession(options: KycastRecordOptions, scope: KycastRecordingScope) {
  const seq = nextSeq();
  const startedAt = Date.now();
  const calls: KycastRecordedCall[] = [];
  return {
    calls,
    settle(outcome: Outcome): void {
      deliver(options.write ?? writeLine, () => ({
        kycast: "recording",
        version: 1,
        seq,
        ...(options.name === undefined ? {} : { name: options.name }),
        ...(options.input === undefined ? {} : { input: encode(options.input) }),
        scope,
        calls,
        outcome:
          "error" in outcome
            ? { error: describeError(outcome.error) }
            : { result: encode(outcome.value) },
        durationMs: Date.now() - startedAt,
      }));
    },
  };
}

/** env の各メソッドを包み、引数と結果（またはエラー）を calls に残す */
export function trackCalls<Env extends object>(
  calls: KycastRecordedCall[],
  env: Env,
  table?: string
): Env {
  const tracked = Object.entries(env).map(([method, fn]) => [
    method,
    async (...input: unknown[]) => {
      const args = prepareArgs(table, method, input);
      const entry: KycastRecordedTableCall = {
        ...(table === undefined ? {} : { table }),
        method,
        args: attempt(() => describeArgs(args), () => [unserializable()]),
      };
      // 並行に呼ばれても呼び出した順に残るよう、結果を待つ前に追加する
      calls.push(entry);
      try {
        const result = await (fn as (...args: unknown[]) => Promise<unknown>)(...args);
        entry.result = attempt(() => encode(result), unserializable);
        return result;
      } catch (error) {
        entry.error = describeError(error);
        throw error;
      }
    },
  ]);
  return Object.fromEntries(tracked) as Env;
}

/**
 * cast.query() が実行したクエリと、その結果（またはエラー）を calls に残す QueryExecutor を作る。
 * プラグインの transformQuery は compile() だけでも、サブクエリの組み立てでも呼ばれるので、
 * 実際に実行されたクエリだけが通る executeQuery / stream を包む。
 */
export function recordQueries(calls: KycastRecordedCall[], executor: QueryExecutor) {
  const unfinished = new Set<KycastRecordedQuery>();

  const start = ({ query, queryId }: CompiledQuery): KycastRecordedQuery | undefined => {
    const entry = attempt<KycastRecordedQuery | undefined>(() => {
      const compiled = coldDb().getExecutor().compileQuery(query, queryId);
      return {
        sql: compiled.sql,
        parameters: encode(compiled.parameters) as unknown[],
        write: query.kind !== "SelectQueryNode",
      };
    }, () => undefined);
    // 並行に実行されても実行した順に残るよう、結果を待つ前に追加する
    if (entry) calls.push(entry);
    return entry;
  };

  const wrap = (target: QueryExecutor): QueryExecutor =>
    new Proxy(target, {
      get(_, key) {
        if (key === "executeQuery") {
          return async (...args: Parameters<QueryExecutor["executeQuery"]>) => {
            const entry = start(args[0]);
            if (entry) unfinished.add(entry);
            // finish() が確定させた後に届いた結果は、送信済みの記録に書き足さない
            const complete = (outcome: () => Partial<KycastRecordedQuery>) => {
              if (entry && unfinished.delete(entry)) Object.assign(entry, outcome());
            };
            try {
              const result = await target.executeQuery(...args);
              complete(() => ({ result: attempt(() => encode(result), unserializable) }));
              return result;
            } catch (error) {
              complete(() => ({ error: describeError(error) }));
              throw error;
            }
          };
        }
        if (key === "stream") {
          return (...args: Parameters<QueryExecutor["stream"]>) => {
            const entry = start(args[0]);
            if (entry) entry.error = { name: "Error", message: "The rows of stream() are not recorded." };
            return target.stream(...args);
          };
        }
        const value = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        // クエリビルダーの withPlugin() などが返す executor でも記録を続ける
        if (typeof key === "string" && /^with/.test(key)) {
          return (...args: unknown[]) => wrap(value.apply(target, args));
        }
        return value.bind(target);
      },
    });

  return {
    executor: wrap(executor),
    /** コールバックが await せずに終わったクエリを確定させる */
    finish(): void {
      for (const entry of unfinished) {
        entry.error = { name: "Error", message: "This query had not completed when the callback ended." };
      }
      unfinished.clear();
    },
  };
}

/**
 * ログのテキスト（1行1 JSON）から kycast の記録だけを取り出す。
 * 他の行、JSON でない行、必要な項目が欠けた記録は読み飛ばす。
 */
export function parseRecordings(text: string): KycastRecording[] {
  const recordings: KycastRecording[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    const parsed = attempt<unknown>(() => JSON.parse(trimmed), () => null);
    if (isRecording(parsed)) recordings.push(parsed);
  }
  return recordings;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");
const optional = (value: unknown, type: "string" | "number") => value === undefined || typeof value === type;

const JOIN_KINDS: readonly unknown[] = ["innerJoin", "leftJoin", "rightJoin", "fullJoin"] satisfies JoinKind[];

function isScope(scope: unknown): scope is KycastRecordingScope {
  if (!isObject(scope)) return false;
  if (scope.kind === "table") return isStrings(scope.tables) && scope.tables.length > 0;
  if (scope.kind === "query") return true;
  return JOIN_KINDS.includes(scope.kind) && isStrings(scope.on) && scope.on.length === 2;
}

/** error は省略できるが、あるなら name と message を持つ */
function hasValidError(value: Record<string, unknown>): boolean {
  const { error } = value;
  if (error === undefined) return true;
  // 古い記録には詳細情報がない。含まれている場合はエラーの復元に使う前に検査する。
  return (
    isObject(error) &&
    typeof error.name === "string" &&
    typeof error.message === "string" &&
    optional(error.code, "string") &&
    optional(error.table, "string") &&
    optional(error.id, "string") &&
    (error.columns === undefined || isStrings(error.columns)) &&
    (error.constraint === undefined || error.constraint === "unique" || error.constraint === "required")
  );
}

function isCall(call: unknown, scope: KycastRecordingScope): call is KycastRecordedCall {
  if (!isObject(call) || !hasValidError(call)) return false;
  if (scope.kind === "query") {
    return typeof call.sql === "string" && Array.isArray(call.parameters) && typeof call.write === "boolean";
  }
  if ("sql" in call || typeof call.method !== "string" || !Array.isArray(call.args)) return false;
  return scope.kind === "table"
    ? typeof call.table === "string" && scope.tables.includes(call.table)
    : call.table === undefined && call.method === "find";
}

/** 再生に使う項目がすべて揃っているか。ログの途中で切れた行や手で編集した行を、再生の前に見つける */
export function isRecording(value: unknown): value is KycastRecording {
  if (!isObject(value) || !isScope(value.scope)) return false;
  const { scope } = value;
  return (
    value.kycast === "recording" &&
    value.version === 1 &&
    optional(value.seq, "number") &&
    Array.isArray(value.calls) &&
    value.calls.every((call) => isCall(call, scope)) &&
    isObject(value.outcome) &&
    hasValidError(value.outcome)
  );
}

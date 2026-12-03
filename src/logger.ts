import type { LogEvent } from "kysely";

/** 失敗したクエリのエラー情報。既定ではメッセージを含めない（値が含まれ得るため） */
export interface KycastLogError {
  /** エラーのクラス名（例: "SqliteError", "DatabaseError"） */
  name: string;
  /** ドライバーが付与するエラーコード（例: PostgreSQL の "23505"） */
  code?: string;
  /** includeErrorMessage: true のときのみ */
  message?: string;
}

interface KycastLogEventBase {
  sql: string;
  durationMs: number;
  /** includeParameters: true のときのみ */
  parameters?: readonly unknown[];
}

export type KycastLogEvent =
  | (KycastLogEventBase & { level: "query" })
  | (KycastLogEventBase & { level: "error"; error: KycastLogError });

export type KycastLogger = (event: KycastLogEvent) => void | Promise<void>;

export interface KycastLoggerOptions {
  /** バインド値を記録する。個人情報が出力され得るので、必要な環境だけで有効にする */
  includeParameters?: boolean;
  /** 失敗したクエリのエラーメッセージを記録する。メッセージにも値が含まれ得る */
  includeErrorMessage?: boolean;
  /** ロガー自身が失敗したときの通知先。既定は console.error */
  onLoggerError?: (error: unknown) => void | Promise<void>;
}

/**
 * Kysely の `log` オプションに渡すロガーを生成する。
 *
 * table() / query() のどちらで実行されたクエリも、成功・失敗とも記録される。
 * ロガーが例外を投げても DB 操作の結果は変わらない。
 *
 * @example
 * ```ts
 * const db = new Kysely<DB>({
 *   dialect: ...,
 *   log: kycastLogger(),
 * })
 * ```
 *
 * @example カスタムロガー・バインド値を記録
 * ```ts
 * log: kycastLogger((event) => myLogger.info(event), { includeParameters: true })
 * ```
 */
export function kycastLogger(
  fn?: KycastLogger,
  options: KycastLoggerOptions = {}
): (event: LogEvent) => void {
  const logger = fn ?? defaultLogger;
  const notify = safely(options.onLoggerError ?? reportLoggerError);

  return (event: LogEvent) => {
    try {
      const result = logger(toKycastEvent(event, options));
      if (isThenable(result)) result.then(undefined, notify);
    } catch (error) {
      notify(error);
    }
  };
}

function toKycastEvent(event: LogEvent, options: KycastLoggerOptions): KycastLogEvent {
  const base: KycastLogEventBase = {
    sql: event.query.sql,
    durationMs: event.queryDurationMillis,
    ...(options.includeParameters ? { parameters: event.query.parameters } : {}),
  };
  if (event.level === "query") {
    return { level: "query", ...base };
  }
  return { level: "error", ...base, error: toLogError(event.error, options) };
}

function toLogError(error: unknown, options: KycastLoggerOptions): KycastLogError {
  const e = (typeof error === "object" && error !== null ? error : {}) as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    constructor?: { name?: unknown };
  };
  const name =
    typeof e.constructor?.name === "string" && e.constructor.name !== "Object"
      ? e.constructor.name
      : typeof e.name === "string"
        ? e.name
        : typeof error;
  return {
    name,
    ...(typeof e.code === "string" || typeof e.code === "number" ? { code: String(e.code) } : {}),
    ...(options.includeErrorMessage ? { message: String(e.message ?? error) } : {}),
  };
}

/** JSON で表現できない値を精度を落とさず文字列化する */
function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (value instanceof Uint8Array) {
    return { $hex: Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("") };
  }
  return value;
}

function defaultLogger(event: KycastLogEvent): void {
  console.log(JSON.stringify({ kycast: true, ...event }, jsonReplacer));
}

/** 通知先自身の失敗（同期例外・reject）も握りつぶし、DB 操作や未処理 rejection に波及させない */
function safely(onLoggerError: (error: unknown) => void | Promise<void>): (error: unknown) => void {
  return (error) => {
    try {
      const result = onLoggerError(error);
      if (isThenable(result)) result.then(undefined, () => {});
    } catch {
      // 通知先が壊れている場合は諦める
    }
  };
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function reportLoggerError(error: unknown): void {
  console.error("[kycast] logger failed:", error);
}

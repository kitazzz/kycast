import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type QueryResult,
} from "kysely";
import { KycastConstraintError, KycastInputError, KycastReplayError, RecordNotFoundError } from "./errors.js";
import type { Kycast } from "./kycast.js";
import {
  coldDb,
  decode,
  describeArgs,
  prepareArgs,
  describeError,
  encode,
  isRecording,
  stable,
  type JoinKind,
  type KycastRecordedCall,
  type KycastRecordedError,
  type KycastRecording,
  type KycastRecordingScope,
} from "./record.js";
import { sessionRunner, type Outcome, type Session } from "./runner.js";

const READS = new Set(["get", "getOrThrow", "find", "findOne"]);
const TABLE_METHODS = [
  "get", "getOrThrow", "find", "findOne", "create", "update", "upsert", "bulkUpsert", "delete",
];

/** 照合に使う部分だけを持つ呼び出し（結果を含まない） */
type CallHead =
  | { table?: string; method: string; args: unknown[] }
  | { sql: string; parameters: unknown[]; write: boolean };

const isWrite = (call: CallHead) => ("sql" in call ? call.write : !READS.has(call.method));

const callKey = (call: CallHead) =>
  "sql" in call
    ? stable({ sql: call.sql, parameters: call.parameters })
    : stable({ table: call.table, method: call.method, args: call.args });

function shorten(value: unknown): string {
  const text = JSON.stringify(value) ?? "undefined";
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

function callLabel(call: CallHead): string {
  if ("sql" in call) return `${call.sql} ${shorten(call.parameters)}`;
  const target = call.table === undefined ? "" : `${call.table}.`;
  return `${target}${call.method}(${call.args.map(shorten).join(", ")})`;
}

function scopeLabel(scope: KycastRecordingScope): string {
  if (scope.kind === "table") return `table(${scope.tables.map((t) => JSON.stringify(t)).join(", ")})`;
  if (scope.kind === "query") return "query()";
  return `${scope.kind}(${scope.on.map((ref) => JSON.stringify(ref)).join(", ")})`;
}

/** テーブルの並び順は env の形に影響しないので、順不同で比べる */
function scopeKey(scope: KycastRecordingScope): string | undefined {
  return stable(scope.kind === "table" ? { ...scope, tables: [...scope.tables].sort() } : scope);
}

function reviveError(recorded: KycastRecordedError): Error {
  if (recorded.name === "RecordNotFoundError" && recorded.table !== undefined && recorded.id !== undefined) {
    const node = coldDb().selectFrom(recorded.table).selectAll().toOperationNode();
    return new RecordNotFoundError(recorded.table, recorded.id, node);
  }
  // 制約の情報を持たない古い記録は、下の汎用の Error として復元する
  if (
    recorded.name === "KycastConstraintError" &&
    recorded.table !== undefined &&
    Array.isArray(recorded.columns) &&
    (recorded.constraint === "unique" || recorded.constraint === "required")
  ) {
    return new KycastConstraintError(recorded.table, [...recorded.columns], recorded.constraint, recorded.message);
  }
  if (recorded.name === "KycastInputError") return new KycastInputError(recorded.message);
  const error = new Error(recorded.message) as Error & { code?: string };
  error.name = recorded.name;
  if (recorded.code !== undefined) error.code = recorded.code;
  return error;
}

/** 記録された呼び出しの結果を、コールバックが受け取っていた形で返す（エラーなら投げる） */
function materialize(call: KycastRecordedCall): unknown {
  if (call.error) throw reviveError(call.error);
  return decode(call.result);
}

/**
 * 記録を、コールバックが呼び出された順に並べる。記録は完了した順に書かれるため、並行に動いた
 * コールバックはログの順と呼び出しの順が違う。番号のない古い記録が混ざるときは渡された順のまま使う。
 */
function inInvocationOrder(recordings: readonly KycastRecording[]): readonly KycastRecording[] {
  if (recordings.some((r) => typeof r.seq !== "number")) return recordings;
  return [...recordings].sort((a, b) => a.seq! - b.seq!);
}

/** replay() 1回ぶんの状態。記録を順に消費し、食い違いを集める */
class Replay {
  readonly mismatches: string[] = [];
  /** 記録どおりにコールバックを終わらせたエラー。run から出てきた例外がこれと同一かを判定する */
  readonly reproducedErrors = new Set<unknown>();
  #next = 0;
  readonly #pending = new Set<Promise<void>>();

  constructor(private readonly recordings: readonly KycastRecording[]) {}

  fail(message: string): never {
    this.mismatches.push(message);
    throw new KycastReplayError([message]);
  }

  open(scope: KycastRecordingScope): Session<any> {
    const recording = this.recordings[this.#next];
    if (!recording) {
      this.fail(`Unexpected ${scopeLabel(scope)}: every recorded invocation has already been replayed.`);
    }
    if (scopeKey(recording.scope) !== scopeKey(scope)) {
      this.fail(
        `Invocation differs from the recording.\n   recorded: ${scopeLabel(recording.scope)}\n   replayed: ${scopeLabel(scope)}`
      );
    }
    this.#next++;

    // 読み取りは引数ごとに記録順で返す。書き込みは記録と同じ順・同じ内容であることを確かめる
    const reads = new Map<string | undefined, KycastRecordedCall[]>();
    const writes: KycastRecordedCall[] = [];
    for (const call of recording.calls) {
      if (isWrite(call)) writes.push(call);
      else reads.set(callKey(call), [...(reads.get(callKey(call)) ?? []), call]);
    }
    let written = 0;

    const lookup = (head: CallHead): KycastRecordedCall => {
      if (!isWrite(head)) {
        const queue = reads.get(callKey(head));
        if (!queue) {
          const known = recording.calls.filter((call) => !isWrite(call)).map(callLabel);
          this.fail(
            `No recorded result for the read ${callLabel(head)}.\n   recorded reads: ` +
              (known.length ? known.slice(0, 5).join("; ") + (known.length > 5 ? "; …" : "") : "none")
          );
        }
        // 同じ読み取りを記録より多く繰り返したら、最後に記録された結果を返し続ける
        return queue.length > 1 ? queue.shift()! : queue[0];
      }
      const expected = writes[written++];
      if (!expected) {
        const ended = recording.outcome;
        this.fail(
          `Unexpected write ${callLabel(head)}: the recording has no further writes.` +
            ("error" in ended
              ? `\n   the recorded run ended with ${ended.error.name}: ${ended.error.message}`
              : "")
        );
      }
      if (callKey(expected) !== callKey(head)) {
        this.fail(
          `Write differs from the recording.\n   recorded: ${callLabel(expected)}\n   replayed: ${callLabel(head)}`
        );
      }
      return expected;
    };

    const settle = (outcome: Outcome): void => {
      // 食い違いで中断した場合は、その食い違いが原因。以降の差分は報告しない
      if ("error" in outcome && outcome.error instanceof KycastReplayError) return;
      const problems: string[] = [];
      const recorded = recording.outcome;
      if ("error" in outcome) {
        const actual = describeError(outcome.error);
        if (!("error" in recorded)) {
          problems.push(
            `The callback failed, but the recorded run succeeded.\n   replayed error: ${actual.name}: ${actual.message}`
          );
        } else if (recorded.error.name !== actual.name || recorded.error.message !== actual.message) {
          problems.push(
            `Error differs from the recording.\n   recorded: ${recorded.error.name}: ${recorded.error.message}\n   replayed: ${actual.name}: ${actual.message}`
          );
        } else {
          this.reproducedErrors.add(outcome.error);
        }
      } else if ("error" in recorded) {
        problems.push(
          `The callback succeeded, but the recorded run failed with ${recorded.error.name}: ${recorded.error.message}`
        );
      } else {
        const actual = encodeSafely(outcome.value);
        if (stable(actual) !== stable(recorded.result)) {
          problems.push(
            `Result differs from the recording.\n   recorded: ${shorten(recorded.result)}\n   replayed: ${shorten(actual)}`
          );
        }
      }
      for (const call of writes.slice(written)) {
        problems.push(`Recorded write was not performed: ${callLabel(call)}`);
      }
      this.mismatches.push(...problems);
      if (problems.length > 0 && !("error" in outcome)) throw new KycastReplayError(problems);
    };

    const env = createEnv(scope, lookup);
    let resolve!: () => void;
    const pending = new Promise<void>((done) => (resolve = done));
    this.#pending.add(pending);
    return {
      env,
      settle: (outcome) => {
        try {
          settle(outcome);
        } finally {
          this.#pending.delete(pending);
          resolve();
        }
      },
    };
  }

  /** すべての記録が再生され、食い違いがなかったことを確かめる */
  async finish(): Promise<void> {
    // Promise.all は最初の失敗で戻るが、開始済みのコールバックはまだ書き込みを行いうる。
    while (this.#pending.size > 0) await Promise.all(this.#pending);
    for (const recording of this.recordings.slice(this.#next)) {
      this.mismatches.push(`Recorded invocation was not replayed: ${scopeLabel(recording.scope)}`);
    }
    if (this.mismatches.length === 0) return;
    const names = [...new Set(this.recordings.map((r) => r.name).filter((n) => n !== undefined))];
    const title =
      names.length === 1 ? `Replay of "${names[0]}" differs from the recording` : undefined;
    throw new KycastReplayError([...new Set(this.mismatches)], title);
  }
}

function encodeSafely(value: unknown): unknown {
  try {
    return encode(value);
  } catch {
    return { $unserializable: true };
  }
}

function createEnv(scope: KycastRecordingScope, lookup: (head: CallHead) => KycastRecordedCall) {
  const methods = (names: readonly string[], table?: string) =>
    Object.fromEntries(
      names.map((method) => [
        method,
        async (...args: unknown[]) =>
          materialize(lookup({
            ...(table === undefined ? {} : { table }),
            method,
            args: describeArgs(prepareArgs(table, method, args)),
          })),
      ])
    );

  if (scope.kind === "table") {
    return scope.tables.length === 1
      ? methods(TABLE_METHODS, scope.tables[0])
      : Object.fromEntries(scope.tables.map((table) => [table, methods(TABLE_METHODS, table)]));
  }
  if (scope.kind !== "query") return methods(["find"]);

  // cast.query(): 本物のクエリビルダーを、記録から結果を返すドライバーにつなぐ。
  // executeTakeFirstOrThrow などの振る舞いは Kysely 自身のコードで再現される。
  const connection: DatabaseConnection = {
    async executeQuery<R>(compiled: CompiledQuery): Promise<QueryResult<R>> {
      const call = lookup({
        sql: compiled.sql,
        parameters: encode(compiled.parameters) as unknown[],
        write: compiled.query.kind !== "SelectQueryNode",
      });
      return { rows: [], ...(materialize(call) as object) } as QueryResult<R>;
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new KycastInputError("replay() does not support stream(). Use execute() in code you replay.");
    },
  };
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () =>
        Object.assign(new DummyDriver(), { acquireConnection: async () => connection }),
      createIntrospector: (kysely) => new PostgresIntrospector(kysely),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return {
    selectFrom: (from: any) => db.selectFrom(from),
    insertInto: (table: any) => db.insertInto(table),
    updateTable: (table: any) => db.updateTable(table),
    deleteFrom: (from: any) => db.deleteFrom(from),
  };
}

function createCast<DB>(state: Replay): Kycast<DB> {
  const join = (kind: JoinKind) => (leftRef: string, rightRef: string) =>
    sessionRunner(() => state.open({ kind, on: [leftRef, rightRef] }));
  const cast = {
    innerJoin: join("innerJoin"),
    leftJoin: join("leftJoin"),
    rightJoin: join("rightJoin"),
    fullJoin: join("fullJoin"),
    query: sessionRunner(() => state.open({ kind: "query" })),
    table(...tables: string[]) {
      if (tables.length === 0) throw new KycastInputError("table() requires at least one table name.");
      return sessionRunner(() => state.open({ kind: "table", tables }));
    },
  };
  return cast as unknown as Kycast<DB>;
}

/**
 * 記録（本番ログなど）をもとに、DB なしでコードを再生する。
 * 記録は検査治具（jig）にあたる: 読み取りを本番と同じ行に固定し、書き込みと結果を本番と照合する。
 *
 * `run` には記録から値を返す `cast` が渡される。読み取りは記録された行を返し、書き込みと
 * コールバックの結果は記録と比較される。振る舞いが記録と同じなら解決し、違えば
 * `KycastReplayError` で拒否する。記録がエラーで終わっていた場合は、同じエラーで
 * 終われば一致とみなす。コールバックの外で投げた別の例外は、そのまま呼び出し側に伝わる。
 *
 * @example
 * ```ts
 * await replay<DB>(recording, (cast) => confirmShipment(cast, orderId))
 * ```
 */
export async function replay<DB>(
  recording: KycastRecording | readonly KycastRecording[],
  run: (cast: Kycast<DB>) => unknown
): Promise<void> {
  const recordings = Array.isArray(recording) ? recording : [recording as KycastRecording];
  if (recordings.length === 0 || !recordings.every(isRecording)) {
    throw new KycastInputError(
      'replay() expects a kycast recording: an object with kycast: "recording", ' +
        "version: 1, and a complete scope, calls and outcome."
    );
  }
  const state = new Replay(inInvocationOrder(recordings));
  let failure: { error: unknown } | undefined;
  try {
    await run(createCast<DB>(state));
  } catch (error) {
    failure = { error };
  }
  await state.finish();
  // 記録どおりのエラーがそのまま run から出てきた再生は成功。run が捕まえた後に投げた別の例外は伝える
  if (failure && !state.reproducedErrors.has(failure.error)) throw failure.error;
}

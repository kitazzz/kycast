import { NoResultError } from "kysely";
import type { QueryNode } from "kysely";

/**
 * id で指定した行が存在しない。
 * Kysely の NoResultError を継承するので、`instanceof NoResultError` でも判定できる。
 */
export class RecordNotFoundError extends NoResultError {
  readonly table: string;
  readonly id: string;

  constructor(table: string, id: string, node: QueryNode) {
    super(node);
    this.name = "RecordNotFoundError";
    this.message = `Record not found in table "${table}" with id: ${id}`;
    this.table = table;
    this.id = id;
  }
}

/** SQL を発行する前に検出した、Table API への不正な入力 */
export class KycastInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KycastInputError";
  }
}

/**
 * replay() で、再生したコードの振る舞いが記録と一致しなかった。
 * `mismatches` に、食い違った点が見つかった順に入る。
 */
export class KycastReplayError extends Error {
  readonly mismatches: readonly string[];

  constructor(mismatches: readonly string[], title = "Replay differs from the recording") {
    super(`${title}:\n${mismatches.map((m, i) => `${i + 1}. ${m}`).join("\n")}`);
    this.name = "KycastReplayError";
    this.mismatches = mismatches;
  }
}

/**
 * kycastMemory() で、宣言された制約（id と unique の重複、required 列の欠落）に反する書き込みをした。
 * データベースでは一意制約違反や NOT NULL 違反にあたる。
 */
export class KycastConstraintError extends Error {
  readonly table: string;
  readonly columns: readonly string[];
  readonly constraint: "unique" | "required";

  constructor(table: string, columns: readonly string[], constraint: "unique" | "required", message: string) {
    super(message);
    this.name = "KycastConstraintError";
    this.table = table;
    this.columns = columns;
    this.constraint = constraint;
  }
}

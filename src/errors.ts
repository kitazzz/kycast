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

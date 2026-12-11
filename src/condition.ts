// kycastMemory() 用: Kysely の式（OperationNode）を、行の値に対して評価する。
// SQL の三値論理に従い、比較の結果は true / false / null（不明）になる。
import { expressionBuilder, type OperationNode } from "kysely";
import { KycastInputError } from "./errors.js";
import { encode, stable } from "./record.js";

type Truth = boolean | null;
type AnyNode = OperationNode & Record<string, any>;

/** 列の値を返す。table は "orders.status" のように書かれたときだけ渡る */
export type ResolveColumn = (table: string | undefined, column: string) => unknown;

function unsupported(what: string): never {
  throw new KycastInputError(
    `${what} is not supported in memory mode. Conditions can use comparisons, in, is, like, ` +
      `between, and, or, not, column references and values. Run this condition against a database instead.`
  );
}

/**
 * condition コールバックを、行ごとに評価できる関数にする。
 * 評価できない式は、行が1件もなくてもここで KycastInputError にする。
 * onReference は式に現れる列参照ごとに呼ばれる（参照先のテーブルの検査に使う）。
 */
export function compileCondition(
  condition: (eb: any) => { toOperationNode(): OperationNode },
  onReference: ResolveColumn = () => undefined
): (resolve: ResolveColumn) => Truth {
  const node = condition(expressionBuilder()).toOperationNode() as AnyNode;
  validate(node, onReference);
  return (resolve) => truth(evaluate(node, resolve), "A condition");
}

const LOGICAL = new Set(["not"]);
const BINARY = new Set([
  "=", "==", "!=", "<>", "<", "<=", ">", ">=", "in", "not in", "between", "not between",
  "is", "is not", "like", "not like", "ilike", "not ilike",
]);

/** 式の形だけを検査する（値に依存する検査は evaluate で行う） */
function validate(node: AnyNode, onReference: ResolveColumn): void {
  switch (node.kind) {
    case "ValueNode":
      return;
    case "ReferenceNode":
      if (node.column.kind !== "ColumnNode") unsupported(`The reference ${node.column.kind}`);
      onReference(node.table ? tableName(node.table) : undefined, node.column.column.name);
      return;
    case "ParensNode":
      return validate(node.node, onReference);
    case "AndNode":
    case "OrNode":
      validate(node.left, onReference);
      return validate(node.right, onReference);
    case "UnaryOperationNode":
      if (!LOGICAL.has(node.operator.operator)) unsupported(`The operator "${node.operator.operator}"`);
      return validate(node.operand, onReference);
    case "BinaryOperationNode": {
      const operator: string = node.operator.operator;
      if (!BINARY.has(operator)) unsupported(`The operator "${operator}"`);
      validate(node.leftOperand, onReference);
      const right: AnyNode = node.rightOperand;
      if (operator.endsWith("in") && !operator.endsWith("like")) {
        if (right.kind !== "PrimitiveValueListNode" && right.kind !== "ValueListNode") {
          unsupported(`${right.kind} as the right side of "in"`);
        }
        // Kysely は空のリストを "in ()" にし、PostgreSQL はそれを構文エラーにする
        if (right.values.length === 0) {
          throw new KycastInputError(
            `"${operator}" with an empty list fails on PostgreSQL. Handle the empty case before building the condition.`
          );
        }
        if (right.kind === "PrimitiveValueListNode") return;
        for (const value of right.values) validate(value, onReference);
        return;
      }
      if (operator.endsWith("between")) {
        if (right.kind !== "AndNode") unsupported(`${right.kind} as the range of "between"`);
        validate(right.left, onReference);
        return validate(right.right, onReference);
      }
      return validate(right, onReference);
    }
    default:
      unsupported(`${node.kind} in a condition`);
  }
}

function truth(value: unknown, where: string): Truth {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  throw new KycastInputError(`${where} must be boolean in memory mode, but got ${describe(value)}.`);
}

function and(a: Truth, b: Truth): Truth {
  if (a === false || b === false) return false;
  return a === null || b === null ? null : true;
}

function or(a: Truth, b: Truth): Truth {
  if (a === true || b === true) return true;
  return a === null || b === null ? null : false;
}

const not = (a: Truth): Truth => (a === null ? null : !a);

function tableName(node: AnyNode): string {
  const id = node.table;
  return id.schema ? `${id.schema.name}.${id.identifier.name}` : id.identifier.name;
}

function evaluate(node: AnyNode, resolve: ResolveColumn): unknown {
  switch (node.kind) {
    case "ValueNode":
      return node.value;
    case "ReferenceNode":
      if (node.column.kind !== "ColumnNode") unsupported(`The reference ${node.column.kind}`);
      return resolve(node.table ? tableName(node.table) : undefined, node.column.column.name);
    case "ParensNode":
      return evaluate(node.node, resolve);
    case "AndNode":
      return and(truth(evaluate(node.left, resolve), "and"), truth(evaluate(node.right, resolve), "and"));
    case "OrNode":
      return or(truth(evaluate(node.left, resolve), "or"), truth(evaluate(node.right, resolve), "or"));
    case "UnaryOperationNode": {
      const operator = node.operator.operator;
      if (operator !== "not") unsupported(`The operator "${operator}"`);
      return not(truth(evaluate(node.operand, resolve), "not"));
    }
    case "BinaryOperationNode":
      return binary(node.operator.operator, node.leftOperand, node.rightOperand, resolve);
    default:
      return unsupported(`${node.kind} in a condition`);
  }
}

function list(node: AnyNode, resolve: ResolveColumn): unknown[] {
  if (node.kind === "PrimitiveValueListNode") return node.values;
  if (node.kind === "ValueListNode") return node.values.map((v: AnyNode) => evaluate(v, resolve));
  return unsupported(`${node.kind} as the right side of "in"`);
}

function binary(operator: string, leftNode: AnyNode, rightNode: AnyNode, resolve: ResolveColumn): Truth {
  const left = evaluate(leftNode, resolve);
  switch (operator) {
    case "in":
    case "not in": {
      const found = within(left, list(rightNode, resolve));
      return operator === "in" ? found : not(found);
    }
    case "between":
    case "not between": {
      if (rightNode.kind !== "AndNode") unsupported(`${rightNode.kind} as the range of "between"`);
      const low = evaluate(rightNode.left, resolve);
      const high = evaluate(rightNode.right, resolve);
      const inside = and(compare(left, ">=", low), compare(left, "<=", high));
      return operator === "between" ? inside : not(inside);
    }
  }
  const right = evaluate(rightNode, resolve);
  switch (operator) {
    case "is":
    case "is not": {
      if (right !== null && typeof right !== "boolean") {
        unsupported(`"${operator}" with ${describe(right)} (use null, true or false)`);
      }
      const same = right === null ? left === null || left === undefined : left === right;
      return operator === "is" ? same : !same;
    }
    case "like":
    case "not like":
    case "ilike":
    case "not ilike": {
      if (isNull(left) || isNull(right)) return null;
      if (typeof left !== "string" || typeof right !== "string") {
        throw new KycastInputError(`"${operator}" compares strings, but got ${describe(left)} and ${describe(right)}.`);
      }
      const matched = likePattern(right, operator.endsWith("ilike")).test(left);
      return operator.startsWith("not") ? !matched : matched;
    }
    case "=":
    case "==":
    case "!=":
    case "<>":
    case "<":
    case "<=":
    case ">":
    case ">=":
      return compare(left, operator, right);
    default:
      return unsupported(`The operator "${operator}"`);
  }
}

const isNull = (value: unknown) => value === null || value === undefined;

function compare(left: unknown, operator: string, right: unknown): Truth {
  if (isNull(left) || isNull(right)) return null;
  const order = compareValues(left, right);
  switch (operator) {
    case "=":
    case "==":
      return order === 0;
    case "!=":
    case "<>":
      return order !== 0;
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    case ">":
      return order > 0;
    default:
      return order >= 0;
  }
}

/** SQL の IN: 一致があれば true、なければ候補に null があるとき null */
function within(value: unknown, candidates: readonly unknown[]): Truth {
  let result: Truth = false;
  for (const candidate of candidates) result = or(result, compare(value, "=", candidate));
  return result;
}

/** LIKE のパターンを正規表現にする。% は任意の文字列、_ は1文字、\ は次の文字をそのまま扱う */
function likePattern(pattern: string, insensitive: boolean): RegExp {
  let source = "";
  const chars = [...pattern];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch === "\\" && i + 1 < chars.length) source += escapeRegExp(chars[++i]);
    else if (ch === "%") source += "[\\s\\S]*";
    else if (ch === "_") source += "[\\s\\S]";
    else source += escapeRegExp(ch);
  }
  return new RegExp(`^${source}$`, insensitive ? "iu" : "u");
}

const escapeRegExp = (ch: string) => ch.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");

/** エラーメッセージ用の値の表記。bigint など JSON にできない値でも失敗しない */
export function display(value: unknown): string {
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value === "number") return String(value);
  try {
    return String(stable(encode(value)));
  } catch {
    return String(value);
  }
}

function describe(value: unknown): string {
  if (value instanceof Date) return "a Date";
  if (value instanceof Uint8Array) return "a byte array";
  if (value === null || value === undefined) return "null";
  return `${typeof value === "object" ? "an object" : `a ${typeof value}`} (${display(value).slice(0, 40)})`;
}

type Kind = "number" | "string" | "boolean" | "bytes" | "json";

function kindOf(value: unknown): Kind {
  switch (typeof value) {
    case "number":
    case "bigint":
      return "number";
    case "string":
      return "string";
    case "boolean":
      return "boolean";
  }
  return value instanceof Uint8Array ? "bytes" : "json";
}

function toTime(value: unknown): number {
  const time = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : NaN;
  if (Number.isNaN(time)) {
    throw new KycastInputError(`Cannot compare a Date with ${describe(value)} in memory mode.`);
  }
  return time;
}

const sign = <T>(a: T, b: T) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * 2つの値を比べる（null は呼び出し側で扱う）。
 * 数値は数値として、文字列は UTF-16 のコード単位順（データベースの照合順序とは異なりうる）、
 * Date は時刻で比べる。Date と文字列は、文字列を日時として解釈して比べる。
 * 種類の違う値どうし（数値と文字列など）は、黙って一致・不一致にせず KycastInputError にする。
 */
export function compareValues(a: unknown, b: unknown): number {
  if (a instanceof Date || b instanceof Date) return sign(toTime(a), toTime(b));
  const kind = kindOf(a);
  if (kind !== kindOf(b)) {
    throw new KycastInputError(`Cannot compare ${describe(a)} with ${describe(b)} in memory mode.`);
  }
  switch (kind) {
    case "number": {
      // PostgreSQL と同じく、NaN は自身と等しく、どの数より大きい
      const aNaN = typeof a === "number" && Number.isNaN(a);
      const bNaN = typeof b === "number" && Number.isNaN(b);
      if (aNaN || bNaN) return aNaN === bNaN ? 0 : aNaN ? 1 : -1;
      return sign(a as number, b as number);
    }
    case "string":
      return sign(a as string, b as string);
    case "boolean":
      return sign(Number(a), Number(b));
    case "bytes": {
      const x = a as Uint8Array;
      const y = b as Uint8Array;
      for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return sign(x[i], y[i]);
      return sign(x.length, y.length);
    }
    default:
      return sign(stable(encode(a)) ?? "", stable(encode(b)) ?? "");
  }
}

/** 一意制約や結合の照合に使う等価判定。null はどの値とも一致しない（SQL と同じ） */
export function sameValue(a: unknown, b: unknown): boolean {
  return compare(a, "=", b) === true;
}

/** ORDER BY の比較。PostgreSQL と同じく、昇順では null を最後、降順では最初に置く */
export function compareForOrder(a: unknown, b: unknown): number {
  if (isNull(a)) return isNull(b) ? 0 : 1;
  if (isNull(b)) return -1;
  return compareValues(a, b);
}

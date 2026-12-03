// 型レベルの契約。tsc --noEmit（pnpm typecheck）で検査される
import type { ColumnType, Generated, Kysely } from "kysely";
import { describe, expectTypeOf, it } from "vitest";
import { kycast } from "./kycast.js";
import type { TableWithId } from "./types.js";

interface DB {
  plain: { id: string; name: string };
  generated: { id: Generated<string>; name: string };
  columnType: { id: ColumnType<string, string | undefined, never>; name: string };
  numeric: { id: number; name: string };
  nullable: { id: string | null; name: string };
  noId: { key: string };
}

describe("TableWithId", () => {
  it("読み取り型が string の id を持つテーブルだけを対象にする", () => {
    expectTypeOf<TableWithId<DB>>().toEqualTypeOf<"plain" | "generated" | "columnType">();
  });

  it("対象外のテーブルは cast.table() に渡せない", () => {
    // table() は関数を返すだけで SQL は発行しない
    const cast = kycast({} as Kysely<DB>);
    cast.table("plain");
    cast.table("generated");
    // @ts-expect-error id が number
    cast.table("numeric");
    // @ts-expect-error id が nullable
    cast.table("nullable");
    // @ts-expect-error id がない
    cast.table("noId");
  });
});

// 以下は型だけを検査する。実行はしない
const t = () => kycast({} as Kysely<DB>).table("generated");

describe("戻り値の型", () => {
  it("Generated<string> の id は読み取り時 string、作成時は省略できる", () => {
    expectTypeOf<ReturnType<typeof createGenerated>>().resolves.toEqualTypeOf<{
      id: string;
      name: string;
    }>();
  });
});

const createGenerated = () => t()(({ create }) => create({ name: "a" }));

export function typeOnlyChecks() {
  // @ts-expect-error select: 存在しない列
  void t()(({ find }) => find({ select: ["nope"] }));
  // @ts-expect-error returning: 存在しない列
  void t()(({ create }) => create({ name: "a" }, { returning: ["nope"] }));
  // @ts-expect-error 呼び出し側が任意の戻り値型（旧 TResult）を指定することはできない
  void t()(({ find }) => find<{ anything: true }>());
}

describe("select / returning の型（条件分岐）", () => {
  interface Orders {
    orders: { id: string; status: string; amount: number };
  }
  const orders = () => kycast({} as Kysely<Orders>).table("orders");
  type Find<S extends readonly ("id" | "status" | "amount")[]> = Awaited<
    ReturnType<typeof findWith<S>>
  >[number];
  const findWith = <const S extends readonly ("id" | "status" | "amount")[]>(select: S) =>
    orders()(({ find }) => find({ select }));
  const createWith = <const S extends readonly ("id" | "status" | "amount")[]>(returning: S) =>
    orders()(({ create }) => create({ id: "1", status: "s", amount: 1 }, { returning }));
  let chooseId = Math.random() > 0.5;

  it("リテラルのタプルは指定した列だけ", () => {
    expectTypeOf<Find<readonly ["id", "amount"]>>().toEqualTypeOf<{ id: string; amount: number }>();
  });

  it("条件分岐で選んだタプルは、分岐ごとの型のユニオン", () => {
    const select = chooseId ? (["id"] as const) : (["amount"] as const);
    expectTypeOf<Find<typeof select>>().toEqualTypeOf<{ id: string } | { amount: number }>();
    expectTypeOf<Awaited<ReturnType<typeof createWith<typeof select>>>>().toEqualTypeOf<
      { id: string } | { amount: number }
    >();
  });

  it("要素がユニオンのタプルも、選ばれた列ごとの型のユニオン", () => {
    const select = [chooseId ? "id" : "amount"] as const;
    expectTypeOf<Find<typeof select>>().toEqualTypeOf<{ id: string } | { amount: number }>();

    const pair = [chooseId ? "id" : "amount", "status"] as const;
    expectTypeOf<Find<typeof pair>>().toEqualTypeOf<
      { id: string; status: string } | { amount: number; status: string }
    >();
  });

  it("実行時に決まる配列は、候補の列がすべて省略可能", () => {
    expectTypeOf<Find<("id" | "amount")[]>>().toEqualTypeOf<{ id?: string; amount?: number }>();
  });
});

// レビューの再現例そのもの。実行はしない
export async function reviewRepro(chooseId: boolean) {
  interface Orders {
    orders: { id: string; status: string; amount: number };
  }
  return kycast({} as Kysely<Orders>).table("orders")(async (env) => {
    const select = chooseId ? (["id"] as const) : (["amount"] as const);
    const [row] = await env.find({ select });
    // @ts-expect-error id を選んだ分岐では amount は返らない
    return row.amount.toFixed();
  });
}

describe("列数の多い select / returning", () => {
  interface Wide {
    wide: {
    id: string;
    c1: number;
    c2: number;
    c3: number;
    c4: number;
    c5: number;
    c6: number;
    c7: number;
    c8: number;
    c9: number;
    c10: number;
    c11: number;
    c12: number;
    c13: number;
    c14: number;
    c15: number;
    c16: number;
    c17: number;
    c18: number;
    c19: number;
    c20: number;
    c21: number;
    c22: number;
    c23: number;
    c24: number;
    c25: number;
    c26: number;
    c27: number;
    c28: number;
    c29: number;
    c30: number;
    c31: number;
    c32: number;
    c33: number;
    c34: number;
    c35: number;
    c36: number;
    c37: number;
    c38: number;
    c39: number;
    c40: number;
    c41: number;
    c42: number;
    c43: number;
    c44: number;
    c45: number;
    c46: number;
    c47: number;
    c48: number;
    c49: number;
    };
  }
  type WideRow = Wide["wide"];

  // レビューの再現例: id と 49 列（計 50 列）をリテラル配列で指定する
  it("固定の 50 列を指定しても型チェックが再帰上限に達しない", () => {
    const wide = () => kycast({} as Kysely<Wide>).table("wide");
    const findAll = () => wide()(({ find }) => find({ select: ["id", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10", "c11", "c12", "c13", "c14", "c15", "c16", "c17", "c18", "c19", "c20", "c21", "c22", "c23", "c24", "c25", "c26", "c27", "c28", "c29", "c30", "c31", "c32", "c33", "c34", "c35", "c36", "c37", "c38", "c39", "c40", "c41", "c42", "c43", "c44", "c45", "c46", "c47", "c48", "c49"] }));
    const createAll = (input: WideRow) =>
      wide()(({ create }) => create(input, { returning: ["id", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10", "c11", "c12", "c13", "c14", "c15", "c16", "c17", "c18", "c19", "c20", "c21", "c22", "c23", "c24", "c25", "c26", "c27", "c28", "c29", "c30", "c31", "c32", "c33", "c34", "c35", "c36", "c37", "c38", "c39", "c40", "c41", "c42", "c43", "c44", "c45", "c46", "c47", "c48", "c49"] }));

    expectTypeOf<Awaited<ReturnType<typeof findAll>>[number]>().toEqualTypeOf<WideRow>();
    expectTypeOf<Awaited<ReturnType<typeof createAll>>>().toEqualTypeOf<WideRow>();
  });
});

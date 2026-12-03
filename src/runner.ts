import type { Step } from "./types.js";

export type Runner<Env> = <T>(queryFn: (env: Env) => Promise<T>, steps?: Step<T>[]) => Promise<T>;

export function runner<Env>(env: Env): Runner<Env> {
  return async function run<T>(queryFn: (env: Env) => Promise<T>, steps: Step<T>[] = []) {
    let value = await queryFn(env);
    for (const step of steps) value = await step(value);
    return value;
  };
}

/** コールバック1回の終わり方。steps を通した後の値、または投げられたエラー */
export type Outcome = { value: unknown } | { error: unknown };

/** コールバック1回ぶんの環境。settle は結果が決まった時点で一度だけ呼ばれる */
export interface Session<Env> {
  env: Env;
  settle(outcome: Outcome): void;
}

/**
 * 呼び出しのたびに open() で専用の環境を作る runner。
 * 記録（record）と再生（replay）は、呼び出しごとの読み書きを分けて持つためにこれを使う。
 * 成功時に settle が投げた場合は、その例外が呼び出し側に伝わる（再生時の不一致の通知に使う）。
 */
export function sessionRunner<Env>(open: () => Session<Env>): Runner<Env> {
  return async function run<T>(queryFn: (env: Env) => Promise<T>, steps: Step<T>[] = []) {
    const session = open();
    let value: T;
    try {
      value = await queryFn(session.env);
      for (const step of steps) value = await step(value);
    } catch (error) {
      session.settle({ error });
      throw error;
    }
    session.settle({ value });
    return value;
  };
}

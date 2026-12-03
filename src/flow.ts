import type { Step } from "./types.js";

type AnyFlow<Env> = {
  read: (env: Env) => Promise<unknown>;
  decide: (current: unknown) => unknown;
  write: (env: Env, decision: unknown, current: unknown) => Promise<unknown>;
};

/** (queryFn, steps) 形式と { read, decide, write } 形式の共通実行部 */
export async function runFlow<Env>(
  env: Env,
  def: ((env: Env) => Promise<unknown>) | AnyFlow<Env>,
  steps: Step<any>[] = []
): Promise<unknown> {
  if (typeof def === "function") {
    // [拡張ポイント] jig: queryFn 実行前後にフック可能
    let value = await def(env);
    for (const step of steps) {
      value = await step(value);
    }
    return value;
  }

  const current = await def.read(env);
  const decision = def.decide(current);
  if (isThenable(decision)) {
    // 判定を待たずに write へ進まないよう、ここで止める
    (decision as PromiseLike<unknown>).then(undefined, () => {});
    throw new TypeError("kycast: decide() must be synchronous. Do I/O in read() or write().");
  }
  return def.write(env, decision, current);
}

function isThenable(value: unknown): boolean {
  return (
    (typeof value === "object" || typeof value === "function") &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

import type { Step } from "./types.js";

export type Runner<Env> = <T>(queryFn: (env: Env) => Promise<T>, steps?: Step<T>[]) => Promise<T>;

export function runner<Env>(env: Env): Runner<Env> {
  return async function run<T>(queryFn: (env: Env) => Promise<T>, steps: Step<T>[] = []) {
    let value = await queryFn(env);
    for (const step of steps) value = await step(value);
    return value;
  };
}

// This module can run in a browser without a DB client or the flow runner.
export type Accepted<T> = { kind: "accepted"; value: T };
export type Rejected = { kind: "rejected"; code: string; detail?: unknown };
export type Decision = Accepted<unknown> | Rejected;
export const accept = <T>(value: T): Accepted<T> => ({ kind: "accepted", value });

export function reject<C extends string>(code: C): { kind: "rejected"; code: C };
export function reject<C extends string, D>(code: C, detail: D): { kind: "rejected"; code: C; detail: D };
export function reject(code: string, detail?: unknown): Rejected {
  return detail === undefined ? { kind: "rejected", code } : { kind: "rejected", code, detail };
}

type Handler = (...args: never[]) => unknown;
export type FactsOf<F extends Handler> = Awaited<ReturnType<F>>;
export type RejectionOf<F extends Handler> = Extract<FactsOf<F>, Rejected>;
export type ValueOf<F extends Handler> = Extract<FactsOf<F>, Accepted<unknown>>["value"];

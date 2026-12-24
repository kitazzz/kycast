// Experimental API only. No import from the public package entry point.
import type { Binding, ReadTables, VersionRules, WriteTables } from "./binding.js";
import type { IdTable } from "../../src/types.js";

type Accepted<T> = { kind: "accepted"; value: T };
type Rejected = { kind: "rejected"; code: string; detail?: unknown };
type Decision = Accepted<unknown> | Rejected;
export const accept = <T>(value: T): Accepted<T> => ({ kind: "accepted", value });

export function reject<C extends string>(code: C): { kind: "rejected"; code: C };
export function reject<C extends string, D>(code: C, detail: D): { kind: "rejected"; code: C; detail: D };
export function reject(code: string, detail?: unknown): Rejected {
  return detail === undefined ? { kind: "rejected", code } : { kind: "rejected", code, detail };
}

type Kind = "read" | "decide" | "write";
type Stage = { id: string; kind: Kind };
type Run<B, Input, Value, Rejections> = {
  (db: B, input: Input): Promise<Accepted<Value> | Rejections>;
  readonly id: string;
  readonly stages: readonly Stage[];
};

type Steps<B, R, W, Input, Value, Rejections> = Run<B, Input, Value, Rejections> & {
  read<T>(id: string, load: (tables: R, value: Value) => Promise<T>): Steps<B, R, W, Input, T, Rejections>;
  decide<D extends Decision>(id: string, plan: (value: Value) => D): Planned<B, R, W, Input, D, Rejections>;
};

type Plan<D> = Extract<D, Accepted<unknown>>["value"];
type Planned<B, R, W, Input, D, Rejections> =
  Steps<B, R, W, Input, Plan<D>, Rejections | Extract<D, Rejected>> & {
    write<T>(id: string, save: (tables: W, value: Plan<D>) => Promise<T>):
      Run<B, Input, T, Rejections | Extract<D, Rejected>>;
  };

type Start<B, R, W> = {
  read<I, T>(id: string, load: (tables: R, input: I) => Promise<T>): Steps<B, R, W, I, T, never>;
  decide<I, D extends Decision>(id: string, plan: (input: I) => D): Planned<B, R, W, I, D, never>;
};

type Step = Stage & { fn: (...args: unknown[]) => unknown };

export function flowFor<DB, Rules extends VersionRules<DB>>(owner: symbol) {
  return (id: string) => {
    if (!id.trim()) throw new Error("Empty flow ID");
    return {
      table<const Names extends readonly [IdTable<DB>, ...IdTable<DB>[]]>(...names: Names) {
        type B = Binding<DB, Rules>;
        type R = ReadTables<DB, Names[number]>;
        type W = WriteTables<DB, Names[number], Rules>;

        function build(steps: readonly Step[]) {
          const last = steps[steps.length - 1]?.kind;
          const append = (kind: Kind) => (stageId: string, fn: Step["fn"]) => {
            if (!stageId.trim() || steps.some(s => s.id === stageId)) {
              throw new Error(`Invalid stage ID in ${id}: ${stageId}`);
            }
            return build([...steps, { id: stageId, kind, fn }]);
          };

          const run = (db: B, input: unknown) => {
            if (db.owner !== owner) throw new Error("Use the factory that defined this flow");
            return db.run(names, async (reads, writes) => {
              let value = input;
              for (const stage of steps) {
                if (stage.kind === "decide") {
                  const decision = stage.fn(value) as Decision;
                  if (decision?.kind === "rejected") return decision;
                  if (decision?.kind !== "accepted") {
                    throw new Error(`${id}/${stage.id} must return a synchronous decision`);
                  }
                  value = decision.value;
                } else {
                  value = await stage.fn(stage.kind === "read" ? reads : writes, value);
                }
              }
              return accept(value);
            });
          };

          const next = last === "write" ? {} : { read: append("read"), decide: append("decide") };
          if (!last) return next;
          const stages = steps.map(({ id, kind }) => ({ id, kind }));
          return Object.assign(run, { id, stages }, next, last === "decide" ? { write: append("write") } : {});
        }
        // Erase heterogeneous handlers only inside the runner. Each link above
        // carries the previous result and the union of all earlier rejections.
        return build([]) as Start<B, R, W>;
      },
    };
  };
}

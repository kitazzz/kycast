import { sql, type Insertable, type Kysely, type Updateable } from "kysely";
import { kycast, type Kycast } from "../../src/kycast.js";
import { kycastMemory, type KycastMemory } from "../../src/memory.js";
import type { ColumnOf, IdTable, KyselyDb, Row, TableEnv } from "../../src/types.js";
import type { Decision } from "./decision.js";
import { flowFor } from "./flow.js";

type NumericColumn<DB, T extends IdTable<DB>> = {
  [K in ColumnOf<DB, T>]: Row<DB, T>[K] extends number ? K : never
}[ColumnOf<DB, T>];
export type VersionRules<DB> = {
  [T in IdTable<DB>]?: { version: NumericColumn<DB, T> }
};
type Managed<R, T> = T extends keyof R ? R[T] extends { version: infer V extends string } ? V : never : never;
// Omit alone still permits a variable containing the managed column.
type Input<T, K extends string> = Omit<T, K> & { [P in K]?: never };

export type ReadTables<DB, Keys extends IdTable<DB>> = {
  [T in Keys]: Pick<TableEnv<DB, T>, "get" | "getOrThrow" | "find" | "findOne">
};
export type WriteTables<DB, Keys extends IdTable<DB>, Rules> = {
  [T in Keys]: {
    create(input: Input<Insertable<DB[T]>, Managed<Rules, T>>): Promise<Row<DB, T>>;
    update(id: string, patch: Input<Updateable<DB[T]>, Managed<Rules, T>>): Promise<Row<DB, T>>;
  }
};
export interface Binding<DB, Rules> {
  readonly owner: symbol;
  run<T extends IdTable<DB>, Result>(
    names: readonly T[],
    work: (reads: ReadTables<DB, T>, writes: WriteTables<DB, T, Rules>) => Promise<Result>
  ): Promise<Result>;
}

type Data = Record<string, unknown>;
type Helpers = {
  get: unknown;
  getOrThrow(id: string): Promise<Data>;
  find: unknown;
  findOne: unknown;
  create(row: Data): Promise<Data>;
  update(id: string, patch: Data): Promise<Data>;
};

const memoryOwner = Symbol("memoryOwner");
type Memory<DB, Rules> = Pick<KycastMemory<DB>, "rows" | "snapshot"> & {
  readonly [memoryOwner]: symbol;
  transaction<R>(fn: (tx: Binding<DB, Rules>) => Promise<R>): Promise<R>;
};
type Store<DB, Rules> = Kysely<DB> | Memory<DB, Rules>;
type AtomicOptions = { onRejection?: "rollback" | "commit" };

export interface Factory<DB, Rules extends VersionRules<DB>> {
  (tx: KyselyDb<DB>): Binding<DB, Rules>;
  flow: ReturnType<typeof flowFor<DB, Rules>>;
  memory(seed?: Parameters<typeof kycastMemory<DB>>[0]): Memory<DB, Rules>;
  atomic<R extends Decision>(
    db: Store<DB, Rules>,
    work: (tx: Binding<DB, Rules>) => Promise<R>,
    options?: AtomicOptions
  ): Promise<R>;
}

export function defineKycast<DB>() {
  return {
    tables<const Rules extends VersionRules<DB>>(
      rules: Rules & Record<Exclude<keyof Rules, IdTable<DB>>, never>
    ): Factory<DB, Rules> {
      const owner = Symbol();
      const versions = new Map<string, string>();
      for (const name of Object.keys(rules) as IdTable<DB>[]) {
        const column = (rules as VersionRules<DB>)[name]?.version;
        if (!column) throw new Error(`Missing version column for ${name}`);
        versions.set(name, column);
      }

      function bind(source: Kycast<DB>, memory: boolean): Binding<DB, Rules> {
        // Only the raw table helpers are cached by kycast. Keep configuration
        // and the narrower stage capabilities outside that shared cache.
        let tail = Promise.resolve();
        function writers(table: Helpers, column: string | undefined) {
          function check(data: Data) {
            if (column && Object.prototype.hasOwnProperty.call(data, column)) {
              throw new Error(`Managed column: ${column}`);
            }
          }
          return {
            async create(data: Data) {
              check(data);
              return table.create(column ? { ...data, [column]: 1 } : data);
            },
            async update(id: string, data: Data) {
              check(data);
              if (!column) return table.update(id, data);
              if (!memory) return table.update(id, { ...data, [column]: sql`${sql.id(column)} + 1` });
              // Serialize increments within this memory transaction, including
              // updates started together in a single write stage.
              const result = tail.then(async () => {
                const previous = (await table.getOrThrow(id))[column];
                if (typeof previous !== "number" || !Number.isSafeInteger(previous + 1)) {
                  throw new Error(`Invalid version: ${column}`);
                }
                return table.update(id, { ...data, [column]: previous + 1 });
              });
              tail = result.then(() => undefined, () => undefined);
              return result;
            },
          };
        }

        return {
          owner,
          run(names, work) {
            // v0.2.0 passes one table directly, multiple tables by name.
            const open = source.table as unknown as (...tables: readonly string[]) =>
              <R>(fn: (env: Helpers | Record<string, Helpers>) => Promise<R>) => Promise<R>;
            return open(...names)(async env => {
              const reads = Object.create(null);
              const writes = Object.create(null);
              for (const name of names) {
                const table = names.length === 1 ? env as Helpers : (env as Record<string, Helpers>)[name];
                const { get, getOrThrow, find, findOne } = table;
                reads[name] = { get, getOrThrow, find, findOne };
                writes[name] = writers(table, versions.get(name));
              }
              return work(reads, writes);
            });
          },
        };
      }

      const cast = (tx: KyselyDb<DB>) => bind(kycast(tx), false);

      async function atomic<R extends Decision>(
        db: Store<DB, Rules>,
        work: (tx: Binding<DB, Rules>) => Promise<R>,
        { onRejection = "rollback" }: AtomicOptions = {}
      ): Promise<R> {
        // Only this call's private signal can turn an exception back into a
        // business result. A failed rollback must still escape as a failure.
        let rollback: { signal: Error; result: R } | undefined;
        async function run(tx: Binding<DB, Rules>) {
          const result = await work(tx);
          if (result?.kind === "accepted" && "value" in result) return result;
          if (result?.kind !== "rejected" || typeof result.code !== "string") {
            throw new TypeError("atomic must return an accepted or rejected result");
          }
          if (onRejection === "commit") return result;
          rollback = { signal: new Error("Rollback on rejection"), result };
          throw rollback.signal;
        }

        try {
          if (memoryOwner in db) {
            if (db[memoryOwner] !== owner) throw new Error("Use memory from the same factory");
            return await db.transaction(run);
          }
          if (db.isTransaction) throw new Error("atomic needs a database, not an open transaction");
          return await db.transaction().execute(tx => run(cast(tx)));
        } catch (error) {
          if (rollback && error === rollback.signal) return rollback.result;
          throw error;
        }
      }

      return Object.assign(cast, {
        atomic,
        flow: flowFor<DB, Rules>(owner),
        memory(seed?: Parameters<typeof kycastMemory<DB>>[0]) {
          const memory = kycastMemory<DB>(seed);
          return {
            [memoryOwner]: owner,
            rows: memory.rows,
            snapshot: memory.snapshot,
            transaction<R>(fn: (tx: Binding<DB, Rules>) => Promise<R>) {
              return memory.transaction(tx => fn(bind(tx, true)));
            },
          };
        },
      });
    },
  };
}

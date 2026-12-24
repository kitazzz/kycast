import { sql, type Insertable, type Kysely, type Updateable } from "kysely";
import { kycast, type Kycast } from "./kycast.js";
import { kycastMemory, type KycastMemory } from "./memory.js";
import type { ColumnOf, IdTable, KyselyDb, Row, TableEnv } from "./types.js";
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
type Guard = { expect: { version: number } };
export class WriteConflict extends Error {
  constructor(readonly table: string, readonly id: string, readonly expected: number) {
    super(`Write conflict on ${table}/${id} at version ${expected}`);
  }
}

export type WriteTables<DB, Keys extends IdTable<DB>, Rules> = {
  [T in Keys]: {
    create(input: Input<Insertable<DB[T]>, Managed<Rules, T>>): Promise<Row<DB, T>>;
    update(id: string, patch: Input<Updateable<DB[T]>, Managed<Rules, T>>,
      guard?: T extends keyof Rules ? Guard : never): Promise<Row<DB, T>>;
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
  get(id: string): Promise<Data | null>;
  getOrThrow(id: string): Promise<Data>;
  find: unknown;
  findOne: unknown;
  create(row: Data): Promise<Data>;
  update(id: string, patch: Data): Promise<Data>;
};

export class StaleRead extends Error {
  constructor(readonly table: string, readonly id: string, readonly expected: number, readonly actual: number) {
    super(`Version changed while rereading ${table}/${id}: ${expected} → ${actual}`);
  }
}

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

      function bind(source: Kycast<DB>, db?: KyselyDb<DB>): Binding<DB, Rules> {
        // Only the raw table helpers are cached by kycast. Keep configuration
        // and the narrower stage capabilities outside that shared cache.
        let tail = Promise.resolve();
        let running = false;
        const observations = new Map<string, Map<string, number>>();
        function helpers(name: string, table: Helpers) {
          const column = versions.get(name);
          const seen = observations.get(name) ?? new Map<string, number>();
          observations.set(name, seen);

          function observe(method: "get" | "getOrThrow" | "find" | "findOne") {
            const load = table[method] as (...args: unknown[]) => Promise<Data | Data[] | null>;
            return async (...args: unknown[]) => {
              const options = method === "find" || method === "findOne"
                ? args[0] as { select?: readonly string[] } | undefined
                : undefined;
              const selected = column && options?.select;
              // A version declaration opts the table into fetching guard metadata.
              const result = selected
                ? await load({ ...options, select: [...new Set([...selected, "id", column])] })
                : await load(...args);
              if (column) {
                for (const row of Array.isArray(result) ? result : result ? [result] : []) {
                  const version = row[column];
                  if (typeof row.id !== "string" || typeof version !== "number" || !Number.isSafeInteger(version)) {
                    throw new Error(`Read id and ${column} on ${name}`);
                  }
                  const prior = seen.get(row.id);
                  if (prior !== undefined && prior !== version) throw new StaleRead(name, row.id, prior, version);
                  seen.set(row.id, version);
                }
              }
              if (!selected) return result;
              const project = (row: Data) => Object.fromEntries(selected.map(key => [key, row[key]]));
              return Array.isArray(result) ? result.map(project) : result && project(result);
            };
          }
          function check(data: Data) {
            if (column && Object.prototype.hasOwnProperty.call(data, column)) {
              throw new Error(`Managed column: ${column}`);
            }
          }
          const writes = {
            async create(data: Data) {
              check(data);
              return table.create(column ? { ...data, [column]: 1 } : data);
            },
            async update(id: string, data: Data, guard?: Guard) {
              check(data);
              if (!column) {
                if (guard !== undefined) throw new Error("No managed version column");
                return table.update(id, data);
              }
              if (db && !db.isTransaction) throw new Error("Use a transaction for versioned updates");
              const prior = seen.get(id);
              const expected = guard === undefined ? prior : guard?.expect?.version;
              if (typeof expected !== "number" || !Number.isSafeInteger(expected) ||
                  !Number.isSafeInteger(expected + 1)) {
                throw new Error(`Read ${name}/${id} first or supply an expected version`);
              }
              if (prior !== undefined && prior !== expected) throw new WriteConflict(name, id, prior);
              // Consume the observation. A second plan needs a fresh read.
              seen.delete(id);
              if (db) {
                const sqlDb = db as unknown as Kysely<Record<string, Data>>;
                const row = await sqlDb.updateTable(name)
                  .set({ ...data, [column]: sql`${sql.id(column)} + 1` })
                  .where("id", "=", id).where(column, "=", expected)
                  .returningAll().executeTakeFirst();
                if (!row) throw new WriteConflict(name, id, expected);
                return row;
              }
              const result = tail.then(async () => {
                const current = await table.get(id);
                if (current?.[column] !== expected) throw new WriteConflict(name, id, expected);
                return table.update(id, { ...data, [column]: expected + 1 });
              });
              tail = result.then(() => undefined, () => undefined);
              return result;
            },
          };
          const reads = {
            get: observe("get"), getOrThrow: observe("getOrThrow"),
            find: observe("find"), findOne: observe("findOne"),
          };
          return { reads, writes };
        }

        return {
          owner,
          async run(names, work) {
            if (running) throw new Error("Run flows sequentially on the same binding");
            running = true;
            // v0.2.0 passes one table directly, multiple tables by name.
            const open = source.table as unknown as (...tables: readonly string[]) =>
              <R>(fn: (env: Helpers | Record<string, Helpers>) => Promise<R>) => Promise<R>;
            try {
              return await open(...names)(async env => {
                const reads = Object.create(null);
                const writes = Object.create(null);
                for (const name of names) {
                  const table = names.length === 1 ? env as Helpers : (env as Record<string, Helpers>)[name];
                  const scoped = helpers(name, table);
                  reads[name] = scoped.reads;
                  writes[name] = scoped.writes;
                }
                return work(reads, writes);
              });
            } finally {
              running = false;
            }
          },
        };
      }

      const cast = (tx: KyselyDb<DB>) => bind(kycast(tx), tx);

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
              return memory.transaction(tx => fn(bind(tx)));
            },
          };
        },
      });
    },
  };
}

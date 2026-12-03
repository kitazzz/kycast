# kycast

A thin [Kysely](https://kysely.dev/) wrapper that puts database I/O and business decisions in separate, clearly named places.

## Motivation

Suppose confirming an order adds a 10% reservation fee. A customer can preview the amount before confirming. Both operations use the same pricing rule, but only confirmation should update the order.

```ts
const orders = cast.table("orders")
const reservationAmount = (amount: number) => Math.round(amount * 1.1)

// Preview: read the amount and return an estimate to the caller.
const estimate = await orders(
  async ({ getOrThrow }) => (await getOrThrow(orderId)).amount,
  [reservationAmount],
)

// Confirm: decide what to save, then pass that decision to update().
function reserve(order: Order) {
  if (order.status !== "PENDING") throw new Error("Cannot reserve")
  return { status: "RESERVED", amount: reservationAmount(order.amount) }
}

const reserved = await orders({
  read: ({ getOrThrow }) => getOrThrow(orderId),
  decide: reserve,
  write: ({ update }, patch) => update(orderId, patch),
})
```

In the preview, the final step's return value becomes `estimate`. In the confirmation, `decide` returns the patch that `write` saves, and `reserved` receives the updated database row. If the order is already reserved, `decide` throws before the update. For orders that can change between the read and the write, see [Concurrent requests](#concurrent-requests).

### Design principles

- **I/O lives in callbacks** — `read` and `write` (or `queryFn`) receive the database environment; `decide` and `steps` do not. Reviewers know where to look for side effects. This is a convention: a closure can still reach outside, so keep `decide` pure yourself.
- **Decisions are synchronous** — `decide` must return a value, not a Promise. kycast rejects an async `decide` both at compile time and at runtime.
- **No magic** — kycast does not manage transactions, retries or locking. Bring your own transaction and pass it in.
- **Two levels of access** — `cast.table()` for everyday CRUD; `cast.query()` as an escape hatch with the full Kysely query builder.
- **Observable** — `kycastLogger()` records every query and every failed query in a structured format.

## Requirements

- Kysely `>=0.28.0 <0.30.0` (peer dependency)
- TypeScript 5.0 or later
- `cast.table()` uses `RETURNING` and `ON CONFLICT`. It is tested on **SQLite** and **PostgreSQL** (via PGlite). MySQL is **not supported** by the Table API; `cast.query()` works with any Kysely dialect.

## Installation

> kycast is not yet published to npm. Install it from GitHub. The package is built on your machine by its `prepare` script during install.

```sh
pnpm add github:kitazzz/kycast kysely
```

**pnpm users:** recent pnpm versions refuse to run a Git dependency's build script until you allow it, and stop with `ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`. Copy the entry pnpm prints into `pnpm-workspace.yaml` and install again:

```yaml
allowBuilds:
  "kycast@https://codeload.github.com/kitazzz/kycast/tar.gz/<commit sha>": true
```

The entry names a specific commit, so update it whenever you move kycast to another commit. Verified with pnpm 10.5.2 (no allowlist needed) and 12.21.0 (allowlist needed); other package managers have not been tested.

## Setup

```ts
import { Kysely, PostgresDialect } from "kysely"
import { kycast, kycastLogger } from "kycast"
import { Pool } from "pg"

const db = new Kysely<DB>({
  dialect: new PostgresDialect({ pool: new Pool({ ... }) }),
  log: kycastLogger(),  // one JSON line per query
})

const cast = kycast(db)
```

## Usage

`const orders = cast.table("orders")` synchronously returns a reusable function scoped to the orders table. Creating it runs no SQL. Use `await` when calling `orders(...)` to get the result.

| What you want to do | Call | Result |
| --- | --- | --- |
| Run a database operation, such as fetching one order | `orders(queryFn)` | The value returned by `queryFn` |
| Transform a query result, such as calculating a price preview | `orders(queryFn, [step1, step2])` | Each step receives the previous value. The caller receives the last one. |
| Decide what to save based on the current order | `orders({ read, decide, write })` | `write` receives the decision. The caller receives the value returned by `write`. |

### read → decide → write

Use the object form when a write depends on what you read.

```ts
const reserved = await cast.table("orders")({
  read:   ({ getOrThrow }) => getOrThrow(orderId),
  decide: reserve,                                   // (order) => patch
  write:  ({ update }, patch, order) => update(order.id, patch),
})
```

- `read(env)` — load what the decision needs.
- `decide(current)` — synchronous and pure. Throw to reject; return what to save.
- `write(env, decision, current)` — persist the decision. Its return value is the result.

The types of `current`, `decision` and the result are inferred separately.

#### Concurrent requests

Another request can change the row between `read` and `write`: two reservations can both read `PENDING`, or someone can change `amount` that `reserve` used to compute the new total. Make the write conditional on **every column the decision used**, and treat "0 rows updated" as a conflict. `cast.query()` accepts the same object form with the full query builder:

```ts
const reserved = await cast.query({
  read: ({ selectFrom }) =>
    selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirstOrThrow(),
  decide: reserve,
  write: async ({ updateTable }, patch, current) => {
    const row = await updateTable("orders")
      .set(patch)
      .where("id", "=", orderId)
      // still what decide() saw?
      .where("status", "=", current.status)
      .where("amount", "=", current.amount)
      .returningAll()
      .executeTakeFirst()
    if (!row) throw new Error(`Order ${orderId} was changed by another request`)
    return row
  },
})
```

Only one of two concurrent reservations succeeds, and a reservation fails instead of overwriting an amount changed after it was read. When a decision depends on many columns, a `version` or `updatedAt` column that every write checks and bumps is simpler than listing them all.

### Fetch and transform

The function form runs a query, then applies `steps` to the result in order. kycast returns the final value to the caller. Saving a value requires an explicit write.

```ts
const toResponse = (order: Order): Order => ({ ...order, status: order.status.toLowerCase() })

const order = await cast.table("orders")(
  ({ getOrThrow }) => getOrThrow(orderId),
  [toResponse],
)
```

Each step has the type `Step<T> = (value: T) => T | Promise<T>`, so every step returns the same type as the query. To change the shape of the result, map it after the call:

```ts
const order = await cast.table("orders")(({ getOrThrow }) => getOrThrow(orderId))
const view = { ...order, displayName: `Order #${order.id}` }
```

### Table API

High-level CRUD scoped to one table. The table must have an `id` column whose selected type is `string` (`Generated<string>` is fine).

```ts
const orders = cast.table("orders")

await orders(({ get }) => get(id))                 // Row | null
await orders(({ getOrThrow }) => getOrThrow(id))   // Row, or RecordNotFoundError

await orders(({ find }) => find({
  condition: (eb) => eb("status", "=", "PENDING"),
  orderBy: [{ column: "createdAt", direction: "desc" }],
  limit: 10,
  select: ["id", "status"],                        // result type: { id: string; status: string }[]
}))

await orders(({ findOne }) => findOne({
  condition: (eb) => eb("userId", "=", userId),
  orderBy: [{ column: "createdAt", direction: "desc" }],  // omit = no guaranteed order
}))

await orders(({ create }) => create({ id, status: "PENDING", amount: 1000 }))
await orders(({ update }) => update(id, { status: "RESERVED" }))   // RecordNotFoundError if missing
await orders(({ upsert }) => upsert({ id, status: "DONE", amount: 1000 }))
await orders(({ bulkUpsert }) => bulkUpsert(records))
await orders(({ delete: del }) => del(id))         // idempotent
```

`create`, `update`, `upsert` and `bulkUpsert` accept `{ returning: [...] }`, which narrows the result type in the same way as `select`.

#### Rules worth knowing

| Method | Behavior |
|--------|----------|
| `getOrThrow`, `update` | Throw `RecordNotFoundError` when the id does not exist. It extends Kysely's `NoResultError`. |
| `delete` | Succeeds whether or not the row exists. |
| `findOne` | Adds `LIMIT 1`. Without `orderBy`, which matching row you get is unspecified. |
| `upsert`, `bulkUpsert` | Columns set to `undefined` count as unspecified and keep their existing value on conflict. Input with no column besides the conflict columns throws `KycastInputError` before any SQL is sent. |
| `bulkUpsert` | Every row must specify the same set of columns; otherwise it throws `KycastInputError` before any SQL is sent. Rows are sent in chunks of 500. To roll back all chunks together, run it inside a transaction. |

### Query API (escape hatch)

Use `cast.query()` for JOINs, aggregations and anything else the Table API does not cover.

```ts
const rows = await cast.query(({ selectFrom }) =>
  selectFrom("orders")
    .innerJoin("users", "users.id", "orders.userId")
    .selectAll("orders")
    .select("users.name")
    .where("orders.status", "=", "PENDING")
    .execute(),
)
```

Available in the environment: `selectFrom`, `insertInto`, `updateTable`, `deleteFrom`.

### Transactions

kycast does not manage transactions. Create one and pass it to `kycast()`.

```ts
await db.transaction().execute(async (tx) => {
  const cast = kycast(tx)

  const order = await cast.table("orders")({
    read:   ({ getOrThrow }) => getOrThrow(orderId),
    decide: reserve,
    write:  ({ update }, patch) => update(orderId, patch),
  })

  await cast.table("payments")(({ create }) =>
    create({ id: paymentId, orderId: order.id, amount: order.amount }),
  )
})
```

## Logging

`kycastLogger()` plugs into Kysely's `log` option and records queries from both `cast.table()` and `cast.query()`, as well as failed queries.

```json
{ "kycast": true, "level": "query", "sql": "select * from \"orders\" where \"id\" = $1", "durationMs": 3 }
{ "kycast": true, "level": "error", "sql": "insert into ...", "durationMs": 1, "error": { "name": "DatabaseError", "code": "23505" } }
```

By default it records **no bound values and no error messages**, because both can contain personal data. Opt in where you need them:

```ts
log: kycastLogger(undefined, {
  includeParameters: true,    // adds "parameters"; bigint is written as { "$bigint": "..." }
  includeErrorMessage: true,  // adds error.message
})
```

Send events to your own logger:

```ts
log: kycastLogger((event) => myLogger.info(event))
```

A logger that throws or rejects never changes the outcome of the query: successful queries still succeed and failed queries still reject with the original database error. Logger failures go to `console.error`, or to `onLoggerError` if you pass one.

The log does not contain result rows, because Kysely's `log` hook does not receive them. Recording results for regression testing (jig) is planned separately.

## API reference

### `kycast(db)`

`db` is a `Kysely<DB>` or a `Transaction<DB>`. Returns `{ table, query }`.

### `cast.table(name)`

Returns a function with two call forms:

```ts
(queryFn: (env: TableEnv) => Promise<T>, steps?: Step<T>[]) => Promise<T>
({ read, decide, write }: Flow<TableEnv, R, P, W>) => Promise<W>
```

| Method | Signature |
|--------|-----------|
| `get` | `(id) => Promise<Row \| null>` |
| `getOrThrow` | `(id) => Promise<Row>` |
| `find` | `(options?) => Promise<Row[]>` |
| `findOne` | `(options) => Promise<Row \| null>` |
| `create` | `(input, { returning? }?) => Promise<Row>` |
| `update` | `(id, data, { returning? }?) => Promise<Row>` |
| `upsert` | `(input, { returning?, conflictColumns? }?) => Promise<Row>` |
| `bulkUpsert` | `(inputs, { returning?, conflictColumns? }?) => Promise<Row[]>` |
| `delete` | `(id) => Promise<void>` |

`Row` narrows to the columns given in `select` / `returning`.

### `cast.query()`

Same two call forms as `cast.table(name)`, with `QueryEnv` (`selectFrom`, `insertInto`, `updateTable`, `deleteFrom`) as the environment.

### `kycastLogger(fn?, options?)`

| Option | Default | |
|--------|---------|---|
| `includeParameters` | `false` | Record bound values |
| `includeErrorMessage` | `false` | Record `error.message` for failed queries |
| `onLoggerError` | `console.error` | Called when `fn` throws or rejects |

### Errors

| Class | When |
|-------|------|
| `RecordNotFoundError` | `getOrThrow` / `update` with an unknown id. Extends Kysely's `NoResultError`; has `table` and `id`. |
| `KycastInputError` | Invalid `upsert` / `bulkUpsert` input, detected before SQL is sent. |

## Development

```sh
pnpm install
pnpm test:run        # tests on SQLite and PostgreSQL (PGlite)
pnpm typecheck       # includes type-level tests
pnpm build           # CJS + ESM
pnpm check:package   # pack, then install into clean ESM/CJS projects and type-check
```

See [CHANGELOG.md](./CHANGELOG.md) for breaking changes.

## License

MIT

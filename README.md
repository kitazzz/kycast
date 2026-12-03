# kycast

A thin [Kysely](https://kysely.dev/) wrapper that puts database I/O and business decisions in separate, clearly named places.

## Motivation

Suppose an AI coding agent adds a “Ship order” button and a batch job that ships eligible orders. Both work for the example order. In review, you still need to answer two questions: *Which orders should ship?* and *Can the customer go on credit hold between the check and the update?* When queries, conditions and writes are scattered across handlers, you have to trace each path to answer either question.

With kycast, the server-side handler can name the tables it uses in one callback. Put the shipping policy in a plain function so a reviewer can check the rule from its inputs and expected results. The browser can share that function for a preview; the server reads the current records and checks again when it commits a shipment.

```ts
type ShippingFacts = { orderStatus: string; creditHold: boolean }

function canShip({ orderStatus, creditHold }: ShippingFacts) {
  return orderStatus === "APPROVED" && !creditHold
}
```

### Test the shipping rule with plain values

```ts
expect(canShip({ orderStatus: "APPROVED", creditHold: false })).toBe(true)
expect(canShip({ orderStatus: "APPROVED", creditHold: true })).toBe(false)
expect(canShip({ orderStatus: "PENDING", creditHold: false })).toBe(false)
```

Ask the person who owns the shipping rule whether the expected results are right and which cases are missing. A database integration test can check that the handler reads the right customer and holds the locks through the update.

### What to review in an AI-generated change

| Where to look | What to check | Who checks it |
| --- | --- | --- |
| `canShip` and its examples | Do the expected outcomes match the shipping policy? | Reviewer and domain expert |
| `table("orders", "customers")` and its callback | Are these the right tables and rows? Are both inputs locked when confirming? | Reviewer |
| Typed table and column references, projected fields and outer joins | Does each referenced field exist on the inferred result? Has the caller handled a missing joined row? | TypeScript with strict null checks |
| A table read requesting `forUpdate` | Was the helper created with a transaction? | kycast raises `KycastInputError` before sending SQL if it was not. |

The callback gives reviewers a place to look for I/O. Its table list describes the helpers it supplies. A closure can still call an outer `db` or another service, so check for those calls in review. Teams that keep database imports in a dedicated module can also enforce that import boundary with an ESLint rule.

### Confirm a shipment while the decision is still valid

An order can be cancelled or a customer put on credit hold after the screen shows that shipping is allowed. At confirmation, read and lock both rows in the same transaction, check the policy, then record the shipment. This example uses PostgreSQL and assumes that the order's status column accepts `SHIPPED`.

```ts
const shipped = await db.transaction().execute((tx) =>
  kycast(tx).table("orders", "customers")(async ({ orders, customers }) => {
    const order = await orders.getOrThrow(orderId, { forUpdate: true })
    const customer = await customers.getOrThrow(order.customerId, { forUpdate: true })

    if (!canShip({ orderStatus: order.status, creditHold: customer.creditHold })) {
      throw new Error(`Order ${order.id} cannot ship`)
    }
    return orders.update(order.id, { status: "SHIPPED" })
  }),
)
```

Each read issues a separate `SELECT ... FOR UPDATE`. Once acquired, each lock holds until the transaction ends, so a competing change to either row waits. Two shipments for different orders of the same customer both request an exclusive lock on that customer row. The second waits there until the first transaction ends. Acquire locks in a consistent order across handlers (order first, then customer here) to reduce the risk of deadlocks.

PostgreSQL also accepts a locking SELECT in autocommit mode, but its implicit transaction ends with that statement. A later update is then outside the lock's protection. The kycast table helpers catch this mistake: requesting `forUpdate` outside a transaction raises `KycastInputError` before any SQL is sent. [PostgreSQL transactions](https://www.postgresql.org/docs/current/tutorial-transactions.html) · [Row-level locks](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS)

For a screen preview, omit the locks and call the same policy with the values you read. To fetch both tables in a single SQL statement, use a [join helper](#joining-two-tables). A left join returns `null` for the customer when there is no match.

### Keep billing changes at the boundary

If billing replaces its credit-hold flag with several review statuses, translate them into `ShippingFacts.creditHold` where the callback reads the customer. As long as the shipping rule stays the same, its function and tests can stay the same too. This translation serves the same purpose as an anti-corruption layer between bounded contexts in DDD.

### When kycast fits

In domain-driven design (DDD), a policy or domain service can express the same rule and use the same value-based tests. When aggregates protect invariants across state transitions, loading and saving them through repositories gives those rules a natural home.

For table-oriented CRUD, repositories that mostly forward reads and copy fields into entities give a reviewer more generated code to inspect. kycast lets the handler gather the inputs and commit the decision directly, with typed helpers for each named table.

### Design principles

- **Testable business rules** — Fetch the inputs in a database callback and pass them to ordinary functions. Test those functions with plain values.
- **Explicit transactions and locks** — The caller starts the transaction and controls retries. Pass the transaction to kycast and request row locks on individual table reads with `forUpdate`. A locking read outside a transaction raises `KycastInputError`.
- **Two levels of access** — `cast.table()` for everyday CRUD; `cast.query()` as an escape hatch with the full Kysely query builder.
- **Observable** — `kycastLogger()` records every query and every failed query in a structured format.

## Requirements

- Kysely `>=0.28.0 <0.30.0` (peer dependency)
- TypeScript 5.0 or later

## Supported databases

| Database | Table and join helpers | Table reads with `forUpdate` | Verification |
| --- | --- | --- | --- |
| SQLite | CRUD and all four joins. Use SQLite 3.39+ for RIGHT and FULL joins. | Unsupported | SQLite through better-sqlite3 |
| PostgreSQL | CRUD and all four joins | Supported | PostgreSQL through PGlite in-process. A standalone server connection via pg is outside the current test suite. |
| TailorDB | CRUD and all four joins with an explicit projection. Upserts take one conflict column. | Supported by the SQL proxy syntax | Official TailorDB dialect with a PGlite-backed client. Hosted SQL proxy and workspace permissions are unverified. |

For TailorDB, see [connection setup and examples](#tailordb). Other Kysely dialects can use `cast.query()` with the SQL features their database supports. The Table API requires `RETURNING` and `ON CONFLICT` and does not support MySQL.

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

### TailorDB

Inside a Tailor Platform Function, pass the typed Kysely instance from your SDK-generated `getDB` helper and select the TailorDB dialect rules. Use your project's generated module path, namespace and TailorDB type names.

```ts
import { getDB } from "../generated/tailordb"
import { kycast } from "kycast"

const db = getDB("tailordb")
const cast = kycast(db, { dialect: "tailordb" })
const rows = await cast.leftJoin("Order.customerId", "Customer.id")(({ find }) =>
  find({ select: { Order: ["id"], Customer: ["name"] } })
)
```

Table CRUD, multi-table reads and the four equality joins use the supplied Kysely connection. For transactions, pass the transaction to `kycast(tx, { dialect: "tailordb" })`. Join helpers require an explicit `select` so they can build the nested result without querying PostgreSQL catalogs. For `upsert` and `bulkUpsert`, specify a single conflict column: the ID (default) or a TailorDB unique field. The proxy enforces the caller’s permissions, including read permission for returned records. Queries passed to `cast.query()` must use the SQL subset supported by TailorDB. [TailorDB SQL reference](https://docs.tailor.tech/guides/function/accessing-tailordb.html)

The local integration tests exercise the official TailorDB Kysely dialect with a PGlite-backed client implementing the Function runtime's query protocol. Hosted SQL proxy behavior and workspace permissions require a TailorDB workspace to verify.

## Usage

`const orders = cast.table("orders")` synchronously returns a reusable function scoped to the orders table. Creating it runs no SQL. Use `await` when calling `orders(...)` to get the result.

| What you want to do | Call | Result |
| --- | --- | --- |
| Run a database operation, such as fetching one order | `orders(queryFn)` | The value returned by `queryFn` |
| Transform a query result, such as calculating a price preview | `orders(queryFn, [step1, step2])` | Each step receives the previous value. The caller receives the last one. |

### Previewing and saving an order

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

const reserved = await orders(async ({ getOrThrow, update }) => {
  const order = await getOrThrow(orderId)
  return update(order.id, reserve(order))
})
```

In the preview, the final step's return value becomes `estimate`. For confirmation, the same rule runs inside `reserve`, an ordinary function you can test with an order object. If it throws, the callback stops before calling `update`. For orders that can change between the read and the write, see [Concurrent requests](#concurrent-requests).

### Concurrent requests

Another request can change the row between `read` and `write`: two reservations can both read `PENDING`, or someone can change `amount` that `reserve` used to compute the new total. Make the write conditional on **every column the decision used**, and treat "0 rows updated" as a conflict. `cast.query()` provides the query builder for conditional updates:

```ts
const reserved = await cast.query(async ({ selectFrom, updateTable }) => {
  const current = await selectFrom("orders").selectAll().where("id", "=", orderId).executeTakeFirstOrThrow()
  const patch = reserve(current)
  const row = await updateTable("orders")
    .set(patch)
    .where("id", "=", orderId)
    .where("status", "=", current.status)
    .where("amount", "=", current.amount)
    .returningAll()
    .executeTakeFirst()
  if (!row) throw new Error(`Order ${orderId} was changed by another request`)
  return row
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

### Joining two tables

Pass the two columns to compare for equality. Both tables must have a string `id`, as in the Table API. Select the fields for each table separately to keep columns with the same name distinct.

```ts
const rows = await cast.leftJoin("orders.customerId", "customers.id")(
  ({ find }) => find({ select: { orders: ["id", "status"], customers: ["id", "name"] } })
)
// Each row has { orders: { id, status }, customers: { id, name } | null }
```

| Method | Rows included | Missing side in the result |
| --- | --- | --- |
| `innerJoin` | Matching pairs | Both sides are present |
| `leftJoin` | Matching pairs and unmatched left rows | Right side can be `null` |
| `rightJoin` | Matching pairs and unmatched right rows | Left side can be `null` |
| `fullJoin` | Matching pairs and unmatched rows from either table | Either side can be `null` |

`rightJoin` and `fullJoin` need database support: MySQL has no `FULL JOIN`, and SQLite supports `RIGHT JOIN` and `FULL JOIN` only from 3.39. On those databases the query fails with a SQL error.

An explicit `select` executes one joined query. Only the tables named in `select` appear in each result. Calling `find()` without `select` reads database column metadata once per `db` instance and returns all columns from both tables. It throws `KycastInputError` and asks for an explicit `select` when:

- the Kysely instance has plugins (such as `CamelCasePlugin` or `WithSchemaPlugin`), because metadata uses database names, not the names the plugin maps to
- a table name exists in several schemas; use a schema-qualified reference such as `"public.orders.id"` or an explicit `select`

Metadata is cached per `db` instance, so restart the process (or create a new `Kysely`) after changing the schema at runtime. Use `cast.query()` for aliases, self-joins, composite conditions, or additional filters.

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

### Lock rows before updating them

On PostgreSQL and TailorDB, pass `{ forUpdate: true }` to a table read inside a transaction. The read issues `SELECT ... FOR UPDATE`. A competing update of the same row waits until the transaction commits or rolls back.

```ts
await db.transaction().execute(async (tx) => {
  const orders = kycast(tx).table("orders")
  const order = await orders(({ getOrThrow }) => getOrThrow(orderId, { forUpdate: true }))
  const patch = reserve(order)
  return orders(({ update }) => update(order.id, patch))
})
```

`get` and `getOrThrow` take the option after the ID. For `find` and `findOne`, include it alongside `condition`, `select`, or `orderBy`. A locking read outside a transaction raises `KycastInputError`. SQLite does not support this SQL clause. With `cast.query()`, use Kysely’s native `.forUpdate()` on the select builder.

### Transactions

kycast does not manage transactions. Create one and pass it to `kycast()`.

```ts
await db.transaction().execute(async (tx) => {
  const cast = kycast(tx)

  const order = await cast.table("orders")(async ({ getOrThrow, update }) => {
    const current = await getOrThrow(orderId)
    return update(current.id, reserve(current))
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

`db` is a `Kysely<DB>` or a `Transaction<DB>`. Provides `table`, `query`, and the four [join helpers](#joining-two-tables).

### `cast.table(name)`

Returns a function that accepts a query callback and optional steps.

```ts
(queryFn: (env: TableEnv) => Promise<T>, steps?: Step<T>[]) => Promise<T>
```

| Method | Signature |
|--------|-----------|
| `get` | `(id, options?) => Promise<Row \| null>` |
| `getOrThrow` | `(id, options?) => Promise<Row>` |
| `find` | `(options?) => Promise<Row[]>` |
| `findOne` | `(options) => Promise<Row \| null>` |
| `create` | `(input, { returning? }?) => Promise<Row>` |
| `update` | `(id, data, { returning? }?) => Promise<Row>` |
| `upsert` | `(input, { returning?, conflictColumns? }?) => Promise<Row>` |
| `bulkUpsert` | `(inputs, { returning?, conflictColumns? }?) => Promise<Row[]>` |
| `delete` | `(id) => Promise<void>` |

`Row` narrows to the columns given in `select` / `returning`.

### `cast.query()`

Same callback and optional steps as `cast.table(name)`, with `QueryEnv` (`selectFrom`, `insertInto`, `updateTable`, `deleteFrom`) as the environment.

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

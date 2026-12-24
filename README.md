# kycast

A thin [Kysely](https://kysely.dev/) wrapper that puts database I/O and business decisions in separate, clearly named places.

## Flow API

The Flow API on this branch lets you declare named reads, decisions and
writes. The example assumes an existing `stocks` table with string IDs,
integer stock counts and a non-null integer `version` initialized on insert.

```ts
import { defineKycast } from "kycast"
import { accept, reject } from "kycast/decision"

const cast = defineKycast<DB>().tables({ stocks: { version: "version" } })

const reserve = cast.flow("reserveStock").table("stocks")
  .read("load", async ({ stocks }, id: string) => {
    const row = await stocks.findOne({
      select: ["available"],
      condition: eb => eb("id", "=", id),
    })
    return { id, row }
  })
  .decide("plan", ({ id, row }) =>
    row && row.available > 0
      ? accept({ id, available: row.available - 1 })
      : reject("NoStock")
  )
  .write("save", ({ stocks }, { id, available }) =>
    stocks.update(id, { available })
  )

const result = await cast.atomic(db, tx => reserve(tx, "east"))
```

The binding adds the ID and version to a managed read when needed and
returns the requested projection to the flow. A managed update checks and
increments the observed version in the same SQL statement. Every writer
must advance that version. When submitting work based on an earlier
preview, pass its expected version explicitly. A stale observation or
failed guard should abort the transaction. Start any retry with fresh facts.

Reuse the binding for sequential flows inside one transaction. `atomic`
rolls back if the final result is a business rejection. Decision functions
used by both the server and the browser can import from `kycast/decision`.
The [verification ADR](docs/adr/0002-flow-composition.md) describes the
guard and transaction rules.

## Motivation

Suppose an AI coding agent adds a “Ship order” button and a batch job that ships eligible orders. Both work for the example order. In review, you still need to answer two questions: *Which orders should ship?* and *Can the customer go on credit hold between the check and the update?* When queries, conditions and writes are scattered across handlers, you have to trace each path to answer either question.

kycast gives each answer one place in the code. The shipping policy is a plain function, so a reviewer can check the rule from its inputs and expected results. The handler names the tables it uses and does all of its reads and writes in one callback. The browser can share the policy function for a preview; the server reads the current records and checks again when it commits a shipment.

```ts
type ShippingFacts = { orderStatus: string; creditHold: boolean }

function canShip({ orderStatus, creditHold }: ShippingFacts) {
  return orderStatus === "APPROVED" && !creditHold
}
```

### Confirm a shipment while the decision is still valid

An order can be cancelled or a customer put on credit hold after the screen shows that shipping is allowed. At confirmation, read and lock both rows in the same transaction, check the policy, then record the shipment. This example uses PostgreSQL and assumes that the order's status column accepts `SHIPPED`.

```ts
import { kycast, type Kycast } from "kycast"

const confirmShipment = (cast: Kycast<DB>, orderId: string) =>
  cast.table("orders", "customers")(async ({ orders, customers }) => {
    const order = await orders.getOrThrow(orderId, { forUpdate: true })
    const customer = await customers.getOrThrow(order.customerId, { forUpdate: true })

    if (!canShip({ orderStatus: order.status, creditHold: customer.creditHold })) {
      throw new Error(`Order ${order.id} cannot ship`)
    }
    return orders.update(order.id, { status: "SHIPPED" })
  })

const shipped = await db.transaction().execute((tx) => confirmShipment(kycast(tx), orderId))
```

The handler receives `cast` as an argument. The screen and the batch job call the same function, each in its own transaction, and a test can [replay it without a database](#replay-production-decisions-against-a-change).

Each read issues a separate `SELECT ... FOR UPDATE`. Once acquired, each lock holds until the transaction ends, so a competing change to either row waits. Two shipments for different orders of the same customer both request an exclusive lock on that customer row. The second waits there until the first transaction ends. Acquire locks in a consistent order across handlers (order first, then customer here) to reduce the risk of deadlocks.

PostgreSQL also accepts a locking SELECT in autocommit mode, but its implicit transaction ends with that statement. A later update is then outside the lock's protection. The kycast table helpers catch this mistake: requesting `forUpdate` outside a transaction raises `KycastInputError` before any SQL is sent. [PostgreSQL transactions](https://www.postgresql.org/docs/current/tutorial-transactions.html) · [Row-level locks](https://www.postgresql.org/docs/current/explicit-locking.html#LOCKING-ROWS)

For a screen preview, omit the locks and call the same policy with the values you read. To fetch both tables in a single SQL statement, use a [join helper](#joining-two-tables). A left join returns `null` for the customer when there is no match.

### Test the shipping rule with plain values

```ts
expect(canShip({ orderStatus: "APPROVED", creditHold: false })).toBe(true)
expect(canShip({ orderStatus: "APPROVED", creditHold: true })).toBe(false)
expect(canShip({ orderStatus: "PENDING", creditHold: false })).toBe(false)
```

Ask the person who owns the shipping rule whether the expected results are right and which cases are missing. To run the handler itself on a few test rows, in a unit test or in a browser preview, use the [in-memory mode](#in-memory-mode). A database integration test can check that the handler reads the right customer and holds the locks through the update.

### Replay production decisions against a change

Value tests cover the cases someone thought of. Production has already decided many real ones, and each of them can become a jig.

On a factory floor, a test jig holds a part in a fixed position, applies known inputs and checks what comes out. A kycast recording does the same for a handler. It fixes the rows the handler reads to the ones production read, and it checks every write and the final result against what production did.

With recording on, kycast writes one JSON log line per callback: the rows it read, what it wrote and how it ended.

```ts
const cast = kycast(tx, { record: { name: "confirmShipment", input: { orderId } } })
```

This line is an order that production refused to ship because the customer was on credit hold:

```json
{
  "kycast": "recording", "version": 1, "seq": 1735000000000000,
  "name": "confirmShipment", "input": { "orderId": "o2" },
  "scope": { "kind": "table", "tables": ["orders", "customers"] },
  "calls": [
    { "table": "orders", "method": "getOrThrow", "args": ["o2", { "forUpdate": true }],
      "result": { "id": "o2", "customerId": "c9", "status": "APPROVED" } },
    { "table": "customers", "method": "getOrThrow", "args": ["c9", { "forUpdate": true }],
      "result": { "id": "c9", "creditHold": true } }
  ],
  "outcome": { "error": { "name": "Error", "message": "Order o2 cannot ship" } },
  "durationMs": 1
}
```

Save a sample of those lines in a file. Each line is a jig: a test puts the current code into it, without a database.

```ts
import { readFileSync } from "node:fs"
import { parseRecordings, replay } from "kycast"

const decisions = parseRecordings(readFileSync("jigs/shipments.jsonl", "utf8"))

it.each(decisions)("decides like production: order $input.orderId", async (recording) => {
  const { orderId } = recording.input as { orderId: string }
  await replay<DB>(recording, (cast) => confirmShipment(cast, orderId))
})
```

`replay` answers each read with the recorded rows, then compares every write and the final result with the recording. If a change drops the credit-hold check, the order above fails the test:

```text
KycastReplayError: Replay of "confirmShipment" differs from the recording:
1. Unexpected write orders.update("o2", {"status":"SHIPPED"}): the recording has no further writes.
   the recorded run ended with Error: Order o2 cannot ship
```

When a change is meant to alter the policy, the failing cases are the real orders it affects. Review that list with the person who owns the rule, then record new jigs. [Recording and replay](#recording-and-replay) describes what a recording contains and where replay stops.

### What to review in an AI-generated change

| Where to look | What to check | Who checks it |
| --- | --- | --- |
| `canShip` and its examples | Do the expected outcomes match the shipping policy? | Reviewer and domain expert |
| `table("orders", "customers")` and its callback | Are these the right tables and rows? Are both inputs locked when confirming? | Reviewer |
| Typed table and column references, projected fields and outer joins | Does each referenced field exist on the inferred result? Has the caller handled a missing joined row? | TypeScript with strict null checks |
| A table read requesting `forUpdate` | Was the helper created with a transaction? | kycast raises `KycastInputError` before sending SQL if it was not. |
| Jigs recorded from production | Does the change read, write and decide as production did? | `replay()` in CI. The reviewer reads only the differences. |

The callback gives reviewers a place to look for I/O. Its table list describes the helpers it supplies. A closure can still call an outer `db` or another service, so check for those calls in review. Teams that keep database imports in a dedicated module can also enforce that import boundary with an ESLint rule.

### Keep billing changes at the boundary

If billing replaces its credit-hold flag with several review statuses, translate them into `ShippingFacts.creditHold` where the callback reads the customer. As long as the shipping rule stays the same, its function and tests can stay the same too. This translation serves the same purpose as an anti-corruption layer between bounded contexts in DDD.

### When kycast fits

In domain-driven design (DDD), a policy or domain service can express the same rule and use the same value-based tests. When aggregates protect invariants across state transitions, loading and saving them through repositories gives those rules a natural home.

For table-oriented CRUD, repositories that mostly forward reads and copy fields into entities give a reviewer more generated code to inspect. kycast lets the handler gather the inputs and commit the decision directly, with typed helpers for each named table.

### Design principles

- **Testable business rules** — Fetch the inputs in a database callback and pass them to ordinary functions. Test those functions with plain values.
- **Explicit transactions and locks** — The caller starts the transaction and controls retries. Pass the transaction to kycast and request row locks on individual table reads with `forUpdate`. A locking read outside a transaction raises `KycastInputError`.
- **Two levels of access** — `cast.table()` for everyday CRUD; `cast.query()` as an escape hatch with the full Kysely query builder.
- **Observable** — `kycastLogger()` records every query and every failed query in a structured format, without values by default.
- **Jigs from production** — `record` logs what each callback read, wrote and returned. `replay()` uses each log line as a test jig: it holds your code to the same inputs and checks that it decides the same way.
- **Runs without a database** — `kycastMemory()` backs the same `cast` with rows in memory, so unit tests and browser previews run the production handler unchanged.

## Requirements

- Kysely `>=0.28.0 <0.30.0` (peer dependency)
- TypeScript 5.0 or later

## Supported databases

| Database | Table and join helpers | Table reads with `forUpdate` | Verification |
| --- | --- | --- | --- |
| SQLite | CRUD and all four joins. Use SQLite 3.39+ for RIGHT and FULL joins. | Unsupported | SQLite through better-sqlite3 |
| PostgreSQL | CRUD and all four joins | Supported | PGlite in-process for CRUD and joins. CI also checks row locks on PostgreSQL 17 using independent pg connections. |
| TailorDB | CRUD and all four joins with an explicit projection. Upserts take one conflict column. | Supported by the SQL proxy syntax | Official TailorDB dialect with a PGlite-backed client. Hosted SQL proxy and workspace permissions are unverified. |
| In memory (`kycastMemory`) | CRUD and all four joins. No `cast.query()`. | Accepted inside `memory.transaction()`; `KycastInputError` outside | The same contract tests as SQLite and PGlite |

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

Another request can change the row between the read and the write: two reservations can both read `PENDING`, or someone can change the `amount` that `reserve` used to compute the new total. On PostgreSQL and TailorDB you can [lock the rows you read](#lock-rows-before-updating-them). On SQLite, or when you prefer not to hold locks, make the write conditional on **every column the decision used**, and treat "0 rows updated" as a conflict. `cast.query()` provides the query builder for conditional updates:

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
| `bulkUpsert` | Every row must specify the same set of columns; otherwise it throws `KycastInputError` before any SQL is sent. Rows are sent in chunks of 500, one statement each. PostgreSQL rejects two rows with the same conflict key in one statement; when they fall into different chunks, the later row updates the earlier one. Do not rely on either: remove duplicates before the call. To roll back all chunks together, run it inside a transaction. |

### Query API (escape hatch)

Use `cast.query()` for aggregations, conditional updates, joins beyond the four equality helpers and anything else the Table API does not cover.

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

The log does not contain result rows, because Kysely's `log` hook does not receive them. To capture the rows each callback read and wrote, and replay them in tests, use [recording](#recording-and-replay).

## Recording and replay

`kycastLogger()` tells you which SQL ran. A recording tells you what a callback decided: the rows it read, the writes it made and the value or error it ended with. `replay()` uses a recording as a jig for your code: it holds the reads to the recorded rows and checks that a change still writes and decides the same way.

### Record

```ts
const cast = kycast(tx, {
  record: {
    name: "confirmShipment",                       // label for finding the handler to replay
    input: { orderId },                            // the handler's own arguments
    write: (recording) => logger.info(recording),  // default: one JSON line on stdout
  },
})
```

Every call of a `cast.table(...)`, join or `cast.query()` callback produces one recording when it settles. All three options are optional: `record: {}` writes unnamed recordings to stdout. Create the `kycast` instance per request, as you already do for a transaction, so that `input` describes that request. To sample, pass `record` for only some requests.

| Field | Content |
| --- | --- |
| `seq` | A number that increases in the order the callbacks were called. Recordings are written when callbacks finish, so concurrent ones can appear in a different order in the log. |
| `name`, `input` | The values you passed to `record` |
| `scope` | The tables or the join the callback was created for |
| `calls` | Each helper call in order: table, method, arguments, and the returned rows or the error |
| `outcome` | The callback's return value after `steps`, or the `name` and `message` of its error |
| `durationMs` | Time from the start of the callback until it settled |

Values that JSON cannot represent are written as tagged objects and restored on replay: `Date` as `{ "$date": "..." }`, `bigint` as `{ "$bigint": "..." }`, byte arrays as `{ "$hex": "..." }`. A `condition` callback is recorded as the SQL fragment it builds, such as `{ "$sql": "\"status\" = $1", "parameters": ["PENDING"] }`.

**Recordings contain row data.** `kycastLogger()` leaves values out by default; a recording cannot, because replay needs them. Enable `record` only where your data policy allows those rows in logs. If you strip columns in `write`, strip only columns that no decision reads, or the replay will decide differently.

A recorder that throws or rejects never changes the outcome of the callback. The failure goes to `console.error`.

### Replay

```ts
await replay<DB>(recording, (cast) => confirmShipment(cast, orderId))
```

`replay(recording, run)` calls `run` with a `cast` that never touches a database. It resolves when the code behaves as recorded and rejects with `KycastReplayError` when it does not.

| What the code does | How replay treats it |
| --- | --- |
| Reads: `get`, `getOrThrow`, `find`, `findOne`, a join's `find`, a `SELECT` in `cast.query()` | Returns the recorded result for the same table, method and arguments. The order of reads does not matter, and a read the code no longer makes is ignored. A read that was never recorded is a mismatch. |
| Writes: `create`, `update`, `upsert`, `bulkUpsert`, `delete`, other statements in `cast.query()` | Must match the recorded writes in order and in content. Each returns its recorded result. A missing, extra or different write is a mismatch. |
| Return value or error | Must equal the recorded outcome. A recording that ended in an error replays successfully when the callback fails with the same error name and message. If the handler catches that error and throws a different one outside the callback, `replay()` rejects with the new error. |

`KycastReplayError.mismatches` lists each difference, with the recorded and the replayed call side by side:

```text
Write differs from the recording.
   recorded: orders.update("o1", {"status":"SHIPPED"})
   replayed: orders.update("o1", {"status":"DISPATCHED"})
```

Errors in a recording are thrown again during replay. `RecordNotFoundError`, `KycastInputError` and `KycastConstraintError` keep their class and fields. Other errors become an `Error` with the recorded `name`, `message` and `code`.

A handler that runs several callbacks produces several recordings. Pass them as an array; `replay()` sorts them by `seq`, the order in which the callbacks were called. That also covers callbacks that ran concurrently, such as with `Promise.all`, as long as the handler calls them in the same order every time. If one callback rejects early, `replay()` waits for the other callbacks that have already started and checks their writes and outcomes too. If any recording has no `seq` because an earlier version wrote it, the array order is used. Put a request ID in `input` to group them.

```ts
await replay<DB>([orderRecording, paymentRecording], (cast) => checkout(cast, input))
```

### Where replay stops

A jig is cut for one part and checks only what is clamped into it. Replay has the same limits.

- **Only database access through `cast` is replayed.** A handler that closes over another `db`, calls another service or reads the clock still does that for real.
- **Values generated inside the handler differ on every run.** A write that contains a new UUID or the current time never matches its recording. Generate such values in the caller, pass them to the handler and include them in `input`.
- **A read that production never made has no recorded rows.** If a change needs a new table or a different condition, replay reports the missing read. Record a new jig after the change ships.
- **A removed read is not a mismatch, even one with `forUpdate`.** If a change deletes the locking read of the customer and its credit-hold check, the recording of an accepted shipment still passes. The recording of a rejected shipment fails, because the changed code now writes. Keep recordings of both outcomes, and review locks in the code: a passing replay does not show that a row is still locked. Changing `forUpdate` on a read that remains is reported, because its arguments differ.
- **`cast.query()` is recorded per SQL statement.** The SQL is written in a dialect-neutral spelling used only for matching, with its parameters. Rewriting a query makes its recording unusable even when the rows would be the same. Only executed queries are recorded: `compile()` alone leaves no entry. `stream()` cannot be replayed, and its rows are not recorded.

Table API and join recordings name helper calls, not SQL. They keep working when kycast changes the SQL it generates, and a recording made on PostgreSQL or TailorDB replays in a test with no database at all.

## In-memory mode

`kycastMemory()` returns a `Kycast<DB>` backed by rows in memory. A handler that takes `cast` runs unchanged in a unit test, or in a browser tab or Web Worker where an editor tries an AI-written flow on test data. It needs no database, no driver and no Node.js API.

```ts
import { kycastMemory } from "kycast"

const memory = kycastMemory<DB>({
  orders: [{ id: "o1", customerId: "c1", status: "APPROVED" }],
  customers: [{ id: "c1", creditHold: false }],
})

const shipped = await memory.transaction((cast) => confirmShipment(cast, "o1"))

memory.rows("orders") // [{ id: "o1", customerId: "c1", status: "SHIPPED" }]
```

Mistakes that a database would reject fail here too, before the code reaches one:

- `forUpdate` on `memory.cast`, outside `memory.transaction()`, raises `KycastInputError`. `confirmShipment(memory.cast, "o1")` fails just as `confirmShipment(kycast(db), "o1")` does.
- `getOrThrow` and `update` with an unknown id raise `RecordNotFoundError` with `table` and `id`.
- A callback of `memory.transaction()` that throws leaves no writes behind.
- With `dialect: "tailordb"`, the [TailorDB](#tailordb) rules for upserts and joins apply.
- A condition that the memory mode cannot evaluate raises `KycastInputError` instead of matching or skipping rows silently.

| Member | |
| --- | --- |
| `cast` | Helpers outside a transaction. Each write applies immediately. |
| `transaction(fn)` | Runs `fn` with its own `cast`. Its writes become visible when `fn` resolves and are discarded if it throws. Transactions run one at a time. |
| `rows(table)` | Copies of the table's rows, in insertion order |
| `snapshot()` | Copies of every table that has rows, to show what a run changed |
| `seed(table, rows)` | Inserts rows, or replaces them by id, for test setup. Seeds are not recorded. |

| Option | |
| --- | --- |
| `dialect: "tailordb"` | Apply the same input rules as `kycast(db, { dialect: "tailordb" })` |
| `generateId: () => string` | Called when `create`, `upsert` or `seed` has no `id`. Without it, a missing id raises `KycastInputError`. TailorDB generates UUIDs, so `() => crypto.randomUUID()` matches it. |
| `constraints: { [table]: { unique?, required? } }` | Columns to keep unique (an array of columns for a composite key) and columns that cannot be null. A violation raises `KycastConstraintError`. Without this option only `id` is unique. |
| `defaults: { [table]: { [column]: value \| () => value } }` | Values for omitted columns, like a column `DEFAULT` |
| `convert: { [table]: { [column]: (value) => value } }` | Turns a written value into the type that reads return, as a driver does. Needed for [columns whose insert and select types differ](#columns-with-different-insert-and-select-types). |
| `record` | Write [recordings](#recording-and-replay) in the same format as `kycast(db, { record })`, so a decision made on test data can become a jig |

### What the memory mode emulates

| Area | Behavior |
| --- | --- |
| Conditions | `=`, `<>`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not in`, `is`, `is not`, `like`, `not like`, `ilike`, `not ilike`, `between`, `eb.and`, `eb.or`, `eb.not`, column references and values. SQL null semantics apply: `eb("a", "=", null)` matches nothing; use `"is"`. Subqueries, `exists`, functions and raw `sql` raise `KycastInputError`, even on an empty table. So does `in` or `not in` with an empty list, which PostgreSQL rejects. |
| Comparisons | Numbers numerically (`NaN` equals itself and sorts above every number, as in PostgreSQL), `Date` by time (an ISO string compared with a `Date` is parsed), strings by UTF-16 code unit. Database collations can order strings differently. Comparing values of different types, such as a number and a string, raises `KycastInputError`. |
| Order | `orderBy` places nulls last in ascending order and first in descending order, as PostgreSQL does. Without `orderBy`, rows come in insertion order; as with SQL, do not rely on it. `limit` must be a non-negative integer: SQLite reads a negative limit as "no limit" and PostgreSQL rejects it, so memory mode raises `KycastInputError`. |
| Rows | Returned rows are copies: changing them, the input you passed to `create`, or an object returned by a `defaults` factory does not change stored rows. `Date` values and byte arrays, including Node's `Buffer`, keep their class. A column you omit and that has no `defaults` entry is missing from the stored row, not `null`. |
| `bulkUpsert` | Split into the same chunks of 500 rows as on a database. Two rows with the same conflict key in one chunk raise `KycastInputError`, as PostgreSQL does (SQLite accepts them); in different chunks the later row updates the earlier one. Outside a transaction, chunks before a failing one stay stored. |
| Joins | Equality on the two references, with `null` for the missing side of outer joins. Without `select`, both full rows are returned. |
| `cast.query()` | Raises `KycastInputError`. |
| Transactions | Each transaction reads its own writes. Code outside it sees them only after commit. If a write outside the transaction took the same `id` or unique key in the meantime, the commit raises `KycastConstraintError` and applies nothing. If it changed or deleted a row that the transaction also wrote, the commit raises `KycastInputError` and applies nothing: a database would make that write wait for the transaction's row lock. `forUpdate` takes no lock: a write through `memory.cast` between a locking read and the transaction's first write to that table is not detected, and the transaction overwrites it. Do not call `memory.transaction()` inside another one: it waits for the first to finish, which never happens. |

### Columns with different insert and select types

Memory mode has no schema at run time, so a read returns the value that was written. For a column such as `ColumnType<Date, string, string>`, TypeScript says `Date` but the row holds the string, and `row.at.getTime()` throws. Pass `convert` for those columns:

```ts
const memory = kycastMemory<DB>(
  { visits: [{ id: "1", at: "2026-01-01T00:00:00Z" }] },
  { convert: { visits: { at: (value) => new Date(value) } } },
)
```

It applies to `seed` and to every write. `null` and `defaults` values are stored without conversion.

Use a database when the test is about the database: lock waits and deadlocks, constraints you have not declared (foreign keys, check constraints, column types), collation, SQL functions, generated defaults and `cast.query()`. In Node, PGlite runs PostgreSQL in-process for those tests.

## API reference

### `kycast(db, options?)`

`db` is a `Kysely<DB>` or a `Transaction<DB>`. Provides `table`, `query`, and the four [join helpers](#joining-two-tables). `Kycast<DB>` is the type of the returned object; use it for handlers that take `cast` as an argument.

| Option | |
|--------|---|
| `dialect: "tailordb"` | Apply the [TailorDB](#tailordb) rules for joins and upserts |
| `record: { name?, input?, write? }` | Write a [recording](#recording-and-replay) for every callback |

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

### `cast.innerJoin(left, right)`, `leftJoin`, `rightJoin`, `fullJoin`

`left` and `right` are `"table.column"` references to compare for equality. Returns a function with the same callback and optional steps as `cast.table(name)`. The environment has one method:

| Method | Signature |
|--------|-----------|
| `find` | `({ select: { [table]: columns } }?) => Promise<{ [table]: Row \| null }[]>` |

### `kycastMemory(initial?, options?)`

`initial` maps table names to rows. Returns `{ cast, transaction, rows, seed, snapshot }`; see [In-memory mode](#in-memory-mode) for the members and options. `cast` and the `cast` passed to `transaction()` are `Kycast<DB>`.

### `replay(recordings, run)`

`recordings` is one `KycastRecording` or an array of them. `run` receives a `Kycast<DB>` backed by the recordings. Returns `Promise<void>`; rejects with `KycastReplayError` on a mismatch.

### `parseRecordings(text)`

Returns the recordings found in log text with one JSON object per line. Lines that are not kycast recordings, or that lack a field replay needs, are skipped. `replay()` raises `KycastInputError` for such a recording.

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
| `KycastInputError` | Input that kycast rejects before any SQL is sent: invalid `upsert` / `bulkUpsert` rows, `forUpdate` outside a transaction, an unknown table in a join `select`. In memory mode, also a condition it cannot evaluate and `cast.query()`. |
| `KycastReplayError` | `replay()` found a difference between the code and the recording; has `mismatches`. |
| `KycastConstraintError` | `kycastMemory()` only: a write breaks `id` uniqueness or a declared `unique` / `required` constraint. Has `table`, `columns` and `constraint` (`"unique"` or `"required"`). |

## Development

```sh
pnpm install
pnpm test:run        # tests on SQLite, PostgreSQL (PGlite) and the in-memory mode
KYCAST_PG_URL=postgres://... pnpm test:run   # use a test database where the lock test can create and drop its own table
pnpm typecheck       # includes type-level tests
pnpm build           # CJS + ESM
pnpm check:package   # pack, then install into clean ESM/CJS projects and type-check
```

See [CHANGELOG.md](./CHANGELOG.md) for breaking changes.

For the proposed v1 scope and release criteria, see [ADR 0001 — Make TypeScript flows verifiable in review](./docs/adr/0001-v1-verification.md).

## License

MIT

# Can three operations express a real order?

This working experiment for [ADR 0001](../../docs/adr/0001-v1-verification.md)
lives outside the package. [ADR 0002](../../docs/adr/0002-flow-composition.md)
records the proposed contract. Read the [flows](./orders.ts), the
[decisions](./policy.ts) and the [facts each decision receives](./reads.ts).

## Compare the same checkout

The stock check passes for 30 units. The buyer has a quota of 25. Both
callbacks return `QuotaExceeded` with `{ shortBy: 5 }`. Only one undoes
the earlier write.

```ts
// Recommended. The caller chooses one transaction for both flows.
return cast.atomic(db, async tx => {
  const order = await placeOrder(tx, request)
  if (order.kind === "rejected") return order
  return consumeQuota(tx, order.value)
})
```

```ts
// Control only. A normal return resolves the Kysely callback and commits.
return db.transaction().execute(async trx => {
  const tx = cast(trx)
  const order = await placeOrder(tx, request)
  if (order.kind === "rejected") return order
  return consumeQuota(tx, order.value)
})
```

| Boundary and request | Final outcome | Saved quantity | Stock | Version | Quota |
| --- | --- | ---: | ---: | ---: | ---: |
| `atomic`, 30 | Rejected | 0 | 35 | 7 | 25 |
| Plain transaction, 30 | Rejected | 30 | 5 | 8 | 25 |
| `atomic` with `{ onRejection: "commit" }`, 30 | Rejected | 30 | 5 | 8 | 25 |
| `atomic`, 25 | Accepted | 25 | 10 | 8 | 0 |

See the [paired tests](./orders.test.ts) on PGlite and memory. The
[adapter](./binding.ts) uses the **final returned outcome**. Return a
rejection from the callback for it to roll back. It cannot see a rejection
that application code discards. An accepted basket with declined lines
commits its accepted lines. Use the third argument only when the business
rule explicitly keeps prior writes after a rejection. Exceptions still
abort. Rollback failures propagate.

Pass the root Kysely instance or the factory's memory store. Inside the
callback, reuse the supplied binding. The adapter never opens a nested
transaction on an existing SQL transaction. A caller using `cast(trx)`
directly still owns commit, rollback, lock lifetime and retries.

## Preview the same decisions

```ts
import { planOrder } from "./policy.js"

const result = planOrder({
  order: { id: "o1", customerId: "buyer", quantity: 30 },
  stock: { id: "east", available: 35, safety: 5 },
})
// { kind: "accepted", value: { order, stockId: "east", remaining: 5 } }
```

The five named policies receive plain values. The emitted `policy.js`
imports only [decision.js](./decision.ts). Type-only imports link each
input to its named read without loading a driver, factory or flow.
The [policy tests](./policy.test.ts) fail on runtime imports of those modules.

| Helper | Example | Meaning |
| --- | --- | --- |
| `FactsOf` | `FactsOf<typeof loadStock>` | Resolved read result, including a nullable stock |
| `ValueOf` | `ValueOf<typeof planFirstShare>` | Accepted payload consumed by the backup read |
| `RejectionOf` | `RejectionOf<typeof checkout>` | Rejections from either flow, with detail narrowed by code |

## Bind the schema once

```ts
export const cast = defineKycast<DB>().tables({ stocks: { version: "version" } })

const result = await checkout(db, request)
const simulated = await checkout(cast.memory(seed), request)
```

TypeScript 5.9.3 infers the literal column name in the second call. When we
specified `<DB>` and defaulted the other generic in a single call, the
configuration widened to its constraint. `Omit` alone lets a patch variable
carry a managed field, so the prototype also gives that field the type
`never` and checks it at runtime.

The factory copies the rules once and wraps cached helpers per binding.
A flow rejects a binding from another factory. The cache test uses two
factories on one Kysely transaction. Applications should export one.
The experiment initializes managed versions on create and guards updates.
Memory serializes increments within a binding. Check multi-session behavior
separately.

## Compare version transport on SQLite

Read [both variants](./optimistic.ts) and run the [SQLite tests](./optimistic.test.ts).
They use temporary files with independent connections and WAL enabled.

| | Binding tracks the read | Explicit control |
| --- | --- | --- |
| Read | Project only business facts after observing the row | Return the version too |
| Decide | Reuse `planOrder` | Wrap the plan to carry the token |
| Write | `update(id, patch)` | `update(id, patch, { expect: { version } })` |
| Stale or deleted row | `WriteConflict` | `WriteConflict` |
| Concurrent commit after read | `SQLITE_BUSY_SNAPSHOT` | `SQLITE_BUSY_SNAPSHOT` |

Use the binding default. A successful order saves 30 units, leaving 5 at
version 8. For the concurrent control another connection leaves 34 at
version 8. The original transaction aborts. Retrying from a fresh read
rejects the order by one unit and saves no order. A separate test inserts
an intervening statement on the same connection to exercise a zero-row
update independently of SQLite snapshot behavior.

## Five cases to review

| Scenario | What to check |
| --- | --- |
| `placeOrder` | Equality at the reserve is accepted. A shortage returns typed detail without writing. |
| `splitOrder` | The second read carries the order, first stock, first share and shortfall. It skips the backup query if the first stock suffices. Reversed warehouse priorities require a lock ordering or retry policy. |
| `placeBasket` | A declined line consumes nothing. A smaller later line can fit. Compare `value.declined` even across two accepted results. A wholly declined basket uses rejection detail. |
| `checkout` | Both flows share a transaction. Compare the saved order, stock, version and quota as well as the return value. |
| `placeOptimistic` | Reuse the preview policy and compare with `placeExplicit`. The database enforces the same predicate in both cases. |

## Try it

From the repository root with Node.js 24 and the repository's pnpm version, run

```sh
pnpm install --frozen-lockfile
pnpm exec tsc -p experiments/flow-api
pnpm test:run experiments/flow-api
```

[Type checks](./types.ts) include expected compile failures. The [runner
tests](./flow.test.ts) cover local IDs and stage boundaries. The experiment
requires no external service. The real PostgreSQL locking suite remains separate.

No public exports or dependencies change. Upserts, new
recordings, trace checks, strict replay, lint and project-wide inspection
remain in [#15](https://github.com/kitazzz/kycast/issues/15). Discuss open
questions in [#17](https://github.com/kitazzz/kycast/issues/17).

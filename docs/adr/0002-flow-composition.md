# ADR 0002 — Compose flows with a rollback default and reusable decisions

| Status | Date | Prototype | Delivery | Open questions |
| --- | --- | --- | --- | --- |
| Accepted | 2026-12-25 | [#19](https://github.com/kitazzz/kycast/pull/19) | [#15](https://github.com/kitazzz/kycast/issues/15) | [#17](https://github.com/kitazzz/kycast/issues/17) |

## Context

[ADR 0001](./0001-v1-verification.md) leaves transaction boundaries to the
caller. The first checkout needed this application-specific translation.

```ts
// Inside the transaction
const result = await consumeQuota(tx, order.value)
if (result.kind === "rejected") throw new UndoOrder(result)
return result
```

The caller then caught `UndoOrder` outside the transaction and restored
its outcome. Removing that code still type-checked. An order could then commit
despite a quota rejection. A reviewer could miss this by looking only at
the two flow outcomes.

The original four [order examples](../../experiments/flow-api/orders.ts) also exposed
a trade-off. Inline decisions infer their inputs easily. Named decisions
are easier to test and share with a client preview. The API should support
both inference and reuse.

## Decision

Keep `read`, `decide` and `write` as the only stages. Repeat reads and
decisions as needed. Keep the explicit intermediate value, including the
shortfall passed to a backup warehouse. Use TypeScript for control flow.

### Let the caller select one atomic boundary

```ts
return cast.atomic(db, async tx => {
  const order = await placeOrder(tx, request)
  if (order.kind === "rejected") return order
  return consumeQuota(tx, order.value)
})
```

The caller supplies the root database or memory store and chooses which
flows share the binding. The adapter owns that transaction. It interprets
the final outcome returned by the callback.

| Callback outcome | Transaction | Caller observes |
| --- | --- | --- |
| Accepted, including a partially accepted basket | Commit | Accepted value |
| Rejected | Roll back all writes in this transaction | Original rejection with typed detail |
| Rejected with an explicit `{ onRejection: "commit" }` third argument | Commit | Original rejection |
| Throws or returns a malformed outcome | Abort | Failure |

Use a private signal per invocation. Restore the rejection only after the
transaction unwinds with that exact signal. Propagate driver errors, including
commit or rollback failures. Never use rejection codes or message equality
to classify exceptions. Keep retries outside the boundary.

The adapter observes the return value. It cannot recover a rejection a caller
swallows or undo external effects. Pass the same binding through composed
flows. Reject an already open SQL transaction at this boundary. A direct
`cast(trx)` binding leaves commit and rollback to the external owner, where a
returned rejection alone still resolves the transaction callback.

The [side-by-side checkouts](../../experiments/flow-api/README.md#compare-the-same-checkout)
and [paired tests](../../experiments/flow-api/orders.test.ts) distinguish
these paths by the committed order, remaining stock, version and quota.

### Export each business rule as a named, synchronous function

Prefer named exports in a [policy module](../../experiments/flow-api/policy.ts).
Give each [read](../../experiments/flow-api/reads.ts) a name and return
only the facts the next step needs. Use a type-only import to derive its
resolved result. No duplicate handwritten input interface is necessary.

```ts
import type { loadQuota } from "./reads.js"
import { accept, reject, type FactsOf } from "./decision.js"

export function planQuota({ order, remaining }: FactsOf<typeof loadQuota>) {
  const after = remaining - order.quantity
  return after < 0
    ? reject("QuotaExceeded", { shortBy: -after })
    : accept({ order, remaining: after })
}
```

`FactsOf` unwraps the read result. `ValueOf` selects the accepted payload
and `RejectionOf` keeps the rejection union and its code-specific detail.
The latter two support synchronous decisions and asynchronous flows.
The [type checks](../../experiments/flow-api/types.ts) cover both.

The preview can import the policy and the DB-independent `kycast/decision` entry point. The
TypeScript project still needs the read declarations during type checking.
Test the same exported functions [with plain values](../../experiments/flow-api/policy.test.ts).
Isolation of imports cannot guarantee purity. Keep effect checks in lint.

### Bind table rules once and keep IDs local at runtime

Use `defineKycast<DB>().tables(...)` to retain literal version columns.
Export one factory for SQL and memory. Keep configuration outside the shared
table cache. Exclude managed columns from patches and check at runtime.
Initialize the version on create. Every writer must advance it. Raw SQL,
triggers, upserts and bulk writes still need an explicit integration strategy.

### Keep observed versions on the transaction binding

The [fifth scenario](../../experiments/flow-api/optimistic.ts) compares
the same SQLite order with automatic and explicit guards. Both check the
observed version and advance it in one SQL statement. Prefer the automatic
path. Declare the concurrency rule once on the table. This revises the
explicit token handoff in ADR 0001. A normal update cannot omit the guard.

- Keep observations on one binding, indexed by table and row ID. Reuse that
  binding across composed flows in one transaction. Never put observations
  on shared helpers or the factory. A read needs the ID and version before
  projecting business facts. A changed version on reread is a conflict.
- An update consumes its observation. Read again before a subsequent plan.
  Refuse an unread update unless the caller supplies an explicit expected
  version. That version cannot override a different observation. There is
  no unconditional fallback. No managed update outside a transaction.
- Require a matching row and version. A missing or stale row raises
  `WriteConflict` and aborts the transaction. The [two-connection SQLite
  test](../../experiments/flow-api/optimistic.test.ts) observes
  `SQLITE_BUSY_SNAPSHOT` when another writer commits first in WAL mode.
  Preserve that driver error separately. Retry the whole transaction with
  fresh facts. Neither failure is a business rejection.
- The automatic path reuses `planOrder` unchanged. The explicit control
  needs a policy wrapper to carry a token the preview never uses. Record
  the observed and applied versions, guard source and affected row count
  at the binding, outside the policy. Verify these in traces. A guard
  cannot prove the business calculation used the right input.

Version management is an explicit table rule. The managed read helper
may add the ID and version to a SQL projection and strips unrequested
metadata before returning the result. This exception applies to the
runtime guard. Trace inspection alone never changes the SQL projection.

The PostgreSQL regression uses READ COMMITTED with two unlocked reads
at version 7. After one commits, the other update matches zero rows.
Verify 30 committed units via a third connection. Also support an explicit
expectation from a preview in an earlier transaction. A reread that finds
a different version is a `StaleRead`. A failed guarded update is a
`WriteConflict`. Both require a fresh transaction and fresh decisions.

Require nonempty IDs at definition time and reject duplicate stage IDs
within a flow. Use `inspect` to resolve project-wide flow ID collisions.
Do not maintain a runtime registry or treat repeated imports of one
definition as multiple flows.

## Consequences for recording and review

- Compare approved fields inside accepted values. If a new rule declines one
  more line, report the affected line and reason in `value.declined` even
  when both baskets remain accepted. Show the resulting write changes.
- For each transaction attempt, retain ordered flow outcomes, actual writes,
  the explicit rejection policy and the final commit evidence separately.
  Report a write-bearing acceptance followed by rejection and commit, even
  on self-replay. Distinguish an explicit opt-in from an unexplained commit.
  A declined line in an accepted basket does not count as a rejected flow.
  A rollback or a different transaction is a negative control. Missing evidence leaves a required
  check incomplete.

- Lead PR reports with any change to `onRejection: "commit"` alongside
  policy exceptions, even when fixtures show identical results. Explicit
  intent does not establish approval.

These are requirements for strict replay. The prototype changes no public
exports and implements no new recording or replay engine.

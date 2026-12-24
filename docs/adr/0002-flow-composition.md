# ADR 0002 — Compose flows with a rollback default and reusable decisions

| Status | Date | Prototype | Delivery | Open questions |
| --- | --- | --- | --- | --- |
| Proposed | 2026-12-25 | [#19](https://github.com/kitazzz/kycast/pull/19) | [#15](https://github.com/kitazzz/kycast/issues/15) | [#17](https://github.com/kitazzz/kycast/issues/17) |

## Context

[ADR 0001](./0001-v1-verification.md) leaves transaction boundaries to the
caller. In the [first checkout](https://github.com/kitazzz/kycast/blob/c73e3271d085069c6d947df11598e4cc33a9eecb/experiments/flow-api/orders.ts#L136-L156)
the caller had to translate rejection into an exception and catch it after
rollback. Removing that code still type-checked. An order could then commit
despite a quota rejection. A reviewer could miss this by looking only at
the two flow outcomes.

The four [order examples](../../experiments/flow-api/orders.ts) also exposed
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

Only the JavaScript policy and decision helpers ship to the preview. The
TypeScript project still needs the read declarations during type checking.
Test the same exported functions [with plain values](../../experiments/flow-api/policy.test.ts).
Isolation of imports cannot guarantee purity. Keep effect checks in lint.

### Bind table rules once and keep IDs local at runtime

Use `defineKycast<DB>().tables(...)` to retain literal version columns.
Export one factory for SQL and memory. Keep configuration outside the shared
table cache. Exclude managed columns from patches and check at runtime.
The prototype covers create and update. Automatic increments alone cannot
detect stale writes. The proposed guards in ADR 0001 and other write paths
still require implementation.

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

These are requirements for strict replay. The prototype changes no public
exports and implements no new recording or replay engine.

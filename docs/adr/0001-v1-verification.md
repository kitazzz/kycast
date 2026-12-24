# ADR 0001 — Make TypeScript flows verifiable in review

| Status | Date | Delivery | Open questions |
| --- | --- | --- | --- |
| Proposed | 2026-12-24 | [#15](https://github.com/kitazzz/kycast/issues/15) | [#17](https://github.com/kitazzz/kycast/issues/17) |

[ADR 0002](./0002-flow-composition.md) proposes the factory, reusable
policies and a caller-selected rollback boundary based on the order prototype.
Its fifth scenario revises version transport. The binding supplies the
default guard. The explicit handoff below remains a comparison case.

## Context

A reviewer of an AI-generated change needs to know which facts led to a
decision, which requests and writes change, and whether concurrent requests
can contradict each other.

In v0.2.0 a [table callback](../../src/table.ts) may mix all three operations.
[Steps](../../src/runner.ts) run after the callback, possibly after a write.
[Replay](../../src/replay.ts) checks individual executions. Two orders can
each replay successfully while jointly overselling the stock.

## Decision

Ship **TypeScript flows and recording, strict replay with a check for
unguarded writes, then lint and static inspection**. Add CLI support
alongside each capability. Keep Quint, MoonBit and Wasm in an independent
alpha track. The new API and commands in this proposal are unavailable
in v0.2.0.

### 1. Define a flow before binding it to a transaction

```ts
const placeOrder = flow("placeOrder")
  .table("stocks", "orders")
  .read("stock", loadStock)
  .decide("plan", planOrder)
  .write("save", saveOrder)

const outcome = await db.transaction().execute(tx =>
  placeOrder(kycast(tx), request)
)
```

The flow ID is unique in the project. Stage IDs are unique within a flow,
including repeated reads. Require explicit, nonempty IDs. Reject duplicates.
Use the ID pair to join lint, recordings and reports. Store the definition
revision separately. Renaming a function or moving a file preserves identity.
Changing an ID requires an explicit mapping to compare old evidence.

Construction performs no I/O. Validate stage IDs within each flow and check
project-wide flow IDs with `inspect`. Recording and replay use runtime IDs.
Neither requires a source parser.

Start with a read or decision. The first stage receives the request. Later
stages receive only the previous result, so carry needed facts forward
explicitly. Reads and decisions can repeat. A single optional write follows
a decision and ends the flow. It may update several tables. Use ordinary
TypeScript for conditions and independent reads.

| Stage | Input and result | Capability supplied by kycast |
| --- | --- | --- |
| `read` | Load facts, preserving missing rows | Read helpers on declared tables |
| `decide` | Synchronously accept a value or reject with a business code | No DB helpers |
| `write` | Persist an accepted plan and return a result | Write helpers on declared tables |

Restrict helpers in the types and at runtime. The caller owns the transaction,
lock lifetime and retries. A read-only flow may finish after a read.

### Separate business rejection from execution failure

```ts
type Decision<T, Code extends string, Detail = unknown> =
  | { kind: "accepted", value: T }
  | { kind: "rejected", code: Code, detail?: Detail }

function planOrder({ stock, request }: Facts) {
  if (!stock) return reject("UnknownStock")
  const remaining = stock.available - request.quantity
  if (remaining < stock.safety) {
    return reject("InsufficientStock", {
      stockId: request.stockId,
      shortBy: stock.safety - remaining,
    })
  }
  return accept({ request, remaining, version: stock.version })
}
```

Use the code for classification and optional typed detail for facts such
as the affected line and shortage. Only retain approved detail fields.

An accepted decision passes its value to the next stage. A rejection ends
the flow without invoking later stages. Return the final success value or
rejection as a discriminated union. Unexpected exceptions propagate and
are recorded as failures. Never infer a rejection from an error message.

A returned rejection does not roll back earlier work in a caller-owned
transaction. If rejection must abort a larger operation, the caller must
abort that transaction. Keep the flow outcome and external commit outcome
separate. Record the latter as unknown until the caller supplies it.

### Protect a read followed by a write

The [current table helper](../../src/types.ts) accepts a returning projection
on `update`. It has no predicate or arithmetic-update API. The conditional
[reservation example](../../src/reservation.test.ts) uses `cast.query()`.
Raw Kysely operations are outside a flow's write helpers.

Adopt two strategies for the v1 flow API.

- On PostgreSQL and TailorDB, read an existing row with `forUpdate: true`
  and retain the transaction through the write.
- Add a version guard to `update` for declared managed tables. Under
  PostgreSQL READ COMMITTED, a concurrent commit can make an unlocked
  read stale before the update. An explicit `expect` can also protect a
  write based on an earlier preview outside the current transaction.
  SQLite WAL can reject a stale snapshot before evaluating the guard.

```ts
// Proposed v1 update option. Carry the version seen by read through the plan.
await stocks.update(plan.request.stockId, { available: plan.remaining }, {
  expect: { version: plan.version },
})
```

The helper checks and advances the version in a single statement.
The example uses placeholders for the new balance, ID and observed version.

```sql
UPDATE stocks SET available = ?, version = version + 1
WHERE id = ? AND version = ?
RETURNING *
```

Preserve `returning` projections. Reject empty or invalid guards and
attempts to set the version in the same patch. Every writer of that
row must advance the version. An unguarded upsert can invalidate this convention.

If no row matches, raise a typed write conflict. This includes a row that
has disappeared. Stop before creating the order. Propagate the conflict
out of the transaction so earlier writes roll back. The caller may retry
the whole flow from a fresh read. Keep conflicts separate from business
rejections, unexpected failures and database errors such as SQLite busy.
Test the same contract in memory and record the guard and outcome for replay.

### 2. Compare the changed code against a baseline

Version the recording format independently of the package. Record the flow
ID, revision, input, attempt, ordered stage IDs, observed calls and arguments
(including lock options), typed outcomes and final result. Include transaction
identity, the database dialect and observed version when needed to evaluate
a guard. Keep only approved fields. Use synthetic fixtures by default.
Keep sensitive values out of CI.

Retain a compatibility path for callbacks and version 1 recordings. Missing
stage metadata remains unknown, even when the old result can be replayed.

`kycast replay placeOrder --strict` re-executes decisions using recorded
reads. Compare stage outcomes, reads, writes and the final result. Detect
extra, unused and reordered operations, except for order within an explicitly
independent group of reads. Preserve multiplicity. Never invent a response
after an unmatched write or fall back to a live database.

Show the first divergence and affected writes in a compact table and a
versioned machine-readable report. Distinguish a known difference from an
unobservable downstream result. Return 0 for a completed clean match, 1
for a regression or a required trace violation, and 2 for incomplete
required checks, including an empty required fixture set. Preserve known
differences if 2 takes precedence.

The current [replay tests](../../src/replay.test.ts) already detect removing
a lock option from a matched read. Removing the entire read can go unnoticed.
Strict comparison must cover both edits.

### Check the operations observed during strict replay

Check each trace independently of baseline equality. Two matching runs
can share the same risk. Within one attempt, pair a successful `get` or
`getOrThrow` of an existing row with a later `update` or ID-targeted
`upsert` by table and ID. Flag an unlocked read followed by an unguarded write on an unmanaged
table. On a managed table, a missing guard is a protocol violation or
missing evidence, depending on whether the trace is complete. It does
not qualify for an exception to the unguarded-write check. Report both
stage IDs. No data-flow analysis through `decide` is
required. This identifies a possible lost update. Confirm the race separately.

A lock counts only if the observed read locks that row and the same
transaction holds it through the write. A later lock cannot retroactively
protect an earlier read. A version guard counts only when the expected
version matches the version read. A different ID is a negative control.
Report missing row identity, ambiguous upsert targets or insufficient
transaction evidence as unresolved. A required check with insufficient
evidence is incomplete. If a changed read stops replay, report that
difference and leave unseen writes unobserved. Never invent a write to
complete the check.

### 3. Share static analysis between lint and inspect

Use the same ESLint rules in editors and CI. Flag hidden time, randomness,
I/O and input mutation in decisions. Resolve aliases and shadowing. Report
unsupported references as unresolved. Lint does not prove purity.

After the trace check, add a conservative warning for an unlocked read
followed by an unconditional update or upsert on the same table. Show
both locations. Exclude provably different IDs and recognized guards.
When IDs are dynamic, label the finding as a candidate for trace review.
Do not infer value provenance across three functions or insert locks
automatically. Arbitrary SQL, atomic arithmetic and non-ID upserts are
outside this rule's supported subset.

Build `kycast inspect placeOrder` on the same TypeScript parser and type
information. Resolve declared IDs, stages, tables and source locations
without importing application modules or executing a factory with a dummy
database. Report dynamic references as unresolved.

## Stable release evidence

Use the [order fixture and assumptions](../../experiments/order-locking/README.md)
as the shared example. The PostgreSQL regression runs in CI today. The
remaining checks below describe the proposed v1 features.

| Deliberate change | Required evidence |
| --- | --- |
| Rename the handler and reorder declarations | Runtime IDs still match the baseline. Reject duplicate stage IDs at definition and duplicate flow IDs in `inspect`. |
| Replace a business rejection with a thrown `TypeError` | Replay reports a failure, even if the message matches the original reason code. |
| Reject equality at the reserve boundary | Strict replay identifies `placeOrder / plan`, the rejection code, approved detail and two skipped writes. Adjacent quantities and a missing row retain their outcomes. |
| Read the clock inside a decision | Lint identifies the call. Passing a timestamp as input removes the diagnostic. |
| Remove the lock | Baseline replay reports the changed read. The trace check flags a complete unlocked recording even on self-replay. Lint points to the candidate pair. |
| Race two guarded updates with the same version | One updates the row and advances its version. Retrying the same stale version after commit raises a conflict and creates no order. |
| Run the [PostgreSQL regression](../../src/locking.test.ts) with `KYCAST_PG_URL` | Check both the balance and the total committed quantity using an independent connection. No Java or Quint is required. |

| Environment | Scope of concurrency evidence |
| --- | --- |
| PostgreSQL READ COMMITTED | Independent connections check locking reads and two unlocked reads where the stale guarded write matches zero rows. |
| SQLite | No `FOR UPDATE`. Distinguish WAL snapshot failures from guarded updates matching zero rows. |
| TailorDB | [Supports `FOR UPDATE`](https://docs.tailor.tech/guides/function/accessing-tailordb.html#lock-rows). The [official dialect test](../../src/tailordb.test.ts) executes a transactional locking read with a PGlite-backed client. Blocking across hosted sessions has not been tested here. |
| PGlite and memory | Use for functional checks. They do not establish PostgreSQL multi-session behavior. |

## Alternatives and consequences

Callbacks alone leave reviewers to locate the decision. Hooks and a branching
DSL add concepts to ordinary TypeScript control flow. Explicit stages and
IDs cost some boilerplate but make evidence traceable across renames.

A fixed Quint model can keep passing after a lock is removed in TypeScript.
The [reproduction](../../experiments/order-locking) projects one observed
lock flag into the model. That single path does not verify arbitrary code.
For alpha, map reads, row identity, write guards and transaction boundaries
to model actions. Keep invariants and isolation assumptions independently
reviewed. Missing or stale mappings must yield incomplete verification.
Reproduce counterexamples against a real database before claiming an
implementation defect.

Evaluate MoonBit decisions, optional proofs and whole-flow Wasm separately.
Alpha failures do not block stable delivery. Shared code still runs stable
checks. Defer automatic model generation, a standalone verification suite
and a rich visualization UI. Keep the initial CLI small and use ordinary
ESLint integration for lint.

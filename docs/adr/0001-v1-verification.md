# ADR 0001 — Make TypeScript flows verifiable in review

| Status | Date | Delivery | Open questions |
| --- | --- | --- | --- |
| Proposed | 2026-12-24 | [#15](https://github.com/kitazzz/kycast/issues/15) | [#17](https://github.com/kitazzz/kycast/issues/17) |

## Context

A reviewer of an AI-generated change needs to know which facts led to a
decision, which requests and writes change, and whether concurrent requests
can contradict each other.

In v0.2.0 a [table callback](../../src/table.ts) may mix all three operations.
[Steps](../../src/runner.ts) run after the callback, possibly after a write.
[Replay](../../src/replay.ts) checks individual executions. Two orders can
each replay successfully while jointly overselling the stock.

## Decision

Ship **TypeScript flow definitions and recording, strict replay, then focused
lint rules**. Add CLI support alongside each capability. Keep Quint, MoonBit
and Wasm in an independent alpha track. These are design decisions for v1.
The proposed API and commands below are unavailable in v0.2.0.

### 1. Define a flow before binding it to a transaction

```ts
const placeOrder = flow("placeOrder")
  .table("stocks", "orders")
  .read("stock", loadStock)
  .decide("accept", planOrder)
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

Construction performs no I/O. `kycast inspect placeOrder` reads declarations
and types statically, without importing application modules or executing a
factory with a dummy database. Report dynamic references as unresolved.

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
type Decision<T, Code extends string> =
  | { kind: "accepted", value: T }
  | { kind: "rejected", code: Code }

function planOrder({ stock, request }: Facts) {
  if (!stock) return reject("UnknownStock")
  const remaining = stock.available - request.quantity
  if (remaining < stock.safety) return reject("InsufficientStock")
  return accept({ request, remaining })
}
```

An accepted decision passes its value to the next stage. A rejection ends
the flow without invoking later stages. Return the final success value or
rejection as a discriminated union. Unexpected exceptions propagate and
are recorded as failures. Never infer a rejection from an error message.

A returned rejection does not roll back earlier work in a caller-owned
transaction. If rejection must abort a larger operation, the caller must
abort that transaction. Keep the flow outcome and external commit outcome
separate. Record the latter as unknown until the caller supplies it.

### 2. Compare the changed code against a baseline

Version the recording format independently of the package. Record the flow
ID, revision, input, attempt, ordered stage IDs, observed calls and arguments
(including lock options), typed outcomes and final result. Keep only approved
fields. Use synthetic fixtures by default. Keep sensitive values out of CI.
Retain a compatibility path for callbacks and version 1 recordings. Missing
stage metadata remains unknown, even when the old result can be replayed.

`kycast replay placeOrder --strict` re-executes decisions using recorded
reads. Compare stage outcomes, reads, writes and the final result. Detect
extra, unused and reordered operations, except for order within an explicitly
independent group of reads. Preserve multiplicity. Never invent a response
after an unmatched write or fall back to a live database.

Show the first divergence and affected writes in a compact table and a
versioned machine-readable report. Distinguish a known difference from an
unobservable downstream result. Return 0 for a completed match, 1 for a
detected regression, and 2 for incomplete required checks, including an
empty required fixture set. Preserve known differences if 2 takes precedence.

The current [replay tests](../../src/replay.test.ts) already detect removing
a lock option from a matched read. Removing the entire read can go unnoticed.
Strict comparison must cover both edits.

### 3. Lint decisions and stale updates

Use the same ESLint rules in editors and CI. Flag hidden time, randomness,
I/O and input mutation in decisions. Resolve aliases and shadowing. Report
unsupported references as unresolved. Lint does not prove purity.

For a PostgreSQL flow, warn when a value derived from a read is written
back to the same row by an unconditional replacement without evidence of a
protecting lock in the same transaction. Show both source locations. Reading
and writing the same table alone is insufficient. Test guarded writes with
checked affected-row counts, atomic updates and unrelated rows as controls.
If row identity, predicates or transaction scope cannot be determined,
report that limitation. Never insert a lock automatically.

## Stable release evidence

Use the [order fixture and assumptions](../../experiments/order-locking/README.md)
as the shared example. The following are acceptance tests for the proposed
features, separate from the existing experiment.

| Deliberate change | Required evidence |
| --- | --- |
| Rename the handler and reorder declarations | Explicit IDs still match the baseline. Duplicate IDs fail inspection. |
| Replace a business rejection with a thrown `TypeError` | Replay reports a failure, even if the message matches the original reason code. |
| Reject equality at the reserve boundary | Strict replay identifies the changed decision and the two skipped writes. Adjacent quantities and a missing row retain their outcomes. |
| Read the clock inside a decision | Lint identifies the call. Passing a timestamp as input removes the diagnostic. |
| Remove the lock before the stale replacement | Lint flags the risky path, replay reports the read change and a separate PostgreSQL test demonstrates the race. No model checker is required. |

| Environment | Scope of concurrency evidence |
| --- | --- |
| PostgreSQL READ COMMITTED | Independent connections check blocking, re-reading after commit and rejection. |
| SQLite | The locking helper is unsupported. Test the chosen conflict strategy separately. |
| TailorDB | The [dialect test](../../src/tailordb.test.ts) checks SQL generation. Hosted lock semantics remain unverified. |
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

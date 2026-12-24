# ADR 0001 — Make TypeScript flows verifiable in review

| Status | Date | Implementation |
| --- | --- | --- |
| Proposed | 2026-12-24 | [Track v1 delivery in #15](https://github.com/kitazzz/kycast/issues/15) |

## Context

When an AI coding agent changes an order handler, a reviewer needs to know
which orders will be accepted, which writes will change, and whether two
concurrent requests can both act on stale data.

In v0.2.0, [table callbacks](../../src/table.ts) name the tables they use.
A callback can still mix reads, business decisions and writes. The optional
[steps](../../src/runner.ts) run after the callback returns, so a decision
inside the callback may already have caused a write.

[Replay](../../src/replay.ts) compares a run with recorded calls and outcomes.
Two orders can each reproduce their original result even if they jointly
oversold the stock. We need evidence about both individual decisions and
interleavings, with a small API that reviewers can learn once.

## Decision

Prioritize **TypeScript, lint, Quint and the CLI** for the stable v1 release.
Use replay and visualization to show the impact of a change. Keep MoonBit
and WebAssembly in an independent v1 alpha track.

The API and commands below are proposals. They are not available in v0.2.0.

### Express business flows with three operations

```ts
const placeOrder = cast.table("stocks", "orders")
  .read(loadStock)
  .decide(planOrder)
  .write(saveOrder)
```

Defining a flow performs no I/O. Calling it supplies the first input. Each
stage receives only the previous result as business data. Carry earlier
values forward explicitly when they are needed later.

| Operation | Responsibility | Capabilities supplied by kycast |
| --- | --- | --- |
| `read` | Load facts, including whether a row exists | Read helpers for the declared tables |
| `decide` | Synchronously produce a plan or reject the request | No database helpers |
| `write` | Persist the plan and return the result | Write helpers for the declared tables |

Start with a read or a decision. Repeat either as needed. A write is
optional, follows a decision and ends the flow. It may touch several tables.
Use TypeScript control flow within stages. Expose only permitted helpers
both in the types and at runtime.

The caller owns the transaction, lock lifetime and retries. A failed stage
stops the flow and propagates its error. A successful return does not imply
that the outer transaction committed. Retain a migration path for callbacks
and existing recordings. This decision sets no removal date.

### Combine four kinds of evidence

| Reviewer question | Evidence |
| --- | --- |
| What can this stage do? | TypeScript checks stage order, input and output types, and allowed helpers. |
| Does the decision depend on hidden state? | ESLint flags ambient time, randomness, I/O, input mutation and attempts to bypass table scope. Mark unresolved dependencies explicitly. |
| Which previous outcomes change? | Strict replay reruns decisions on recorded facts and compares reads, writes and outcomes. Report the first divergence and any writes that disappeared. |
| Can concurrent executions violate a rule? | Quint explores a model with explicit bounds and invariants. Reproduce counterexamples in isolated PostgreSQL tests. |

Lint cannot prove purity. Keep the invariants, transaction assumptions and
allowed outcomes under human review. Generate the flow structure and test
checkpoints separately so regenerating the model cannot overwrite those
expectations. Map Quint's ITF traces to test checkpoints. A model trace
describes scheduling, while a kycast recording describes one invocation.

### Give local development and CI one entry point

```sh
kycast verify placeOrder --report report.json
```

Use stable flow and stage IDs to join source locations, lint diagnostics,
recordings and model actions. Generate the CLI summary, PR summary and flow
diagram from the same versioned report. Distinguish declared access from
observed operations and skipped stages from missing evidence. Keep raw row
values and sensitive parameters out of shared output.

A required check that times out, lacks fixtures or cannot resolve a stage
must report incomplete verification. Distinguish this from a detected
violation. Both block the release. Running the application itself requires
no model checker or proof toolchain.

## Release tests

Use a stock row with 35 units, a reserve of 5 and a request for 30.
The rule accepts the full request exactly when at least 5 units remain.

| Deliberate change | Required observation |
| --- | --- |
| Read `Date.now()` in a decision | Lint identifies the call. Passing the time as input removes the diagnostic. |
| Change `remaining >= reserve` to `remaining > reserve` | Of fixtures with 35, 34, 36 or no stock row, only 35 changes outcome. Replay and the diagram show the missing stock update and order insert. |
| Remove `forUpdate` before an unconditional update | The model admits two orders reading 35 and each storing 5. Both commit, so 5 remaining + 60 accepted exceeds 35. The database test reproduces the violation. |

For the concurrency test, assume one product, two orders of 30, no restocks
or cancellations and one transaction per order. With locking restored at
PostgreSQL READ COMMITTED, the second read must wait for the first commit,
see 5 and reject the order. Verify this with independent connections as in
the [locking tests](../../src/locking.test.ts). A model with these assumptions
cannot establish safety for arbitrary workloads.

## Alternatives and consequences

- **Callbacks alone** keep control flow flexible but require reviewers to
  reconstruct the point of decision. The three operations make that point
  visible at the cost of explicitly passing facts between stages.
- **Hooks or a branching DSL** introduce more concepts to describe ordinary
  TypeScript control flow. Use functions, conditions and independent reads
  inside the three operations instead.
- **Requiring Wasm for v1** would make packaging and host interfaces part of
  every adoption decision. Keep the TypeScript path independently usable.

The alpha track can evaluate a MoonBit decision compiled to Wasm with
optional source-level proofs, and separately a whole flow including Kysely
running on a Wasm-hosted JavaScript engine. The latter needs a host contract
for SQL execution, permissions and transactions. Neither experiment is a
stable API commitment or a prerequisite for shipping v1. Run alpha checks
separately and keep the stable suite mandatory for shared changes.

Maintainers must keep model mappings, fixtures and reporting formats in
sync with the code. The migration policy for legacy entry points, exact CLI
flags and the alpha packaging model remain open.

# Does removing a row lock change what Quint checks?

This experiment reproduces the two-order example from [the v1 design discussion](https://github.com/kitazzz/kycast/issues/17).
It uses the existing callback API. It requires no changes to the library.

## Run the stable PostgreSQL regression

The [locking suite](../../src/locking.test.ts) exercises both orders through the
table helpers at READ COMMITTED. It uses separate connections and uniquely
named tables on the test server configured by `KYCAST_PG_URL`. With this
variable set, run `pnpm test:run src/locking.test.ts` from the repository
root. CI runs it in both Kysely jobs. Without a URL, the suite skips.

This test does not load Quint, Java, a trace or the experiment scripts.
The optional experiment below adds model checking, ITF scheduling and
a comparison of the recordings.

## Reproduce the alpha experiment

Use a non-root account on a Unix system with Node.js 24, pnpm, Java 21,
Quint 0.35.1 and PostgreSQL 17 server binaries (`initdb` and `pg_ctl`) on
`PATH`. The first TLC run may download the backend. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
sh experiments/order-locking/run.sh
```

The script creates a disposable cluster with a private Unix socket, stops it
and removes its working directory on exit. It does not use `KYCAST_PG_URL`.
The experiment is opt-in and runs separately from the package test suite.

## What changes when the lock is removed?

| Check | Expected result |
| --- | --- |
| Replay each handler against its own record | Both match, with and without the lock. |
| Replay the unlocked handler against a locked record | The read arguments differ. Current replay already detects this particular edit. |
| Check the original model against either handler | The same 11 states pass. The default action always sets locking to true. |
| Check the variant with the observed lock flag | TLC finds a counterexample for the unlocked read. |
| Run both schedules in PostgreSQL | With the lock, 30 units are accepted. Without it, 60 units are accepted. Both end with 5 left. |

[order.mjs](./order.mjs) reads a single row and stores an absolute balance
computed from the earlier read. Both orders ask for 30 units, with 35
initially available and 5 held in reserve. No restocks or cancellations
occur. Updating the balance and inserting the order commit together.

[Orders.qnt](./Orders.qnt) is handwritten. Running it unchanged does not
inspect TypeScript. [record.mjs](./record.mjs) observes one successful
invocation per variant in memory, checks the call shape and projects the
recorded lock option into a temporary copy of the model. The original
model must match the projection for the locked read. Only the lock flag
changes. Model checking uses TLC, invariant `safe` and a six-step bound.
The unlocked case must report an invariant violation, not a tool failure.

This projection cannot establish that all code paths take the same lock,
that the right row is locked, or that the transaction lasts through the
write. A conditional update or a different isolation level requires its
own assumptions. This is a test of a specific mapping, not a general
TypeScript-to-Quint translator.

## Reproduce the schedule

The checked-in [ITF trace](./counterexample.itf.json) is one witness
from the unlocked action. The TLC check runs independently of the saved
trace. To search for another witness, run the following from this folder.
A violation is the expected outcome. The order IDs may be reversed.

```sh
quint run Orders.qnt --backend=typescript --invariant=safe --step=unlocked \
  --max-steps=6 --max-samples=100 --out-itf another.itf.json
```

[postgres.mjs](./postgres.mjs) schedules the unlocked handlers at read,
decision and commit checkpoints. A separate connection checks the committed
stock and order count against each state. A stale absolute update keeps the
balance at 5 while the second order breaks conservation.

Forcing that same schedule with locking would block. Instead the test uses
`pg_blocking_pids` to confirm the second session is waiting, lets the first
transaction commit, then checks that the second reads 5 and rejects.

These results assume **PostgreSQL READ COMMITTED**, tested with PostgreSQL
17.12. SQLite lacks `FOR UPDATE`. [TailorDB supports the locking clause](https://docs.tailor.tech/guides/function/accessing-tailordb.html#lock-rows).
The [official dialect test](../../src/tailordb.test.ts) executes a locking
read in a transaction against a PGlite-backed client. That test does not
measure blocking between hosted TailorDB sessions. PGlite and
`kycastMemory` do not establish multi-connection behavior.

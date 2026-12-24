# Can three operations express a real order?

This is a working experiment for [ADR 0001](../../docs/adr/0001-v1-verification.md).
Start with [the four examples](./orders.ts). Nothing here is exported by
the package. Review the call sites before settling ADR 0002.

## Try it

From the repository root, using Node.js 24 and the repository's pnpm version:

```sh
pnpm install --frozen-lockfile
pnpm exec tsc -p experiments/flow-api
pnpm test:run experiments/flow-api
```

[Type checks](./types.ts) include expected compile failures. The
[order tests](./orders.test.ts) run the same business scenarios through
`kycastMemory` and PostgreSQL in PGlite with no external services.
[Runner tests](./flow.test.ts) cover local IDs and stage boundaries.

## Bind the schema once

```ts
export const cast = defineKycast<DB>().tables({ stocks: { version: "version" } })

const result = await db.transaction().execute(tx => placeOrder(cast(tx), request))
const memory = cast.memory(seed)
const simulated = await memory.transaction(tx => placeOrder(tx, request))
```

TypeScript 5.9.3 infers the literal column name in the second call. When we
specified `<DB>` and defaulted the other generic in a single call, the
configuration widened to its constraint. `Omit` alone lets a patch variable
carry a managed field, so the prototype also gives that field the type
`never` and checks it at runtime.

The factory copies the rules once and wraps cached helpers per binding.
A flow rejects a binding from another factory. The cache test uses two
factories on one Kysely transaction. Real applications should export one.
The experiment initializes the version on create and increments it on
update. Flows use locking reads. An increment alone cannot prevent a stale
write. Guarded updates, upserts, raw SQL writers and wider versioning policy
remain open work. Memory serializes increments within a binding and cannot
establish multi-session SQL behavior.

## What to review

| Scenario | Behavior exercised | Friction to review |
| --- | --- | --- |
| `placeOrder` | Equality at the reserve is accepted. A shortage returns typed detail without writing. | The three stages fit directly. |
| `splitOrder` | Read and plan twice. Take 30 from east and 10 from west for a request of 40. Skip the second query when east suffices. | The second read carries the order, first stock, first share and shortfall. Is that clearer than an implicit context? |
| `placeBasket` | Read distinct stock IDs once. Process lines in input order and save each balance once. | A partially accepted order returns declined lines in the success value. A wholly declined basket returns them in rejection detail. |
| `checkout` | Pass the saved order to `consumeQuota` on the same transaction. Roll back the first flow on a quota rejection. | Translating a returned rejection into a rollback and back requires caller code. Would a small transaction adapter help? |

The split example assumes a consistent warehouse order. Production callers
must account for lock ordering and retries if priorities can be reversed.
The basket example uses all-or-nothing fulfillment per line. A declined
line consumes no inventory, so a smaller later line can still fit.

The checkout control deliberately returns the second rejection without
aborting. The first write commits. The rollback case throws a private
sentinel and catches only that sentinel outside the transaction. A missing
quota or an unexpected exception still propagates.

## Scope

The [runner](./flow.ts) supports repeated reads and decisions, an optional
terminal write, explicit stage IDs and typed rejection detail. Decisions
run synchronously. The [binding](./binding.ts) exposes only the read and
write operations needed by these examples. A definition records the stage
list for inspection. It does not persist a new recording format.

There is no global flow registry. Project-wide ID checks, strict replay,
trace exceptions, lint and production version support stay in
[#15](https://github.com/kitazzz/kycast/issues/15). Discuss open questions
in [#17](https://github.com/kitazzz/kycast/issues/17).

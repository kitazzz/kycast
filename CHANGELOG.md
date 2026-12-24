# Changelog

## Unreleased

- Added the `convert` option to `kycastMemory()` for columns whose insert and select types differ, such as `ColumnType<Date, string, string>`. Without it, reads return the written value, which does not match the declared type.
- Fixed `bulkUpsert` with more than 500 rows in memory mode. Like the SQL helpers, it now handles duplicate conflict keys per statement of 500 rows instead of per call, and keeps earlier chunks when a later one fails outside a transaction.
- Fixed recording evaluating a `condition` callback twice. A condition that returns a different value on each call could read a different row when `record` was enabled.
- Fixed `replay()` hiding an exception that the handler throws after it caught a recorded error. Only the reproduced error itself counts as a match now, so a handler that wraps it in a new error rejects with that error.
- Fixed `cast.query()` recordings containing queries that never ran. `compile()` alone and subqueries no longer add entries. A query error that the callback catches is now recorded with its name, message and code.
- Fixed replay of callbacks that ran concurrently and finished in a different order than they were called. Recordings now carry `seq`, and `replay()` sorts by it. When any recording lacks `seq`, the array order is used as before.
- `parseRecordings()` skips recordings with a missing or invalid scope, call or outcome, and `replay()` rejects them with `KycastInputError` instead of a `TypeError`.
- `replay()` restores `KycastConstraintError` with its `table`, `columns` and `constraint`. Recordings from earlier versions lack those fields and still produce an `Error` with the same name.

- Added the in-memory mode. `kycastMemory(initial, options)` returns a `Kycast<DB>` backed by rows in memory, plus `transaction()`, `rows()`, `seed()` and `snapshot()`. Handlers run unchanged in unit tests and in browsers or Web Workers: it uses no driver and no Node.js API. It evaluates the common condition operators with SQL null semantics, emulates transactions, the `forUpdate` guard, the TailorDB input rules and declared `unique` / `required` constraints (`KycastConstraintError`), and writes the same recordings as a database run. `cast.query()` and conditions it cannot evaluate raise `KycastInputError`. A shared contract test suite runs the same scenarios on SQLite, PGlite and the memory mode.

- Added recording and replay. `kycast(db, { record })` writes one JSON log line per callback with the rows it read, the writes it made and its outcome. `replay(recording, run)` runs your code against those lines without a database and rejects with `KycastReplayError` when a read, a write or the outcome differs. `parseRecordings(text)` extracts recordings from log text. See "Recording and replay" in the README for the limits, including that recordings contain row data.
- Exported the `Kycast<DB>` type for handlers that take `cast` as an argument, and `KycastOptions`.

- Added transactional row locking via `forUpdate: true` on Table API reads.

- Added TailorDB support with an SDK-generated Kysely connection and explicit join projections.

- Removed the `{ read, decide, write }` overload and the exported `Flow` type. In a query callback, await the read, call your business function with its result, then pass its return value to the write.

## 0.2.0

### Added

- **read → decide → write.** `cast.table(name)` and `cast.query()` accept `{ read, decide, write }`. `decide` is synchronous; if it throws, `write` does not run. The types of the read value, the decision and the written result are inferred separately.
- `select` / `returning` narrow the result type to the listed columns.
- `RecordNotFoundError` and `KycastInputError` are exported.
- `kycastLogger()` records failed queries (`level: "error"`) and accepts options `includeParameters`, `includeErrorMessage` and `onLoggerError`. Neither the logger nor `onLoggerError` failing (throw or reject) can fail a query or leave an unhandled rejection.
- Tests run on SQLite and PostgreSQL (PGlite). CI checks the packed tarball, and installing the commit as a Git dependency, from clean ESM and CJS projects.

### Breaking changes and migration

| Area | 0.1.0 | 0.2.0 | Migration |
|------|-------|-------|-----------|
| Kysely | `>=0.27.0` | `>=0.28.0 <0.30.0` | Upgrade Kysely to 0.28 or later. |
| TypeScript | — | 5.0 or later | Needed for `const` type parameters. |
| Explicit result types | `find<MyType>()` etc. | Removed | Use `select` / `returning`, or map the result. |
| `getOrThrow` not found | Plain `Error` | `RecordNotFoundError` (extends `NoResultError`) | The message is unchanged. `instanceof Error` still works. |
| `update` not found | `NoResultError` ("no result") | `RecordNotFoundError` (extends `NoResultError`) | `instanceof NoResultError` still works. |
| `findOne` without `orderBy` | Ordered by `createdAt desc` (failed on tables without `createdAt`) | No guaranteed order, `LIMIT 1` | Pass `orderBy: [{ column: "createdAt", direction: "desc" }]` to keep the old behavior. |
| `delete` of a missing id | Succeeded silently | Succeeds (now documented as idempotent) | None. |
| `bulkUpsert` with rows that specify different columns | Overwrote missing columns with defaults or NULL | Throws `KycastInputError`; no SQL is sent | Give every row the same columns, or split the call. |
| `upsert` / `bulkUpsert` with only conflict columns | Invalid SQL | Throws `KycastInputError`; no SQL is sent | Use `create` or `get` instead. |
| `TableWithId` | Any table with an `id` column | Tables whose selected `id` type is `string` | Tables with numeric or nullable ids can use `cast.query()`. |
| `FilterCondition` return type | `ReturnType<eb.eb>` | `Expression<SqlBool>` | None; the new type accepts more expressions. |
| `select` / `returning` with an array built at runtime | Typed as the full row | Listed columns are optional (`Partial<Pick<...>>`); literal arrays still give an exact `Pick` | Check optional columns, or write the column list as a literal. |
| Log event | `{ sql, parameters, durationMs }` | `{ level, sql, durationMs, parameters?, error? }` | `parameters` is omitted unless `includeParameters: true`. Handle `level: "error"` in custom loggers. |
| GitHub install with recent pnpm | — | Requires an `allowBuilds` entry (see README) | Add the entry pnpm prints to `pnpm-workspace.yaml`. |
| Default log output | `JSON.stringify` threw on `bigint`, failing the query | `bigint` written as `{ "$bigint": "..." }`; logger failures never fail a query | None. |
| Package exports | ESM imports resolved CJS types | Separate `.d.mts` / `.d.ts` per condition | None. |

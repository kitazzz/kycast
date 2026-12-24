import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kycastMemory, KycastReplayError, replay } from "../../dist/index.mjs";
import { locked, unlocked, placeOrder, request } from "./order.mjs";

const template = readFileSync(new URL("./Orders.qnt", import.meta.url), "utf8");
const input = request(1);

async function observe(read) {
  const records = [];
  const memory = kycastMemory(
    { stocks: [{ id: "s1", available: 35, safety: 5 }], orders: [] },
    { record: { name: "placeOrder", input, write: (r) => records.push(r) } }
  );
  assert.deepEqual(await memory.transaction((cast) => placeOrder(cast, input, read)), input);
  assert.equal(records.length, 1);
  const [record] = JSON.parse(JSON.stringify(records));
  await replay(record, (cast) => placeOrder(cast, input, read));
  return record;
}

// This projection only understands this particular read on the exercised path.
// It cannot infer the write semantics or transaction boundaries of arbitrary code.
function model(record) {
  const [read, update, insert] = record.calls;
  assert.equal(record.calls.length, 3);
  assert.deepEqual([read.table, read.method, read.args[0]], ["stocks", "get", input.stockId]);
  assert.deepEqual([update.table, update.method, update.args[0]], ["stocks", "update", input.stockId]);
  assert.deepEqual([insert.table, insert.method], ["orders", "create"]);
  const flag = read.args.length === 1 ? false : read.args[1].forUpdate;
  assert.equal(typeof flag, "boolean");
  const anchor = "action step = nextOrder(true)";
  assert.ok(template.includes(anchor));
  return template.replace(anchor, "action step = nextOrder(" + flag + ")");
}

const before = await observe(locked);
const after = await observe(unlocked);
assert.deepEqual(before.calls.slice(1), after.calls.slice(1));
await assert.rejects(
  replay(before, (cast) => placeOrder(cast, input, unlocked)),
  (error) => error instanceof KycastReplayError && /No recorded result for the read/.test(error.message)
);

assert.equal(model(before), template);
assert.notEqual(model(after), template);
writeFileSync(join(process.argv[2], "Orders.qnt"), model(after));
console.log("Both self-replays match. Cross-replay detects the removed lock option.");

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { kycast, replay } from "../../dist/index.mjs";
import { InsufficientStock, locked, unlocked, placeOrder, request } from "./order.mjs";

// run.sh owns a temporary cluster, listening only on its private Unix socket.
const socket = process.argv[2];
assert.match(socket, /^\/tmp\/kycast-orders\.[A-Za-z0-9]+\/socket$/);
const pool = new pg.Pool({
  host: socket, port: 55441, database: "postgres", user: "kycast", max: 4,
  statement_timeout: 5000, idle_in_transaction_session_timeout: 10000,
});
const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
const trace = JSON.parse(readFileSync(new URL("./counterexample.itf.json", import.meta.url), "utf8"));
const int = (n) => Number(n["#bigint"]);
const steps = trace.states.slice(1);
assert.equal(steps.length, 6);

function start(id, read) {
  const records = [];
  const input = request(id);
  const pid = Promise.withResolvers();
  const readDone = Promise.withResolvers();
  const decideDone = Promise.withResolvers();
  const proceed = Promise.withResolvers();
  const save = Promise.withResolvers();

  const result = db.transaction().setIsolationLevel("read committed").execute(async (tx) => {
    const { rows } = await sql`select pg_backend_pid() as pid`.execute(tx);
    pid.resolve(rows[0].pid);
    const cast = kycast(tx, { record: { name: "placeOrder", input, write: (r) => records.push(r) } });
    return placeOrder(cast, input, read, async (phase, value) => {
      if (phase === "read") {
        readDone.resolve(value);
        await proceed.promise;
      } else {
        decideDone.resolve(value);
        await save.promise;
      }
    });
  }).then(() => "committed", (error) => {
    if (error instanceof InsufficientStock) return "rejected";
    throw error;
  });

  // Fail a checkpoint if the transaction exits before reaching it.
  const wait = (gate) => Promise.race([
    gate.promise,
    result.then((status) => { throw new Error("Unexpected early exit: " + status); }),
  ]);
  return {
    pid: () => wait(pid),
    stock: () => wait(readDone),
    decide: () => { proceed.resolve(); return wait(decideDone); },
    finish: () => { proceed.resolve(); save.resolve(); return result; },
    async replayOwn() {
      assert.equal(records.length, 1);
      const record = JSON.parse(JSON.stringify(records[0]));
      await replay(record, (cast) => placeOrder(cast, input, read));
    },
  };
}

async function run(read) {
  await pool.query("insert into stocks values ('s1', 35, 5)");
  const jobs = new Map();
  try {
    if (read === unlocked) {
      for (const { event, stock, pc } of steps) {
        const id = int(event.order);
        if (event.phase === "read") {
          assert.ok(!jobs.has(id));
          jobs.set(id, start(id, read));
          assert.equal(await jobs.get(id).stock(), int(stock));
        } else if (event.phase === "decide") {
          assert.equal(await jobs.get(id).decide(), 5);
        } else {
          assert.equal(event.phase, "commit");
          assert.equal(await jobs.get(id).finish(), "committed");
        }
        const { rows } = await pool.query(
          "select available, (select count(*)::int from orders) as n from stocks"
        );
        assert.deepEqual(rows[0], {
          available: int(stock),
          n: pc["#map"].filter(([, phase]) => phase === "committed").length,
        });
      }
    } else {
      // The counterexample schedule cannot make progress with the lock held.
      const a = start(1, read);
      jobs.set(1, a);
      assert.equal(await a.stock(), 35);
      const b = start(2, read);
      jobs.set(2, b);
      const pids = [await a.pid(), await b.pid()];
      let blocked = false;
      for (let i = 0; i < 150; i++) {
        const { rows } = await pool.query("select $1::int = any(pg_blocking_pids($2::int)) as waiting", pids);
        if (rows[0].waiting) { blocked = true; break; }
        await delay(10);
      }
      assert.ok(blocked, "The second read must wait for the first transaction");
      assert.equal(await a.decide(), 5);
      assert.equal(await a.finish(), "committed");
      assert.equal(await b.stock(), 5);
      assert.equal(await b.finish(), "rejected");
    }
    assert.equal(jobs.size, 2);
    for (const job of jobs.values()) await job.replayOwn();
    const { rows } = await pool.query(
      "select available, (select sum(quantity)::int from orders) as accepted from stocks"
    );
    assert.deepEqual(rows[0], { available: 5, accepted: read === locked ? 30 : 60 });
    console.log(read.name, rows[0], "2 matching self-replays");
  } finally {
    await Promise.allSettled([...jobs.values()].map((job) => job.finish()));
  }
}

try {
  await pool.query("create table stocks (id text primary key, available int, safety int)");
  await pool.query('create table orders (id text primary key, "stockId" text, quantity int)');
  await run(unlocked);
  await pool.query("delete from orders; delete from stocks");
  await run(locked);
} finally {
  await db.destroy();
}

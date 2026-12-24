#!/bin/sh
set -eu
cd "$(dirname "$0")"

for dep in node java quint initdb pg_ctl; do
  command -v "$dep" >/dev/null || { echo "Missing $dep" >&2; exit 1; }
done
test -f ../../dist/index.mjs || { echo "Run pnpm build first" >&2; exit 1; }
work=$(mktemp -d /tmp/kycast-orders.XXXXXXXX)
cleanup() {
  if test -f "$work/data/postmaster.pid"; then
    pg_ctl -D "$work/data" -m fast -w stop >/dev/null || return 1
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

mkdir "$work/locked" "$work/unlocked" "$work/socket"
cp Orders.qnt "$work/locked/"
node record.mjs "$work/unlocked"
verify_orders() {
  (cd "$1" && quint verify Orders.qnt --backend=tlc --invariant=safe --max-steps=6)
}

verify_orders "$work/locked" >"$work/locked.log" 2>&1 || { cat "$work/locked.log"; exit 1; }
grep 'distinct states found' "$work/locked.log"
if verify_orders "$work/unlocked" >"$work/unlocked.log" 2>&1; then
  echo "Missing expected counterexample" >&2
  exit 1
fi
# A tool failure or timeout is not evidence of the intended violation.
grep -q 'Invariant .* is violated' "$work/unlocked.log" || { cat "$work/unlocked.log"; exit 1; }
grep 'Found an issue' "$work/unlocked.log"

# Only the new cluster is used. Do not connect to an application database.
initdb -D "$work/data" -U kycast --no-locale -E UTF8 -A trust >/dev/null
pg_ctl -D "$work/data" -l "$work/server.log" -o "-h '' -k $work/socket -p 55441 -F" -w start >/dev/null
node postgres.mjs "$work/socket"

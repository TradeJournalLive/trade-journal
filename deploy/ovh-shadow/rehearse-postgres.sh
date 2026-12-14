#!/usr/bin/env bash
set -euo pipefail

if [[ $(id -u) == 0 ]]; then
  printf '%s\n' 'Run this rehearsal as an unprivileged user, not root.' >&2
  exit 1
fi
for binary in initdb pg_ctl psql pg_dump pg_restore; do
  command -v "$binary" >/dev/null || { printf 'Missing PostgreSQL binary: %s\n' "$binary" >&2; exit 1; }
done

umask 077
work=$(mktemp -d /tmp/tj-pg.XXXXXX)
run() { env -i PATH="$PATH" HOME="$work" LC_ALL=C "$@"; }
cleanup() {
  if [[ -f "$work/data/postmaster.pid" ]]; then
    run pg_ctl -D "$work/data" -m fast -w stop >/dev/null || {
      printf 'Temporary PostgreSQL did not stop; inspect %s\n' "$work" >&2
      return 1
    }
  fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$work/socket"

# Use a private Unix socket and clear inherited PG* settings. No TCP or existing database is used.
run initdb -D "$work/data" -U rehearsal --auth-local=trust --auth-host=reject --no-locale -E UTF8 >/dev/null
if ! run pg_ctl -D "$work/data" -l "$work/postgres.log" -o "-h '' -k $work/socket" -w start >/dev/null; then
  printf 'Temporary PostgreSQL failed to start.\n' >&2
  [[ ! -f "$work/postgres.log" ]] || tail -20 "$work/postgres.log" >&2
  exit 1
fi
db() { run psql -X -w -h "$work/socket" -U rehearsal -v ON_ERROR_STOP=1 "$@"; }
db -d postgres -c 'CREATE DATABASE shadow_source' >/dev/null
db -d postgres -c 'CREATE DATABASE shadow_restored' >/dev/null

db -d shadow_source >/dev/null <<'SQL'
CREATE TABLE signals (id text PRIMARY KEY, received_at timestamptz NOT NULL);
CREATE TABLE trades (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  signal_id text UNIQUE NOT NULL REFERENCES signals(id),
  net_pnl numeric(12,2) NOT NULL
);
INSERT INTO signals VALUES ('fixture-win', '2026-01-05 04:00:00Z'), ('fixture-loss', '2026-01-05 05:00:00Z');
INSERT INTO trades(signal_id, net_pnl) VALUES ('fixture-win', 1100.20), ('fixture-loss', -400.15);
SQL

run pg_dump -w -h "$work/socket" -U rehearsal -Fc -f "$work/shadow.dump" shadow_source
run pg_restore -w -h "$work/socket" -U rehearsal --exit-on-error --single-transaction \
  --no-owner --no-privileges -d shadow_restored "$work/shadow.dump"

snapshot() {
  db -At -d "$1" -c "SELECT jsonb_build_object(
    'signals', (SELECT jsonb_agg(s ORDER BY id) FROM signals s),
    'trades', (SELECT jsonb_agg(t ORDER BY id) FROM trades t),
    'net', (SELECT SUM(net_pnl) FROM trades));"
}
source=$(snapshot shadow_source)
restored=$(snapshot shadow_restored)
[[ -n "$source" && "$source" == "$restored" ]] || { printf 'Restored data did not match.\n' >&2; exit 1; }

db -d shadow_restored >/dev/null <<'SQL'
DO $$
DECLARE new_id bigint;
BEGIN
  INSERT INTO signals VALUES ('fixture-next', '2026-01-05 06:00:00Z');
  INSERT INTO trades(signal_id, net_pnl) VALUES ('fixture-next', 0) RETURNING id INTO new_id;
  IF new_id <> 3 THEN RAISE EXCEPTION 'Identity sequence did not restore'; END IF;
  BEGIN
    INSERT INTO trades(signal_id, net_pnl) VALUES ('fixture-win', 0);
    RAISE EXCEPTION 'Duplicate trade was not rejected';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO trades(signal_id, net_pnl) VALUES ('fixture-missing', 0);
    RAISE EXCEPTION 'Missing signal was not rejected';
  EXCEPTION WHEN foreign_key_violation THEN NULL;
  END;
END $$;
SQL

printf '%s\n' 'PASS: PostgreSQL restored the fixture rows, exact net P&L, identity sequence, and integrity constraints.'

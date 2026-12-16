#!/usr/bin/env bash
# Rebuilds the live Raqimo schema in a throwaway local Postgres and runs the
# schema test suites against it. Run this before pushing any migration.
#
#   PGHOST=127.0.0.1 PGPORT=5432 PGUSER=postgres PGPASSWORD=postgres ./supabase/tests/run.sh
#
# How the replica is built (matches production column-for-column):
#   1. 00_supabase_shim.sql          auth.users, auth.uid(), anon/authenticated roles
#   2. 00b_supabase_shim_extra.sql   storage schema, auth.jwt(), realtime publication
#   3. 00c_pre_raqimo_live_tables.sql  the tables the project had before Raqimo
#   4. every migration from 20260909000100_reconcile_live_schema.sql onward.
#      (001_hasebha_* and 20260908* describe the original schema that the
#      reconcile migration replaced on the live project; they are history only.)
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
DB="${TEST_DB:-raqimo_test}"

export PGHOST="${PGHOST:-127.0.0.1}"
export PGPORT="${PGPORT:-5432}"
export PGUSER="${PGUSER:-postgres}"

echo "==> recreating $DB"
psql -q -d postgres -c "drop database if exists $DB;" -c "create database $DB;"

echo "==> applying local Supabase shims + pre-Raqimo tables"
for f in 00_supabase_shim.sql 00b_supabase_shim_extra.sql 00c_pre_raqimo_live_tables.sql; do
  psql -q -d "$DB" -v ON_ERROR_STOP=1 -f "$HERE/$f" >/dev/null 2>&1
done

echo "==> applying migrations"
for f in "$ROOT"/supabase/migrations/20[2-9][0-9]*.sql; do
  case "$(basename "$f")" in 20260908*) continue ;; esac
  echo "    $(basename "$f")"
  psql -q -d "$DB" -v ON_ERROR_STOP=1 -f "$f" >/dev/null 2>&1 || {
    echo "FAILED: $(basename "$f")"; psql -d "$DB" -v ON_ERROR_STOP=1 -f "$f" 2>&1 | grep -m5 ERROR; exit 1; }
done

echo "==> running tests"
for t in "$HERE"/0[1-9]_*.sql "$HERE"/[1-9][0-9]_*.sql; do
  echo "--- $(basename "$t")"
  # psql exits non-zero on the first failing assertion (ON_ERROR_STOP)
  if ! out=$(psql -q -d "$DB" -v ON_ERROR_STOP=1 -f "$t" 2>&1); then
    echo "$out" | grep -E "PASS|FAIL|ERROR"; echo "SUITE FAILED: $(basename "$t")"; exit 1
  fi
  echo "$out" | grep -E "PASS|FAIL" || true
done
echo "==> all schema tests passed"

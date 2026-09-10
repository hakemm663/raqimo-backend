#!/usr/bin/env bash
# Applies every migration to a throwaway Postgres database and runs the
# schema tests against it. Use this before pushing a migration to Supabase.
#
#   PGHOST=127.0.0.1 PGPORT=5433 PGUSER=postgres ./supabase/tests/run.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
DB="${TEST_DB:-hasebha_test}"

export PGHOST="${PGHOST:-127.0.0.1}"
export PGPORT="${PGPORT:-5433}"
export PGUSER="${PGUSER:-postgres}"

echo "==> recreating $DB"
psql -q -d postgres -c "drop database if exists $DB;" -c "create database $DB;"

echo "==> applying supabase shim (local only)"
psql -q -d "$DB" -v ON_ERROR_STOP=1 -f "$HERE/00_supabase_shim.sql" >/dev/null

echo "==> applying migrations"
for f in "$ROOT"/supabase/migrations/*.sql; do
  echo "    $(basename "$f")"
  psql -q -d "$DB" -v ON_ERROR_STOP=1 -f "$f" >/dev/null
done

echo "==> running tests"
psql -q -d "$DB" -v ON_ERROR_STOP=1 -f "$HERE/01_rls_and_money.sql"

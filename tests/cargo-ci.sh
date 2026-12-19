#!/usr/bin/env bash
set -euo pipefail
# Use a clean database in a GitHub Actions service container only.
: "${CI:?CI only}"
test "$PGDATABASE" = cargo_fixture
export PGOPTIONS="-c statement_timeout=15000"
sql() { psql -X -v ON_ERROR_STOP=1 -qAt "$@"; }
sql -f tests/cargo-fixture.sql
for migration in supabase/migrations/*cargo*.sql supabase/migrations/*v371_load.sql; do echo "$migration"; done | sort -u | while read -r migration; do
  echo "$migration"
  sql -f "$migration"
done
sql -f tests/cargo-movements.sql
sql -f tests/cargo-acceptance.sql
# Two authenticated connections, different actors, same displayed version.
item=$(sql -c "select id from cargo_items where driver_id=102 and status='loaded' order by id limit 1")
test -n "$item"
stamp=$(sql -c "select updated_at from cargo_items where id=$item")
write_qty() {
  sql -c "begin;set local role authenticated;set local request.jwt.claims='{\"app_metadata\":{\"telegram_id\":$1}}';
  select cargo_v371(jsonb_build_object('key',gen_random_uuid(),'op','adjust','cargo',$item,'version','$stamp','qty',$2));
  select pg_sleep(0.5);commit;"
}
write_qty 101 7 > admin.log 2>&1 &
a=$!
write_qty 102 8 > driver.log 2>&1 &
b=$!
wins=0
if wait "$a"; then wins=$((wins+1)); fi
if wait "$b"; then wins=$((wins+1)); fi
cat admin.log driver.log
test "$wins" = 1
grep -q 'Остаток изменился' admin.log driver.log
test "$(sql -c "select count(*) from cargo_movements where cargo_id=$item and operation='adjust'")" = 1
echo '24 concurrency passed'

#!/usr/bin/env bash
# ensure_db_roles (install/lib/bundle.sh) against two real Postgres 16 clusters: a dump that grants
# to app_user and agora_runtime loads into a FRESH cluster once the roles exist (and does not
# before: psql runs it with ON_ERROR_STOP), a dump from before agora_runtime loads too, and a role
# that already has its login keeps it. The dump is made the way install/backup.sh makes it.
# Needs Docker (any engine; runc is fine). Uses names starting agora-rt-restore- and removes them.
#
#   bash test/install/restore-roles.test.sh
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
# shellcheck source=../../install/lib/common.sh
. "$ROOT/install/lib/common.sh"
# shellcheck source=../../install/lib/bundle.sh
. "$ROOT/install/lib/bundle.sh"
pick_docker || { echo 'Docker is not reachable' >&2; exit 1; }

ID=agora-rt-restore-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
T=$(mktemp -d)
cleanup() { dk rm -f "$ID-src" "$ID-fresh" >/dev/null 2>&1 || true; rm -rf "$T"; }
trap cleanup EXIT
n=0 failed=0
check() { n=$((n + 1)); if [ "$2" = "$3" ]; then printf 'ok    %s\n' "$1"; else printf 'FAIL  %s\n      expected: %s\n      actual:   %s\n' "$1" "$2" "$3"; failed=$((failed + 1)); fi; }

start() { # start <name>: a cluster like the install's (superuser accord, database agora)
    dk run -d --name "$1" -e POSTGRES_USER=accord -e POSTGRES_DB=agora -e POSTGRES_PASSWORD=pw postgres:16-alpine >/dev/null
    for _ in $(seq 1 60); do dk exec "$1" pg_isready -U accord -d agora >/dev/null 2>&1 && break; sleep 1; done
    sleep 2
}
sql() { dk exec -i "$1" psql -U accord -d "${3:-agora}" -At -v ON_ERROR_STOP=1 -q -c "$2"; }
start "$ID-src"
start "$ID-fresh"

# The source install: both roles, a table with row-level security for app_user, rights for both
sql "$ID-src" "CREATE ROLE app_user NOLOGIN; CREATE ROLE agora_runtime LOGIN BYPASSRLS PASSWORD 'x';
  CREATE TABLE things (id int PRIMARY KEY, owner_id text);
  ALTER TABLE things ENABLE ROW LEVEL SECURITY;
  CREATE POLICY things_own ON things TO app_user USING (owner_id = current_setting('app.current_user_id', true));
  GRANT SELECT, INSERT, UPDATE, DELETE ON things TO app_user;
  GRANT SELECT, INSERT, UPDATE, DELETE ON things TO agora_runtime;" >/dev/null
dk exec "$ID-src" pg_dump -U accord -d agora --clean --if-exists --no-owner > "$T/new.sql"
# A dump from before this release: no agora_runtime anywhere in it
sql "$ID-src" "REVOKE ALL ON things FROM agora_runtime" >/dev/null
dk exec "$ID-src" pg_dump -U accord -d agora --clean --if-exists --no-owner > "$T/old.sql"
check 'the new dump grants to agora_runtime' 1 "$(grep -c 'TO agora_runtime' "$T/new.sql" | sed 's/^[1-9][0-9]*$/1/')"
check 'the old dump has no agora_runtime' 0 "$(grep -c 'agora_runtime' "$T/old.sql" || true)"

load() { dk exec -i "$ID-fresh" psql -U accord -d agora -v ON_ERROR_STOP=1 -q < "$1" >/dev/null 2>&1; }
pg_psql_stdin() { dk exec -i "$ID-fresh" psql -U accord -d postgres -v ON_ERROR_STOP=1 -q -f -; }

# A fresh cluster has neither role, and the dump stops at the first GRANT
if load "$T/new.sql"; then r=loaded; else r=stopped; fi
check 'fresh cluster, no roles yet: the dump stops (the reason restore.sh creates them first)' stopped "$r"

ensure_db_roles
check 'ensure_db_roles: both roles exist' 2 "$(sql "$ID-fresh" "SELECT count(*) FROM pg_roles WHERE rolname IN ('app_user','agora_runtime')" postgres)"
check 'ensure_db_roles: neither can log in yet' 0 "$(sql "$ID-fresh" "SELECT count(*) FROM pg_roles WHERE rolname IN ('app_user','agora_runtime') AND rolcanlogin" postgres)"
check 'ensure_db_roles: agora_runtime bypasses row-level security, app_user does not' 'agora_runtime' "$(sql "$ID-fresh" "SELECT rolname FROM pg_roles WHERE rolname IN ('app_user','agora_runtime') AND rolbypassrls" postgres)"
if load "$T/new.sql"; then r=loaded; else r=stopped; fi
check 'fresh cluster, roles first: the new dump loads' loaded "$r"
check 'the restored table carries agora_runtime its four rights' t "$(sql "$ID-fresh" "SELECT bool_and(has_table_privilege('agora_runtime', 'things', p)) FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p")"
check 'the restored table keeps its policy for app_user' 1 "$(sql "$ID-fresh" "SELECT count(*) FROM pg_policies WHERE tablename = 'things' AND 'app_user' = ANY(roles)")"

# An older bundle on a cluster that already ran the new release (roles exist, one with a login)
sql "$ID-fresh" "ALTER ROLE agora_runtime LOGIN PASSWORD 'x'" postgres >/dev/null
ensure_db_roles
check 'ensure_db_roles on a cluster that has them: the login is left alone' t "$(sql "$ID-fresh" "SELECT rolcanlogin FROM pg_roles WHERE rolname = 'agora_runtime'" postgres)"
check 'ensure_db_roles: twice is fine, still one of each' 2 "$(sql "$ID-fresh" "SELECT count(*) FROM pg_roles WHERE rolname IN ('app_user','agora_runtime')" postgres)"
sql "$ID-fresh" "DROP DATABASE agora WITH (FORCE)" postgres >/dev/null
sql "$ID-fresh" "CREATE DATABASE agora OWNER accord" postgres >/dev/null
if load "$T/old.sql"; then r=loaded; else r=stopped; fi
check 'an older dump (no agora_runtime in it) loads into a cluster that has the role' loaded "$r"
check 'the older dump leaves agora_runtime without rights until migrate re-applies them' f "$(sql "$ID-fresh" "SELECT has_table_privilege('agora_runtime', 'things', 'SELECT')")"

printf '\n%d checks, %d failed\n' "$n" "$failed"
[ "$failed" = 0 ]

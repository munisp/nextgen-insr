#!/bin/bash
# 2026-11-29 (W1-I): first-boot provisioning for the repmgr HA cluster
# (infra/postgres/docker-compose.postgres-ha.yml). Creates the application
# roles + databases that the other HA composes hardcode:
#   - keycloak  / keycloak  DB  (infra/keycloak/ha: KC_DB_URL .../keycloak)
#   - temporal  / temporal  DB  (infra/temporal/ha: POSTGRES_SEEDS=postgres-primary)
#   - permify   / permify   DB  (infra/permify/ha: PERMIFY_DATABASE_URI)
# Passwords come from the same env vars those composes use so both sides agree.
# Runs once on the initial primary (postgres-0) via the bitnami image's
# /docker-entrypoint-initdb.d mechanism; repmgr replicates the result.
# Fails closed: set -euo pipefail — a half-provisioned cluster aborts init.
set -euo pipefail

KC_DB_USER="${KC_DB_USER:-keycloak}"
KC_DB_PASSWORD="${KC_DB_PASSWORD:-keycloak-secret}"
TEMPORAL_DB_USER="${TEMPORAL_DB_USER:-temporal}"
TEMPORAL_DB_PASSWORD="${TEMPORAL_DB_PASSWORD:-temporal-secret}"
PERMIFY_DB_USER="${PERMIFY_DB_USER:-permify}"
PERMIFY_DB_PASSWORD="${PERMIFY_DB_PASSWORD:-permify-secret}"

create_role_and_db() {
  local role="$1" password="$2" db="$3"
  psql -v ON_ERROR_STOP=1 -U postgres -d postgres <<SQL
DO \$\$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN
    CREATE ROLE ${role} LOGIN PASSWORD '${password}';
  ELSE
    ALTER ROLE ${role} WITH LOGIN PASSWORD '${password}';
  END IF;
END
\$\$;
SQL
  if ! psql -U postgres -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='${db}'" | grep -q 1; then
    createdb -U postgres -O "${role}" "${db}"
  fi
}

create_role_and_db "${KC_DB_USER}"       "${KC_DB_PASSWORD}"       keycloak
create_role_and_db "${TEMPORAL_DB_USER}" "${TEMPORAL_DB_PASSWORD}" temporal
create_role_and_db "${PERMIFY_DB_USER}"  "${PERMIFY_DB_PASSWORD}"  permify

# Temporal's schema tool needs a second visibility database.
if ! psql -U postgres -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname='temporal_visibility'" | grep -q 1; then
  createdb -U postgres -O "${TEMPORAL_DB_USER}" temporal_visibility
fi

echo "[postgres-ha-init] keycloak / temporal / temporal_visibility / permify roles + databases ready"

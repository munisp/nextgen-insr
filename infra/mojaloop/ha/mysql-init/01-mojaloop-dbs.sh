#!/bin/bash
# 2026-11-29 (W1-I): create the three Mojaloop v17 schemas + per-service users
# that docker-compose.mojaloop-ha.yml references (central_ledger,
# account_lookup, central_settlement). Runs once on first MySQL initialisation
# via the official image's /docker-entrypoint-initdb.d mechanism.
# Users authenticate with mysql_native_password — required by Mojaloop's
# knex/mysql2 drivers on MySQL 8.4 (caching_sha2_password is unsupported).
# Fails closed: any error aborts initialisation (set -euo pipefail) rather
# than leaving a half-provisioned switch database.
set -euo pipefail

: "${ML_DB_PASSWORD:?ML_DB_PASSWORD must be set for Mojaloop DB user provisioning}"

mysql -uroot -p"${MYSQL_ROOT_PASSWORD}" <<SQL
CREATE DATABASE IF NOT EXISTS central_ledger   CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
CREATE DATABASE IF NOT EXISTS account_lookup   CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;
CREATE DATABASE IF NOT EXISTS central_settlement CHARACTER SET utf8mb4 COLLATE utf8mb4_bin;

CREATE USER IF NOT EXISTS 'central_ledger'@'%'     IDENTIFIED WITH mysql_native_password BY '${ML_DB_PASSWORD}';
CREATE USER IF NOT EXISTS 'account_lookup'@'%'     IDENTIFIED WITH mysql_native_password BY '${ML_DB_PASSWORD}';
CREATE USER IF NOT EXISTS 'central_settlement'@'%' IDENTIFIED WITH mysql_native_password BY '${ML_DB_PASSWORD}';

GRANT ALL PRIVILEGES ON central_ledger.*     TO 'central_ledger'@'%';
GRANT ALL PRIVILEGES ON account_lookup.*     TO 'account_lookup'@'%';
GRANT ALL PRIVILEGES ON central_settlement.* TO 'central_settlement'@'%';
FLUSH PRIVILEGES;
SQL

echo "[mojaloop-mysql-init] central_ledger / account_lookup / central_settlement schemas + users ready"

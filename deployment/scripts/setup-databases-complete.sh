#!/bin/bash

# Complete Database Setup and Migration Script
# This script sets up all databases for the insurance platform

set -e

echo "======================================"
echo "Insurance Platform Database Setup"
echo "======================================"
echo ""

# Check for required environment variables
if [ -z "$DATABASE_URL" ]; then
    echo "❌ ERROR: DATABASE_URL environment variable is required"
    echo ""
    echo "Example:"
    echo "  export DATABASE_URL='postgresql://user:password@host:5432/insurance_db'"
    echo ""
    exit 1
fi

echo "✓ DATABASE_URL found"
echo ""

# Extract database connection details
DB_HOST=$(echo $DATABASE_URL | sed -n 's/.*@\([^:]*\).*/\1/p')
DB_PORT=$(echo $DATABASE_URL | sed -n 's/.*:\([0-9]*\)\/.*/\1/p')
DB_USER=$(echo $DATABASE_URL | sed -n 's/.*\/\/\([^:]*\).*/\1/p')
DB_PASS=$(echo $DATABASE_URL | sed -n 's/.*:\([^@]*\)@.*/\1/p')
DB_NAME=$(echo $DATABASE_URL | sed -n 's/.*\/\([^?]*\).*/\1/p')

echo "Database Configuration:"
echo "  Host: $DB_HOST"
echo "  Port: $DB_PORT"
echo "  User: $DB_USER"
echo "  Database: $DB_NAME"
echo ""

# Test database connection
echo "Testing database connection..."
PGPASSWORD=$DB_PASS psql -h $DB_HOST -p $DB_PORT -U $DB_USER -d $DB_NAME -c "SELECT version();" > /dev/null 2>&1

if [ $? -eq 0 ]; then
    echo "✓ Database connection successful"
else
    echo "❌ Failed to connect to database"
    exit 1
fi
echo ""

# Run migrations for insurance-platform Go services
echo "======================================"
echo "Running Go Services Migrations"
echo "======================================"
echo ""

if [ -f "/home/ubuntu/insurance-platform/init-all-databases.sql" ]; then
    echo "Applying schema migrations..."
    PGPASSWORD=$DB_PASS psql -h $DB_HOST -p $DB_PORT -U $DB_USER -d $DB_NAME -f /home/ubuntu/insurance-platform/init-all-databases.sql
    
    if [ $? -eq 0 ]; then
        echo "✓ Go services schema applied successfully"
    else
        echo "⚠️  Warning: Some migrations may have failed"
    fi
else
    echo "⚠️  Warning: init-all-databases.sql not found"
fi
echo ""

# 2026-10-03 (W7-B11): Customer Portal migration block removed — it cd'd into
# /home/ubuntu/customer-portal-full and ran `pnpm db:push`; that app is retired
# (succeeded by the monolith member portal, /member/*). Member-portal schema is
# managed by the monolith's own drizzle migrations from the repo root.
echo ""

# 2026-11-29 (DECON): telco service database setup removed — the
# telco-data-integration-service module was deleted as a non-insurance
# vertical (decon-audit REMOVE class). Existing telco_db data, if any, is
# left untouched (no destructive drop performed by setup scripts).

# Setup fraud database
echo "======================================"
echo "Running Fraud Database Migrations"
echo "======================================"
echo ""

FRAUD_DB_URL="${DATABASE_URL/insurance_db/fraud_db}"

echo "Creating fraud_db if not exists..."
PGPASSWORD=$DB_PASS psql -h $DB_HOST -p $DB_PORT -U $DB_USER -d postgres -c "CREATE DATABASE fraud_db;" 2>/dev/null || echo "Database fraud_db already exists"

PGPASSWORD=$DB_PASS psql -h $DB_HOST -p $DB_PORT -U $DB_USER -d fraud_db <<EOF
CREATE TABLE IF NOT EXISTS fraud_records (
    id VARCHAR(36) PRIMARY KEY,
    company_id VARCHAR(36) NOT NULL,
    customer_identifier VARCHAR(255) NOT NULL,
    fraud_type VARCHAR(50) NOT NULL,
    amount DECIMAL(12,2),
    description TEXT,
    reported_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    status VARCHAR(20) DEFAULT 'reported'
);

CREATE TABLE IF NOT EXISTS companies (
    id VARCHAR(36) PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    api_key VARCHAR(255) UNIQUE NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS fraud_checks (
    id VARCHAR(36) PRIMARY KEY,
    company_id VARCHAR(36) NOT NULL,
    customer_identifier VARCHAR(255) NOT NULL,
    match_count INTEGER DEFAULT 0,
    risk_level VARCHAR(20),
    checked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_fraud_customer ON fraud_records(customer_identifier);
CREATE INDEX idx_fraud_company ON fraud_records(company_id);
CREATE INDEX idx_check_customer ON fraud_checks(customer_identifier);

EOF
echo "✓ Fraud database schema created"
echo ""

# Summary
echo "======================================"
echo "Database Setup Complete!"
echo "======================================"
echo ""
echo "Databases configured:"
echo "  ✓ insurance_db (Go services + customer portal)"
# 2026-11-29 (DECON): telco_db line removed (module deleted).
echo "  ✓ fraud_db (cross-company fraud detection)"
echo ""
echo "Next steps:"
echo "  1. Seed test data: ./seed-test-data.sh"
echo "  2. Start services: ./start-platform.sh"
echo "  3. Verify health: ./monitor-platform.sh"
echo ""

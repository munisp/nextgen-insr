-- 0110_w10c_expert_routing.sql (W10-C, 2026-12-01) — Digital-First Self-Service
-- + Human Expert Routing persistence.
--
--   1. expert_tasks — the unified task queue across domains.
--   2. expert_task_events — append-only event log (immutable audit trail).
--   3. expert_capacity — per-expert concurrency limits, admin-managed.
--
-- Hand-written, idempotent (IF NOT EXISTS / DO blocks) — matches the
-- 0096/0101/0104 style; applied exactly-once by the step-4b ledger.

-- ── Enums ────────────────────────────────────────────────────────────────────
DO $$ BEGIN CREATE TYPE "expert_task_domain" AS ENUM ('underwriting','claims','servicing','onboarding','complaints'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "expert_task_priority" AS ENUM ('low','normal','high','urgent'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN CREATE TYPE "expert_task_status" AS ENUM ('open','assigned','in_progress','awaiting_member','resolved','cancelled'); EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── 1. Expert tasks ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "expert_tasks" (
  "id" serial PRIMARY KEY,
  "tenantId" integer,
  "domain" "expert_task_domain" NOT NULL,
  "subjectType" varchar(64) NOT NULL,     -- claim | policy | quote | customer | general
  "subjectId" integer NOT NULL,           -- polymorphic FK (domain+subjectType determines table)
  "priority" "expert_task_priority" NOT NULL DEFAULT 'normal',
  "status" "expert_task_status" NOT NULL DEFAULT 'open',
  "assignedTo" integer REFERENCES "users"("id"),
  "assignedAt" timestamp,
  "slaDueAt" timestamp NOT NULL,
  "resolutionSummary" text,
  "createdByMember" boolean NOT NULL DEFAULT false,
  "createdBy" integer,
  "createdAt" timestamp DEFAULT now() NOT NULL,
  "updatedAt" timestamp DEFAULT now() NOT NULL,
  "resolvedAt" timestamp
);
CREATE INDEX IF NOT EXISTS "extask_domain_status_idx" ON "expert_tasks" ("domain", "status");
CREATE INDEX IF NOT EXISTS "extask_assigned_idx" ON "expert_tasks" ("assignedTo", "status");
CREATE INDEX IF NOT EXISTS "extask_sla_idx" ON "expert_tasks" ("slaDueAt");
CREATE INDEX IF NOT EXISTS "extask_subject_idx" ON "expert_tasks" ("subjectType", "subjectId");
CREATE INDEX IF NOT EXISTS "extask_tenant_idx" ON "expert_tasks" ("tenantId");

-- ── 2. Expert task events (append-only) ──────────────────────────────────────
CREATE TABLE IF NOT EXISTS "expert_task_events" (
  "id" serial PRIMARY KEY,
  "taskId" integer NOT NULL REFERENCES "expert_tasks"("id") ON DELETE CASCADE,
  "event" varchar(64) NOT NULL,           -- triaged | assigned | claimed | status_changed | resolved | member_replied | note_added
  "actor" varchar(128) NOT NULL,          -- user:<id> | member:<id> | system
  "payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "createdAt" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "extevt_task_idx" ON "expert_task_events" ("taskId", "createdAt");

-- ── 3. Expert capacity ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS "expert_capacity" (
  "id" serial PRIMARY KEY,
  "userId" integer NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "domain" "expert_task_domain" NOT NULL,
  "maxConcurrent" integer NOT NULL DEFAULT 5,
  "active" boolean NOT NULL DEFAULT true,
  "tenantId" integer,
  "updatedAt" timestamp DEFAULT now() NOT NULL,
  UNIQUE ("userId", "domain")
);
CREATE INDEX IF NOT EXISTS "excap_user_idx" ON "expert_capacity" ("userId");
CREATE INDEX IF NOT EXISTS "excap_domain_active_idx" ON "expert_capacity" ("domain", "active");

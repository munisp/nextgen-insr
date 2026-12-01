# Expert Routing Philosophy & Rules (W10-C, 2026-12-01)

## Philosophy: Digital-First, Human-When-Necessary

The platform's default posture is **self-service**. Members can file claims,
make payments, request endorsements, renew policies, and check statuses
without expert intervention. An expert (human staff) is engaged only when
one or more of the following conditions is met:

1. **High value** — the financial exposure exceeds a calibrated threshold.
2. **High risk** — fraud score, cyber tier, or abnormal indicators cross a
   calibrated threshold.
3. **High complexity** — fleet policies, corporate structures, reinsurance
   cessions, or complex endorsements.
4. **Vulnerable customer** — the customer record carries a vulnerable flag.
5. **Explicit member request** — the member says "talk to a human".

Condition 5 is absolute: any explicit member request for human help
**always** routes to an expert, regardless of value/risk/complexity. This
is a dated principle (2026-12-01) and is hard-coded in the triage engine.

## Triage Rule Table (v1, 2026-12-01)

| Rule | Trigger | Route | Priority |
|------|---------|-------|----------|
| R1 | `memberExplicitRequest === true` | expert | high |
| R2 | `valueKobo >= 200_000_000_00` (NGN 200m) | expert | urgent |
| R3 | `valueKobo >= 50_000_000_00` (NGN 50m) | expert | high |
| R4 | `fraudScore >= 0.7` | expert | urgent |
| R5 | `riskFlags` non-empty | expert | high |
| R6 | `complexityFlags` intersects `[fleet_multi_vehicle, corporate_policy, complex_endorsement, reinsurance_ceded]` | expert | high |
| R7 | `vulnerableCustomer === true` | expert | high |
| R8 | None of the above | self_service | normal |

The triage engine (`server/routers/expertRouting.ts:computeTriage`) is a
**pure exported function**: deterministic, unit-testable, versioned
(`TRIAGE_VERSION = "2026-12-01-v1"`). Changing a rule changes the version
and requires a matching test update.

## Privacy Rules

Members see **only**:
- Expert first name
- Expert role (e.g. "admin", "user")
- SLA due date
- Task status
- "With expert since" timestamp

Members **never** see:
- Expert email, phone, or any other contact detail
- Internal notes or resolution summaries
- Staff identifiers (user ID, keycloakSub, etc.)
- Other members' tasks

The `memberView` procedure enforces this at the API layer
(`projectMemberTask` whitelist); the UI (`MemberSupportHub`,
`ExpertStatusCard`) receives only the whitelisted fields.

## SLA Configuration

SLA due-at is computed per `domain + priority` from a dated config constant
(`SLA_CONFIG` in `server/routers/expertRouting.ts`). No cron job is required
for the queue projection — the due-at is computed at creation and the queue
query projects breach/due-soon status with SQL-level `CASE` expressions.

| Domain | low | normal | high | urgent |
|--------|-----|--------|------|--------|
| claims | 72h | 48h | 24h | 4h |
| servicing | 96h | 48h | 24h | 4h |
| complaints | 96h | 48h | 24h | 4h |
| underwriting | 120h | 72h | 48h | 24h |
| onboarding | 120h | 72h | 48h | 24h |

## Capacity Model

Each expert has a per-domain `maxConcurrent` limit (`expert_capacity` table,
admin-managed). Self-assignment (`claimTask`) and admin assignment (`assign`)
both check the active-task count against this limit. The check is **atomic**
(optimistic `UPDATE … WHERE status='open'`) and race-safe: two experts
claiming the same open task cannot both succeed.

## Status Transition Matrix

```
open → assigned, cancelled
assigned → in_progress, cancelled
in_progress → awaiting_member, resolved, cancelled
awaiting_member → in_progress, resolved, cancelled
resolved → (terminal)
cancelled → (terminal)
```

Illegal transitions raise `BAD_REQUEST` with the specific allowed list.

## How New Domains Register

1. Add the domain to `expertTaskDomainEnum` in `drizzle/schema.ts`.
2. Add the domain to the `domainSchema` zod enum in
   `server/routers/expertRouting.ts`.
3. Add SLA windows for the domain in `SLA_CONFIG`.
4. Add a tab in `ExpertInbox.tsx`.
5. Update this document and bump `TRIAGE_VERSION`.

## Honest Limitations (dated 2026-12-01)

- **No AI auto-resolution**: the ollama copilot
  (`server/routers/ollamaCopilot.ts`) remains **advisory-only** — it can
  suggest responses and surface knowledge, but it never changes a task
  status, assign a task, or resolve a complaint on behalf of a human.
- **No real-time push**: queue refresh is poll-based (tRPC `useQuery` with
  manual invalidation). WebSocket or SSE push is a future enhancement.
- **General subject type**: `requestHuman` for `subjectType="general"` is
  not supported in v1 because ownership verification requires a concrete
  claim or policy. General requests should route through the existing
  memberHelpDesk flow (`/member/support` legacy).
- **Assign dialog user picker**: v1 uses a manual ID entry. A real user
  picker (searchable, with capacity preview) is a UI enhancement for a
  later wave.

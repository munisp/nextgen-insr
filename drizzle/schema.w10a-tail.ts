// ─── W10-A Product Rollout Governance + Cyber Risk Appraisal tables ─────────
// 2026-12-01 (W10-A): product_rollout_states, product_rollout_events,
// product_rollout_checklist, cyber_risk_assessments. Sidecar re-export
// following the schema.additions/schema.innovations/schema.uw pattern.
// No name collisions with this file, schema.additions.ts,
// schema.innovations.ts or schema.uw.ts (verified: `pr_` and `cra_` prefixes
// unused). Delivered as a standalone fragment for lead merge; also appended
// as a tail block below during staging.
export * from "./schema.w10a";

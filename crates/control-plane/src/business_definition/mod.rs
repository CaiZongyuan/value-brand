//! Phase 2 Zero-DDL Dynamic Business Definitions, Secondary Projections
//! (`business_field_index` & `business_record_links`), Cycle-Proof `durable_jobs` Rules Engine,
//! and 3-Way Template Merge (ADR 0027 + Issue #7 §4).
pub mod plan;
pub mod projections;
pub mod rules;
pub mod schema;
#[cfg(test)]
mod tests;

use std::sync::Arc;

use crate::jobs::BusinessJobExecutor;

/// Registers the fenced `durable_jobs` handlers for dynamic rule execution and large-table
/// `business_field_index` keyset backfills on the shared `BusinessJobExecutor`.
pub(crate) fn register_job_handlers(executor: &BusinessJobExecutor) {
    executor.register(
        rules::RULE_EXECUTE_JOB_ACTION,
        Arc::new(|state, notifier, job| {
            Box::pin(rules::run_rule_execute_job(state, notifier, job))
        }),
    );
    executor.register(
        plan::BACKFILL_FIELD_INDEX_JOB_ACTION,
        Arc::new(|state, notifier, job| {
            Box::pin(plan::run_backfill_field_index_job(state, notifier, job))
        }),
    );
}

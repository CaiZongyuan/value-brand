//! Authorized Analytics Dataset 5k-Keyset Pure-Rust `arrow-ipc 54` + Gzip Export
//! and Typed Analytics Artifact Store with Stale Detection (ADR 0030).
pub mod artifacts;
pub mod dataset;
#[cfg(test)]
mod tests;

use std::path::PathBuf;

use axum::{
    Extension, Router,
    routing::{get, post},
};

use crate::Snapshot;

#[derive(Clone, Debug)]
pub(crate) struct AnalyticsConfig {
    pub datasets_dir: PathBuf,
}

pub(crate) fn router_with_dir(data_dir: PathBuf) -> Router<Snapshot> {
    let config = AnalyticsConfig {
        datasets_dir: data_dir.join("datasets"),
    };
    Router::new()
        .route(
            "/api/analytics/datasets/describe",
            get(dataset::describe_datasets),
        )
        .route(
            "/api/analytics/datasets/prepare",
            post(dataset::prepare_dataset),
        )
        .route(
            "/api/analytics/datasets/{datasetId}/stream",
            get(dataset::stream_dataset),
        )
        .route(
            "/api/analytics/artifacts",
            get(artifacts::list_artifacts).post(artifacts::create_artifact),
        )
        .route(
            "/api/analytics/artifacts/{id}",
            get(artifacts::get_artifact).delete(artifacts::delete_artifact),
        )
        .layer(Extension(config))
}

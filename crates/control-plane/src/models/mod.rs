//! Models, Direct Multi-Channel, New API Gateway, and Metering/Settlement control plane.
//! Exposes `router()`, `router_with_runtime()`, `ModelRuntime`, `LiveCatalogProvider`, and `MeteringService`.
pub mod channels;
pub mod metering;
pub mod new_api;
#[cfg(test)]
mod tests;
pub mod vault;

use std::{path::PathBuf, sync::Arc};

use axum::{Extension, Router};

use crate::Snapshot;

pub use channels::{DirectChannel, DirectChannelManager, DirectChannelModel, DirectSettings};
pub use metering::{
    AccountPolicyData, BillingSubject, Catalog, CatalogModel, LiveCatalogProvider,
    MODEL_INPUT_MODALITIES, MemberFunding, MeteringService, ModelCompat, ModelCost, ModelEnvConfig,
    ModelError, PendingModelCall, PublicModelOption, RawUsage, Reservation, RunTotals, SubjectKind,
    WindowTotals, billed_micros, charge_micros, check_model_access, check_model_recovery,
    default_input_modalities, load_catalog, logical_call, logical_run, normalize_input_modalities,
    now_ms, pending_calls, period_utc, read_policy, reconcile_run_usage, reject_call, reserve_call,
    review_call, run_totals, select_model, settle_call,
};
pub use new_api::{
    GatewayCredentials, GatewayModel, NewApiChannel, NewApiChannelManager, NewApiGateway,
    NewApiPanel, NewApiPrices, NewApiStatus, spawn_catalog_poller,
};

/// Unified runtime state holding live catalog, direct multi-channel manager, New API adapter/panel,
/// and metering service.
pub struct ModelRuntime {
    env: ModelEnvConfig,
    catalog: LiveCatalogProvider,
    metering: MeteringService,
    direct: Option<Arc<DirectChannelManager>>,
    new_api_gateway: Option<NewApiGateway>,
    new_api_panel: Option<Arc<NewApiPanel>>,
}

impl ModelRuntime {
    /// Open from current process environment variables.
    #[allow(private_interfaces)]
    pub fn open_from_env(state: &Snapshot) -> Result<Arc<Self>, ModelError> {
        let dir = state.db.path().and_then(|p| p.parent()).map(PathBuf::from);
        Self::open_with_config(state, dir, ModelEnvConfig::from_env(), false)
    }

    /// Open with explicit config & data directory (used by integration wiring & parallel tests).
    #[allow(private_interfaces)]
    pub fn open_with_config(
        state: &Snapshot,
        dir: Option<PathBuf>,
        env: ModelEnvConfig,
        allow_local_upstream: bool,
    ) -> Result<Arc<Self>, ModelError> {
        let base_result = load_catalog(&env);
        let mut direct: Option<Arc<DirectChannelManager>> = None;
        let initial_catalog = match base_result {
            Ok(base) => {
                if base.mode == "direct" {
                    let db = state.write_connection()?;
                    match DirectChannelManager::open(&db, dir, base) {
                        Ok(mgr) => {
                            let cat = mgr.catalog();
                            direct = Some(Arc::new(mgr));
                            Ok(cat)
                        }
                        Err(err) => Err(err),
                    }
                } else {
                    Ok(base)
                }
            }
            Err(err) => Err(err),
        };

        let is_new_api = initial_catalog.as_ref().is_ok_and(|c| c.mode == "new-api");
        let catalog = LiveCatalogProvider::new(initial_catalog);
        let metering = MeteringService::new(catalog.clone());
        let new_api_gateway = if is_new_api {
            NewApiGateway::from_env_config(&env)
        } else {
            None
        };
        let new_api_panel = if is_new_api {
            NewApiPanel::open(
                state,
                &env,
                catalog.clone(),
                new_api_gateway.clone(),
                allow_local_upstream,
            )?
        } else {
            None
        };

        Ok(Arc::new(Self {
            env,
            catalog,
            metering,
            direct,
            new_api_gateway,
            new_api_panel,
        }))
    }

    pub fn env(&self) -> &ModelEnvConfig {
        &self.env
    }

    pub fn catalog_provider(&self) -> LiveCatalogProvider {
        self.catalog.clone()
    }

    pub fn metering(&self) -> MeteringService {
        self.metering.clone()
    }

    pub fn catalog(&self) -> Result<Catalog, ModelError> {
        self.catalog.snapshot()
    }

    pub fn replace_catalog(&self, next: Catalog) -> Result<(), ModelError> {
        self.catalog.replace(next)
    }

    pub fn direct_manager(&self) -> Option<Arc<DirectChannelManager>> {
        self.direct.clone()
    }

    pub fn direct_settings(&self) -> Option<DirectSettings> {
        self.direct.as_ref().map(|d| d.settings())
    }

    pub fn new_api_gateway(&self) -> Option<&NewApiGateway> {
        self.new_api_gateway.as_ref()
    }

    pub fn new_api_panel(&self) -> Option<Arc<NewApiPanel>> {
        self.new_api_panel.clone()
    }
}

/// Mount all model, direct channel, New API, and run insight routes onto `Router<Snapshot>`.
/// Uses process environment defaults when no `ModelRuntime` extension is provided.
#[allow(dead_code)]
pub(crate) fn router() -> Router<Snapshot> {
    Router::new()
        .merge(channels::routes())
        .merge(new_api::routes())
}

/// Mount all model, direct channel, New API, and run insight routes backed by an explicit `ModelRuntime`.
#[allow(dead_code)]
pub(crate) fn router_with_runtime(runtime: Arc<ModelRuntime>) -> Router<Snapshot> {
    let mut r = Router::new()
        .merge(channels::routes())
        .merge(new_api::routes())
        .layer(Extension(runtime.clone()));
    if let Some(panel) = runtime.new_api_panel() {
        r = r.layer(Extension(panel));
    }
    r
}

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use nsh_core::prelude::*;

use crate::api::native::{app_state, run_short_blocking};
use crate::core::model::ConnectivityCheck;
use crate::core::{avatars, connectivity, network};

static CONNECTIVITY_REQUEST: AtomicU64 = AtomicU64::new(0);

/// Network capabilities shared with the TSX layer.
#[module]
pub struct HttpNative;

#[module]
impl HttpNative {
    /// Loads a GitHub owner's avatar through the current proxy and a seven-day disk cache.
    pub async fn avatar(owner: String) -> std::result::Result<String, JsError> {
        run_short_blocking(move || {
            let state = app_state()?;
            let proxy = state.store.settings()?.proxy;
            avatars::load(
                &state.http,
                &proxy,
                &state.repo.root().join("cache").join("avatars"),
                &owner,
            )
        })
        .await
    }

    /// Fetches a URL with the app's proxy settings and returns its UTF-8 body.
    pub async fn request(
        url: String,
        timeout_ms: u64,
        max_bytes: u64,
    ) -> std::result::Result<String, JsError> {
        run_short_blocking(move || {
            let state = app_state()?;
            let proxy = state.store.settings()?.proxy;
            state.http.get_text(
                &proxy,
                &url,
                Duration::from_millis(timeout_ms.max(1)),
                max_bytes,
            )
        })
        .await
    }

    /// Probes the download sources through the configured proxy.
    pub async fn test_connectivity(
        all_mirrors: bool,
    ) -> std::result::Result<Vec<ConnectivityCheck>, JsError> {
        let request = CONNECTIVITY_REQUEST.fetch_add(1, Ordering::SeqCst) + 1;
        run_short_blocking(move || {
            let state = app_state()?;
            let settings = state.store.settings()?.network();
            let checks = connectivity::test_connectivity(&state.http, &settings, all_mirrors)?;
            if CONNECTIVITY_REQUEST.load(Ordering::SeqCst) == request
                && state.store.settings()?.network() == settings
            {
                network::record_probe_results(&settings, &checks);
            }
            Ok(checks)
        })
        .await
    }
}

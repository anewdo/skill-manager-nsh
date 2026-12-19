use std::time::Duration;

use nsh_core::{JsonValue, prelude::*};

use crate::api::native::{app_state, run_blocking, to_json};
use crate::core::http;

/// Network capabilities shared with the TSX layer.
#[module]
pub struct HttpNative;

#[module]
impl HttpNative {
    /// Fetches a URL with the app's proxy settings and returns its UTF-8 body.
    pub async fn request(
        url: String,
        timeout_ms: u64,
        max_bytes: u64,
    ) -> std::result::Result<String, JsError> {
        run_blocking(move || {
            let proxy = app_state()?.store.settings()?.proxy;
            http::get_text(
                &proxy,
                &url,
                Duration::from_millis(timeout_ms.max(1)),
                max_bytes,
            )
        })
        .await
    }

    /// Probes the download sources through the configured proxy.
    pub async fn test_connectivity() -> std::result::Result<JsonValue, JsError> {
        run_blocking(|| {
            let proxy = app_state()?.store.settings()?.proxy;
            http::test_connectivity(&proxy)
        })
        .await
        .and_then(to_json)
    }
}

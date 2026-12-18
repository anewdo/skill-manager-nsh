use nsh_core::prelude::*;

use crate::api::handles;
use crate::api::native::run_value;
use crate::core::jobs;

/// Shared cancellation tokens and artifact lifetime for TSX-orchestrated jobs.
#[module]
pub struct JobsNative;

#[module]
impl JobsNative {
    /// Registers a job token that primitives use for cancellation checks.
    pub async fn open(id: String) -> std::result::Result<(), JsError> {
        run_value(move || jobs::open(&id)).await
    }

    /// Removes a job token once its TSX flow finishes.
    pub async fn close(id: String) -> std::result::Result<(), JsError> {
        run_value(move || {
            jobs::close(&id);
            Ok(())
        })
        .await
    }

    /// Cancels all active TSX jobs and drops every temporary artifact.
    pub async fn shutdown() -> std::result::Result<(), JsError> {
        run_value(|| {
            jobs::cancel_all();
            jobs::clear();
            handles::release_all();
            Ok(())
        })
        .await
    }
}

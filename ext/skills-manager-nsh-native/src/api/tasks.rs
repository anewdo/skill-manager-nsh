use nsh_core::prelude::*;

use crate::api::handles;
use crate::api::native::{js_error, run_blocking};
use crate::core::tasks;

/// Shared cancellation tokens and artifact lifetime for TSX-orchestrated operations.
#[module]
pub struct TasksNative;

#[module]
impl TasksNative {
    /// Registers the cancellation token that an operation task's native primitives share.
    pub fn register(id: String) -> std::result::Result<(), JsError> {
        tasks::register(&id).map_err(js_error)
    }

    /// Removes an operation task's cancellation token once its TSX flow finishes.
    pub fn unregister(id: String) {
        tasks::unregister(&id);
    }

    /// Cancels all active operation tasks and drops every temporary artifact.
    pub async fn shutdown() -> std::result::Result<(), JsError> {
        run_blocking(|| {
            tasks::cancel_all();
            tasks::clear();
            handles::release_all();
            Ok(())
        })
        .await
    }
}

use nsh_core::prelude::*;

use crate::api::native::{js_error, run_short_blocking};
use crate::core::tasks;

/// Shared cancellation tokens for TSX-orchestrated operations.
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

    /// Cancels all active operation tasks; instances clean up via dispose or GC.
    pub async fn shutdown() -> std::result::Result<(), JsError> {
        run_short_blocking(|| {
            tasks::cancel_all();
            tasks::clear();
            Ok(())
        })
        .await
    }
}

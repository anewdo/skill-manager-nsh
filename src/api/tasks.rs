use nsh_core::prelude::*;

use crate::api::handles;
use crate::api::native::run_blocking;
use crate::core::tasks;

/// Shared cancellation tokens and artifact lifetime for TSX-orchestrated operations.
#[module]
pub struct TasksNative;

#[module]
impl TasksNative {
    /// Registers the cancellation token that an operation task's native primitives share.
    pub async fn register(id: String) -> std::result::Result<(), JsError> {
        run_blocking(move || tasks::register(&id)).await
    }

    /// Removes an operation task's cancellation token once its TSX flow finishes.
    pub async fn unregister(id: String) -> std::result::Result<(), JsError> {
        run_blocking(move || {
            tasks::unregister(&id);
            Ok(())
        })
        .await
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

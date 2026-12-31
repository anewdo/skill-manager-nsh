use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use super::error::{AppError, ErrorCode, Result};
use super::network::GithubRoutes;

struct TaskState {
    token: CancellationToken,
    routes: GithubRoutes,
}

static TASKS: OnceLock<Mutex<HashMap<String, TaskState>>> = OnceLock::new();

fn tasks() -> &'static Mutex<HashMap<String, TaskState>> {
    TASKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock() -> MutexGuard<'static, HashMap<String, TaskState>> {
    tasks()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// A cancellation flag shared by every clone, following `tokio_util::sync::CancellationToken`.
#[derive(Clone)]
pub struct CancellationToken {
    cancelled: Arc<AtomicBool>,
}

impl CancellationToken {
    pub(crate) fn new() -> Self {
        Self {
            cancelled: Arc::new(AtomicBool::new(false)),
        }
    }

    /// Requests cancellation; every clone observes it.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    /// Whether cancellation has been requested.
    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }
}

/// Registers the cancellation token shared by one operation task's TSX-orchestrated
/// native primitives.
pub fn register(id: &str) -> Result<()> {
    let mut tasks = lock();
    if tasks.contains_key(id) {
        return Err(AppError::new(
            ErrorCode::Conflict,
            "operation id is already in use",
        ));
    }
    tasks.insert(
        id.to_owned(),
        TaskState {
            token: CancellationToken::new(),
            routes: GithubRoutes::default(),
        },
    );
    Ok(())
}

/// Removes an operation task's cancellation token once its TSX flow finishes.
pub fn unregister(id: &str) {
    lock().remove(id);
}

/// Returns the shared cancellation token for a running operation task.
pub fn token(id: &str) -> Result<CancellationToken> {
    state(id).map(|(token, _)| token)
}

/// 取得同一任务注册项的取消令牌和线路状态。
pub(crate) fn state(id: &str) -> Result<(CancellationToken, GithubRoutes)> {
    lock()
        .get(id)
        .map(|task| (task.token.clone(), task.routes.clone()))
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "operation was not found"))
}

/// Requests cancellation for a running operation task's primitive calls.
pub fn cancel(id: &str) -> Result<()> {
    token(id)?.cancel();
    Ok(())
}

/// Cancels every active operation task, for application shutdown.
pub fn cancel_all() {
    for task in lock().values() {
        task.token.cancel();
    }
}

/// Clears every token after shutdown has requested cancellation.
pub fn clear() {
    lock().clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_is_shared_between_token_clones() {
        let token = CancellationToken::new();
        let clone = token.clone();

        assert!(!token.is_cancelled());
        clone.cancel();
        assert!(token.is_cancelled());
    }

    #[test]
    fn register_lookup_cancel_and_unregister_a_task_token() {
        let id = "test-task-register-lookup-cancel-unregister";
        register(id).unwrap();
        let shared = token(id).unwrap();
        assert!(register(id).is_err());

        cancel(id).unwrap();
        assert!(shared.is_cancelled());

        unregister(id);
        assert!(token(id).is_err());
    }
}

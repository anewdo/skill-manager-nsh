use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use super::error::{AppError, ErrorCode, Result};

static JOBS: OnceLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = OnceLock::new();

fn jobs() -> &'static Mutex<HashMap<String, Arc<AtomicBool>>> {
    JOBS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock() -> MutexGuard<'static, HashMap<String, Arc<AtomicBool>>> {
    jobs()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Registers a job token that TSX-orchestrated primitives share across calls.
pub fn open(id: &str) -> Result<()> {
    let mut jobs = lock();
    if jobs.contains_key(id) {
        return Err(AppError::new(
            ErrorCode::Conflict,
            "operation id is already in use",
        ));
    }
    jobs.insert(id.to_owned(), Arc::new(AtomicBool::new(false)));
    Ok(())
}

/// Removes a job token once its TSX flow finishes.
pub fn close(id: &str) {
    lock().remove(id);
}

/// Returns the shared cancellation flag for a running TSX flow.
pub fn control(id: &str) -> Result<Arc<AtomicBool>> {
    lock()
        .get(id)
        .cloned()
        .ok_or_else(|| AppError::new(ErrorCode::NotFound, "operation was not found"))
}

/// Requests cancellation for a TSX flow's primitive calls.
pub fn cancel(id: &str) -> Result<()> {
    let control = control(id)?;
    control.store(true, Ordering::Release);
    Ok(())
}

/// Marks every active TSX flow for cancellation, for application shutdown.
pub fn cancel_all() {
    for control in lock().values() {
        control.store(true, Ordering::Release);
    }
}

/// Clears every token after shutdown has requested cancellation.
pub fn clear() {
    lock().clear();
}

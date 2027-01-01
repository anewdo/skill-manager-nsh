use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use nsh_core::prelude::*;

use crate::core::central_repo::{CentralRepo, capture_app_dirs};
use crate::core::error::{AppError, Result};
use crate::core::http::HttpClient;
use crate::core::model::OperationProgress;
use crate::core::operations::{OperationContext, OperationEvent, OperationEventSink};
use crate::core::storage;
use crate::core::store::Store;
use crate::core::tasks;

pub(crate) struct AppState {
    pub(crate) repo: CentralRepo,
    pub(crate) store: Store,
    pub(crate) http: HttpClient,
    pub(crate) pending: Option<std::path::PathBuf>,
    pub(crate) relink_pending: bool,
}

static APP_STATE: Mutex<Option<Arc<AppState>>> = Mutex::new(None);

pub(crate) fn app_state() -> Result<Arc<AppState>> {
    let mut state = APP_STATE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(active) = state.as_ref() {
        return Ok(active.clone());
    }
    let base = CentralRepo::default_location()?;
    let storage = storage::open(base.root())?;
    if let Some(error) = storage.failure {
        log::error!("data directory migration failed: {error}");
    }
    if let Err(error) = storage.repo.sweep_staging_orphans() {
        log::warn!("failed to sweep staging orphans: {error}");
    }
    let active = Arc::new(AppState {
        repo: storage.repo,
        store: storage.store,
        http: HttpClient::default(),
        pending: storage.pending,
        relink_pending: storage.relink_pending,
    });
    *state = Some(active.clone());
    Ok(active)
}

enum WorkerMessage<T> {
    Event(OperationEvent),
    Done(Result<T>),
}

struct WorkerChannel<T> {
    messages: tokio::sync::mpsc::UnboundedReceiver<WorkerMessage<T>>,
}

const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// Runs a short read-only primitive on the tokio blocking pool without a task
/// token or event channel.
pub(crate) async fn run_short_blocking<T>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> std::result::Result<T, JsError>
where
    T: Send + 'static,
{
    capture_app_dirs().map_err(js_error)?;
    blocking(work)
        .await
        .map_err(|error| js_error(AppError::internal(format!("blocking task failed: {error}"))))?
        .map_err(js_error)
}

/// Runs a cancellable long task for an operation task on the tokio blocking
/// pool, relaying its progress and lifecycle events to `on_event`.
pub(crate) async fn run_task<T>(
    task_id: String,
    on_event: Callback<OperationEvent>,
    work: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> std::result::Result<T, JsError>
where
    T: Send + 'static,
{
    let channel = spawn_task_worker(task_id, work).map_err(js_error)?;
    relay_worker_events(channel, on_event).await
}

fn spawn_task_worker<T: Send + 'static>(
    task_id: String,
    work: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> Result<WorkerChannel<T>> {
    capture_app_dirs()?;
    let (token, routes) = tasks::state(&task_id)?;
    let (sender, receiver) = tokio::sync::mpsc::unbounded_channel::<WorkerMessage<T>>();
    let sink_sender = sender.clone();
    let sink: OperationEventSink = Arc::new(move |event| {
        let _ = sink_sender.send(WorkerMessage::Event(event));
    });
    let context = OperationContext::new(token, sink).with_routes(routes);
    // Dispatched onto nsh's tokio blocking pool; completion and events travel
    // through the channel so no thread handle needs to be joined.
    drop(blocking(move || {
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work(context)))
            .unwrap_or_else(|_| Err(AppError::internal("operation panicked")));
        let _ = sender.send(WorkerMessage::Done(result));
    }));
    Ok(WorkerChannel { messages: receiver })
}

/// Forwards a worker thread's events to the engine-thread callback; consecutive
/// progress reports are coalesced and throttled while other events and the
/// final result keep their order.
async fn relay_worker_events<T>(
    channel: WorkerChannel<T>,
    on_event: Callback<OperationEvent>,
) -> std::result::Result<T, JsError>
where
    T: Send + 'static,
{
    let WorkerChannel { mut messages } = channel;
    let mut last_progress: Option<Instant> = None;
    let mut pending_progress: Option<OperationProgress> = None;
    let mut backlog: VecDeque<WorkerMessage<T>> = VecDeque::new();
    loop {
        let message = match backlog.pop_front() {
            Some(message) => message,
            None => {
                let next = if pending_progress.is_some() {
                    let remaining = last_progress
                        .map(|last| PROGRESS_INTERVAL.saturating_sub(last.elapsed()))
                        .unwrap_or(Duration::ZERO);
                    if remaining.is_zero() {
                        None
                    } else {
                        tokio::time::timeout(remaining, messages.recv())
                            .await
                            .ok()
                            .flatten()
                    }
                } else {
                    messages.recv().await
                };
                match next {
                    Some(message) => message,
                    None if pending_progress.is_some() => {
                        flush_progress(&on_event, &mut pending_progress, &mut last_progress);
                        continue;
                    }
                    None => break,
                }
            }
        };
        match message {
            WorkerMessage::Event(OperationEvent::Progress { mut progress }) => {
                while let Ok(next) = messages.try_recv() {
                    match next {
                        WorkerMessage::Event(OperationEvent::Progress { progress: next }) => {
                            progress = next
                        }
                        other => {
                            backlog.push_back(other);
                            break;
                        }
                    }
                }
                if last_progress.is_none_or(|last| last.elapsed() >= PROGRESS_INTERVAL) {
                    post_progress(&on_event, progress, &mut last_progress);
                    pending_progress = None;
                } else {
                    pending_progress = Some(progress);
                }
            }
            WorkerMessage::Event(event) => {
                flush_progress(&on_event, &mut pending_progress, &mut last_progress);
                post_event(&on_event, &event);
            }
            WorkerMessage::Done(result) => {
                flush_progress(&on_event, &mut pending_progress, &mut last_progress);
                while let Some(message) = backlog.pop_front() {
                    if let WorkerMessage::Event(event) = message {
                        post_event(&on_event, &event);
                    }
                }
                while let Ok(message) = messages.try_recv() {
                    if let WorkerMessage::Event(event) = message {
                        post_event(&on_event, &event);
                    }
                }
                return result.map_err(js_error);
            }
        }
    }
    Err(js_error(AppError::internal(
        "operation event channel closed before the task finished",
    )))
}

fn flush_progress(
    callback: &Callback<OperationEvent>,
    pending: &mut Option<OperationProgress>,
    last_progress: &mut Option<Instant>,
) {
    if let Some(progress) = pending.take() {
        post_progress(callback, progress, last_progress);
    }
}

fn post_progress(
    callback: &Callback<OperationEvent>,
    progress: OperationProgress,
    last_progress: &mut Option<Instant>,
) {
    callback.post(OperationEvent::Progress { progress });
    *last_progress = Some(Instant::now());
}

fn post_event(callback: &Callback<OperationEvent>, event: &OperationEvent) {
    callback.post(event.clone());
}

pub(crate) fn js_error(error: AppError) -> JsError {
    let mut js = JsError::Error(error.message)
        .with("code", error.code.as_str())
        .with("retryable", error.retryable);
    if let Some(details) = error.details {
        js = js.with("details", details);
    }
    js
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::error::ErrorCode;
    use nsh_core::JsonValue;

    #[test]
    fn native_errors_keep_structured_fields() {
        let error = js_error(
            AppError::new(ErrorCode::Network, "offline")
                .retryable(true)
                .with_details(serde_json::json!({ "source": "skills.sh" })),
        );
        let JsError::Fields(fields) = error else {
            panic!("structured error should carry fields");
        };
        assert_eq!(fields.message, "offline");
        assert_eq!(fields.field("code"), Some(&JsonValue::from("NETWORK")));
        assert_eq!(fields.field("retryable"), Some(&JsonValue::from(true)));
        assert_eq!(
            fields.field("details"),
            Some(&serde_json::json!({ "source": "skills.sh" }))
        );
    }
}

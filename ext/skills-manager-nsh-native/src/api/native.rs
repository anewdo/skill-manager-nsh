use std::collections::VecDeque;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;

use crate::core::agents::paths;
use crate::core::central_repo::{CentralRepo, capture_app_dirs};
use crate::core::deploy::service as deploy_service;
use crate::core::error::{AppError, Result};
use crate::core::model::{DeployMode, OperationProgress};
use crate::core::operations::{OperationContext, OperationEvent, OperationEventSink};
use crate::core::store::Store;
use crate::core::tasks;

pub(crate) struct AppState {
    pub(crate) repo: CentralRepo,
    pub(crate) store: Arc<Store>,
}

static APP_STATE: OnceLock<Result<Arc<AppState>>> = OnceLock::new();

/// Native application services.
#[module]
pub struct AppNative;

#[module]
impl AppNative {
    /// Requests cancellation of a queued or running operation task.
    pub fn cancel_task(id: String) -> std::result::Result<(), JsError> {
        tasks::cancel(&id).map_err(js_error)
    }

    /// Sets or retracts one Skill deployment for a TSX-orchestrated operation task.
    pub async fn set_skill_deployment(
        agent_key: String,
        skill_id: String,
        enabled: bool,
        mode: String,
        scope: JsonValue,
        task_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        let mode = DeployMode::parse(&mode)
            .map_err(|_| js_error(AppError::invalid_input("invalid deployment mode")))?;
        let scope = serde_json::from_value(scope).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid deployment scope: {error}"
            )))
        })?;
        run_on_worker_thread(task_id, on_event, move |context| {
            let home = paths::home_directory()?;
            deploy_service::set(
                &state.store,
                &state.repo,
                &home,
                deploy_service::DeploymentRequest {
                    agent_key: &agent_key,
                    skill_id: &skill_id,
                    enabled,
                    mode: Some(mode),
                    scope,
                },
                &context,
            )
        })
        .await
    }

    /// Returns the absolute data directory owned by this application.
    pub async fn data_directory() -> std::result::Result<JsonValue, JsError> {
        run_blocking(|| Ok(app_state()?.repo.root().display().to_string()))
            .await
            .and_then(to_json)
    }
}

pub(crate) fn app_state() -> Result<Arc<AppState>> {
    APP_STATE
        .get_or_init(|| {
            let repo = CentralRepo::default_location()?;
            let store = Store::open(&repo)?;
            if let Err(error) = repo.sweep_staging_orphans() {
                log::warn!("failed to sweep staging orphans: {error}");
            }
            Ok(Arc::new(AppState {
                repo,
                store: Arc::new(store),
            }))
        })
        .clone()
}

enum WorkerMessage<T> {
    Event(OperationEvent),
    Done(Result<T>),
}

struct WorkerChannel<T> {
    messages: tokio::sync::mpsc::UnboundedReceiver<WorkerMessage<T>>,
}

const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// Runs one native primitive call for an operation task on its own worker thread,
/// forwarding events from that thread to the callback on the engine thread.
pub(crate) async fn run_on_worker_thread<T>(
    task_id: String,
    on_event: Callback<JsonValue>,
    work: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> std::result::Result<JsonValue, JsError>
where
    T: Serialize + Send + 'static,
{
    let channel = spawn_worker_thread(task_id, work).map_err(js_error)?;
    relay_worker_events(channel, on_event).await
}

/// Runs one native primitive call for an operation task on the shared blocking
/// pool without emitting events.
pub(crate) async fn run_on_blocking_pool<T>(
    task_id: String,
    work: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> std::result::Result<JsonValue, JsError>
where
    T: Serialize + Send + 'static,
{
    capture_app_dirs().map_err(js_error)?;
    let token = tasks::token(&task_id).map_err(js_error)?;
    let sink: OperationEventSink = Arc::new(|_| {});
    let context = OperationContext::new(token, sink);
    run_blocking(move || work(context)).await.and_then(to_json)
}

fn spawn_worker_thread<T: Serialize + Send + 'static>(
    task_id: String,
    work: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> Result<WorkerChannel<T>> {
    capture_app_dirs()?;
    let token = tasks::token(&task_id)?;
    let (sender, receiver) = tokio::sync::mpsc::unbounded_channel::<WorkerMessage<T>>();
    let sink_sender = sender.clone();
    let sink: OperationEventSink = Arc::new(move |event| {
        let _ = sink_sender.send(WorkerMessage::Event(event));
    });
    let context = OperationContext::new(token, sink);
    // Runs on nsh's shared tokio blocking pool; the join handle is not
    // awaited because completion and events still travel through the channel.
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
    on_event: Callback<JsonValue>,
) -> std::result::Result<JsonValue, JsError>
where
    T: Serialize + Send + 'static,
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
                return result.map_err(js_error).and_then(to_json);
            }
        }
    }
    Err(js_error(AppError::internal(
        "operation event channel closed before the task finished",
    )))
}

fn flush_progress(
    callback: &Callback<JsonValue>,
    pending: &mut Option<OperationProgress>,
    last_progress: &mut Option<Instant>,
) {
    if let Some(progress) = pending.take() {
        post_progress(callback, progress, last_progress);
    }
}

fn post_progress(
    callback: &Callback<JsonValue>,
    progress: OperationProgress,
    last_progress: &mut Option<Instant>,
) {
    post_event(callback, &OperationEvent::Progress { progress });
    *last_progress = Some(Instant::now());
}

fn post_event(callback: &Callback<JsonValue>, event: &OperationEvent) {
    if let Ok(value) = serde_json::to_value(event) {
        callback.post(value);
    }
}

pub(crate) async fn run_blocking<T>(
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

pub(crate) fn to_json<T: Serialize>(value: T) -> std::result::Result<JsonValue, JsError> {
    serde_json::to_value(value)
        .map_err(AppError::from)
        .map_err(js_error)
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

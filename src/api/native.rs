use std::collections::VecDeque;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;

use crate::core::agents::paths;
use crate::core::central_repo::CentralRepo;
use crate::core::deploy;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::library;
use crate::core::log;
use crate::core::model::{DeployMode, OperationKind, OperationProgress, UpdateConflictPolicy};
use crate::core::operations::{JobEvent, JobEventSink, OperationContext, OperationQueue};
use crate::core::store::Store;

pub(crate) struct AppState {
    pub(crate) repo: CentralRepo,
    pub(crate) store: Arc<Store>,
}

static APP_STATE: OnceLock<Result<Arc<AppState>>> = OnceLock::new();
static OPERATIONS: OnceLock<OperationQueue> = OnceLock::new();

/// Native application services.
#[module]
pub struct AppNative;

#[module]
impl AppNative {
    /// Returns the current SQLite schema version.
    pub fn schema_version() -> u32 {
        crate::core::migrations::LATEST_VERSION
    }

    /// Requests cancellation of a queued or running operation.
    pub fn cancel_job(id: String) -> std::result::Result<(), JsError> {
        let mut cancelled = false;
        let mut failure: Option<AppError> = None;
        match operations().cancel(&id) {
            Ok(()) => cancelled = true,
            Err(error) if error.code == ErrorCode::NotFound => {}
            Err(error) => failure = Some(error),
        }
        match crate::core::jobs::cancel(&id) {
            Ok(()) => cancelled = true,
            Err(error) if error.code == ErrorCode::NotFound => {}
            Err(error) if failure.is_none() => failure = Some(error),
            Err(_) => {}
        }
        if let Some(error) = failure {
            return Err(js_error(error));
        }
        if cancelled {
            Ok(())
        } else {
            Err(js_error(AppError::new(
                ErrorCode::NotFound,
                "operation was not found",
            )))
        }
    }

    /// Runs a Skill deployment or retraction on the local commit lane.
    pub async fn set_skill_deployment(
        agent_key: String,
        skill_id: String,
        enabled: bool,
        mode: String,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        let home = paths::home_directory().map_err(js_error)?;
        let mode = DeployMode::parse(&mode)
            .map_err(|_| js_error(AppError::invalid_input("invalid deployment mode")))?;
        run_job(OperationKind::Deploy, job_id, on_event, move |context| {
            deploy::service::set(
                &state.store,
                &state.repo,
                &home,
                deploy::service::DeploymentRequest {
                    agent_key: &agent_key,
                    skill_id: &skill_id,
                    enabled,
                    mode: Some(mode),
                },
                &context,
            )
        })
        .await
    }

    /// Returns the absolute data directory owned by this application.
    pub async fn data_directory() -> std::result::Result<JsonValue, JsError> {
        run_json(|| Ok(app_state()?.repo.root().display().to_string())).await
    }

    /// Runs a rename and returns the renamed Skill.
    pub async fn rename_skill(
        id: String,
        new_name: String,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        run_job(OperationKind::Rename, job_id, on_event, move |context| {
            library::manage::rename_skill(&state.repo, &state.store, &id, &new_name, &context)
        })
        .await
    }

    /// Runs a batch delete; modified skills require explicit confirmation,
    /// and deployed skills have their deployments retracted first.
    pub async fn delete_skills(
        ids: JsonValue,
        confirm_modified: bool,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let ids = parse_id_list(ids).map_err(js_error)?;
        let state = app_state().map_err(js_error)?;
        run_job(OperationKind::Delete, job_id, on_event, move |context| {
            library::manage::delete_skills(
                &state.repo,
                &state.store,
                &ids,
                confirm_modified,
                &context,
            )
        })
        .await
    }

    /// Runs a manual update check for the given skills.
    pub async fn check_updates(
        ids: JsonValue,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let ids = parse_id_list(ids).map_err(js_error)?;
        let state = app_state().map_err(js_error)?;
        run_job(
            OperationKind::CheckUpdates,
            job_id,
            on_event,
            move |context| {
                let network = state.store.settings()?.network();
                library::update::check_updates(&state.repo, &state.store, &ids, &network, &context)
            },
        )
        .await
    }

    /// Runs an update for one skill and returns the updated Skill.
    pub async fn apply_update(
        id: String,
        conflict_policy: String,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let policy = UpdateConflictPolicy::from_request(&conflict_policy).map_err(js_error)?;
        let state = app_state().map_err(js_error)?;
        run_job(
            OperationKind::ApplyUpdate,
            job_id,
            on_event,
            move |context| {
                let network = state.store.settings()?.network();
                library::update::apply_update(
                    &state.repo,
                    &state.store,
                    &id,
                    policy,
                    &network,
                    &context,
                )
            },
        )
        .await
    }
}

pub(crate) fn app_state() -> Result<Arc<AppState>> {
    APP_STATE
        .get_or_init(|| {
            let repo = CentralRepo::default_location()?;
            log::init(repo.logs_dir());
            let store = Store::open(&repo)?;
            Ok(Arc::new(AppState {
                repo,
                store: Arc::new(store),
            }))
        })
        .clone()
}

pub(crate) fn operations() -> &'static OperationQueue {
    OPERATIONS.get_or_init(OperationQueue::new)
}

enum JobMessage<T> {
    Event(JobEvent),
    Done(Result<T>),
}

struct SubmittedJob<T> {
    receiver: tokio::sync::mpsc::UnboundedReceiver<JobMessage<T>>,
}

const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// Submits a job on its lane and returns the channel of its events and result.
fn submit_job<T: Serialize + Send + 'static>(
    kind: OperationKind,
    id: String,
    job: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> Result<SubmittedJob<T>> {
    let (sender, receiver) = tokio::sync::mpsc::unbounded_channel::<JobMessage<T>>();
    let sink_sender = sender.clone();
    let sink: JobEventSink = Arc::new(move |event| {
        let _ = sink_sender.send(JobMessage::Event(event));
    });
    operations().submit(kind, id, sink, job, move |result| {
        let _ = sender.send(JobMessage::Done(result));
    })?;
    Ok(SubmittedJob { receiver })
}

/// Runs one primitive call for a TSX-orchestrated job, forwarding events from
/// its worker thread to the callback on the engine thread.
pub(crate) async fn run_token_job<T>(
    job_id: String,
    on_event: Callback<JsonValue>,
    work: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> std::result::Result<JsonValue, JsError>
where
    T: Serialize + Send + 'static,
{
    let submitted = submit_token_job(job_id, work).map_err(js_error)?;
    await_job(submitted, on_event).await
}

/// Runs one primitive call for a TSX-orchestrated job that emits no events.
pub(crate) async fn run_token_blocking<T>(
    job_id: String,
    work: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> std::result::Result<JsonValue, JsError>
where
    T: Serialize + Send + 'static,
{
    let control = crate::core::jobs::control(&job_id).map_err(js_error)?;
    let sink: JobEventSink = Arc::new(|_| {});
    let context = operations().token_context(control, sink);
    run_json(move || work(context)).await
}

fn submit_token_job<T: Serialize + Send + 'static>(
    job_id: String,
    work: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> Result<SubmittedJob<T>> {
    let control = crate::core::jobs::control(&job_id)?;
    let (sender, receiver) = tokio::sync::mpsc::unbounded_channel::<JobMessage<T>>();
    let sink_sender = sender.clone();
    let sink: JobEventSink = Arc::new(move |event| {
        let _ = sink_sender.send(JobMessage::Event(event));
    });
    let context = operations().token_context(control, sink);
    std::thread::Builder::new()
        .name("skills-manager-job".to_owned())
        .spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work(context)))
                .unwrap_or_else(|_| Err(AppError::internal("operation panicked")));
            let _ = sender.send(JobMessage::Done(result));
        })
        .map_err(|error| AppError::internal(format!("failed to start job thread: {error}")))?;
    Ok(SubmittedJob { receiver })
}

/// Submits a job on its lane without holding a thread while it waits, then
/// forwards its events to the callback on the engine thread.
///
/// Consecutive progress reports are coalesced and throttled before reaching
/// the callback; other events and the final result keep their order.
pub(crate) async fn run_job<T>(
    kind: OperationKind,
    id: String,
    on_event: Callback<JsonValue>,
    job: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> std::result::Result<JsonValue, JsError>
where
    T: Serialize + Send + 'static,
{
    let submitted = submit_job(kind, id, job).map_err(js_error)?;
    await_job(submitted, on_event).await
}

async fn await_job<T>(
    submitted: SubmittedJob<T>,
    on_event: Callback<JsonValue>,
) -> std::result::Result<JsonValue, JsError>
where
    T: Serialize + Send + 'static,
{
    let SubmittedJob { mut receiver } = submitted;
    let mut last_progress: Option<Instant> = None;
    let mut pending_progress: Option<OperationProgress> = None;
    let mut backlog: VecDeque<JobMessage<T>> = VecDeque::new();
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
                        tokio::time::timeout(remaining, receiver.recv())
                            .await
                            .ok()
                            .flatten()
                    }
                } else {
                    receiver.recv().await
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
            JobMessage::Event(JobEvent::Progress { mut progress }) => {
                while let Ok(next) = receiver.try_recv() {
                    match next {
                        JobMessage::Event(JobEvent::Progress { progress: next }) => progress = next,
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
            JobMessage::Event(event) => {
                flush_progress(&on_event, &mut pending_progress, &mut last_progress);
                post_event(&on_event, &event);
            }
            JobMessage::Done(result) => {
                flush_progress(&on_event, &mut pending_progress, &mut last_progress);
                while let Some(message) = backlog.pop_front() {
                    if let JobMessage::Event(event) = message {
                        post_event(&on_event, &event);
                    }
                }
                while let Ok(message) = receiver.try_recv() {
                    if let JobMessage::Event(event) = message {
                        post_event(&on_event, &event);
                    }
                }
                return result.map_err(js_error).and_then(to_json);
            }
        }
    }
    Err(js_error(AppError::internal(
        "operation event channel closed before the job finished",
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
    post_event(callback, &JobEvent::Progress { progress });
    *last_progress = Some(Instant::now());
}

fn post_event(callback: &Callback<JsonValue>, event: &JobEvent) {
    if let Ok(value) = serde_json::to_value(event) {
        callback.post(value);
    }
}

fn parse_id_list(value: JsonValue) -> Result<Vec<String>> {
    serde_json::from_value(value)
        .map_err(|error| AppError::invalid_input(format!("invalid id list: {error}")))
}

pub(crate) async fn run_json<T>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> std::result::Result<JsonValue, JsError>
where
    T: Serialize + Send + 'static,
{
    let value = blocking(work)
        .await
        .map_err(|error| js_error(AppError::internal(format!("blocking task failed: {error}"))))?
        .map_err(js_error)?;
    to_json(value)
}

pub(crate) async fn run_value<T>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> std::result::Result<T, JsError>
where
    T: Send + 'static,
{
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

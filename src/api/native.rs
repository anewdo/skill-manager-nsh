use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;

use crate::core::agents::paths;
use crate::core::central_repo::CentralRepo;
use crate::core::deploy;
use crate::core::error::{AppError, Result};
use crate::core::library;
use crate::core::local_import::session::LocalImports;
use crate::core::log;
use crate::core::model::{
    DeployMode, OperationKind, OperationProgress, SkillSource, UpdateConflictPolicy,
};
use crate::core::operations::{JobEvent, JobEventSink, OperationContext, OperationQueue};
use crate::core::store::Store;
use crate::core::url_import::session::UrlImports;

pub(crate) struct AppState {
    pub(crate) repo: CentralRepo,
    pub(crate) store: Arc<Store>,
    local_imports: LocalImports,
    local_operation: Mutex<Option<String>>,
    url_imports: UrlImports,
    url_operation: Mutex<Option<String>>,
}

static APP_STATE: OnceLock<Result<Arc<AppState>>> = OnceLock::new();
static OPERATIONS: OnceLock<OperationQueue> = OnceLock::new();

/// Native application services.
#[module]
pub struct AppNative;

#[module]
impl AppNative {
    /// 显式发现公开 GitHub 来源，保存引用、commit 与原生候选会话。
    pub async fn discover_url_import(input: String) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        let request = {
            let _guard = import_available(&state.url_operation).map_err(js_error)?;
            state.url_imports.begin()
        };
        run_json(move || {
            state.url_imports.discover(
                &state.repo,
                &state.store,
                &input,
                &state.store.settings()?.network(),
                request,
            )
        })
        .await
    }

    /// 清除 URL 会话并使尚未返回的发现结果失效。
    pub async fn discard_url_import() -> std::result::Result<(), JsError> {
        let state = app_state().map_err(js_error)?;
        let request = {
            let _guard = import_available(&state.url_operation).map_err(js_error)?;
            state.url_imports.begin()
        };
        run_json(move || {
            drop(request);
            Ok(())
        })
        .await
        .map(|_| ())
    }

    /// 返回 URL 会话中仍可重试的候选。
    pub async fn url_import_snapshot() -> std::result::Result<JsonValue, JsError> {
        run_json(|| Ok(app_state()?.url_imports.snapshot())).await
    }

    /// 提交只接收有效会话和候选 ID，来源与快照由后端保管。
    pub async fn import_url_candidates(
        session_id: String,
        ids: JsonValue,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        let ids = parse_id_list(ids).map_err(js_error)?;
        let job_state = state.clone();
        let submitted = {
            let mut guard = import_available(&state.url_operation).map_err(js_error)?;
            let batch = state
                .url_imports
                .prepare(&session_id, &ids)
                .map_err(js_error)?;
            let submitted = submit_job(OperationKind::ImportUrl, job_id.clone(), move |context| {
                let proxy = job_state.store.settings()?.proxy;
                batch.run(&job_state.repo, &job_state.store, &proxy, &context)
            })
            .map_err(js_error)?;
            *guard = Some(job_id);
            submitted
        };
        await_job(submitted, on_event).await
    }

    /// 使用系统对话框追加本地导入来源，取消时保持原会话。
    pub async fn choose_local_import(kind: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            let _guard = local_available(&state)?;
            let dialog = rfd::FileDialog::new();
            let paths = match kind.as_str() {
                "folder" => dialog.pick_folders(),
                "zip" => dialog.add_filter("ZIP", &["zip"]).pick_files(),
                _ => return Err(AppError::invalid_input("expected folder or zip")),
            };
            paths
                .map(|paths| {
                    state.local_imports.add_paths(
                        &state.repo,
                        &paths
                            .iter()
                            .map(|path| path.to_string_lossy().into_owned())
                            .collect::<Vec<_>>(),
                    )
                })
                .transpose()
        })
        .await
    }

    /// 拖放与文件选择使用相同发现流程，路径和 file URL 均由后端解析。
    pub async fn discover_local_import(
        paths: JsonValue,
    ) -> std::result::Result<JsonValue, JsError> {
        let paths = parse_id_list(paths).map_err(js_error)?;
        run_json(move || {
            let state = app_state()?;
            let _guard = local_available(&state)?;
            state.local_imports.add_paths(&state.repo, &paths)
        })
        .await
    }

    /// 只读扫描所有 Agent 的主 Skills 目录，刷新可接管的 Agent 候选。
    pub async fn scan_agents_local_import() -> std::result::Result<JsonValue, JsError> {
        run_json(|| {
            let state = app_state()?;
            let _guard = local_available(&state)?;
            let home = paths::home_directory()?;
            state.local_imports.scan_agents(&state.store, &home)
        })
        .await
    }

    /// 重新扫描手动文件夹根与所有 Agent 目录，并清除 ZIP 候选。
    pub async fn rescan_local_import() -> std::result::Result<JsonValue, JsError> {
        run_json(|| {
            let state = app_state()?;
            let _guard = local_available(&state)?;
            let home = paths::home_directory()?;
            Ok(state.local_imports.rescan(&state.repo, &state.store, &home))
        })
        .await
    }

    /// 返回当前会话候选、来源状态与逐项发现问题。
    pub async fn local_import_snapshot() -> std::result::Result<JsonValue, JsError> {
        run_json(|| Ok(app_state()?.local_imports.snapshot())).await
    }

    /// 清空本次来源会话并释放 ZIP 临时内容。
    pub async fn discard_local_import() -> std::result::Result<JsonValue, JsError> {
        run_json(|| {
            let state = app_state()?;
            let _guard = local_available(&state)?;
            state.local_imports.discard();
            Ok(state.local_imports.snapshot())
        })
        .await
    }

    /// 将已发现的本地候选作为一个批次排队导入。
    pub async fn import_local_candidates(
        ids: JsonValue,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let ids = parse_id_list(ids).map_err(js_error)?;
        let state = app_state().map_err(js_error)?;
        let job_state = state.clone();
        let submitted = {
            let mut guard = local_available(&state).map_err(js_error)?;
            let batch = state.local_imports.prepare(&ids).map_err(js_error)?;
            let submitted =
                submit_job(OperationKind::ImportLocal, job_id.clone(), move |context| {
                    batch.run(&job_state.repo, &job_state.store, &context)
                })
                .map_err(js_error)?;
            *guard = Some(job_id);
            submitted
        };
        await_job(submitted, on_event).await
    }

    /// 应用退出时取消未提交工作并释放本地导入会话。
    pub async fn shutdown_local_import() -> std::result::Result<(), JsError> {
        blocking(|| {
            if let Some(Ok(state)) = APP_STATE.get() {
                for operation in [&state.local_operation, &state.url_operation] {
                    if let Ok(guard) = operation.lock()
                        && let Some(id) = guard.as_ref()
                    {
                        let _ = operations().cancel(id);
                    }
                }
                state.local_imports.discard();
                state.url_imports.discard();
            }
        })
        .await
        .map_err(|error| js_error(AppError::internal(error)))
    }

    /// Returns the current SQLite schema version.
    pub fn schema_version() -> u32 {
        crate::core::migrations::LATEST_VERSION
    }

    /// Runs an install for a remote Skill source and returns its outcome.
    pub async fn install_from_source(
        source: JsonValue,
        job_id: String,
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<JsonValue, JsError> {
        let source: SkillSource = serde_json::from_value(source).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid skill source: {error}"
            )))
        })?;
        let state = app_state().map_err(js_error)?;
        run_job(OperationKind::Install, job_id, on_event, move |context| {
            let network = state.store.settings()?.network();
            library::install::install_from_source(
                &state.repo,
                &state.store,
                source,
                &network,
                &context,
            )
        })
        .await
    }

    /// Requests cancellation of a queued or running operation.
    pub fn cancel_job(id: String) -> std::result::Result<(), JsError> {
        operations().cancel(&id).map_err(js_error)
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
                local_imports: LocalImports::default(),
                local_operation: Mutex::new(None),
                url_imports: UrlImports::default(),
                url_operation: Mutex::new(None),
            }))
        })
        .clone()
}

fn local_available(state: &AppState) -> Result<MutexGuard<'_, Option<String>>> {
    import_available(&state.local_operation)
}

fn import_available(operation: &Mutex<Option<String>>) -> Result<MutexGuard<'_, Option<String>>> {
    let mut guard = operation
        .try_lock()
        .map_err(|_| AppError::new(crate::core::error::ErrorCode::Conflict, "import is busy"))?;
    if guard.as_ref().is_some_and(|id| operations().is_active(id)) {
        return Err(AppError::new(
            crate::core::error::ErrorCode::Conflict,
            "import is busy",
        ));
    }
    *guard = None;
    Ok(guard)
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
                        match tokio::time::timeout(remaining, receiver.recv()).await {
                            Ok(message) => message,
                            Err(_) => None,
                        }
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

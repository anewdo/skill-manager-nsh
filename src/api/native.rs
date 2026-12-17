use std::sync::{Arc, Mutex, MutexGuard, OnceLock};

use nsh_core::{JsonValue, prelude::*};
use serde::Serialize;
use serde_json::json;

use crate::core::agents::{config, paths, service};
use crate::core::central_repo::CentralRepo;
use crate::core::deploy;
use crate::core::error::{AppError, Result};
use crate::core::http;
use crate::core::library;
use crate::core::local_import::session::LocalImports;
use crate::core::log;
use crate::core::market;
use crate::core::model::{
    DeployMode, InstalledSkill, OperationEvent, OperationKind, OperationLabel, Settings,
    SettingsPatch, SkillSource, UpdateConflictPolicy,
};
use crate::core::operations::OperationQueue;
use crate::core::settings;
use crate::core::sources::{preview, skills_sh::LeaderboardKind};
use crate::core::store::Store;
use crate::core::url_import::session::UrlImports;

struct AppState {
    repo: CentralRepo,
    store: Arc<Store>,
    market: market::MarketCache,
    preview: preview::PreviewCache,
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
    pub fn import_url_candidates(
        session_id: String,
        ids: JsonValue,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        let mut guard = import_available(&state.url_operation).map_err(js_error)?;
        let batch = state
            .url_imports
            .prepare(&session_id, &parse_id_list(ids).map_err(js_error)?)
            .map_err(js_error)?;
        let job_state = state.clone();
        let id = operations()
            .enqueue(OperationKind::ImportUrl, move |context| {
                batch.run(
                    &job_state.repo,
                    &job_state.store,
                    &job_state.store.settings()?.proxy,
                    &context,
                )
            })
            .map_err(js_error)?;
        *guard = Some(id.clone());
        to_json(id)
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
    pub fn import_local_candidates(ids: JsonValue) -> std::result::Result<JsonValue, JsError> {
        let ids = parse_id_list(ids).map_err(js_error)?;
        let state = app_state().map_err(js_error)?;
        let mut guard = local_available(&state).map_err(js_error)?;
        let batch = state.local_imports.prepare(&ids).map_err(js_error)?;
        let job_state = state.clone();
        let id = operations()
            .enqueue(OperationKind::ImportLocal, move |context| {
                batch.run(&job_state.repo, &job_state.store, &context)
            })
            .map_err(js_error)?;
        *guard = Some(id.clone());
        to_json(id)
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

    /// Loads a skills.sh leaderboard from the network.
    pub async fn market_leaderboard(
        kind: String,
        force_refresh: bool,
    ) -> std::result::Result<JsonValue, JsError> {
        let kind = LeaderboardKind::parse(&kind).map_err(js_error)?;
        run_json(move || {
            let state = app_state()?;
            let proxy = state.store.settings()?.proxy;
            market::leaderboard(&state.market, &proxy, kind, force_refresh)
        })
        .await
    }

    /// Searches skills.sh on the network.
    pub async fn market_search(
        query: String,
        limit: u32,
        force_refresh: bool,
    ) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            let proxy = state.store.settings()?.proxy;
            market::search(&state.market, &proxy, &query, limit as usize, force_refresh)
        })
        .await
    }

    /// 显式预览优先读取已安装文件，未安装项使用短期内存缓存或远端下载。
    pub async fn market_preview(source: JsonValue) -> std::result::Result<JsonValue, JsError> {
        let source: SkillSource = serde_json::from_value(source).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid skill source: {error}"
            )))
        })?;
        run_json(move || {
            let state = app_state()?;
            let network = state.store.settings()?.network();
            let preview =
                preview::load(&state.preview, &state.store, &state.repo, source, &network)?;
            Ok(preview)
        })
        .await
    }

    /// Queues the skill of a remote Skill source and returns its operation ID.
    pub fn install_from_source(
        source: JsonValue,
        label: JsonValue,
    ) -> std::result::Result<JsonValue, JsError> {
        let source: SkillSource = serde_json::from_value(source).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid skill source: {error}"
            )))
        })?;
        let label: OperationLabel = serde_json::from_value(label).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid install label: {error}"
            )))
        })?;
        let state = app_state().map_err(js_error)?;
        let id = operations()
            .enqueue_with_label(OperationKind::Install, Some(label), move |context| {
                let network = state.store.settings()?.network();
                library::install::install_from_source(
                    &state.repo,
                    &state.store,
                    source,
                    &network,
                    &context,
                )
            })
            .map_err(js_error)?;
        to_json(id)
    }

    /// Returns the running operation, or the next queued operation.
    pub fn active_operation() -> std::result::Result<JsonValue, JsError> {
        to_json(operations().active_operation())
    }

    /// Returns a retained operation snapshot, or null for an unknown ID.
    pub fn operation_snapshot(id: String) -> std::result::Result<JsonValue, JsError> {
        to_json(operations().snapshot(&id))
    }

    /// Requests cancellation without interrupting a filesystem commit.
    pub fn cancel_operation(id: String) -> std::result::Result<JsonValue, JsError> {
        operations().cancel(&id).map_err(js_error).and_then(to_json)
    }

    /// Posts operation state, progress and skill-change events to TypeScript.
    pub async fn subscribe_operations(
        on_event: Callback<JsonValue>,
    ) -> std::result::Result<(), JsError> {
        let mut events = operations().subscribe();
        loop {
            let event = match events.recv().await {
                Ok(event) => event,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    OperationEvent::resync(operations().active_operation())
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => return Ok(()),
            };
            on_event.post(to_json(event)?);
        }
    }

    /// Reads the persisted application settings.
    pub async fn get_settings() -> std::result::Result<JsonValue, JsError> {
        run_json(|| {
            let settings: Settings = app_state()?.store.settings()?;
            Ok(settings)
        })
        .await
    }

    /// Applies a partial settings patch and returns the persisted settings.
    pub async fn update_settings(patch: JsonValue) -> std::result::Result<JsonValue, JsError> {
        let patch: SettingsPatch = serde_json::from_value(patch).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid settings patch: {error}"
            )))
        })?;
        run_json(move || settings::update(&app_state()?.store, patch)).await
    }

    /// Lists built-in and custom Agents with detection and display preferences.
    pub async fn list_agents() -> std::result::Result<JsonValue, JsError> {
        run_json(|| {
            let state = app_state()?;
            service::list(&state.store, &state.repo, &paths::home_directory()?)
        })
        .await
    }

    /// Reads one Agent's main Skills directory without modifying it.
    pub async fn agent_directory(agent_key: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            service::directory_snapshot(
                &state.store,
                &state.repo,
                &paths::home_directory()?,
                &agent_key,
            )
        })
        .await
    }

    /// Reads the SKILL.md of one observed directory entry for an explicit preview.
    pub async fn agent_skill_preview(
        agent_key: String,
        entry_path: String,
    ) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            service::skill_preview(
                &state.store,
                &paths::home_directory()?,
                &agent_key,
                &entry_path,
            )
        })
        .await
    }

    /// Persists whether an Agent appears in the navigation and returns the refreshed list.
    pub async fn set_agent_visible(
        agent_key: String,
        visible: bool,
    ) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            service::set_visible(&state.store, &agent_key, visible)?;
            service::list(&state.store, &state.repo, &paths::home_directory()?)
        })
        .await
    }

    /// Persists the order the Agents were dragged into and returns the refreshed list.
    pub async fn set_agent_order(
        agent_keys: Vec<String>,
    ) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            service::set_order(&state.store, agent_keys)?;
            service::list(&state.store, &state.repo, &paths::home_directory()?)
        })
        .await
    }

    /// Opens the platform directory picker for a custom Agent's Skills directory.
    /// The picker only reaches existing directories; an empty answer means the
    /// user cancelled, and the field keeps what it showed.
    pub async fn choose_agent_directory() -> std::result::Result<JsonValue, JsError> {
        run_json(|| {
            Ok(rfd::FileDialog::new()
                .pick_folder()
                .map(|path| paths::display(&path)))
        })
        .await
    }

    /// Creates a custom Agent on the maintenance lane and returns the refreshed list.
    pub async fn create_agent(draft: JsonValue) -> std::result::Result<JsonValue, JsError> {
        let draft: config::AgentDraft = serde_json::from_value(draft).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid agent draft: {error}"
            )))
        })?;
        run_json(move || {
            let state = app_state()?;
            let home = paths::home_directory()?;
            let job_state = state.clone();
            let job_home = home.clone();
            operations().run_in_maintenance(move || {
                config::create(&job_state.store, &job_state.repo, &job_home, draft)
            })?;
            service::list(&state.store, &state.repo, &home)
        })
        .await
    }

    /// Applies a patch to a custom Agent and returns the refreshed list.
    ///
    /// The old Skills directory is released after the record moves; a site that
    /// could not be cleaned up comes back as a warning for the user to handle.
    pub async fn update_agent(
        agent_key: String,
        patch: JsonValue,
    ) -> std::result::Result<JsonValue, JsError> {
        let patch: config::AgentPatch = serde_json::from_value(patch).map_err(|error| {
            js_error(AppError::invalid_input(format!(
                "invalid agent patch: {error}"
            )))
        })?;
        run_json(move || {
            let state = app_state()?;
            let home = paths::home_directory()?;
            let job_state = state.clone();
            let job_home = home.clone();
            let job_key = agent_key.clone();
            let warnings = operations().run_local(move |context| {
                let (_, release) = config::update(
                    &job_state.store,
                    &job_state.repo,
                    &job_home,
                    &job_key,
                    patch,
                )?;
                if release.changed {
                    context.deployment_changed();
                }
                Ok(release.failures)
            })?;
            let agents = service::list(&state.store, &state.repo, &home)?;
            Ok(json!({ "agents": agents, "warnings": warnings }))
        })
        .await
    }

    /// Removes a custom Agent and returns the refreshed list.
    pub async fn delete_agent(agent_key: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            let home = paths::home_directory()?;
            let job_state = state.clone();
            let job_key = agent_key.clone();
            let warnings = operations().run_local(move |context| {
                let release = config::delete(&job_state.store, &job_state.repo, &job_key)?;
                if release.changed {
                    context.deployment_changed();
                }
                Ok(release.failures)
            })?;
            let agents = service::list(&state.store, &state.repo, &home)?;
            Ok(json!({ "agents": agents, "warnings": warnings }))
        })
        .await
    }

    /// The library as the deployment drawer shows it for one Agent.
    pub async fn deployment_drawer(agent_key: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            deploy::service::drawer(
                &state.store,
                &state.repo,
                &paths::home_directory()?,
                &agent_key,
            )
        })
        .await
    }

    /// Queues a Skill deployment or retraction on the local commit lane.
    pub fn set_skill_deployment(
        agent_key: String,
        skill_id: String,
        enabled: bool,
        mode: String,
    ) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        let home = paths::home_directory().map_err(js_error)?;
        let mode = DeployMode::parse(&mode)
            .map_err(|_| js_error(AppError::invalid_input("invalid deployment mode")))?;
        let operation = operations()
            .enqueue(OperationKind::Deploy, move |context| {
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
            .map_err(js_error)?;
        to_json(operation)
    }

    /// Which Agents each Skill is recorded as deployed to.
    pub async fn deployment_summary() -> std::result::Result<JsonValue, JsError> {
        run_json(|| deploy::service::library_summary(&app_state()?.store)).await
    }

    /// Clears the in-memory market and preview caches and reports the removed count.
    pub async fn clear_cache() -> std::result::Result<JsonValue, JsError> {
        run_json(|| {
            let state = app_state()?;
            let mut report = market::clear_cache(&state.market);
            report.cleared_entries += state.preview.clear();
            Ok(report)
        })
        .await
    }

    /// Probes the download sources through the configured proxy.
    pub async fn test_connectivity() -> std::result::Result<JsonValue, JsError> {
        run_json(|| {
            let proxy = app_state()?.store.settings()?.proxy;
            http::test_connectivity(&proxy)
        })
        .await
    }

    /// Returns the absolute data directory owned by this application.
    pub async fn data_directory() -> std::result::Result<JsonValue, JsError> {
        run_json(|| Ok(app_state()?.repo.root().display().to_string())).await
    }

    /// Returns the user's home directory, the one `~` stands for.
    ///
    /// It comes from the platform rather than the data directory, so moving the
    /// data directory never changes what a path is abbreviated against.
    pub async fn home_directory() -> std::result::Result<JsonValue, JsError> {
        run_json(|| Ok(paths::display(&paths::home_directory()?))).await
    }

    /// Lists every Skill in the library.
    pub async fn list_skills() -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            let skills: Vec<InstalledSkill> =
                library::inspect::list_skills(&state.repo, &state.store)?;
            Ok(skills)
        })
        .await
    }

    /// Reads each Skill's SKILL.md description without inspecting its files.
    pub async fn skill_descriptions() -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            library::inspect::skill_descriptions(&state.repo, &state.store)
        })
        .await
    }

    /// Reads one skill together with its locally observed Skill state.
    pub async fn skill_detail(id: String) -> std::result::Result<JsonValue, JsError> {
        run_json(move || {
            let state = app_state()?;
            library::inspect::skill_detail(&state.repo, &state.store, &id)
        })
        .await
    }

    /// Queues a rename and returns its operation ID.
    pub fn rename_skill(id: String, new_name: String) -> std::result::Result<JsonValue, JsError> {
        let state = app_state().map_err(js_error)?;
        let operation = operations()
            .enqueue(OperationKind::Rename, move |context| {
                library::manage::rename_skill(&state.repo, &state.store, &id, &new_name, &context)
            })
            .map_err(js_error)?;
        to_json(operation)
    }

    /// Queues a batch delete; modified skills require explicit confirmation,
    /// and deployed skills have their deployments retracted first.
    pub fn delete_skills(
        ids: JsonValue,
        confirm_modified: bool,
    ) -> std::result::Result<JsonValue, JsError> {
        let ids = parse_id_list(ids).map_err(js_error)?;
        let state = app_state().map_err(js_error)?;
        let operation = operations()
            .enqueue(OperationKind::Delete, move |context| {
                library::manage::delete_skills(
                    &state.repo,
                    &state.store,
                    &ids,
                    confirm_modified,
                    &context,
                )
            })
            .map_err(js_error)?;
        to_json(operation)
    }

    /// Queues a manual update check for the given skills.
    pub fn check_updates(ids: JsonValue) -> std::result::Result<JsonValue, JsError> {
        let ids = parse_id_list(ids).map_err(js_error)?;
        let state = app_state().map_err(js_error)?;
        let operation = operations()
            .enqueue(OperationKind::CheckUpdates, move |context| {
                let network = state.store.settings()?.network();
                library::update::check_updates(&state.repo, &state.store, &ids, &network, &context)
            })
            .map_err(js_error)?;
        to_json(operation)
    }

    /// Queues an update for one skill and returns its operation ID.
    pub fn apply_update(
        id: String,
        conflict_policy: String,
    ) -> std::result::Result<JsonValue, JsError> {
        let policy = UpdateConflictPolicy::from_request(&conflict_policy).map_err(js_error)?;
        let state = app_state().map_err(js_error)?;
        let operation = operations()
            .enqueue(OperationKind::ApplyUpdate, move |context| {
                let network = state.store.settings()?.network();
                library::update::apply_update(
                    &state.repo,
                    &state.store,
                    &id,
                    policy,
                    &network,
                    &context,
                )
            })
            .map_err(js_error)?;
        to_json(operation)
    }
}

fn app_state() -> Result<Arc<AppState>> {
    APP_STATE
        .get_or_init(|| {
            let repo = CentralRepo::default_location()?;
            log::init(repo.logs_dir());
            let store = Store::open(&repo)?;
            Ok(Arc::new(AppState {
                repo,
                store: Arc::new(store),
                market: market::MarketCache::new(),
                preview: preview::PreviewCache::new(),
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
    if guard
        .as_ref()
        .and_then(|id| operations().snapshot(id))
        .is_some_and(|snapshot| {
            matches!(
                snapshot.state,
                crate::core::model::OperationState::Queued
                    | crate::core::model::OperationState::Running
            )
        })
    {
        return Err(AppError::new(
            crate::core::error::ErrorCode::Conflict,
            "import is busy",
        ));
    }
    *guard = None;
    Ok(guard)
}

fn operations() -> &'static OperationQueue {
    OPERATIONS.get_or_init(OperationQueue::new)
}

fn parse_id_list(value: JsonValue) -> Result<Vec<String>> {
    serde_json::from_value(value)
        .map_err(|error| AppError::invalid_input(format!("invalid id list: {error}")))
}

async fn run_json<T>(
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

fn to_json<T: Serialize>(value: T) -> std::result::Result<JsonValue, JsError> {
    serde_json::to_value(value)
        .map_err(AppError::from)
        .map_err(js_error)
}

fn js_error(error: AppError) -> JsError {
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

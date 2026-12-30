use std::fs;
use std::path::{Component, Path};

use super::authorize::{self, EntryState};
use super::link;
use super::service::{self, DeploymentScope};
use crate::core::agents::{paths, service as agent_service};
use crate::core::central_repo::CentralRepo;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::operations::OperationContext;
use crate::core::store::Store;

pub struct ClearDanglingRequest<'a> {
    pub agent_key: &'a str,
    pub scope: DeploymentScope,
    pub expected_root: &'a Path,
    pub dir_name: &'a str,
}

/// 清除当前 Agent 目录的一个失效链接；返回未能清理的备份路径。
pub fn clear_dangling_link(
    store: &Store,
    repo: &CentralRepo,
    home: &Path,
    request: ClearDanglingRequest<'_>,
    context: &OperationContext,
) -> Result<Option<String>> {
    context.check_cancelled()?;
    let name = Path::new(request.dir_name);
    if request.dir_name.contains(['/', '\\', ':'])
        || !matches!(name.components().next(), Some(Component::Normal(_)))
        || name.components().count() != 1
    {
        return Err(AppError::unsafe_path("link name must be a direct child"));
    }
    let agent = agent_service::resolve(store, request.agent_key, home)?;
    let resolved = service::scope_root(store, &agent, home, &request.scope, true)?;
    if !paths::same_path(&resolved.skills_dir, request.expected_root) {
        return Err(
            AppError::new(ErrorCode::Conflict, "the Agent directory changed")
                .with_details(serde_json::json!({ "reason": "agent_root_changed" })),
        );
    }
    if !fs::metadata(&resolved.skills_dir)?.is_dir() {
        return Err(AppError::invalid_path(
            "the Agent skills root is not a directory",
        ));
    }
    let path = resolved.skills_dir.join(request.dir_name);
    if let Some(target) =
        service::find_target(store, &resolved.skills_dir, request.scope.deploy_scope())?
    {
        service::ensure_target_writable(store, repo, &target.id)?;
        if let Some(record) = store
            .deployment_records_for_target(&target.id)?
            .into_iter()
            .find(|record| record.dir_key == paths::name_key(request.dir_name))
        {
            context.check_cancelled()?;
            return service::remove_record_files(
                store,
                request.agent_key,
                &record,
                &path,
                true,
                context,
            )
            .map(|outcome| outcome.warning_path);
        }
    }
    context.check_cancelled()?;
    ensure_dangling(&path)?;
    link::remove(&path)?;
    context.deployment_changed();
    Ok(None)
}

pub(super) fn ensure_dangling(path: &Path) -> Result<()> {
    let (reason, message) = match authorize::classify(path, None) {
        EntryState::DanglingLink { .. } => return Ok(()),
        EntryState::Unreadable { message } => ("unreadable", message),
        _ => (
            "link_not_dangling",
            "the entry is no longer a dangling link; it is kept".to_owned(),
        ),
    };
    Err(AppError::new(ErrorCode::Conflict, message)
        .with_details(serde_json::json!({ "reason": reason, "path": paths::display(path) })))
}

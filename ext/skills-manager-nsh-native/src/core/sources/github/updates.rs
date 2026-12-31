use std::ffi::OsString;

use super::common::GitIdentity;
use super::process::{GitOperation, run_git};
use super::repository::resolve_skill_root;
use super::snapshot::RepositorySnapshot;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::{ProxySettings, SkillSource};
use crate::core::network::{self, NetworkSettings};
use crate::core::skill_path::safe_relative_path;
use crate::core::sources::common::{DownloadObserver, DownloadProgress};

#[derive(Debug, Clone)]
pub struct RemoteTarget {
    pub url: String,
    pub reference: String,
    pub revision: String,
}

pub fn resolve_target(
    url: &str,
    reference: Option<&str>,
    network: &NetworkSettings,
    observer: &dyn DownloadObserver,
) -> Result<RemoteTarget> {
    let requested = reference.unwrap_or("HEAD");
    let peeled_ref = format!("{requested}^{{}}");
    let remote = network::github_remote_url(network, url);
    let output = run_git(
        [
            "ls-remote",
            "--symref",
            "--",
            remote.as_str(),
            requested,
            peeled_ref.as_str(),
        ]
        .map(OsString::from),
        &network.proxy,
        GitOperation::LsRemote,
        Some("starting git"),
        observer,
    )?;
    let output = String::from_utf8(output.stdout)
        .map_err(|_| AppError::new(ErrorCode::Git, "Git refs are not UTF-8"))?;
    let mut resolved = requested.to_string();
    let mut revision = None;
    let mut peeled = None;
    for line in output.lines() {
        let Some((value, name)) = line.split_once('\t') else {
            continue;
        };
        if name == requested {
            if let Some(symbolic) = value.strip_prefix("ref: ") {
                resolved = symbolic.to_string();
            } else {
                revision = Some(value.to_string());
            }
        } else if name == peeled_ref {
            peeled = Some(value.to_string());
        }
    }
    let revision = peeled.or(revision).ok_or_else(|| {
        AppError::new(ErrorCode::NotFound, "remote reference was not found")
            .with_details(serde_json::json!({"reason":"reference_not_found"}))
    })?;
    Ok(RemoteTarget {
        url: url.to_string(),
        reference: resolved,
        revision,
    })
}

pub fn skill_root(
    snapshot: &RepositorySnapshot,
    source: &SkillSource,
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<String> {
    if let Some(root) = &source.subpath {
        return Ok(root.clone());
    }
    observer.report(DownloadProgress {
        current: 0,
        total: None,
        bytes: None,
        bytes_total: None,
        detail: Some("selecting skill".to_string()),
    })?;
    resolve_skill_root(
        &snapshot.checkout,
        source
            .marketplace_skill_id
            .as_deref()
            .ok_or_else(|| AppError::invalid_input("marketplace skill ID is required"))?,
        proxy,
        observer,
    )
}

/// Resolves a snapshot Skill's root and tree identity. When a previously verified
/// `known_root` is given, its tree OID is read directly with `ls-tree` (no blob
/// reads, no candidate scan); `resolve_skill_root` only runs when that path is
/// gone from the new revision.
pub fn inspect_skill(
    snapshot: &RepositorySnapshot,
    source: &SkillSource,
    known_root: Option<&str>,
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<(String, GitIdentity)> {
    if let Some(root) = known_root
        && (root.is_empty() || safe_relative_path(root).is_ok())
    {
        match snapshot.identity(root, proxy, observer) {
            Ok(identity) => return Ok((root.to_string(), identity)),
            Err(error) if is_missing_tree(&error) => {}
            Err(error) => return Err(error),
        }
    }
    let root = skill_root(snapshot, source, proxy, observer)?;
    let identity = snapshot.identity(&root, proxy, observer)?;
    Ok((root, identity))
}

fn is_missing_tree(error: &AppError) -> bool {
    error.code == ErrorCode::NotFound
        && error
            .details
            .as_ref()
            .is_some_and(|details| details["reason"] == "path_not_found")
}

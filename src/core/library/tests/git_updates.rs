use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;

use super::common::*;
use crate::core::error::Result;
use crate::core::library::update::{apply_update_with_download, check_updates_with_transport};
use crate::core::model::CheckUpdatesReport;
use crate::core::network::NetworkSettings;
use crate::core::operations::{OperationContext, test_context};
use crate::core::sources::common::DownloadObserver;
use crate::core::sources::github::input;
use crate::core::sources::github::snapshot::RepositorySnapshot;
use crate::core::sources::github::updates::{
    GitRepositories, GitUpdateTransport, RemoteTarget, resolve_target,
};
use crate::core::test_support::TempDir;

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_string()
}

fn commit(root: &Path) -> String {
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "test change"]);
    git(root, &["rev-parse", "HEAD"])
}

fn fixture() -> TempDir {
    let temp = TempDir::new();
    let root = temp.path();
    git(root, &["init", "-b", "main"]);
    git(root, &["config", "user.email", "tests@example.com"]);
    git(root, &["config", "user.name", "Tests"]);
    git(root, &["config", "core.autocrlf", "false"]);
    git(root, &["config", "uploadpack.allowFilter", "true"]);
    write_skill(&root.join("skills/one"), "one", "first");
    write_skill(&root.join("skills/two"), "two", "second");
    fs::write(root.join("skills/one/payload.txt"), "payload".repeat(10000)).unwrap();
    commit(root);
    temp
}

// 常驻回归：所有文件和数据库均在临时目录，与用户技能库隔离。
struct ControlledGit<'a> {
    repo: &'a CentralRepo,
    context: &'a OperationContext,
    remotes: BTreeMap<String, PathBuf>,
    fail_query: bool,
    fail_fetch: Option<String>,
    cancel_on_download: Option<usize>,
    download_count: usize,
}

impl<'a> ControlledGit<'a> {
    fn new(repo: &'a CentralRepo, remote: &Path, context: &'a OperationContext) -> Self {
        Self {
            repo,
            context,
            remotes: [("owner/repo".into(), remote.to_path_buf())].into(),
            fail_query: false,
            fail_fetch: None,
            cancel_on_download: None,
            download_count: 0,
        }
    }

    fn check(&mut self, store: &Store, ids: &[&str]) -> CheckUpdatesReport {
        check_updates_with_transport(
            self.repo,
            store,
            &ids.iter().map(|id| id.to_string()).collect::<Vec<_>>(),
            &NetworkSettings::default(),
            self.context,
            self,
        )
        .unwrap()
    }
}

impl GitUpdateTransport for ControlledGit<'_> {
    fn resolve(
        &mut self,
        source: &SkillSource,
        observer: &dyn DownloadObserver,
    ) -> Result<RemoteTarget> {
        if self.fail_query {
            return Err(AppError::new(ErrorCode::Network, "offline").retryable(true));
        }
        let remote = &self.remotes[source.repository.as_deref().unwrap()];
        let url = reqwest::Url::from_file_path(remote).unwrap().to_string();
        resolve_target(
            &url,
            source.git_ref.as_deref(),
            &NetworkSettings::default(),
            observer,
        )
    }

    fn fetch(
        &mut self,
        target: &RemoteTarget,
        observer: &dyn DownloadObserver,
    ) -> Result<RepositorySnapshot> {
        if self.fail_fetch.as_deref() == Some(&target.reference) {
            return Err(AppError::new(ErrorCode::Git, "fetch failed").retryable(true));
        }
        let snapshot = GitRepositories {
            staging: &self.repo.staging_dir(),
            network: &NetworkSettings::default(),
        }
        .fetch(target, observer)?;
        Ok(snapshot)
    }

    fn download(
        &mut self,
        snapshot: &RepositorySnapshot,
        root: &str,
        observer: &dyn DownloadObserver,
    ) -> Result<DownloadedSkill> {
        self.download_count += 1;
        if self.cancel_on_download == Some(self.download_count) {
            return Err(crate::core::operations::cancelled_error());
        }
        let downloaded = GitRepositories {
            staging: &self.repo.staging_dir(),
            network: &NetworkSettings::default(),
        }
        .download(snapshot, root, observer)?;
        Ok(downloaded)
    }
}

fn add(
    repo: &CentralRepo,
    store: &Store,
    id: &str,
    root: &str,
    reference: Option<&str>,
    body: &str,
) {
    add_existing(
        repo,
        store,
        id,
        input::source("owner/repo", reference, root).unwrap(),
        id,
        body,
    );
}

#[test]
fn same_commit_survives_restart_failure_retry_and_keeps_available_and_local_changes() {
    let remote = fixture();
    let (_temp, repo, store) = setup();
    add(&repo, &store, "one", "skills/one", None, "old version");
    let context = test_context(false);
    let mut transport = ControlledGit::new(&repo, remote.path(), &context);
    let first = transport.check(&store, &["one"]);
    assert_eq!(first.checked[0].update_state, UpdateState::Available);
    drop(store);
    let store = Store::open(&repo).unwrap();
    write_skill(&skill_path(&repo, "one"), "one", "local changes");
    store
        .update_local_state("one", Some("local-hash"), LocalState::Modified, 5)
        .unwrap();
    transport.fail_query = true;
    let failed = transport.check(&store, &["one"]);
    assert_eq!(failed.failed[0].error.code, ErrorCode::Network);
    assert_eq!(
        stored(&store, "one").remote_revision,
        first.checked[0].remote_revision
    );
    assert!(store.git_verification("one").unwrap().is_some());
    transport.fail_query = false;
    let report = transport.check(&store, &["one"]);
    assert_eq!(report.checked[0].update_state, UpdateState::Available);
    assert_eq!(stored(&store, "one").local_state, LocalState::Modified);
    assert!(
        fs::read_to_string(skill_path(&repo, "one").join("SKILL.md"))
            .unwrap()
            .contains("local changes")
    );
    let error = apply_update_with_download(
        &repo,
        &store,
        "one",
        UpdateConflictPolicy::Reject,
        || panic!("local protection must run before downloading"),
        &context,
    )
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::LocalModified);
}

#[test]
fn changed_commit_refreshes_changed_skill_and_keeps_same_tree_available() {
    let remote = fixture();
    let (_temp, repo, store) = setup();
    add(&repo, &store, "one", "skills/one", None, "old");
    add(&repo, &store, "two", "skills/two", None, "second");
    let context = test_context(false);
    let mut transport = ControlledGit::new(&repo, remote.path(), &context);
    transport.check(&store, &["one", "two"]);
    fs::write(remote.path().join("README.md"), "outside").unwrap();
    let revision = commit(remote.path());
    let report = transport.check(&store, &["one", "two"]);
    assert_eq!(report.checked[0].update_state, UpdateState::Available);
    assert_eq!(report.checked[0].remote_revision.as_ref(), Some(&revision));
    assert_eq!(report.checked[1].update_state, UpdateState::UpToDate);
    write_skill(&remote.path().join("skills/two"), "two", "changed");
    commit(remote.path());
    let report = transport.check(&store, &["one", "two"]);
    assert!(
        report
            .checked
            .iter()
            .all(|item| item.update_state == UpdateState::Available)
    );
}

#[test]
fn missing_path_and_group_failure_leave_other_items_processable() {
    let remote = fixture();
    git(remote.path(), &["branch", "broken"]);
    let other_remote = fixture();
    let (_temp, repo, store) = setup();
    add(&repo, &store, "missing", "missing", None, "old");
    add(&repo, &store, "one", "skills/one", None, "first");
    add(
        &repo,
        &store,
        "broken",
        "skills/one",
        Some("refs/heads/broken"),
        "first",
    );
    add(
        &repo,
        &store,
        "broken-two",
        "skills/two",
        Some("refs/heads/broken"),
        "second",
    );
    add_existing(
        &repo,
        &store,
        "other",
        input::source("owner/other", None, "skills/two").unwrap(),
        "other",
        "second",
    );
    let context = test_context(false);
    let mut transport = ControlledGit::new(&repo, remote.path(), &context);
    transport
        .remotes
        .insert("owner/other".into(), other_remote.path().to_path_buf());
    transport.fail_fetch = Some("refs/heads/broken".into());
    let report = transport.check(&store, &["missing", "one", "broken", "broken-two", "other"]);
    assert_eq!(report.checked.len(), 2);
    assert_eq!(report.failed.len(), 3);
    assert_eq!(
        report.failed[0].error.details.as_ref().unwrap()["reason"],
        "path_not_found"
    );
    assert!(store.git_verification("missing").unwrap().is_none());
}

#[test]
fn changed_tree_rejects_links_and_preserves_the_last_successful_verification() {
    let remote = fixture();
    let (_temp, repo, store) = setup();
    add(&repo, &store, "one", "skills/one", None, "first");
    add(&repo, &store, "two", "skills/two", None, "second");
    let context = test_context(false);
    let mut transport = ControlledGit::new(&repo, remote.path(), &context);
    transport.check(&store, &["one", "two"]);
    let previous = store.git_verification("one").unwrap().unwrap();
    let oid = git(remote.path(), &["rev-parse", "HEAD:skills/one/SKILL.md"]);
    git(
        remote.path(),
        &[
            "update-index",
            "--add",
            "--cacheinfo",
            "120000",
            &oid,
            "skills/one/link",
        ],
    );
    git(remote.path(), &["commit", "-m", "unsafe link"]);
    let report = transport.check(&store, &["one", "two"]);
    assert_eq!(report.failed[0].error.code, ErrorCode::UnsafePath);
    assert_eq!(report.checked[0].id, "two");
    assert_eq!(
        store.git_verification("one").unwrap().unwrap().identity,
        previous.identity
    );
}

#[test]
fn cancellation_preserves_completed_checks() {
    let remote = fixture();
    let (_temp, repo, store) = setup();
    add(&repo, &store, "one", "skills/one", None, "first");
    add(&repo, &store, "two", "skills/two", None, "second");
    let context = test_context(false);
    let mut transport = ControlledGit::new(&repo, remote.path(), &context);
    transport.cancel_on_download = Some(2);
    let report = transport.check(&store, &["one", "two"]);
    assert!(report.cancelled);
    assert_eq!(report.checked.len(), 1);
    assert!(report.failed.is_empty());
    assert_eq!(stored(&store, "one").update_state, UpdateState::Available);
    assert_eq!(stored(&store, "two").update_state, UpdateState::Unknown);
}

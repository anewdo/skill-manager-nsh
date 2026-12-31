use std::path::Path;
use std::process::Command;

use super::common::*;
use crate::core::error::ErrorCode;
use crate::core::network::NetworkSettings;
use crate::core::operations::test_context;
use crate::core::sources::github::common::{GitIdentity, GitVerification};
use crate::core::sources::github::input;
use crate::core::sources::github::repository::download_into_staging;
use crate::core::sources::github::snapshot::RepositorySnapshot;
use crate::core::sources::github::updates::{resolve_target, skill_root};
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

fn snapshot_for(
    repo: &CentralRepo,
    remote: &Path,
    revision: &str,
    reference: &str,
    context: &crate::core::operations::OperationContext,
) -> RepositorySnapshot {
    let url = reqwest::Url::from_file_path(remote).unwrap().to_string();
    let network = NetworkSettings::default();
    let mut snapshot =
        RepositorySnapshot::fetch(&repo.staging_dir(), &url, revision, &network, context).unwrap();
    snapshot.reference = reference.to_string();
    snapshot
}

#[test]
fn discovered_default_urls_share_lineage_and_keep_the_resolved_snapshot_reference() {
    let remote = fixture();
    git(remote.path(), &["branch", "-m", "stable"]);
    git(remote.path(), &["branch", "next"]);
    git(remote.path(), &["tag", "v1"]);
    let (_temp, repo, store) = setup();
    let context = test_context(false);
    let network = NetworkSettings::default();
    let url = reqwest::Url::from_file_path(remote.path())
        .unwrap()
        .to_string();
    let default_source = input::source("owner/repo", None, "skills/one").unwrap();
    for (input_url, actual_ref, source_ref) in [
        ("owner/repo", "refs/heads/stable", None),
        (
            "owner/repo/tree/stable/skills/one",
            "refs/heads/stable",
            None,
        ),
        (
            "owner/repo/blob/stable/skills/one/SKILL.md",
            "refs/heads/stable",
            None,
        ),
        (
            "owner/repo/tree/next/skills/one",
            "refs/heads/next",
            Some("refs/heads/next"),
        ),
        (
            "owner/repo/tree/v1/skills/one",
            "refs/tags/v1",
            Some("refs/tags/v1"),
        ),
    ] {
        let parsed = input::parse(input_url).unwrap();
        let (snapshot, candidates, reference) =
            RepositorySnapshot::discover(&repo.staging_dir(), &parsed, &url, &network, &context)
                .unwrap();
        assert_eq!(snapshot.reference, actual_ref);
        assert_eq!(reference.as_deref(), source_ref);
        assert!(candidates.iter().any(|(root, _)| root == "skills/one"));
        let source = input::source(&parsed.repository, reference.as_deref(), "skills/one").unwrap();
        assert_eq!(source == default_source, source_ref.is_none());
        let downloaded = download_into_staging(
            &snapshot,
            "skills/one",
            &repo.staging_dir(),
            &network.proxy,
            &context,
        )
        .unwrap();
        assert_eq!(
            downloaded.git_identity.as_ref().unwrap().reference,
            actual_ref
        );
        let result = crate::core::library::install::commit_prepared(
            &repo,
            &store,
            &downloaded,
            Some(source),
            None,
            &context,
            crate::core::library::common::progress("installing", false),
        );
        if input_url.contains("/stable/") {
            assert_eq!(result.unwrap_err().code, ErrorCode::Conflict);
        } else {
            assert_eq!(
                result.unwrap().skill.installed_revision.as_deref(),
                Some(snapshot.revision.as_str())
            );
        }
    }
    assert_eq!(store.list_skills().unwrap().len(), 3);
    git(remote.path(), &["checkout", "-b", "successor"]);
    fs::write(remote.path().join("skills/one/new.txt"), "new default").unwrap();
    let revision = commit(remote.path());
    let target =
        resolve_target(&url, default_source.git_ref.as_deref(), &network, &context).unwrap();
    assert_eq!(target.reference, "refs/heads/successor");
    assert_eq!(target.revision, revision);
}

#[test]
fn url_discovery_stops_at_selected_skill_roots_and_keeps_nested_files() {
    let remote = fixture();
    write_skill(remote.path(), "bundle", "Bundle skill");
    for index in 0..257 {
        write_skill(
            &remote.path().join(format!("nested/skill-{index}")),
            &format!("skill-{index}"),
            "Nested skill",
        );
    }
    commit(remote.path());
    let (_temp, repo, _store) = setup();
    let context = test_context(false);
    let network = NetworkSettings::default();
    let url = reqwest::Url::from_file_path(remote.path())
        .unwrap()
        .to_string();

    let parsed = input::parse("owner/repo").unwrap();
    let (snapshot, candidates, _) =
        RepositorySnapshot::discover(&repo.staging_dir(), &parsed, &url, &network, &context)
            .unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].0, "");
    assert_eq!(candidates[0].1.as_ref().unwrap().name, "bundle");
    let staged =
        download_into_staging(&snapshot, "", &repo.staging_dir(), &network.proxy, &context)
            .unwrap();
    assert!(staged.skill_root.join("nested/skill-0/SKILL.md").is_file());
    assert!(staged.skill_root.join("skills/one/payload.txt").is_file());

    for input_url in [
        "owner/repo/tree/main/nested/skill-0",
        "owner/repo/blob/main/nested/skill-0/SKILL.md",
    ] {
        let parsed = input::parse(input_url).unwrap();
        let (_, candidates, _) =
            RepositorySnapshot::discover(&repo.staging_dir(), &parsed, &url, &network, &context)
                .unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].0, "nested/skill-0");
        assert_eq!(candidates[0].1.as_ref().unwrap().name, "skill-0");
    }
}

#[test]
fn url_discovery_keeps_invalid_boundaries_and_marketplace_can_resolve_descendants() {
    let remote = fixture();
    fs::write(
        remote.path().join("skills/one/SKILL.md"),
        "invalid manifest",
    )
    .unwrap();
    write_skill(
        &remote.path().join("skills/one/nested"),
        "nested",
        "Nested skill",
    );
    write_skill(
        &remote.path().join("blocked/SKILL.md/inside"),
        "blocked-nested",
        "Nested in a manifest directory",
    );
    commit(remote.path());
    let (_temp, repo, _store) = setup();
    let context = test_context(false);
    let network = NetworkSettings::default();
    let url = reqwest::Url::from_file_path(remote.path())
        .unwrap()
        .to_string();
    let parsed = input::parse("owner/repo").unwrap();
    let (snapshot, candidates, _) =
        RepositorySnapshot::discover(&repo.staging_dir(), &parsed, &url, &network, &context)
            .unwrap();
    assert_eq!(candidates.len(), 3);
    assert_eq!(candidates[0].0, "blocked");
    assert!(candidates[0].1.is_none());
    assert_eq!(candidates[1].0, "skills/one");
    assert!(candidates[1].1.is_none());
    assert_eq!(candidates[2].0, "skills/two");
    assert_eq!(candidates[2].1.as_ref().unwrap().name, "two");
    assert_eq!(
        crate::core::sources::github::repository::resolve_skill_root(
            &snapshot.checkout,
            "nested",
            &network.proxy,
            &context,
        )
        .unwrap(),
        "skills/one/nested"
    );

    fs::write(remote.path().join("SKILL.md"), "invalid root manifest").unwrap();
    commit(remote.path());
    let (_, candidates, _) =
        RepositorySnapshot::discover(&repo.staging_dir(), &parsed, &url, &network, &context)
            .unwrap();
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].0, "");
    assert!(candidates[0].1.is_none());
}

#[test]
fn snapshot_identity_and_content_track_the_skill_tree() {
    let remote = fixture();
    let (_temp, repo, _store) = setup();
    let context = test_context(false);
    let network = NetworkSettings::default();
    let url = reqwest::Url::from_file_path(remote.path())
        .unwrap()
        .to_string();
    let source_one = input::source("owner/repo", None, "skills/one").unwrap();
    let source_two = input::source("owner/repo", None, "skills/two").unwrap();

    let target = resolve_target(&url, source_one.git_ref.as_deref(), &network, &context).unwrap();
    assert_eq!(target.reference, "refs/heads/main");
    assert_eq!(target.revision, git(remote.path(), &["rev-parse", "HEAD"]));

    let snapshot = snapshot_for(
        &repo,
        remote.path(),
        &target.revision,
        &target.reference,
        &context,
    );
    let root_one = skill_root(&snapshot, &source_one, &network.proxy, &context).unwrap();
    assert_eq!(root_one, "skills/one");
    let root_two = skill_root(&snapshot, &source_two, &network.proxy, &context).unwrap();
    assert_eq!(root_two, "skills/two");
    let identity_one = snapshot
        .identity(&root_one, &network.proxy, &context)
        .unwrap();
    let identity_two = snapshot
        .identity(&root_two, &network.proxy, &context)
        .unwrap();
    assert_eq!(identity_one.reference, "refs/heads/main");
    assert_eq!(identity_one.revision, target.revision);
    let downloaded_one = download_into_staging(
        &snapshot,
        &root_one,
        &repo.staging_dir(),
        &network.proxy,
        &context,
    )
    .unwrap();
    assert_eq!(downloaded_one.git_identity.as_ref(), Some(&identity_one));
    assert_eq!(
        downloaded_one.revision.as_deref(),
        Some(target.revision.as_str())
    );
    let hash_one = content_hash(&downloaded_one.skill_root).unwrap();
    let downloaded_two = download_into_staging(
        &snapshot,
        &root_two,
        &repo.staging_dir(),
        &network.proxy,
        &context,
    )
    .unwrap();
    let hash_two = content_hash(&downloaded_two.skill_root).unwrap();

    // An unrelated commit changes the revision while both Skill trees stay equal.
    fs::write(remote.path().join("README.md"), "outside").unwrap();
    let revision_after_readme = commit(remote.path());
    let target_after_readme =
        resolve_target(&url, source_one.git_ref.as_deref(), &network, &context).unwrap();
    assert_ne!(target_after_readme.revision, target.revision);
    let snapshot_after_readme = snapshot_for(
        &repo,
        remote.path(),
        &target_after_readme.revision,
        &target_after_readme.reference,
        &context,
    );
    let identity_one_after = snapshot_after_readme
        .identity(&root_one, &network.proxy, &context)
        .unwrap();
    assert_eq!(identity_one_after.tree, identity_one.tree);
    assert_eq!(identity_one_after.revision, revision_after_readme);
    let downloaded_one_after = download_into_staging(
        &snapshot_after_readme,
        &root_one,
        &repo.staging_dir(),
        &network.proxy,
        &context,
    )
    .unwrap();
    assert_eq!(
        content_hash(&downloaded_one_after.skill_root).unwrap(),
        hash_one
    );

    // Editing one Skill changes only that Skill's tree and content hash.
    write_skill(&remote.path().join("skills/two"), "two", "changed");
    commit(remote.path());
    let target_changed =
        resolve_target(&url, source_one.git_ref.as_deref(), &network, &context).unwrap();
    let snapshot_changed = snapshot_for(
        &repo,
        remote.path(),
        &target_changed.revision,
        &target_changed.reference,
        &context,
    );
    let identity_one_changed = snapshot_changed
        .identity(&root_one, &network.proxy, &context)
        .unwrap();
    assert_eq!(identity_one_changed.tree, identity_one.tree);
    let identity_two_changed = snapshot_changed
        .identity(&root_two, &network.proxy, &context)
        .unwrap();
    assert_ne!(identity_two_changed.tree, identity_two.tree);
    let downloaded_two_changed = download_into_staging(
        &snapshot_changed,
        &root_two,
        &repo.staging_dir(),
        &network.proxy,
        &context,
    )
    .unwrap();
    assert_ne!(
        content_hash(&downloaded_two_changed.skill_root).unwrap(),
        hash_two
    );
}

#[test]
fn missing_skill_path_reports_path_not_found() {
    let remote = fixture();
    let (_temp, repo, _store) = setup();
    let context = test_context(false);
    let network = NetworkSettings::default();
    let url = reqwest::Url::from_file_path(remote.path())
        .unwrap()
        .to_string();
    let source = input::source("owner/repo", None, "missing").unwrap();
    let target = resolve_target(&url, None, &network, &context).unwrap();
    let snapshot = snapshot_for(
        &repo,
        remote.path(),
        &target.revision,
        &target.reference,
        &context,
    );
    let root = skill_root(&snapshot, &source, &network.proxy, &context).unwrap();

    let error = snapshot
        .identity(&root, &network.proxy, &context)
        .unwrap_err();

    assert_eq!(error.code, ErrorCode::NotFound);
    assert_eq!(error.details.as_ref().unwrap()["reason"], "path_not_found");
}

#[test]
fn staging_rejects_links_in_the_changed_tree() {
    let remote = fixture();
    let (_temp, repo, _store) = setup();
    let context = test_context(false);
    let network = NetworkSettings::default();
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
    let url = reqwest::Url::from_file_path(remote.path())
        .unwrap()
        .to_string();
    let target = resolve_target(&url, None, &network, &context).unwrap();
    let snapshot = snapshot_for(
        &repo,
        remote.path(),
        &target.revision,
        &target.reference,
        &context,
    );

    let before = staging_entries(&repo).len();
    let error = download_into_staging(
        &snapshot,
        "skills/one",
        &repo.staging_dir(),
        &network.proxy,
        &context,
    )
    .unwrap_err();

    assert_eq!(error.code, ErrorCode::UnsafePath);
    assert_eq!(staging_entries(&repo).len(), before);
}

#[test]
fn git_verification_binds_the_skill_lineage() {
    let (_temp, repo, store) = setup();
    let skill = add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "content",
    );
    let mut download = downloaded(&repo, "demo", "content");
    let identity = GitIdentity {
        reference: "refs/heads/main".to_string(),
        root: "skill".to_string(),
        revision: "a".repeat(40),
        tree: "t".repeat(40),
    };
    download.git_identity = Some(identity.clone());
    let hash = content_hash(&download.skill_root).unwrap();
    let verification = GitVerification::from_download(&skill, &download, &hash).unwrap();
    let canonical =
        crate::core::sources::common::canonical_source(skill.source.clone().unwrap()).unwrap();

    assert_eq!(verification.source, canonical);
    assert_eq!(verification.identity, identity);
    assert_eq!(verification.baseline_hash, skill.baseline_hash);
    assert_eq!(verification.content_hash, hash);
}

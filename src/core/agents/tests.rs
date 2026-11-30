use std::fs;
use std::path::Path;

use super::paths::display;
use super::registry::{self, FIRST_BATCH};
use super::scan::AgentEntryKind;
use super::{paths, service};
use crate::core::central_repo::CentralRepo;
use crate::core::error::ErrorCode;
use crate::core::model::{InstalledSkill, LocalState, SkillSource, SourceType, UpdateState};
use crate::core::store::Store;

fn context() -> (tempfile::TempDir, CentralRepo, Store, std::path::PathBuf) {
    let base = std::env::current_dir()
        .unwrap()
        .join("temp")
        .join("agents-tests");
    fs::create_dir_all(&base).unwrap();
    let temp = tempfile::Builder::new()
        .prefix("agents-")
        .tempdir_in(&base)
        .unwrap();
    let repo = CentralRepo::new(temp.path().join("data"));
    repo.ensure().unwrap();
    let store = Store::open(&repo).unwrap();
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();
    (temp, repo, store, home)
}

fn installed_skill(id: &str, root: &str) -> InstalledSkill {
    InstalledSkill {
        id: id.to_owned(),
        display_name: format!("{id} display"),
        root_relpath: root.to_owned(),
        root_key: root.to_owned(),
        source: None,
        installed_revision: None,
        remote_revision: None,
        baseline_hash: None,
        current_hash: None,
        local_state: LocalState::Clean,
        update_state: UpdateState::Unknown,
        update_checked_at: None,
        created_at: 1,
        updated_at: 1,
        last_error: None,
    }
}

fn local_skill(id: &str, root: &str) -> InstalledSkill {
    let mut skill = installed_skill(id, root);
    skill.source = Some(SkillSource {
        marketplace_skill_id: None,
        source_type: SourceType::GitHub,
        source_key: format!("github:owner/repo:{root}"),
        repository: Some("owner/repo".to_owned()),
        git_ref: Some("main".to_owned()),
        subpath: Some(root.to_owned()),
        url: None,
        digest: None,
    });
    skill
}

#[cfg(windows)]
fn directory_link(source: &Path, link: &Path) -> std::io::Result<()> {
    junction::create(source, link)
}

#[cfg(unix)]
fn directory_link(source: &Path, link: &Path) -> std::io::Result<()> {
    std::os::unix::fs::symlink(source, link)
}

fn create_link_fixtures(library_skill: &Path, external_skill: &Path, root: &Path) -> bool {
    let library_link = root.join("library-link");
    if directory_link(library_skill, &library_link).is_err() || fs::metadata(&library_link).is_err()
    {
        return false;
    }
    let external_link = root.join("external-link");
    if directory_link(external_skill, &external_link).is_err()
        || fs::metadata(&external_link).is_err()
    {
        return false;
    }
    let vanishing = root.join(".vanishing");
    if fs::create_dir_all(&vanishing).is_err()
        || directory_link(&vanishing, &root.join("gone")).is_err()
        || fs::remove_dir_all(&vanishing).is_err()
        || fs::symlink_metadata(root.join("gone")).is_err()
    {
        return false;
    }
    true
}

fn sql_path(path: &Path) -> String {
    path.to_string_lossy().replace('\'', "''")
}

fn entry<'a>(
    snapshot: &'a super::scan::AgentDirectorySnapshot,
    name: &str,
) -> &'a super::scan::AgentDirectoryEntry {
    snapshot
        .entries
        .iter()
        .find(|entry| entry.name == name)
        .unwrap_or_else(|| panic!("missing entry {name}"))
}

#[test]
fn first_batch_matches_the_investigated_snapshot() {
    let keys: Vec<&str> = FIRST_BATCH.iter().map(|adapter| adapter.key).collect();
    assert_eq!(
        keys,
        [
            "claude_code",
            "codex",
            "cursor",
            "gemini_cli",
            "antigravity",
            "qoder",
            "trae",
            "pi",
            "deepseek_harness"
        ]
    );

    let antigravity = registry::adapter("antigravity").unwrap();
    assert_eq!(antigravity.skills_dir, ".gemini/config/skills");
    assert_eq!(antigravity.detection_dir, ".gemini/antigravity");
    assert_eq!(
        registry::adapter("deepseek_harness").unwrap().skills_dir,
        ".dsh/skills"
    );
}

#[test]
fn detection_reads_the_home_and_creates_nothing() {
    let (_temp, _repo, store, home) = context();
    fs::create_dir_all(home.join(".claude")).unwrap();

    let agents = service::list(&store, &home).unwrap();
    let claude = agents
        .iter()
        .find(|agent| agent.key == "claude_code")
        .unwrap();
    let codex = agents.iter().find(|agent| agent.key == "codex").unwrap();

    assert!(claude.detected);
    assert!(!claude.configured);
    assert!(claude.visible);
    assert!(claude.enabled);
    assert!(!codex.detected);
    assert!(!codex.path_exists);
    assert_eq!(codex.main_path, display(&home.join(".codex")));
    assert_eq!(
        codex.skills_path,
        display(&home.join(".codex").join("skills"))
    );

    assert!(!home.join(".claude").join("skills").exists());
    assert!(!home.join(".codex").exists());
    assert!(agents.iter().all(|agent| agent.enabled && agent.visible));
    assert!(store.agent_records().unwrap().is_empty());
}

#[test]
fn visibility_persists_without_touching_enablement_or_agent_records() {
    let temp = tempfile::tempdir().unwrap();
    let database = temp.path().join("app.db");
    let home = temp.path().join("home");
    fs::create_dir_all(&home).unwrap();

    {
        let store = Store::open_database(&database).unwrap();
        service::set_visible(&store, "codex", false).unwrap();
    }

    let store = Store::open_database(&database).unwrap();
    assert_eq!(store.settings().unwrap().hidden_agents, ["codex"]);
    let agents = service::list(&store, &home).unwrap();
    let codex = agents.iter().find(|agent| agent.key == "codex").unwrap();
    assert!(!codex.visible);
    assert!(codex.enabled);
    assert!(!codex.detected);
    assert!(store.agent_records().unwrap().is_empty());

    service::set_visible(&store, "codex", true).unwrap();
    assert!(store.settings().unwrap().hidden_agents.is_empty());
}

#[test]
fn custom_agents_are_visible_and_manageable_by_default() {
    let (temp, _repo, store, home) = context();
    let custom_path = temp.path().join("custom-skills");
    fs::create_dir_all(&custom_path).unwrap();
    store
        .execute_batch_for_test(&format!(
            "INSERT INTO agents (key, enabled, custom_path, mode, is_custom, display_name, updated_at)
             VALUES ('my_agent', 1, '{}', NULL, 1, 'My Agent', 1)",
            sql_path(&custom_path)
        ))
        .unwrap();

    let agents = service::list(&store, &home).unwrap();
    let custom = agents.iter().find(|agent| agent.key == "my_agent").unwrap();
    assert!(custom.is_custom);
    assert!(custom.visible);
    assert!(custom.detected);
    assert!(custom.configured);
    assert!(custom.enabled);
    assert!(custom.path_exists);
    assert_eq!(custom.display_name, "My Agent");
    assert_eq!(custom.main_path, display(&custom_path));
    assert_eq!(custom.skills_path, display(&custom_path));
}

#[test]
fn unknown_agents_are_rejected() {
    let (_temp, repo, store, home) = context();

    assert_eq!(
        service::directory_snapshot(&store, &repo, &home, "missing")
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    assert!(service::set_visible(&store, "missing", false).is_err());
}

#[test]
fn scan_classifies_entries_and_attaches_managed_records() {
    let (_temp, repo, store, home) = context();

    let root = home.join(".claude").join("skills");
    fs::create_dir_all(&root).unwrap();

    let alpha = root.join("alpha");
    fs::create_dir_all(&alpha).unwrap();
    fs::write(alpha.join("SKILL.md"), "# Alpha\n").unwrap();

    // A wrapper folder without its own SKILL.md contributes its child Skill.
    fs::create_dir_all(root.join("notes").join("nested-skill")).unwrap();
    fs::write(
        root.join("notes").join("nested-skill").join("SKILL.md"),
        "# Nested\n",
    )
    .unwrap();
    // A folder with no manifest at either level is dropped.
    fs::create_dir_all(root.join("empty")).unwrap();
    fs::write(root.join("readme.txt"), "plain").unwrap();

    let library_skill = repo.skills_root().join("linked");
    fs::create_dir_all(&library_skill).unwrap();
    fs::write(library_skill.join("SKILL.md"), "# Linked\n").unwrap();
    store
        .insert_skill(&local_skill("linked-id", "linked"))
        .unwrap();

    let outside = repo.root().join("outside");
    let external_skill = outside.join("external-skill");
    fs::create_dir_all(&external_skill).unwrap();
    fs::write(external_skill.join("SKILL.md"), "# External\n").unwrap();
    // Links need a target the test process can traverse. Some sandboxes rewrite
    // a link target to a private path, so the link assertions run only when the
    // fixtures stay reachable; the plain entry assertions above always run.
    let links_available = create_link_fixtures(&library_skill, &external_skill, &root);

    store
        .execute_batch_for_test(&format!(
            "INSERT INTO deploy_targets (id, scope, root_path, root_key, created_at)
             VALUES ('target-1', 'global', '{}', 'test-root', 1);
             INSERT INTO deployments (target_id, skill_id, dir_name, dir_key, mode, created_at, updated_at)
             VALUES ('target-1', 'linked-id', 'alpha', 'alpha', 'link', 1, 1);",
            sql_path(&root)
        ))
        .unwrap();

    let snapshot = service::directory_snapshot(&store, &repo, &home, "claude_code").unwrap();

    assert!(snapshot.exists);
    assert!(snapshot.error.is_none());
    assert!(!snapshot.truncated);

    let alpha = entry(&snapshot, "alpha");
    assert_eq!(alpha.kind, AgentEntryKind::Skill);
    assert!(alpha.managed);
    assert_eq!(alpha.skill_id.as_deref(), Some("linked-id"));
    assert_eq!(alpha.display_name.as_deref(), Some("linked-id display"));

    let nested = entry(&snapshot, "nested-skill");
    assert_eq!(nested.kind, AgentEntryKind::Skill);
    assert_eq!(nested.relative_path.as_deref(), Some("notes/nested-skill"));
    assert!(nested.previewable);
    assert!(!nested.managed);
    assert!(
        snapshot
            .entries
            .iter()
            .all(|item| item.name != "notes" && item.name != "empty")
    );

    let file = entry(&snapshot, "readme.txt");
    assert_eq!(file.kind, AgentEntryKind::File);

    if links_available {
        let library_link = entry(&snapshot, "library-link");
        assert_eq!(library_link.kind, AgentEntryKind::LibraryLink);
        assert_eq!(library_link.skill_id.as_deref(), Some("linked-id"));
        assert!(!library_link.managed);

        let external_link = entry(&snapshot, "external-link");
        assert_eq!(external_link.kind, AgentEntryKind::ExternalLink);
        assert!(external_link.skill_id.is_none());

        let dangling = entry(&snapshot, "gone");
        assert_eq!(dangling.kind, AgentEntryKind::DanglingLink);

        let names: Vec<&str> = snapshot
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(
            names,
            [
                "alpha",
                "external-link",
                "gone",
                "library-link",
                "nested-skill",
                "readme.txt"
            ]
        );
    } else {
        let names: Vec<&str> = snapshot
            .entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert!(names.contains(&"alpha"));
        assert!(names.contains(&"nested-skill"));
        assert!(names.contains(&"readme.txt"));
        assert!(!names.contains(&"notes"));
        assert!(!names.contains(&"empty"));
    }
}

#[test]
fn missing_main_directory_is_an_empty_snapshot_without_creation() {
    let (_temp, repo, store, home) = context();

    let snapshot = service::directory_snapshot(&store, &repo, &home, "cursor").unwrap();

    assert!(!snapshot.exists);
    assert!(snapshot.entries.is_empty());
    assert!(snapshot.error.is_none());
    assert_eq!(
        snapshot.root_path,
        display(&home.join(".cursor").join("skills"))
    );
    assert!(!home.join(".cursor").exists());
    assert!(!paths::normalize(&home.join(".cursor").join("skills")).exists());
}

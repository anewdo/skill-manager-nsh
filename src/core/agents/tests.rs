use std::fs;
use std::path::Path;

use super::paths::display;
use super::registry::{self, FIRST_BATCH};
use super::scan::AgentEntryKind;
use super::{config, paths, service};
use crate::core::central_repo::CentralRepo;
use crate::core::error::{ErrorCode, Result};
use crate::core::model::{
    AgentRecord, DeployScope, DeployTargetRecord, InstalledSkill, LocalState, SkillSource,
    SourceType, UpdateState,
};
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
    assert!(claude.visible);
    assert!(!codex.detected);
    assert!(!codex.path_exists);
    assert_eq!(codex.main_path, display(&home.join(".codex")));
    assert_eq!(
        codex.skills_path,
        display(&home.join(".codex").join("skills"))
    );

    assert!(!home.join(".claude").join("skills").exists());
    assert!(!home.join(".codex").exists());
    assert!(agents.iter().all(|agent| agent.visible));
    assert!(store.agent_records().unwrap().is_empty());
}

#[test]
fn visibility_persists_without_touching_agent_records() {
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
    assert!(!codex.detected);
    assert!(store.agent_records().unwrap().is_empty());

    service::set_visible(&store, "codex", true).unwrap();
    assert!(store.settings().unwrap().hidden_agents.is_empty());
}

#[test]
fn custom_agents_are_visible_and_manageable_by_default() {
    let (temp, _repo, store, home) = context();
    let global_skills = temp.path().join("custom-skills");
    fs::create_dir_all(&global_skills).unwrap();
    store
        .execute_batch_for_test(&format!(
            "INSERT INTO agents (key, display_name, global_skills_path, updated_at)
             VALUES ('my_agent', 'My Agent', '{}', 1)",
            sql_path(&global_skills)
        ))
        .unwrap();

    let record = store.agent_record("my_agent").unwrap().unwrap();
    assert_eq!(record.global_skills_path, display(&global_skills));
    assert_eq!(record.project_skills_path, None);

    let agents = service::list(&store, &home).unwrap();
    let custom = agents.iter().find(|agent| agent.key == "my_agent").unwrap();
    assert!(custom.visible);
    assert!(custom.detected);
    assert!(custom.path_exists);
    assert_eq!(custom.display_name, "My Agent");
    assert_eq!(custom.main_path, display(&global_skills));
    assert_eq!(custom.skills_path, display(&global_skills));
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

fn draft(name: &str, global: &Path, project: Option<&str>) -> config::AgentDraft {
    config::AgentDraft {
        display_name: name.to_owned(),
        global_skills_path: global.to_string_lossy().into_owned(),
        project_skills_path: project.map(str::to_owned),
    }
}

fn draft_at(name: &str, global: &str) -> config::AgentDraft {
    config::AgentDraft {
        display_name: name.to_owned(),
        global_skills_path: global.to_owned(),
        project_skills_path: None,
    }
}

fn directory(temp: &Path, name: &str) -> std::path::PathBuf {
    let path = temp.join(name);
    fs::create_dir_all(&path).unwrap();
    path
}

fn details(error: &crate::core::error::AppError) -> serde_json::Value {
    error
        .details
        .clone()
        .unwrap_or_else(|| panic!("missing details: {}", error.message))
}

fn assert_conflict(result: Result<AgentRecord>, reason: &str, agent: &str) {
    let error = result.expect_err("the write should be refused");
    assert_eq!(error.code, ErrorCode::PathConflict, "{}", error.message);
    let details = details(&error);
    assert_eq!(details["reason"], reason, "{}", error.message);
    assert_eq!(details["agent"], agent, "{}", error.message);
}

#[test]
fn built_in_agents_expose_their_project_workspace() {
    let (_temp, _repo, store, home) = context();
    let agents = service::list(&store, &home).unwrap();
    let claude = agents
        .iter()
        .find(|agent| agent.key == "claude_code")
        .unwrap();
    assert!(!claude.is_custom);
    assert_eq!(
        claude.project_skills_path.as_deref(),
        Some(".claude/skills")
    );
    let antigravity = agents
        .iter()
        .find(|agent| agent.key == "antigravity")
        .unwrap();
    assert_eq!(
        antigravity.project_skills_path.as_deref(),
        Some(".agents/skills")
    );
}

#[test]
fn global_path_input_expands_home_and_normalizes_separators() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");
    let expected = home.join("skills");

    for input in ["~/skills", "~\\skills", "~/skills/", "~\\skills\\"] {
        assert_eq!(
            paths::parse_global_path(input, &home).unwrap(),
            expected,
            "{input}"
        );
    }
    assert_eq!(paths::parse_global_path("~", &home).unwrap(), home);
    assert_eq!(
        paths::parse_global_path("  ~/skills  ", &home).unwrap(),
        expected
    );
    assert_eq!(
        paths::parse_global_path(&format!("{}/skills/", home.display()), &home).unwrap(),
        expected
    );
    assert_eq!(
        paths::parse_global_path(&format!("{}//skills", home.display()), &home).unwrap(),
        expected
    );
}

#[test]
fn global_path_input_rejects_what_it_cannot_pin_down() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().join("home");

    for input in [
        "",
        "   ",
        "skills",
        "./skills",
        "~other/skills",
        "~/skills/../escape",
        "~/a/./b",
        "../skills",
    ] {
        let error = paths::parse_global_path(input, &home).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidPath, "{input}");
        let details = details(&error);
        assert_eq!(details["field"], "global", "{input}");
        assert_eq!(details["reason"], "format", "{input}");
    }
}

#[cfg(windows)]
#[test]
fn unc_paths_keep_both_leading_backslashes() {
    let temp = tempfile::tempdir().unwrap();
    let parsed = paths::parse_global_path(r"\\server\share\skills\", temp.path()).unwrap();

    assert_eq!(display(&parsed), r"\\server\share\skills");
    assert!(display(&parsed).starts_with(r"\\"));
    let upper = paths::parse_global_path(r"\\SERVER\Share\Skills", temp.path()).unwrap();
    assert_eq!(paths::path_key(&parsed), paths::path_key(&upper));
}

#[test]
fn project_path_input_is_relative_and_normalized() {
    assert_eq!(paths::parse_project_path("").unwrap(), None);
    assert_eq!(paths::parse_project_path("   ").unwrap(), None);
    assert_eq!(paths::parse_project_path("./").unwrap(), None);
    assert_eq!(
        paths::parse_project_path("./.claude/skills/").unwrap(),
        Some(".claude/skills".to_owned())
    );
    assert_eq!(
        paths::parse_project_path(".claude\\skills").unwrap(),
        Some(".claude/skills".to_owned())
    );
    assert_eq!(
        paths::parse_project_path("a//b/").unwrap(),
        Some("a/b".to_owned())
    );

    for input in [
        "/absolute",
        "\\absolute",
        "C:/skills",
        "c:skills",
        "~/.claude",
        "a/../b",
        "a/./b",
        "..",
    ] {
        let error = paths::parse_project_path(input).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidPath, "{input}");
        let details = details(&error);
        assert_eq!(details["field"], "project", "{input}");
        assert_eq!(details["reason"], "format", "{input}");
    }
}

#[test]
fn create_saves_a_custom_agent_with_its_global_target() {
    let (temp, repo, store, home) = context();
    let directory = directory(temp.path(), "custom-skills");

    let record = config::create(
        &store,
        &repo,
        &home,
        draft("My Agent", &directory, Some("./my/skills/")),
    )
    .unwrap();

    assert!(registry::adapter(&record.key).is_none());
    assert_eq!(
        store.agent_record(&record.key).unwrap().unwrap(),
        AgentRecord {
            key: record.key.clone(),
            display_name: "My Agent".to_owned(),
            global_skills_path: display(&directory),
            project_skills_path: Some("my/skills".to_owned()),
        }
    );

    let agent = service::list(&store, &home)
        .unwrap()
        .into_iter()
        .find(|agent| agent.key == record.key)
        .unwrap();
    assert!(agent.is_custom);
    assert!(agent.visible);
    assert!(agent.detected);
    assert_eq!(agent.display_name, "My Agent");
    assert_eq!(agent.skills_path, display(&directory));
    assert_eq!(agent.project_skills_path.as_deref(), Some("my/skills"));

    let targets = store.deploy_targets().unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].scope, DeployScope::Global);
    assert_eq!(targets[0].root_path, display(&directory));
    assert_eq!(targets[0].project_path, None);
    assert_eq!(
        store.target_agents(&targets[0].id).unwrap(),
        std::slice::from_ref(&record.key)
    );
}

#[test]
fn a_built_in_directory_is_refused_in_every_spelling() {
    let (_temp, repo, store, home) = context();
    let mut inputs = vec![
        format!("{}/.claude/skills/", home.display()),
        "~/.claude/skills".to_owned(),
        "~\\.claude\\skills\\".to_owned(),
        home.join(".claude")
            .join("skills")
            .join("nested")
            .display()
            .to_string(),
        home.join(".claude").display().to_string(),
    ];
    #[cfg(windows)]
    {
        inputs.push(format!("{}/.CLAUDE/Skills", home.display()));
        inputs.push(format!("{}/.claude//skills", home.display()));
    }

    for input in inputs {
        let global = paths::parse_global_path(&input, &home).unwrap();
        let is_nested =
            paths::path_key(&global) != paths::path_key(&home.join(".claude").join("skills"));
        assert_conflict(
            config::create(&store, &repo, &home, draft_at("X", &input)),
            if is_nested {
                "builtin_nested"
            } else {
                "builtin"
            },
            "Claude Code",
        );
    }

    assert!(store.agent_records().unwrap().is_empty());
    assert!(store.deploy_targets().unwrap().is_empty());
}

#[test]
fn custom_directories_must_not_overlap_each_other_or_the_library() {
    let (temp, repo, store, home) = context();
    let family = directory(temp.path(), "agents-root");
    let first = directory(&family, "first");
    let saved = config::create(&store, &repo, &home, draft("First", &first, None)).unwrap();

    assert_conflict(
        config::create(&store, &repo, &home, draft("Same", &first, None)),
        "custom",
        "First",
    );
    assert_conflict(
        config::create(
            &store,
            &repo,
            &home,
            draft("Nested", &first.join("nested"), None),
        ),
        "custom_nested",
        "First",
    );
    assert_conflict(
        config::create(&store, &repo, &home, draft("Parent", &family, None)),
        "custom_nested",
        "First",
    );
    assert_conflict(
        config::create(
            &store,
            &repo,
            &home,
            draft("Library", &repo.skills_root(), None),
        ),
        "central_repo",
        "skills",
    );
    assert_conflict(
        config::create(
            &store,
            &repo,
            &home,
            draft("Library child", &repo.skills_root().join("child"), None),
        ),
        "central_repo_nested",
        "skills",
    );

    assert_eq!(store.agent_records().unwrap(), [saved]);
}

#[test]
fn a_missing_directory_is_allowed_without_creating_it() {
    let (temp, repo, store, home) = context();
    let missing = temp.path().join("not-yet").join("skills");

    let record = config::create(&store, &repo, &home, draft("Later", &missing, None)).unwrap();

    assert!(!missing.exists());
    assert!(!temp.path().join("not-yet").exists());
    assert_eq!(
        store
            .agent_record(&record.key)
            .unwrap()
            .unwrap()
            .global_skills_path,
        display(&missing)
    );

    let file = temp.path().join("a-file");
    fs::write(&file, b"x").unwrap();
    let error = config::create(&store, &repo, &home, draft("File", &file, None)).unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidPath);
    assert_eq!(details(&error)["reason"], "not_directory");

    let error = config::create(
        &store,
        &repo,
        &home,
        draft("Under file", &file.join("skills"), None),
    )
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidPath);
}

#[test]
fn a_linked_skills_directory_is_accepted() {
    let (temp, repo, store, home) = context();
    let real = directory(temp.path(), "real-skills");
    let link = temp.path().join("linked-skills");
    if directory_link(&real, &link).is_err() || fs::metadata(&link).is_err() {
        return;
    }

    let record = config::create(&store, &repo, &home, draft("Linked", &link, None)).unwrap();

    assert_eq!(record.global_skills_path, display(&link));
    let agent = service::list(&store, &home)
        .unwrap()
        .into_iter()
        .find(|agent| agent.key == record.key)
        .unwrap();
    assert!(agent.path_exists);
}

#[test]
fn editing_a_custom_agent_keeps_one_global_target_association() {
    let (temp, repo, store, home) = context();
    let first = directory(temp.path(), "first");
    let second = directory(temp.path(), "second");
    let record = config::create(&store, &repo, &home, draft("First", &first, None)).unwrap();
    let target_id = store.deploy_targets().unwrap()[0].id.clone();

    let renamed = config::update(
        &store,
        &repo,
        &home,
        &record.key,
        config::AgentPatch {
            display_name: Some("  Renamed  ".to_owned()),
            ..config::AgentPatch::default()
        },
    )
    .unwrap();
    assert_eq!(renamed.display_name, "Renamed");
    assert_eq!(store.deploy_targets().unwrap()[0].id, target_id);

    let moved = config::update(
        &store,
        &repo,
        &home,
        &record.key,
        config::AgentPatch {
            global_skills_path: Some(second.display().to_string()),
            ..config::AgentPatch::default()
        },
    )
    .unwrap();
    assert_eq!(moved.global_skills_path, display(&second));
    let targets = store.deploy_targets().unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].root_path, display(&second));
    assert_eq!(
        store.target_agents(&targets[0].id).unwrap(),
        std::slice::from_ref(&record.key)
    );

    let with_project = config::update(
        &store,
        &repo,
        &home,
        &record.key,
        config::AgentPatch {
            project_skills_path: Some(Some("./proj/skills".to_owned())),
            ..config::AgentPatch::default()
        },
    )
    .unwrap();
    assert_eq!(
        with_project.project_skills_path.as_deref(),
        Some("proj/skills")
    );

    let cleared = config::update(
        &store,
        &repo,
        &home,
        &record.key,
        config::AgentPatch {
            project_skills_path: Some(None),
            ..config::AgentPatch::default()
        },
    )
    .unwrap();
    assert_eq!(cleared.project_skills_path, None);

    config::delete(&store, &record.key).unwrap();
    assert!(store.agent_record(&record.key).unwrap().is_none());
    assert!(store.deploy_targets().unwrap().is_empty());
}

#[test]
fn unknown_and_built_in_agents_cannot_be_edited_or_removed() {
    let (temp, repo, store, home) = context();

    assert_eq!(
        config::update(
            &store,
            &repo,
            &home,
            "missing",
            config::AgentPatch::default()
        )
        .unwrap_err()
        .code,
        ErrorCode::NotFound
    );
    assert_eq!(
        config::delete(&store, "missing").unwrap_err().code,
        ErrorCode::NotFound
    );
    assert_eq!(
        config::delete(&store, "claude_code").unwrap_err().code,
        ErrorCode::InvalidInput
    );

    let named = directory(temp.path(), "named");
    let error = config::create(&store, &repo, &home, draft("   ", &named, None)).unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(details(&error)["reason"], "required");
}

#[test]
fn deleting_a_custom_agent_with_deployments_keeps_its_configuration() {
    let (temp, repo, store, home) = context();
    let root = directory(temp.path(), "deployed");
    let record = config::create(&store, &repo, &home, draft("Deployed", &root, None)).unwrap();
    let target_id = store.deploy_targets().unwrap()[0].id.clone();
    store
        .insert_skill(&local_skill("deployed-id", "deployed"))
        .unwrap();
    store
        .execute_batch_for_test(&format!(
            "INSERT INTO deployments (target_id, skill_id, dir_name, dir_key, mode, created_at, updated_at)
             VALUES ('{target_id}', 'deployed-id', 'deployed', 'deployed', 'link', 1, 1);"
        ))
        .unwrap();

    let error = config::delete(&store, &record.key).unwrap_err();
    assert_eq!(error.code, ErrorCode::Conflict);
    assert_eq!(details(&error)["reason"], "deployments_exist");
    assert!(store.agent_record(&record.key).unwrap().is_some());
    assert_eq!(store.deploy_targets().unwrap().len(), 1);
}

#[test]
fn targets_keep_global_and_project_scopes_and_many_agent_links() {
    let (_temp, _repo, store, _home) = context();
    let global = DeployTargetRecord {
        id: "target-global".to_owned(),
        scope: DeployScope::Global,
        root_path: "/home/me/.claude/skills".to_owned(),
        root_key: "/home/me/.claude/skills".to_owned(),
        project_path: None,
    };
    let project = DeployTargetRecord {
        id: "target-project".to_owned(),
        scope: DeployScope::Project,
        root_path: "/work/app/.claude/skills".to_owned(),
        root_key: "/work/app/.claude/skills".to_owned(),
        project_path: Some("/work/app".to_owned()),
    };
    store.insert_deploy_target(&global).unwrap();
    store.insert_deploy_target(&project).unwrap();

    assert_eq!(
        store.deploy_targets().unwrap(),
        [global.clone(), project.clone()]
    );
    assert_eq!(
        store.deploy_target("target-project").unwrap(),
        Some(project.clone())
    );

    store
        .link_target_agent("target-global", "claude_code")
        .unwrap();
    store
        .link_target_agent("target-global", "custom_a")
        .unwrap();
    store
        .link_target_agent("target-project", "claude_code")
        .unwrap();
    assert_eq!(
        store.target_agents("target-global").unwrap(),
        ["claude_code", "custom_a"]
    );
    assert_eq!(
        store.target_agents("target-project").unwrap(),
        ["claude_code"]
    );
}

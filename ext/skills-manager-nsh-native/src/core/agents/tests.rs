use std::fs;
use std::path::Path;

use super::paths::display;
use super::registry;
use super::{config, paths};
use crate::core::central_repo::CentralRepo;
use crate::core::error::{ErrorCode, Result};
use crate::core::model::{
    AgentRecord, DeployScope, InstalledSkill, LocalState, SkillSource, SourceType, UpdateState,
};
use crate::core::store::Store;
use crate::core::test_support::TempDir;

fn context() -> (TempDir, CentralRepo, Store, std::path::PathBuf) {
    let temp = TempDir::new();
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
        path: None,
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
fn global_path_input_expands_home_and_normalizes_separators() {
    let temp = TempDir::new();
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
    let temp = TempDir::new();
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
    let temp = TempDir::new();
    let parsed = paths::parse_global_path(r"\\server\share\skills\", temp.path()).unwrap();

    assert_eq!(display(&parsed), r"\\server\share\skills");
    assert!(display(&parsed).starts_with(r"\\"));
    let upper = paths::parse_global_path(r"\\SERVER\Share\Skills", temp.path()).unwrap();
    assert_eq!(paths::path_key(&parsed), paths::path_key(&upper));
}

#[cfg(windows)]
#[test]
fn drive_root_keeps_its_separator_and_is_accepted_as_absolute() {
    let temp = TempDir::new();
    for input in [r"C:\", "C:/", r"C:\\"] {
        let root = paths::parse_project_root(input).unwrap();
        assert!(paths::same_path(&root, Path::new(r"C:\")), "{input}");
        assert_eq!(paths::display(&root), r"C:\", "{input}");
        let global = paths::parse_global_path(input, temp.path()).unwrap();
        assert!(paths::same_path(&global, Path::new(r"C:\")), "{input}");
    }
    let error = paths::parse_project_root("C:").unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidPath);
    assert_eq!(details(&error)["reason"], "format");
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

    let targets = store.deploy_targets().unwrap();
    assert_eq!(targets.len(), 1);
    assert_eq!(targets[0].scope, DeployScope::Global);
    assert_eq!(targets[0].root_path, display(&directory));
    assert_eq!(targets[0].project_root, None);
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
    .unwrap()
    .0;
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
    .unwrap()
    .0;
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
    .unwrap()
    .0;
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
    .unwrap()
    .0;
    assert_eq!(cleared.project_skills_path, None);

    config::delete(&store, &repo, &record.key).unwrap();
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
        config::delete(&store, &repo, "missing").unwrap_err().code,
        ErrorCode::NotFound
    );
    assert_eq!(
        config::delete(&store, &repo, "claude_code")
            .unwrap_err()
            .code,
        ErrorCode::InvalidInput
    );

    let named = directory(temp.path(), "named");
    let error = config::create(&store, &repo, &home, draft("   ", &named, None)).unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
    assert_eq!(details(&error)["reason"], "required");
}

#[test]
fn deleting_a_custom_agent_releases_its_deployments() {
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

    let release = config::delete(&store, &repo, &record.key).unwrap();
    // The fake site has no real files; whether its cleanup reports a failure
    // does not matter here. The records must be gone either way.
    assert!(release.changed);
    assert!(store.agent_record(&record.key).unwrap().is_none());
    assert!(store.deploy_targets().unwrap().is_empty());
    assert!(!store.skill_is_deployed("deployed-id").unwrap());
}

#[test]
fn project_skills_path_prefers_configured_then_derives_from_global() {
    let temp = TempDir::new();
    let home = temp.path().join("home");
    let global = home.join(".pi").join("agent").join("skills");

    assert_eq!(
        paths::project_skills_relative(&global, Some(".pi/skills"), &home).unwrap(),
        ".pi/skills"
    );
    assert_eq!(
        paths::project_skills_relative(&global, None, &home).unwrap(),
        ".pi/agent/skills"
    );
    assert_eq!(
        paths::project_skills_relative(&global, Some("   "), &home).unwrap(),
        ".pi/agent/skills"
    );

    let outside = temp.path().join("outside").join("skills");
    let error = paths::project_skills_relative(&outside, None, &home).unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidPath);
    assert_eq!(details(&error)["reason"], "not_derivable");
}

#[test]
fn targets_keep_global_and_project_scopes_and_many_agent_links() {
    let (temp, _repo, store, _home) = context();
    let shared_root = temp.path().join("shared").join("skills");
    let custom_root = temp.path().join("custom").join("skills");
    let project_root_path = temp.path().join("work").join("app");
    let project_skills = project_root_path.join(".claude").join("skills");

    store
        .insert_agent(&AgentRecord {
            key: "claude_code".to_owned(),
            display_name: "Claude Code".to_owned(),
            global_skills_path: display(&shared_root),
            project_skills_path: None,
        })
        .unwrap();
    store
        .insert_agent(&AgentRecord {
            key: "custom_a".to_owned(),
            display_name: "Custom A".to_owned(),
            global_skills_path: display(&custom_root),
            project_skills_path: None,
        })
        .unwrap();

    let global = store
        .ensure_target("claude_code", &shared_root, DeployScope::Global, None)
        .unwrap();
    let shared_again = store
        .ensure_target("custom_a", &shared_root, DeployScope::Global, None)
        .unwrap();
    assert_eq!(shared_again, global);
    let project_root = display(&project_root_path);
    let project = store
        .ensure_target(
            "claude_code",
            &project_skills,
            DeployScope::Project,
            Some(&project_root),
        )
        .unwrap();

    // insert_agent creates each Agent's own Global Target; custom_a also joins shared_root.
    let targets = store.deploy_targets().unwrap();
    assert_eq!(targets.len(), 3);
    assert!(targets.contains(&global) && targets.contains(&project));
    assert_eq!(
        store.deploy_target(&project.id).unwrap(),
        Some(project.clone())
    );
    assert_eq!(
        store.target_agents(&global.id).unwrap(),
        ["claude_code", "custom_a"]
    );
    assert_eq!(store.target_agents(&project.id).unwrap(), ["claude_code"]);
}

use super::common::*;
use crate::core::error::AppError;
use crate::core::library::replace::replace_skill_files;

#[test]
fn failed_rollback_keeps_the_original_backup_after_startup_cleanup() {
    let (_temp, repo, store) = setup();
    let before = add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "original",
    );
    let staged = downloaded(&repo, "demo", "new content");

    let error = replace_skill_files(&repo, &before, &staged.skill_root, || {
        // 数据库提交失败时暂存位置被占用，无法移回新文件。
        fs::write(&staged.skill_root, b"occupied").unwrap();
        Err(AppError::database("rejected"))
    })
    .unwrap_err();
    let details = error.details.as_ref().unwrap();
    assert_eq!(details["reason"], "library_rollback_failed");
    let backup = std::path::Path::new(details["backupPath"].as_str().unwrap());
    assert!(backup.starts_with(repo.root().join("recovery")));
    assert_eq!(Some(content_hash(backup).unwrap()), before.baseline_hash);
    assert!(
        fs::read_to_string(backup.join("SKILL.md"))
            .unwrap()
            .contains("original")
    );
    assert!(
        fs::read_to_string(skill_path(&repo, "demo").join("SKILL.md"))
            .unwrap()
            .contains("new content")
    );
    assert_eq!(stored(&store, "one"), before);
    drop(staged);
    repo.sweep_staging_orphans().unwrap();
    assert_eq!(Some(content_hash(backup).unwrap()), before.baseline_hash);
}

#[test]
fn replacement_refuses_changed_directory_types_before_writing() {
    let (temp, repo, store) = setup();
    let before = add_existing(
        &repo,
        &store,
        "one",
        source("owner/repo"),
        "demo",
        "original",
    );
    let target = skill_path(&repo, "demo");
    let staged = downloaded(&repo, "demo", "new content");
    fs::remove_dir_all(&target).unwrap();
    fs::write(&target, b"external file").unwrap();

    let error = replace_skill_files(&repo, &before, &staged.skill_root, || {
        panic!("must not commit")
    })
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::UnsafePath);
    assert_eq!(fs::read(&target).unwrap(), b"external file");

    fs::remove_file(&target).unwrap();
    let outside = temp.path().join("outside");
    write_skill(&outside, "demo", "external directory");
    directory_link(&outside, &target).unwrap();
    let error = replace_skill_files(&repo, &before, &staged.skill_root, || {
        panic!("must not commit")
    })
    .unwrap_err();
    assert_eq!(error.code, ErrorCode::UnsafePath);
    assert!(
        fs::read_to_string(outside.join("SKILL.md"))
            .unwrap()
            .contains("external directory")
    );
    assert!(!repo.root().join("recovery").exists());
    assert_eq!(stored(&store, "one"), before);
}

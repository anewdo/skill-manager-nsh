use std::fs;

use super::common::{LocalSourceKind, resolve_local_input};
use super::discovery::scan_skill_root;
use crate::core::error::ErrorCode;
use crate::core::test_support::TempDir;

fn write_skill(root: &std::path::Path, manifest: &str) {
    fs::create_dir_all(root).unwrap();
    fs::write(root.join("SKILL.md"), manifest).unwrap();
}

fn manifest(name: &str, description: &str) -> String {
    format!("---\nname: {name}\ndescription: {description}\n---\n\n# {name}\n")
}

#[test]
fn resolves_canonical_folders_and_zip_paths() {
    let temp = TempDir::new();
    let folder = temp.path().join("skills");
    write_skill(&folder.join("alpha"), &manifest("alpha", "Alpha skill"));
    let (resolved, kind) = resolve_local_input(folder.to_str().unwrap()).unwrap();
    assert_eq!(kind, LocalSourceKind::Folder);
    assert_eq!(resolved, folder.canonicalize().unwrap());

    let zip = temp.path().join("pack.zip");
    fs::write(&zip, b"not parsed here").unwrap();
    let (resolved_zip, kind) = resolve_local_input(zip.to_str().unwrap()).unwrap();
    assert_eq!(kind, LocalSourceKind::Zip);
    assert_eq!(resolved_zip, zip.canonicalize().unwrap());

    let error = resolve_local_input("relative/path").unwrap_err();
    assert_eq!(error.code, ErrorCode::UnsafePath);
    fs::write(temp.path().join("plain.txt"), b"text").unwrap();
    let error = resolve_local_input(temp.path().join("plain.txt").to_str().unwrap()).unwrap_err();
    assert_eq!(error.code, ErrorCode::InvalidInput);
}

#[test]
fn scans_nested_candidates_and_reports_invalid_metadata() {
    let temp = TempDir::new();
    let root = temp.path().join("source");
    write_skill(&root.join("alpha"), &manifest("alpha", "Alpha skill"));
    write_skill(&root.join("nested/beta"), &manifest("beta", "Beta skill"));
    write_skill(&root.join("broken"), "missing frontmatter\n");
    write_skill(
        &root.join(".git/hooks"),
        &manifest("hidden", "Hidden skill"),
    );

    let scan = scan_skill_root(&root).unwrap();
    let mut candidates: Vec<_> = scan
        .candidates
        .iter()
        .map(|candidate| {
            (
                candidate.relative_root.as_str(),
                candidate.metadata.name.as_str(),
            )
        })
        .collect();
    candidates.sort();
    assert_eq!(
        candidates,
        vec![("alpha", "alpha"), ("nested/beta", "beta")]
    );
    assert_eq!(scan.issues.len(), 1);
    assert_eq!(scan.issues[0].relative_root, "broken");
    assert_eq!(scan.issues[0].error.code, ErrorCode::InvalidSkill);
}

#[test]
fn selected_skill_root_hides_nested_candidates_until_selected_directly() {
    let temp = TempDir::new();
    let root = temp.path().join("source");
    write_skill(&root, &manifest("bundle", "Skill bundle"));
    for index in 0..257 {
        write_skill(
            &root.join(format!("nested/skill-{index}")),
            &manifest(&format!("skill-{index}"), "Nested skill"),
        );
    }

    let scan = scan_skill_root(&root).unwrap();
    assert!(scan.issues.is_empty());
    assert_eq!(scan.candidates.len(), 1);
    assert_eq!(scan.candidates[0].relative_root, ".");
    assert_eq!(scan.candidates[0].metadata.name, "bundle");

    let scan = scan_skill_root(&root.join("nested/skill-0")).unwrap();
    assert!(scan.issues.is_empty());
    assert_eq!(scan.candidates.len(), 1);
    assert_eq!(scan.candidates[0].relative_root, ".");
    assert_eq!(scan.candidates[0].metadata.name, "skill-0");
}

#[test]
fn intermediate_skill_roots_hide_descendants_even_when_metadata_is_invalid() {
    let temp = TempDir::new();
    let root = temp.path().join("source");
    write_skill(&root.join("alpha"), &manifest("alpha", "Alpha skill"));
    write_skill(
        &root.join("alpha/nested"),
        &manifest("nested", "Nested skill"),
    );
    write_skill(&root.join("broken"), "missing frontmatter\n");
    write_skill(
        &root.join("broken/valid"),
        &manifest("valid", "Valid descendant"),
    );
    write_skill(&root.join("group/beta"), &manifest("beta", "Beta skill"));

    let scan = scan_skill_root(&root).unwrap();
    let candidates: Vec<_> = scan
        .candidates
        .iter()
        .map(|candidate| candidate.relative_root.as_str())
        .collect();
    assert_eq!(candidates, vec!["alpha", "group/beta"]);
    assert_eq!(scan.issues.len(), 1);
    assert_eq!(scan.issues[0].relative_root, "broken");
    assert_eq!(scan.issues[0].error.code, ErrorCode::InvalidSkill);

    let scan = scan_skill_root(&root.join("broken")).unwrap();
    assert!(scan.candidates.is_empty());
    assert_eq!(scan.issues.len(), 1);
    assert_eq!(scan.issues[0].relative_root, ".");
}

#[test]
fn non_regular_manifests_report_their_roots_and_keep_sibling_skills_visible() {
    let temp = TempDir::new();
    let root = temp.path().join("source");
    write_skill(&root.join("alpha"), &manifest("alpha", "Alpha skill"));
    write_skill(
        &root.join("directory/SKILL.md/nested"),
        &manifest("nested", "Nested skill"),
    );
    let outside = temp.path().join("outside");
    write_skill(&outside, &manifest("outside", "Outside skill"));
    fs::create_dir(root.join("linked")).unwrap();
    directory_link(&outside, &root.join("linked/SKILL.md")).unwrap();

    let scan = scan_skill_root(&root).unwrap();
    assert_eq!(scan.candidates.len(), 1);
    assert_eq!(scan.candidates[0].relative_root, "alpha");
    assert_eq!(scan.issues.len(), 2);
    assert_eq!(scan.issues[0].relative_root, "directory");
    assert_eq!(scan.issues[1].relative_root, "linked");
    assert!(
        scan.issues
            .iter()
            .all(|issue| issue.error.code == ErrorCode::UnsafePath)
    );
}

#[test]
fn only_the_exact_skill_manifest_name_stops_discovery() {
    let temp = TempDir::new();
    let root = temp.path().join("source");
    write_skill(&root.join("nested"), &manifest("nested", "Nested skill"));
    fs::write(
        root.join("skill.md"),
        manifest("lowercase", "Lowercase manifest"),
    )
    .unwrap();

    let scan = scan_skill_root(&root).unwrap();
    assert!(scan.issues.is_empty());
    assert_eq!(scan.candidates.len(), 1);
    assert_eq!(scan.candidates[0].relative_root, "nested");
}

#[test]
fn extracted_zip_skill_root_hides_nested_candidates_and_keeps_their_files() {
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;

    let temp = TempDir::new();
    let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
    for (path, name) in [("SKILL.md", "bundle"), ("alpha/SKILL.md", "alpha")] {
        archive
            .start_file(path, SimpleFileOptions::default())
            .unwrap();
        archive
            .write_all(manifest(name, "Skill").as_bytes())
            .unwrap();
    }
    let bytes = archive.finish().unwrap().into_inner();
    crate::core::archive::extract_zip(
        &bytes,
        temp.path(),
        &crate::core::operations::test_context(false),
    )
    .unwrap();

    let scan = scan_skill_root(temp.path()).unwrap();
    assert!(scan.issues.is_empty());
    assert_eq!(scan.candidates.len(), 1);
    assert_eq!(scan.candidates[0].relative_root, ".");
    assert_eq!(scan.candidates[0].metadata.name, "bundle");
    assert!(temp.path().join("alpha/SKILL.md").is_file());
}

#[test]
fn scans_siblings_of_git_files_and_skips_hidden_subtrees() {
    let temp = TempDir::new();
    let root = temp.path().join(".skills");
    write_skill(&root.join(".demo.staged-123"), &manifest("demo", "Staged"));
    write_skill(
        &root.join("group/.cache/other"),
        &manifest("other", "Hidden"),
    );
    write_skill(&root.join("group/demo.v2"), &manifest("demo", "Visible"));
    fs::write(root.join(".git"), "gitdir: ../worktree").unwrap();

    let scan = scan_skill_root(&root).unwrap();
    assert!(scan.issues.is_empty());
    assert_eq!(scan.candidates.len(), 1);
    assert_eq!(scan.candidates[0].relative_root, "group/demo.v2");
}

#[test]
fn scan_reports_links_as_issues_instead_of_silently_skipping_them() {
    let temp = TempDir::new();
    let root = temp.path().join("source");
    write_skill(&root.join("alpha"), &manifest("alpha", "Alpha skill"));
    let outside = temp.path().join("outside-target");
    write_skill(&outside, &manifest("linked", "Linked skill"));
    directory_link(&outside, &root.join("a-linked-dir")).unwrap();

    let scan = scan_skill_root(&root).unwrap();
    assert_eq!(scan.candidates.len(), 1);
    assert_eq!(scan.candidates[0].relative_root, "alpha");
    assert_eq!(scan.issues.len(), 1);
    assert_eq!(scan.issues[0].relative_root, "a-linked-dir");
    assert_eq!(scan.issues[0].error.code, ErrorCode::UnsafePath);
}

fn directory_link(target: &std::path::Path, link: &std::path::Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        junction::create(target, link)
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link)
    }
}

#[test]
fn scan_rejects_a_missing_or_non_directory_root() {
    let temp = TempDir::new();
    let missing = temp.path().join("missing");
    assert!(scan_skill_root(&missing).is_err());
    let file = temp.path().join("file");
    fs::write(&file, b"text").unwrap();
    let Err(error) = scan_skill_root(&file) else {
        panic!("a file root cannot be scanned");
    };
    assert_eq!(error.code, ErrorCode::UnsafePath);
}

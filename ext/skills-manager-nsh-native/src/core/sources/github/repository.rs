use std::ffi::{OsStr, OsString};
use std::path::Path;

use super::process::{git_error, run_git, run_git_with_input, run_git_with_input_and_env};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::metadata::{SkillMetadata, parse_skill_md_content};
use crate::core::model::{ProxySettings, SkillSource};
use crate::core::network::NetworkSettings;
use crate::core::sources::common::{DownloadObserver, DownloadProgress, DownloadedSkill};

const MAX_SKILL_MD_BYTES: usize = 1024 * 1024;
const MAX_CANDIDATES: usize = 256;

#[derive(Clone)]
pub(super) struct SkillTreeEntry {
    /// The repository-relative directory of a SKILL.md; empty for the repository root.
    pub(super) root: String,
    oid: Option<String>,
}

pub fn download(
    source: &SkillSource,
    network: &NetworkSettings,
    staging_dir: &Path,
    observer: &dyn DownloadObserver,
) -> Result<DownloadedSkill> {
    let url = source
        .url
        .as_deref()
        .ok_or_else(|| AppError::invalid_input("GitHub source URL is required"))?;
    let target = super::updates::resolve_target(url, source.git_ref.as_deref(), network, observer)?;
    let mut snapshot = super::snapshot::RepositorySnapshot::fetch(
        staging_dir,
        url,
        &target.revision,
        network,
        observer,
    )?;
    snapshot.reference = target.reference;
    let root = match source.subpath.as_deref() {
        Some(path) => path.to_string(),
        None => resolve_skill_root(
            &snapshot.checkout,
            source
                .marketplace_skill_id
                .as_deref()
                .ok_or_else(|| AppError::invalid_input("marketplace skill ID is required"))?,
            &network.proxy,
            observer,
        )?,
    };
    let downloaded =
        download_into_staging(&snapshot, &root, staging_dir, &network.proxy, observer)?;
    observer.report(DownloadProgress {
        current: 0,
        total: None,
        bytes: None,
        bytes_total: None,
        detail: Some("cleaning up".to_string()),
    })?;
    drop(snapshot);
    Ok(downloaded)
}

/// Stages a freshly fetched, single-use snapshot by checking Git's files
/// straight into the staged skill directory: checkout is the only file write,
/// and committing later just renames `skill_root` into the central repository.
pub(crate) fn download_into_staging(
    snapshot: &super::snapshot::RepositorySnapshot,
    root: &str,
    staging_dir: &Path,
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<DownloadedSkill> {
    let identity = snapshot.identity(root, proxy, observer)?;
    let temp = tempfile::Builder::new()
        .prefix("git-skill-")
        .tempdir_in(staging_dir)?;
    let work_tree = temp.path().join("worktree");
    std::fs::create_dir(&work_tree)?;
    snapshot.checkout_into_staging(root, &work_tree, proxy, observer)?;
    assemble_staged_download(snapshot, root, temp, work_tree, identity)
}

fn assemble_staged_download(
    snapshot: &super::snapshot::RepositorySnapshot,
    root: &str,
    temp: tempfile::TempDir,
    work_tree: std::path::PathBuf,
    identity: super::common::GitIdentity,
) -> Result<DownloadedSkill> {
    let base = temp.path().to_path_buf();
    let skill_root = if root.is_empty() {
        work_tree
    } else {
        work_tree.join(root)
    };
    let metadata = crate::core::metadata::parse_skill_md(&skill_root)?;
    let mut downloaded = DownloadedSkill::from_candidate(
        temp,
        &base,
        crate::core::metadata::SkillCandidate {
            root: skill_root,
            relative_root: root.to_string(),
            metadata,
        },
        Some(snapshot.revision.clone()),
        None,
    )?;
    downloaded.relative_root = if root.is_empty() {
        ".".to_string()
    } else {
        root.to_string()
    };
    downloaded.git_identity = Some(identity);
    Ok(downloaded)
}

pub struct PreparedRoot {
    pub root: String,
    pub result: Result<DownloadedSkill>,
}

/// Validates `roots` against one `ls-tree` read, prefetches their missing blobs
/// in one batch, then checks each root out into its own isolated staging
/// directory. One root's failure only fails that root; a task cancellation stops
/// staging further roots and marks the remaining roots cancelled.
pub(crate) fn prepare_roots(
    snapshot: &super::snapshot::RepositorySnapshot,
    roots: &[String],
    staging_dir: &Path,
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<Vec<PreparedRoot>> {
    if roots.is_empty() {
        return Ok(Vec::new());
    }
    observer.check_cancelled()?;
    let tree = snapshot.tree(roots, proxy, observer)?;
    let validations: Vec<Result<()>> = roots
        .iter()
        .map(|root| super::snapshot::validate_tree(&tree, root))
        .collect();
    if validations.iter().any(Result::is_ok) {
        snapshot.prefetch_missing_blobs(&tree, proxy, observer)?;
    }

    let mut cancelled: Option<AppError> = None;
    let mut prepared = Vec::with_capacity(roots.len());
    for (root, validation) in roots.iter().zip(validations) {
        if let Some(error) = &cancelled {
            prepared.push(PreparedRoot {
                root: root.clone(),
                result: Err(error.clone()),
            });
            continue;
        }
        if let Err(error) = observer.check_cancelled() {
            cancelled = Some(error.clone());
            prepared.push(PreparedRoot {
                root: root.clone(),
                result: Err(error),
            });
            continue;
        }
        if let Err(error) = validation {
            prepared.push(PreparedRoot {
                root: root.clone(),
                result: Err(error),
            });
            continue;
        }
        prepared.push(PreparedRoot {
            root: root.clone(),
            result: stage_prefetched_root(snapshot, root, staging_dir, proxy, observer),
        });
    }
    Ok(prepared)
}

fn stage_prefetched_root(
    snapshot: &super::snapshot::RepositorySnapshot,
    root: &str,
    staging_dir: &Path,
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<DownloadedSkill> {
    let identity = snapshot.identity(root, proxy, observer)?;
    let temp = tempfile::Builder::new()
        .prefix("git-skill-")
        .tempdir_in(staging_dir)?;
    let work_tree = temp.path().join("worktree");
    std::fs::create_dir(&work_tree)?;
    snapshot.checkout_prefetched_into_staging(root, &work_tree, proxy, observer)?;
    assemble_staged_download(snapshot, root, temp, work_tree, identity)
}

#[cfg(test)]
fn download_repository(
    url: &str,
    subpath: &str,
    network: &NetworkSettings,
    staging_dir: &Path,
    observer: &dyn DownloadObserver,
) -> Result<DownloadedSkill> {
    let snapshot =
        super::snapshot::RepositorySnapshot::fetch(staging_dir, url, "HEAD", network, observer)?;
    let root = resolve_skill_root(&snapshot.checkout, subpath, &network.proxy, observer)?;
    let downloaded =
        download_into_staging(&snapshot, &root, staging_dir, &network.proxy, observer)?;
    drop(snapshot);
    Ok(downloaded)
}

/// Finds the skill a marketplace entry names: skills.sh identifies a GitHub skill
/// by its name, which is its SKILL.md `name`, not its path in the repository.
pub(crate) fn resolve_skill_root(
    checkout: &Path,
    subpath: &str,
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<String> {
    let entries = list_skill_candidates(checkout, None, proxy, observer)?;
    if entries.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidSkill,
            "the repository contains no SKILL.md",
        ));
    }
    if entries.len() > MAX_CANDIDATES {
        return Err(AppError::new(
            ErrorCode::AmbiguousSkill,
            format!("the repository contains more than {MAX_CANDIDATES} SKILL.md candidates"),
        ));
    }
    let mut exact: Vec<&SkillTreeEntry> = entries
        .iter()
        .filter(|entry| entry.root == subpath)
        .collect();
    exact.sort_by(|left, right| left.root.cmp(&right.root));
    exact.dedup_by(|left, right| left.root == right.root);
    if exact.len() == 1 {
        let exact_names = read_candidate_names(checkout, &[exact[0].clone()], proxy, observer)?;
        if exact_names.first().and_then(Option::as_deref) == Some(subpath) {
            return Ok(exact[0].root.clone());
        }
    }
    let mut direct: Vec<&SkillTreeEntry> = entries
        .iter()
        .filter(|entry| entry.root.rsplit('/').next() == Some(subpath))
        .collect();
    direct.sort_by(|left, right| left.root.cmp(&right.root));
    direct.dedup_by(|left, right| left.root == right.root);
    if direct.len() == 1 {
        let direct_names = read_candidate_names(checkout, &[direct[0].clone()], proxy, observer)?;
        if direct_names.first().and_then(Option::as_deref) == Some(subpath) {
            return Ok(direct[0].root.clone());
        }
    }
    observer.report(DownloadProgress {
        current: 0,
        total: None,
        bytes: None,
        bytes_total: None,
        detail: Some("reading skill metadata".to_string()),
    })?;
    let names = read_candidate_names(checkout, &entries, proxy, observer)?;

    let mut named: Vec<String> = entries
        .iter()
        .zip(&names)
        .filter(|(_, name)| name.as_deref() == Some(subpath))
        .map(|(entry, _)| entry.root.clone())
        .collect();
    named.sort();
    named.dedup();
    match named.len() {
        1 => return Ok(named.remove(0)),
        0 => {}
        _ => return Err(ambiguous_skill(subpath, &named)),
    }

    let mut matching: Vec<String> = entries
        .iter()
        .filter(|entry| entry.root == subpath || entry.root.rsplit('/').next() == Some(subpath))
        .map(|entry| entry.root.clone())
        .collect();
    matching.sort();
    matching.dedup();
    match matching.len() {
        1 => Ok(matching.remove(0)),
        0 => Err(AppError::new(
            ErrorCode::InvalidSkill,
            format!("the repository contains no skill named {subpath}"),
        )),
        _ => Err(ambiguous_skill(subpath, &matching)),
    }
}

fn ambiguous_skill(subpath: &str, roots: &[String]) -> AppError {
    AppError::new(
        ErrorCode::AmbiguousSkill,
        format!("multiple SKILL.md candidates match {subpath}"),
    )
    .with_details(serde_json::json!({ "candidates": roots }))
}

/// Lists every SKILL.md in the checked out revision without fetching file contents.
pub(super) fn list_skill_candidates(
    checkout: &Path,
    scope: Option<&str>,
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<Vec<SkillTreeEntry>> {
    let mut args = vec![
        OsString::from("-C"),
        checkout.as_os_str().to_owned(),
        OsString::from("--literal-pathspecs"),
        OsString::from("ls-tree"),
        OsString::from("-r"),
        OsString::from("-z"),
        OsString::from("HEAD"),
    ];
    if let Some(scope) = scope {
        args.extend([OsString::from("--"), OsString::from(scope)]);
    }
    let output = run_git(args, proxy, false, None, observer)?;

    let mut entries = Vec::new();
    for record in output.stdout.split(|byte| *byte == 0) {
        if record.is_empty() {
            continue;
        }
        let Some(tab) = record.iter().position(|byte| *byte == b'\t') else {
            continue;
        };
        let Ok(path) = std::str::from_utf8(&record[tab + 1..]) else {
            continue;
        };
        let Some(root) = path.strip_suffix("SKILL.md") else {
            continue;
        };
        if !root.is_empty() && !root.ends_with('/') {
            continue;
        }
        let Ok(header) = std::str::from_utf8(&record[..tab]) else {
            continue;
        };
        let mut fields = header.split(' ');
        let regular = matches!(fields.next(), Some("100644" | "100755"));
        if fields.next() != Some("blob") {
            continue;
        }
        let Some(oid) = fields.next() else {
            continue;
        };
        if !matches!(oid.len(), 40 | 64) {
            continue;
        }
        entries.push(SkillTreeEntry {
            root: root.strip_suffix('/').unwrap_or("").to_string(),
            oid: regular.then(|| oid.to_string()),
        });
        if entries.len() > MAX_CANDIDATES {
            return Err(AppError::new(
                ErrorCode::AmbiguousSkill,
                "repository exceeds the 256 candidate limit",
            ));
        }
    }
    Ok(entries)
}

/// Reads the frontmatter name of each candidate in one `git cat-file` run.
fn read_candidate_names(
    checkout: &Path,
    entries: &[SkillTreeEntry],
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<Vec<Option<String>>> {
    Ok(read_candidate_metadata(checkout, entries, proxy, observer)?
        .into_iter()
        .map(|metadata| metadata.map(|metadata| metadata.name))
        .collect())
}

pub(super) fn read_candidate_metadata(
    checkout: &Path,
    entries: &[SkillTreeEntry],
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<Vec<Option<SkillMetadata>>> {
    let oids: Vec<_> = entries
        .iter()
        .filter_map(|entry| entry.oid.clone())
        .collect();
    prefetch_missing_candidate_blobs(checkout, &oids, proxy, observer)?;
    let sizes = read_objects(checkout, &oids, "--batch-check", proxy, observer)?;
    let sizes =
        String::from_utf8(sizes).map_err(|_| git_error("invalid Git object sizes", false))?;
    let eligible: Vec<_> = sizes
        .lines()
        .map(|line| {
            line.split_whitespace()
                .nth(2)
                .and_then(|size| size.parse::<usize>().ok())
                .is_some_and(|size| size <= MAX_SKILL_MD_BYTES)
        })
        .collect();
    if eligible.len() != oids.len() {
        return Err(git_error(
            "Git returned incomplete candidate metadata",
            true,
        ));
    }
    let selected: Vec<_> = oids
        .into_iter()
        .zip(&eligible)
        .filter_map(|(oid, eligible)| eligible.then_some(oid))
        .collect();
    let output = read_objects(checkout, &selected, "--batch", proxy, observer)?;
    let mut metadata = parse_candidate_metadata(&output, selected.len()).into_iter();
    let mut eligible = eligible.into_iter();
    Ok(entries
        .iter()
        .map(|entry| {
            entry.oid.as_ref()?;
            let eligible = eligible.next().unwrap();
            if eligible {
                metadata.next().flatten()
            } else {
                None
            }
        })
        .collect())
}

fn read_objects(
    checkout: &Path,
    oids: &[String],
    mode: &str,
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<Vec<u8>> {
    if oids.is_empty() {
        return Ok(Vec::new());
    }
    let input = format!("{}\n", oids.join("\n")).into_bytes();
    // Never lazy-fetch promisor-missing blobs one by one from cat-file.
    let output = run_git_with_input_and_env(
        [
            OsString::from("-C"),
            checkout.as_os_str().to_owned(),
            OsString::from("cat-file"),
            OsString::from(mode),
        ],
        proxy,
        true,
        None,
        Some(input),
        &[("GIT_NO_LAZY_FETCH", OsStr::new("1"))],
        observer,
    )?;
    Ok(output.stdout)
}

/// `blob:none` snapshots do not hold candidate `SKILL.md` blobs locally. Find
/// which ones are missing without network access and fetch them in a single
/// pack request, so `cat-file` never triggers per-object lazy fetches.
fn prefetch_missing_candidate_blobs(
    checkout: &Path,
    oids: &[String],
    proxy: &ProxySettings,
    observer: &dyn DownloadObserver,
) -> Result<()> {
    if oids.is_empty() {
        return Ok(());
    }
    observer.report(DownloadProgress {
        current: 0,
        total: None,
        bytes: None,
        bytes_total: None,
        detail: Some("reading skill metadata".to_string()),
    })?;
    let input = format!("{}\n", oids.join("\n")).into_bytes();
    let checked = run_git_with_input_and_env(
        [
            OsString::from("-C"),
            checkout.as_os_str().to_owned(),
            OsString::from("cat-file"),
            OsString::from("--batch-check"),
        ],
        proxy,
        true,
        None,
        Some(input),
        &[("GIT_NO_LAZY_FETCH", OsStr::new("1"))],
        observer,
    )?;
    let stdout = String::from_utf8(checked.stdout)
        .map_err(|_| git_error("invalid Git object check output", false))?;
    let missing: Vec<&str> = stdout
        .lines()
        .filter_map(|line| {
            let (oid, status) = line.split_once(' ')?;
            (status == "missing").then_some(oid)
        })
        .collect();
    if missing.is_empty() {
        return Ok(());
    }
    run_git_with_input(
        [OsString::from("-C"), checkout.as_os_str().to_owned()]
            .into_iter()
            .chain(
                [
                    "-c",
                    "fetch.negotiationAlgorithm=noop",
                    "fetch",
                    "--no-tags",
                    "--no-write-fetch-head",
                    "--recurse-submodules=no",
                    "--filter=blob:none",
                    "--progress",
                    "--stdin",
                    "origin",
                ]
                .map(OsString::from),
            ),
        proxy,
        true,
        Some("downloading skill files"),
        Some(format!("{}\n", missing.join("\n")).into_bytes()),
        observer,
    )?;
    Ok(())
}

fn parse_candidate_metadata(output: &[u8], count: usize) -> Vec<Option<SkillMetadata>> {
    let mut names = Vec::with_capacity(count);
    let mut cursor = 0;
    while names.len() < count && cursor < output.len() {
        let Some(line_end) = output[cursor..].iter().position(|byte| *byte == b'\n') else {
            break;
        };
        let Ok(header) = std::str::from_utf8(&output[cursor..cursor + line_end]) else {
            break;
        };
        cursor += line_end + 1;
        let mut fields = header.split(' ');
        let _oid = fields.next();
        let Some("blob") = fields.next() else {
            names.push(None);
            continue;
        };
        let Some(size) = fields.next().and_then(|size| size.parse::<usize>().ok()) else {
            break;
        };
        if cursor + size > output.len() {
            break;
        }
        let content = &output[cursor..cursor + size];
        cursor += size + 1;
        let name = if size <= MAX_SKILL_MD_BYTES {
            std::str::from_utf8(content)
                .ok()
                .and_then(|content| parse_skill_md_content(content, "SKILL.md").ok())
        } else {
            None
        };
        names.push(name);
    }
    names
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::core::sources::common::SilentObserver;
    use crate::core::test_support::TempDir;
    use std::process::Command;

    fn git(repository: &Path, args: &[&str]) {
        let output = Command::new("git")
            .arg("-C")
            .arg(repository)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn write_skill(repository: &Path, relative: &str, name: &str) {
        let root = repository.join(relative);
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: Test skill\n---\n# {name}\n"),
        )
        .unwrap();
    }

    fn init_repository(repository: &Path) {
        Command::new("git")
            .arg("init")
            .arg(repository)
            .output()
            .unwrap();
        git(repository, &["config", "user.email", "tests@example.com"]);
        git(repository, &["config", "user.name", "Tests"]);
    }

    fn repository_url(repository: &Path) -> String {
        reqwest::Url::from_file_path(repository)
            .unwrap()
            .to_string()
    }

    fn commit(repository: &Path) {
        git(repository, &["add", "."]);
        git(repository, &["commit", "-m", "skills"]);
    }

    #[test]
    fn sparse_checkout_resolves_only_the_requested_monorepo_target() {
        let repository = TempDir::new();
        let staging = TempDir::new();
        init_repository(repository.path());
        write_skill(repository.path(), "skills/one", "one");
        write_skill(repository.path(), "skills/two", "two");
        commit(repository.path());

        let downloaded = download_repository(
            &repository_url(repository.path()),
            "skills/one",
            &NetworkSettings::default(),
            staging.path(),
            &SilentObserver,
        )
        .unwrap();

        assert_eq!(downloaded.relative_root, "skills/one");
        assert_eq!(downloaded.metadata.name, "one");
        assert_eq!(downloaded.revision.as_ref().unwrap().len(), 40);
        assert!(!downloaded.skill_root.join("../two/SKILL.md").is_file());
    }

    #[test]
    fn resolves_a_marketplace_skill_name_to_its_differently_named_directory() {
        let repository = TempDir::new();
        let staging = TempDir::new();
        init_repository(repository.path());
        write_skill(repository.path(), "skills/find-skills", "find-skills");
        write_skill(repository.path(), "skills/other", "other");
        commit(repository.path());

        let downloaded = download_repository(
            &repository_url(repository.path()),
            "find-skills",
            &NetworkSettings::default(),
            staging.path(),
            &SilentObserver,
        )
        .unwrap();

        assert_eq!(downloaded.relative_root, "skills/find-skills");
        assert_eq!(downloaded.metadata.name, "find-skills");
        assert!(!downloaded.skill_root.join("../other/SKILL.md").is_file());
    }

    #[test]
    fn resolves_a_skill_declared_at_the_repository_root() {
        let repository = TempDir::new();
        let staging = TempDir::new();
        init_repository(repository.path());
        write_skill(repository.path(), "", "root-skill");
        commit(repository.path());

        let downloaded = download_repository(
            &repository_url(repository.path()),
            "root-skill",
            &NetworkSettings::default(),
            staging.path(),
            &SilentObserver,
        )
        .unwrap();

        assert_eq!(downloaded.relative_root, ".");
        assert_eq!(downloaded.metadata.name, "root-skill");
    }

    #[test]
    fn reports_every_candidate_sharing_the_requested_skill_name() {
        let repository = TempDir::new();
        let staging = TempDir::new();
        init_repository(repository.path());
        write_skill(repository.path(), "a/duplicate", "duplicate");
        write_skill(repository.path(), "b/duplicate", "duplicate");
        commit(repository.path());

        let error = download_repository(
            &repository_url(repository.path()),
            "duplicate",
            &NetworkSettings::default(),
            staging.path(),
            &SilentObserver,
        )
        .unwrap_err();

        assert_eq!(error.code, ErrorCode::AmbiguousSkill);
        assert_eq!(
            error.details.unwrap()["candidates"],
            serde_json::json!(["a/duplicate", "b/duplicate"])
        );
    }

    #[test]
    fn rejects_repositories_without_the_requested_skill() {
        let repository = TempDir::new();
        let staging = TempDir::new();
        init_repository(repository.path());
        write_skill(repository.path(), "skills/present", "present");
        commit(repository.path());

        let error = download_repository(
            &repository_url(repository.path()),
            "absent",
            &NetworkSettings::default(),
            staging.path(),
            &SilentObserver,
        )
        .unwrap_err();

        assert_eq!(error.code, ErrorCode::InvalidSkill);
    }

    #[test]
    fn direct_download_stages_only_the_selected_subtree_without_git_metadata() {
        let repository = TempDir::new();
        let staging = TempDir::new();
        init_repository(repository.path());
        write_skill(repository.path(), "skills/one", "one");
        write_skill(repository.path(), "skills/two", "two");
        fs::create_dir_all(repository.path().join("skills/one/assets")).unwrap();
        fs::write(
            repository.path().join("skills/one/assets/icon.svg"),
            "<svg/>",
        )
        .unwrap();
        fs::write(repository.path().join("README.md"), "root readme").unwrap();
        commit(repository.path());

        let url = repository_url(repository.path());
        let source = SkillSource {
            source_type: crate::core::model::SourceType::GitHub,
            source_key: format!("{url}#skills/one"),
            marketplace_skill_id: None,
            repository: None,
            git_ref: None,
            subpath: Some("skills/one".to_string()),
            url: Some(url),
            path: None,
            digest: None,
        };
        let downloaded = download(
            &source,
            &NetworkSettings::default(),
            staging.path(),
            &SilentObserver,
        )
        .unwrap();

        assert_eq!(downloaded.relative_root, "skills/one");
        assert_eq!(downloaded.metadata.name, "one");
        assert!(downloaded.source_baseline.is_none());
        assert!(downloaded.skill_root.join("assets/icon.svg").is_file());
        assert!(!downloaded.skill_root.join(".git").exists());
        let skill_parent = downloaded.skill_root.parent().unwrap();
        assert_eq!(
            fs::read_dir(skill_parent).unwrap().count(),
            1,
            "sibling skills must not be checked out alongside the staged skill"
        );
        for ancestor in downloaded.skill_root.ancestors() {
            assert!(!ancestor.join(".git").exists());
        }
        assert!(downloaded.git_identity.is_some());

        // The snapshot's git dir and temporary index are gone once download returns;
        // staging only holds the staged skill tree itself.
        let staged_entries: Vec<_> = fs::read_dir(staging.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(staged_entries.len(), 1);
        assert!(staged_entries[0].starts_with("git-skill-"));
    }

    #[test]
    fn direct_download_stages_a_root_level_skill_without_a_git_dir() {
        let repository = TempDir::new();
        let staging = TempDir::new();
        init_repository(repository.path());
        write_skill(repository.path(), "", "root-skill");
        fs::write(repository.path().join("reference.md"), "docs").unwrap();
        commit(repository.path());

        let downloaded = download_repository(
            &repository_url(repository.path()),
            "",
            &NetworkSettings::default(),
            staging.path(),
            &SilentObserver,
        )
        .unwrap();

        assert_eq!(downloaded.relative_root, ".");
        assert_eq!(downloaded.metadata.name, "root-skill");
        assert!(downloaded.skill_root.join("reference.md").is_file());
        assert!(!downloaded.skill_root.join(".git").exists());
        for ancestor in downloaded.skill_root.ancestors() {
            assert!(!ancestor.join(".git").exists());
        }
    }

    #[test]
    fn prepare_roots_isolates_per_root_failures_and_root_empty_checkout() {
        let repository = TempDir::new();
        let staging = TempDir::new();
        init_repository(repository.path());
        write_skill(repository.path(), "", "root-skill");
        write_skill(repository.path(), "skills/one", "one");
        write_skill(repository.path(), "skills/two", "two");
        commit(repository.path());

        let network = NetworkSettings::default();
        let snapshot = super::super::snapshot::RepositorySnapshot::fetch(
            staging.path(),
            &repository_url(repository.path()),
            "HEAD",
            &network,
            &SilentObserver,
        )
        .unwrap();

        let roots = vec![
            "skills/one".to_string(),
            "skills/missing".to_string(),
            "skills/two".to_string(),
        ];
        let prepared = prepare_roots(
            &snapshot,
            &roots,
            staging.path(),
            &network.proxy,
            &SilentObserver,
        )
        .unwrap();
        assert_eq!(prepared.len(), 3);
        assert_eq!(prepared[0].root, "skills/one");
        assert_eq!(prepared[1].root, "skills/missing");
        assert_eq!(prepared[2].root, "skills/two");

        let first = prepared[0].result.as_ref().unwrap();
        let third = prepared[2].result.as_ref().unwrap();
        assert_eq!(first.metadata.name, "one");
        assert_eq!(first.relative_root, "skills/one");
        assert_eq!(third.metadata.name, "two");
        assert_eq!(third.relative_root, "skills/two");
        assert!(prepared[1].result.is_err());
        assert_ne!(
            first.skill_root.parent().unwrap(),
            third.skill_root.parent().unwrap(),
            "each root must stage in its own isolated directory"
        );
        assert!(!first.skill_root.join("../two/SKILL.md").is_file());
        assert!(first.git_identity.is_some());
        assert!(!snapshot.checkout.join("skills/one").exists());

        let root_prepared = prepare_roots(
            &snapshot,
            &[String::new()],
            staging.path(),
            &network.proxy,
            &SilentObserver,
        )
        .unwrap();
        assert_eq!(root_prepared.len(), 1);
        let root_skill = root_prepared[0].result.as_ref().unwrap();
        assert_eq!(root_skill.relative_root, ".");
        assert_eq!(root_skill.metadata.name, "root-skill");
        assert!(root_skill.skill_root.join("skills/two/SKILL.md").is_file());
        assert!(!snapshot.checkout.join("skills/one").exists());
    }

    #[test]
    fn inspect_skill_uses_known_root_and_prefetches_metadata_blobs_on_fallback() {
        use crate::core::sources::github::updates::inspect_skill;
        use crate::core::sources::skills_sh::marketplace_source;

        let repository = TempDir::new();
        let staging = TempDir::new();
        init_repository(repository.path());
        write_skill(repository.path(), "nested/target", "ppt-master");
        write_skill(repository.path(), "other/path", "unrelated-name");
        commit(repository.path());

        let network = NetworkSettings::default();
        let mut snapshot = super::super::snapshot::RepositorySnapshot::fetch(
            staging.path(),
            &repository_url(repository.path()),
            "HEAD",
            &network,
            &SilentObserver,
        )
        .unwrap();
        snapshot.reference = "refs/heads/main".to_string();
        let source = marketplace_source("owner/repo", "ppt-master").unwrap();

        // known_root hits directly with ls-tree, even when the directory name
        // differs from the marketplace skill id (no candidate scan needed).
        let (root, identity) = inspect_skill(
            &snapshot,
            &source,
            Some("other/path"),
            &network.proxy,
            &SilentObserver,
        )
        .unwrap();
        assert_eq!(root, "other/path");
        assert!(!identity.tree.is_empty());

        // A stale known_root falls back to candidate resolution, which must
        // batch-prefetch missing SKILL.md blobs before cat-file (blob:none).
        let (root, identity) = inspect_skill(
            &snapshot,
            &source,
            Some("skills/moved-away"),
            &network.proxy,
            &SilentObserver,
        )
        .unwrap();
        assert_eq!(root, "nested/target");
        assert_ne!(
            identity.tree,
            snapshot
                .identity("other/path", &network.proxy, &SilentObserver)
                .unwrap()
                .tree
        );
    }
}

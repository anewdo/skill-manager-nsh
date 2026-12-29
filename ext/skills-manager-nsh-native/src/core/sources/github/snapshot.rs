use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

use tempfile::TempDir;

use super::input::{self, RepositoryInput};
use super::process::{run_git, run_git_with_env, run_git_with_input};
use super::repository::{list_skill_candidates, read_candidate_metadata};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::metadata::SkillMetadata;
use crate::core::model::ProxySettings;
use crate::core::network::{self, NetworkSettings};
use crate::core::skill_path::safe_relative_path;
use crate::core::sources::common::DownloadObserver;

pub struct RepositorySnapshot {
    _temp: TempDir,
    pub checkout: PathBuf,
    pub reference: String,
    pub revision: String,
}

pub type DiscoveredMetadata = Vec<(String, Option<SkillMetadata>)>;

impl RepositorySnapshot {
    pub fn identity(
        &self,
        root: &str,
        proxy: &ProxySettings,
        observer: &dyn DownloadObserver,
    ) -> Result<super::common::GitIdentity> {
        if !root.is_empty() {
            safe_relative_path(root)?;
        }
        let tree = if root.is_empty() {
            self.git(&["rev-parse", "HEAD^{tree}"], proxy, observer)?
                .trim()
                .to_string()
        } else {
            let entries = self.git(
                &[
                    "--literal-pathspecs",
                    "ls-tree",
                    "-d",
                    "-z",
                    "HEAD",
                    "--",
                    root,
                ],
                proxy,
                observer,
            )?;
            entries
                .split('\0')
                .filter_map(|entry| entry.split_once('\t'))
                .find(|(_, path)| *path == root)
                .and_then(|(header, _)| header.strip_prefix("040000 tree "))
                .ok_or_else(|| {
                    AppError::new(
                        ErrorCode::NotFound,
                        "the selected skill directory no longer exists",
                    )
                    .with_details(serde_json::json!({"reason":"path_not_found"}))
                })?
                .to_string()
        };
        Ok(super::common::GitIdentity {
            reference: self.reference.clone(),
            root: root.to_string(),
            revision: self.revision.clone(),
            tree,
        })
    }

    pub fn discover(
        staging: &Path,
        input: &RepositoryInput,
        url: &str,
        network: &NetworkSettings,
        observer: &dyn DownloadObserver,
    ) -> Result<(Self, DiscoveredMetadata)> {
        let remote_url = network::github_remote_url(network, url);
        let remote = run_git(
            ["ls-remote", "--symref", "--", remote_url.as_str()].map(OsString::from),
            &network.proxy,
            true,
            None,
            observer,
        )?;
        let remote = String::from_utf8(remote.stdout)
            .map_err(|_| AppError::new(ErrorCode::Git, "Git refs are not UTF-8"))?;
        let mut default = String::new();
        let mut refs = Vec::new();
        for line in remote.lines() {
            let Some((value, name)) = line.split_once('\t') else {
                continue;
            };
            if name == "HEAD" {
                if let Some(reference) = value.strip_prefix("ref: ") {
                    default = reference.to_string();
                }
            } else if (name.starts_with("refs/heads/") || name.starts_with("refs/tags/"))
                && !name.ends_with("^{}")
            {
                refs.push((name.to_string(), value.to_string()));
            }
        }
        if input.location.is_none() && default.is_empty() {
            return Err(
                AppError::new(ErrorCode::NotFound, "repository has no default branch")
                    .with_details(serde_json::json!({"reason":"reference_not_found"})),
            );
        }
        let (reference, root, single) = input::resolve(input, &refs, &default)?;
        let snapshot = Self::fetch(staging, url, &reference, network, observer)?;
        let scope = if single {
            Some(if root.is_empty() {
                "SKILL.md".to_string()
            } else {
                format!("{root}/SKILL.md")
            })
        } else if root.is_empty() {
            None
        } else {
            Some(root.clone())
        };
        let entries: Vec<_> = list_skill_candidates(
            &snapshot.checkout,
            scope.as_deref(),
            &network.proxy,
            observer,
        )?
        .into_iter()
        .filter(|entry| {
            if single {
                entry.root == root
            } else {
                root.is_empty() || entry.root == root || entry.root.starts_with(&format!("{root}/"))
            }
        })
        .collect();
        if single && entries.is_empty() {
            return Err(AppError::new(
                ErrorCode::NotFound,
                "SKILL.md was not found at the requested path",
            )
            .with_details(serde_json::json!({"reason":"path_not_found"})));
        }
        if !root.is_empty() && !single {
            let output = snapshot
                .git(
                    &["cat-file", "-t", &format!("HEAD:{root}")],
                    &network.proxy,
                    observer,
                )
                .map_err(|error| {
                    error.with_details(serde_json::json!({"reason":"path_not_found"}))
                })?;
            if output.trim() != "tree" {
                return Err(AppError::invalid_input(
                    "tree URL must point to a directory",
                ));
            }
        }
        let metadata =
            read_candidate_metadata(&snapshot.checkout, &entries, &network.proxy, observer)?;
        let candidates = entries
            .into_iter()
            .zip(metadata)
            .map(|(entry, metadata)| (entry.root, metadata))
            .collect();
        Ok((snapshot, candidates))
    }

    pub fn fetch(
        staging: &Path,
        url: &str,
        reference: &str,
        network: &NetworkSettings,
        observer: &dyn DownloadObserver,
    ) -> Result<Self> {
        let temp = tempfile::Builder::new()
            .prefix("github-snapshot-")
            .tempdir_in(staging)?;
        let checkout = temp.path().join("checkout");
        run_git(
            [OsString::from("init"), checkout.as_os_str().to_owned()],
            &network.proxy,
            false,
            None,
            observer,
        )?;
        let mut snapshot = Self {
            _temp: temp,
            checkout,
            reference: reference.to_string(),
            revision: String::new(),
        };
        // The mirror is written into the remote, so the blob fetches performed
        // while materializing reuse it.
        let remote = network::github_remote_url(network, url);
        snapshot.git(
            &["remote", "add", "origin", &remote],
            &network.proxy,
            observer,
        )?;
        snapshot.git(
            &["config", "remote.origin.promisor", "true"],
            &network.proxy,
            observer,
        )?;
        snapshot.git(
            &["config", "remote.origin.partialclonefilter", "blob:none"],
            &network.proxy,
            observer,
        )?;
        snapshot.git_with_step(
            &[
                "fetch",
                "--depth=1",
                "--filter=blob:none",
                "--no-tags",
                "--progress",
                "origin",
                reference,
            ],
            &network.proxy,
            Some("fetching repository"),
            observer,
        )?;
        snapshot.revision = snapshot
            .git(
                &["rev-parse", "FETCH_HEAD^{commit}"],
                &network.proxy,
                observer,
            )?
            .trim()
            .to_string();
        snapshot.git(
            &["update-ref", "HEAD", &snapshot.revision],
            &network.proxy,
            observer,
        )?;
        Ok(snapshot)
    }

    pub fn validate_roots(
        &self,
        roots: &[String],
        proxy: &ProxySettings,
        observer: &dyn DownloadObserver,
    ) -> Result<Vec<Result<()>>> {
        if roots.is_empty() {
            return Ok(Vec::new());
        }
        let tree = self.tree(roots, proxy, observer)?;
        Ok(roots
            .iter()
            .map(|root| validate_tree(&tree, root))
            .collect())
    }

    fn tree(
        &self,
        roots: &[String],
        proxy: &ProxySettings,
        observer: &dyn DownloadObserver,
    ) -> Result<Vec<u8>> {
        let mut args = vec![
            OsString::from("-C"),
            self.checkout.as_os_str().to_owned(),
            OsString::from("--literal-pathspecs"),
            OsString::from("ls-tree"),
            OsString::from("-r"),
            OsString::from("-l"),
            OsString::from("-z"),
            OsString::from("HEAD"),
        ];
        if !roots.iter().any(String::is_empty) {
            args.push(OsString::from("--"));
            args.extend(roots.iter().map(OsString::from));
        }
        Ok(run_git(args, proxy, false, None, observer)?.stdout)
    }

    pub fn materialize(
        &self,
        roots: &[String],
        proxy: &ProxySettings,
        observer: &dyn DownloadObserver,
    ) -> Result<()> {
        let tree = self.tree(roots, proxy, observer)?;
        for root in roots {
            validate_tree(&tree, root)?;
        }
        self.prefetch_missing_blobs(&tree, proxy, observer)?;
        if roots.iter().any(String::is_empty) {
            self.git(&["sparse-checkout", "disable"], proxy, observer)?;
        } else {
            let patterns: Vec<_> = roots.iter().map(|root| sparse_pattern(root)).collect();
            let mut args = vec!["sparse-checkout", "set", "--no-cone", "--"];
            args.extend(patterns.iter().map(String::as_str));
            self.git(&args, proxy, observer)?;
        }
        self.git_with_step(
            &[
                "checkout",
                "--detach",
                "--force",
                "--progress",
                &self.revision,
            ],
            proxy,
            Some("preparing files"),
            observer,
        )?;
        Ok(())
    }

    /// Checks out a single validated skill directly into a fresh staging
    /// `work_tree`, using Git objects fetched into this snapshot's git dir while
    /// keeping `.git` and the index outside `work_tree`. No second file copy is
    /// needed before committing the staged skill.
    pub(crate) fn checkout_into_staging(
        &self,
        root: &str,
        work_tree: &Path,
        proxy: &ProxySettings,
        observer: &dyn DownloadObserver,
    ) -> Result<()> {
        let roots = [root.to_string()];
        let tree = self.tree(&roots, proxy, observer)?;
        validate_tree(&tree, root)?;
        self.prefetch_missing_blobs(&tree, proxy, observer)?;

        let git_dir = self.checkout.join(".git");
        let index_file = git_dir.join("staging-index");
        fs::create_dir_all(work_tree)?;
        let mut sparse_args: Vec<&str> = Vec::new();
        if root.is_empty() {
            sparse_args.push("core.sparseCheckout=false");
        } else {
            let info_dir = git_dir.join("info");
            fs::create_dir_all(&info_dir)?;
            fs::write(
                info_dir.join("sparse-checkout"),
                format!("{}\n", sparse_pattern(root)),
            )?;
            sparse_args.push("core.sparseCheckout=true");
        }
        sparse_args.push("core.sparseCheckoutCone=false");

        let mut args = vec![
            OsString::from("--git-dir"),
            git_dir.into_os_string(),
            OsString::from("--work-tree"),
            work_tree.as_os_str().to_owned(),
        ];
        for config in sparse_args {
            args.push(OsString::from("-c"));
            args.push(OsString::from(config));
        }
        args.extend(
            [
                "checkout",
                "--detach",
                "--force",
                "--progress",
                self.revision.as_str(),
            ]
            .map(OsString::from),
        );
        run_git_with_env(
            args,
            proxy,
            true,
            Some("staging files"),
            &[("GIT_INDEX_FILE", index_file.as_os_str())],
            observer,
        )?;
        Ok(())
    }

    fn prefetch_missing_blobs(
        &self,
        tree_bytes: &[u8],
        proxy: &ProxySettings,
        observer: &dyn DownloadObserver,
    ) -> Result<()> {
        let tree = std::str::from_utf8(tree_bytes)
            .map_err(|_| AppError::unsafe_path("repository paths must be UTF-8"))?;
        let selected: std::collections::BTreeSet<_> = tree
            .split('\0')
            .filter_map(|record| record.split_once('\t'))
            .filter_map(|(header, _)| header.split_whitespace().nth(2))
            .collect();
        if selected.is_empty() {
            return Ok(());
        }
        let objects = self.git(
            &["rev-list", "--objects", "--missing=print", "HEAD"],
            proxy,
            observer,
        )?;
        let missing: Vec<_> = objects
            .lines()
            .filter_map(|line| line.strip_prefix('?'))
            .filter(|oid| selected.contains(oid))
            .collect();
        if !missing.is_empty() {
            run_git_with_input(
                [OsString::from("-C"), self.checkout.as_os_str().to_owned()]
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
        }
        Ok(())
    }

    /// Runs a local plumbing or worktree command without emitting progress.
    fn git(
        &self,
        args: &[&str],
        proxy: &ProxySettings,
        observer: &dyn DownloadObserver,
    ) -> Result<String> {
        self.git_with_step(args, proxy, None, observer)
    }

    fn git_with_step(
        &self,
        args: &[&str],
        proxy: &ProxySettings,
        step: Option<&str>,
        observer: &dyn DownloadObserver,
    ) -> Result<String> {
        let args = [OsString::from("-C"), self.checkout.as_os_str().to_owned()]
            .into_iter()
            .chain(args.iter().map(OsString::from));
        let output = run_git(args, proxy, true, step, observer)?;
        String::from_utf8(output.stdout)
            .map_err(|_| AppError::new(ErrorCode::Git, "Git output is not UTF-8"))
    }
}

fn sparse_pattern(root: &str) -> String {
    let mut pattern = String::from("/");
    for character in root.chars() {
        if matches!(character, '*' | '?' | '[' | ']' | '!' | '#') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('/');
    pattern
}

fn validate_tree(tree: &[u8], root: &str) -> Result<()> {
    let mut seen = std::collections::BTreeMap::new();
    let mut budget = crate::core::skill_path::PathBudget::default();
    let mut count = 0;
    let mut total_bytes = 0_u64;
    let mut has_metadata = false;
    for record in tree
        .split(|byte| *byte == 0)
        .filter(|record| !record.is_empty())
    {
        let tab = record
            .iter()
            .position(|byte| *byte == b'\t')
            .ok_or_else(|| AppError::unsafe_path("invalid Git tree"))?;
        let (header, path) = (&record[..tab], &record[tab + 1..]);
        let relative = if root.is_empty() {
            path
        } else if let Some(path) = path.strip_prefix(format!("{root}/").as_bytes()) {
            path
        } else {
            continue;
        };
        let path = std::str::from_utf8(path)
            .map_err(|_| AppError::unsafe_path("repository paths must be UTF-8"))?;
        let relative = std::str::from_utf8(relative)
            .map_err(|_| AppError::unsafe_path("repository paths must be UTF-8"))?;
        safe_relative_path(path)?;
        budget.add(relative)?;
        if !header.starts_with(b"100644 blob ") && !header.starts_with(b"100755 blob ") {
            return Err(AppError::unsafe_path(
                "links, submodules and special files are not allowed",
            ));
        }
        // `ls-tree -l` appends the uncompressed blob size as the fourth header
        // field, letting us enforce the total byte budget before any checkout.
        let size: u64 = std::str::from_utf8(header)
            .ok()
            .and_then(|header| header.split_whitespace().nth(3))
            .and_then(|size| size.parse().ok())
            .ok_or_else(|| AppError::unsafe_path("invalid Git tree entry size"))?;
        total_bytes = total_bytes.saturating_add(size);
        if total_bytes > crate::core::local_import::common::MAX_SKILL_BYTES {
            return Err(AppError::new(
                ErrorCode::InvalidSkill,
                "skill exceeds the 100 MiB size limit",
            )
            .with_details(serde_json::json!({
                "reason": "skill_too_large",
                "limit": crate::core::local_import::common::MAX_SKILL_BYTES,
            })));
        }
        if relative == "SKILL.md" {
            has_metadata = true;
        }
        count += 1;
        if count > crate::core::local_import::common::MAX_ENTRIES {
            return Err(AppError::new(
                ErrorCode::InvalidSkill,
                format!(
                    "skill exceeds the {} file count limit",
                    crate::core::local_import::common::MAX_ENTRIES
                ),
            )
            .with_details(serde_json::json!({
                "reason": "too_many_files",
                "limit": crate::core::local_import::common::MAX_ENTRIES,
            })));
        }
        let mut prefix = String::new();
        let parts: Vec<_> = relative.split('/').collect();
        for (index, part) in parts.iter().enumerate() {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(part);
            if part.eq_ignore_ascii_case(".git") {
                return Err(AppError::unsafe_path("Git metadata paths are not allowed"));
            }
            let directory = index + 1 < parts.len();
            let key = prefix.to_lowercase();
            if let Some((original, was_directory)) = seen.get(&key) {
                if original != &prefix || !directory || !was_directory {
                    return Err(AppError::unsafe_path("duplicate repository path"));
                }
            } else {
                seen.insert(key, (prefix.clone(), directory));
            }
        }
    }
    if !has_metadata {
        return Err(AppError::new(
            ErrorCode::NotFound,
            "the selected skill directory no longer exists",
        )
        .with_details(serde_json::json!({"reason":"path_not_found"})));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_tree_accepts_asset_heavy_skill_over_4096_files() {
        let mut tree = Vec::new();
        tree.extend_from_slice(b"100644 blob oid 1\tSKILL.md\0");
        for index in 0..13_266 {
            tree.extend_from_slice(
                format!(
                    "100644 blob oid 1\ttemplates/cat-{}/file_{index:05}.svg\0",
                    index % 120
                )
                .as_bytes(),
            );
        }
        validate_tree(&tree, "").unwrap();
    }

    #[test]
    fn validate_tree_rejects_skills_over_the_total_byte_budget() {
        let limit = crate::core::local_import::common::MAX_SKILL_BYTES;
        assert_eq!(
            validate_tree(b"100644 blob oid\tSKILL.md\0", "")
                .unwrap_err()
                .code,
            ErrorCode::UnsafePath,
            "header without a blob size must be rejected"
        );
        let mut tree = Vec::new();
        tree.extend_from_slice(format!("100644 blob oid {}\tSKILL.md\0", limit / 2 + 1).as_bytes());
        tree.extend_from_slice(
            format!("100644 blob oid {}\tassets/blob.bin\0", limit / 2 + 1).as_bytes(),
        );
        tree.extend_from_slice(
            format!("100644 blob oid {}\tother-root/big.bin\0", limit).as_bytes(),
        );
        let error = validate_tree(&tree, "").unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidSkill);
        assert_eq!(error.details.as_ref().unwrap()["reason"], "skill_too_large");

        let mut scoped = Vec::new();
        scoped.extend_from_slice(
            format!("100644 blob oid {}\tskills/demo/SKILL.md\0", limit / 2).as_bytes(),
        );
        scoped.extend_from_slice(format!("100644 blob oid {}\tother/big.bin\0", limit).as_bytes());
        assert!(validate_tree(&scoped, "skills/demo").is_ok());
    }

    #[test]
    fn invalid_utf8_paths_only_reject_the_affected_candidate() {
        let tree = b"100644 blob oid 1\tskills/one/SKILL.md\0\
            100644 blob oid 1\tskills/one/\xff\0\
            100644 blob oid 1\tskills/two/SKILL.md\0";
        assert_eq!(
            validate_tree(tree, "skills/one").unwrap_err().code,
            ErrorCode::UnsafePath
        );
        assert!(validate_tree(tree, "skills/two").is_ok());
    }
}

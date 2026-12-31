use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tempfile::TempDir;

use super::input::{self, RepositoryInput};
use super::process::{GitOperation, run_git, run_git_with_env};
use super::repository::{list_skill_candidates, read_candidate_metadata};
use super::routing;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::metadata::SkillMetadata;
use crate::core::model::ProxySettings;
use crate::core::network::{GithubRoute, NetworkSettings};
use crate::core::skill_path::safe_relative_path;
use crate::core::sources::common::{DownloadObserver, DownloadProgress};

pub struct RepositorySnapshot {
    _temp: TempDir,
    pub checkout: PathBuf,
    pub reference: String,
    pub revision: String,
    route: Mutex<Option<GithubRoute>>,
    remote: Mutex<String>,
}

pub type DiscoveredMetadata = Vec<(String, Option<SkillMetadata>)>;

impl RepositorySnapshot {
    #[cfg(test)]
    pub(crate) fn for_test(temp: TempDir) -> Self {
        Self {
            checkout: temp.path().to_path_buf(),
            _temp: temp,
            reference: String::new(),
            revision: String::new(),
            route: Mutex::new(None),
            remote: Mutex::new(String::new()),
        }
    }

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
    ) -> Result<(Self, DiscoveredMetadata, Option<String>)> {
        let route = GithubRoute::new(network, url, &observer.github_routes())?;
        let remote = routing::ls_remote(&route, &network.proxy, &[], observer)?;
        let remote = String::from_utf8(remote.stdout)
            .map_err(|_| AppError::new(ErrorCode::Git, "Git refs are not UTF-8"))?;
        let mut default = String::new();
        let mut refs = Vec::new();
        let mut revisions = std::collections::HashMap::new();
        for line in remote.lines() {
            let Some((value, name)) = line.split_once('\t') else {
                continue;
            };
            if !value.starts_with("ref: ") {
                revisions.insert(name.to_string(), value.to_string());
            }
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
        let revision = revisions
            .get(&format!("{reference}^{{}}"))
            .or_else(|| revisions.get(&reference))
            .ok_or_else(|| {
                AppError::new(ErrorCode::NotFound, "remote reference was not found")
                    .with_details(serde_json::json!({"reason":"reference_not_found"}))
            })?;
        validate_revision(revision)?;
        let mut snapshot = Self::fetch_with_route(staging, revision, network, route, observer)?;
        snapshot.reference = reference.clone();
        // 来源以真实 HEAD 归一化，快照仍保留本次下载实际解析的引用。
        let source_reference = (reference != default).then_some(reference);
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
            true,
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
        let metadata = snapshot.with_route_retry(observer, || {
            read_candidate_metadata(&snapshot.checkout, &entries, &network.proxy, observer)
        })?;
        let candidates = entries
            .into_iter()
            .zip(metadata)
            .map(|(entry, metadata)| (entry.root, metadata))
            .collect();
        Ok((snapshot, candidates, source_reference))
    }

    pub fn fetch(
        staging: &Path,
        url: &str,
        reference: &str,
        network: &NetworkSettings,
        observer: &dyn DownloadObserver,
    ) -> Result<Self> {
        if url.starts_with("https://github.com/") {
            validate_revision(reference)?;
        }
        let route = GithubRoute::new(network, url, &observer.github_routes())?;
        Self::fetch_with_route(staging, reference, network, route, observer)
    }

    pub(crate) fn fetch_target(
        staging: &Path,
        target: &super::updates::RemoteTarget,
        network: &NetworkSettings,
        observer: &dyn DownloadObserver,
    ) -> Result<Self> {
        validate_revision(&target.revision)?;
        let mut snapshot = Self::fetch_with_route(
            staging,
            &target.revision,
            network,
            target.route.clone(),
            observer,
        )?;
        snapshot.reference = target.reference.clone();
        Ok(snapshot)
    }

    fn fetch_with_route(
        staging: &Path,
        reference: &str,
        network: &NetworkSettings,
        route: GithubRoute,
        observer: &dyn DownloadObserver,
    ) -> Result<Self> {
        let temp = tempfile::Builder::new()
            .prefix("github-snapshot-")
            .tempdir_in(staging)?;
        let checkout = temp.path().join("checkout");
        run_git(
            [OsString::from("init"), checkout.as_os_str().to_owned()],
            &network.proxy,
            GitOperation::Local { retryable: false },
            None,
            observer,
        )?;
        let remote = route.remote()?;
        let mut snapshot = Self {
            _temp: temp,
            checkout,
            reference: reference.to_string(),
            revision: String::new(),
            route: Mutex::new(Some(route)),
            remote: Mutex::new(remote.clone()),
        };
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
        snapshot.with_route_retry(observer, || {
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
            )
        })?;
        report_step(observer, "reading skill metadata")?;
        snapshot.revision = snapshot
            .git(
                &["rev-parse", "FETCH_HEAD^{commit}"],
                &network.proxy,
                observer,
            )?
            .trim()
            .to_string();
        if validate_revision(reference).is_ok()
            && !snapshot.revision.eq_ignore_ascii_case(reference)
        {
            return Err(AppError::new(
                ErrorCode::Git,
                "fetched Git revision does not match the requested commit",
            )
            .with_details(serde_json::json!({"reason": "revision_mismatch"})));
        }
        snapshot.git(
            &["update-ref", "HEAD", &snapshot.revision],
            &network.proxy,
            observer,
        )?;
        Ok(snapshot)
    }

    /// Reads the recursive `ls-tree` listing without fetching blob contents for the
    /// requested roots. Includes the whole HEAD tree when `""` is requested.
    pub(crate) fn tree(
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
            OsString::from("-z"),
            OsString::from("HEAD"),
        ];
        if !roots.iter().any(String::is_empty) {
            args.push(OsString::from("--"));
            args.extend(roots.iter().map(OsString::from));
        }
        Ok(run_git(
            args,
            proxy,
            GitOperation::Local { retryable: false },
            None,
            observer,
        )?
        .stdout)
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
        let oids = validate_tree(&tree, root)?;
        self.prefetch_missing_blobs(&oids, proxy, observer)?;
        self.validate_blob_sizes(&oids, proxy, observer)?;
        self.checkout_prefetched_into_staging(root, work_tree, proxy, observer)
    }

    /// Checks out one already-validated, already-prefetched root into its own
    /// isolated `work_tree`. For `root == ""` sparse-checkout is simply left
    /// disabled for this checkout only, without touching any shared worktree.
    pub(crate) fn checkout_prefetched_into_staging(
        &self,
        root: &str,
        work_tree: &Path,
        proxy: &ProxySettings,
        observer: &dyn DownloadObserver,
    ) -> Result<()> {
        let git_dir = self.checkout.join(".git");
        // Private index per staged root; lives inside the root's TempDir and is
        // cleaned up with it, so concurrent staging never shares an index lock.
        let index_file = work_tree
            .parent()
            .map(|parent| parent.join("staging-index"))
            .unwrap_or_else(|| git_dir.join("staging-index"));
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
            GitOperation::Local { retryable: true },
            Some("staging files"),
            &[
                ("GIT_INDEX_FILE", index_file.as_os_str()),
                ("GIT_NO_LAZY_FETCH", OsStr::new("1")),
            ],
            observer,
        )?;
        Ok(())
    }

    pub(crate) fn prefetch_missing_blobs(
        &self,
        oids: &[String],
        proxy: &ProxySettings,
        observer: &dyn DownloadObserver,
    ) -> Result<()> {
        self.with_route_retry(observer, || {
            super::repository::prefetch_missing_blobs(
                &self.checkout,
                oids,
                proxy,
                Some("downloading skill files"),
                observer,
            )
        })?;
        report_step(observer, "validating skill files")?;
        Ok(())
    }

    pub(super) fn with_route_retry<T>(
        &self,
        observer: &dyn DownloadObserver,
        mut work: impl FnMut() -> Result<T>,
    ) -> Result<T> {
        let route = self.route.lock().map_err(AppError::internal)?.clone();
        let Some(route) = route else {
            return work();
        };
        route.run(
            |remote| {
                observer.check_cancelled()?;
                let mut current = self.remote.lock().map_err(AppError::internal)?;
                if *current != remote {
                    self.git(
                        &["remote", "set-url", "origin", remote],
                        route.proxy(),
                        observer,
                    )?;
                    *current = remote.to_string();
                }
                work()
            },
            routing::classify,
        )
    }

    pub(crate) fn refresh_network(
        &self,
        network: &NetworkSettings,
        observer: &dyn DownloadObserver,
    ) -> Result<()> {
        observer.check_cancelled()?;
        let mut route = self.route.lock().map_err(AppError::internal)?;
        if let Some(previous) = route.as_ref() {
            *route = Some(GithubRoute::new(
                network,
                previous.source_url(),
                &observer.github_routes(),
            )?);
        }
        Ok(())
    }

    pub(crate) fn validate_blob_sizes(
        &self,
        oids: &[String],
        proxy: &ProxySettings,
        observer: &dyn DownloadObserver,
    ) -> Result<()> {
        let output = super::repository::read_objects(
            &self.checkout,
            oids,
            "--batch-check",
            proxy,
            observer,
        )?;
        validate_blob_size_output(&output, oids.len())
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
        let operation = if args.first() == Some(&"fetch") {
            GitOperation::Fetch
        } else {
            GitOperation::Local { retryable: true }
        };
        let args = [OsString::from("-C"), self.checkout.as_os_str().to_owned()]
            .into_iter()
            .chain(args.iter().map(OsString::from));
        let output = run_git(args, proxy, operation, step, observer)?;
        String::from_utf8(output.stdout)
            .map_err(|_| AppError::new(ErrorCode::Git, "Git output is not UTF-8"))
    }
}

fn report_step(observer: &dyn DownloadObserver, step: &str) -> Result<()> {
    observer.report(DownloadProgress {
        current: 0,
        total: None,
        bytes: None,
        bytes_total: None,
        detail: Some(step.to_string()),
    })
}

pub(crate) fn validate_revision(revision: &str) -> Result<()> {
    if matches!(revision.len(), 40 | 64) && revision.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(())
    } else {
        Err(AppError::invalid_input(
            "Git revision must be a full commit object ID",
        ))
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

pub(crate) fn validate_tree(tree: &[u8], root: &str) -> Result<Vec<String>> {
    let mut seen = std::collections::BTreeMap::new();
    let mut budget = crate::core::skill_path::PathBudget::default();
    let mut count = 0;
    let mut has_metadata = false;
    let mut oids = Vec::new();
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
        let oid = std::str::from_utf8(header)
            .ok()
            .and_then(|header| header.split_whitespace().nth(2))
            .ok_or_else(|| AppError::unsafe_path("invalid Git tree entry"))?;
        oids.push(oid.to_string());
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
    Ok(oids)
}

fn validate_total_bytes(total: u64) -> Result<()> {
    if total > crate::core::local_import::common::MAX_SKILL_BYTES {
        return Err(AppError::new(
            ErrorCode::InvalidSkill,
            "skill exceeds the 100 MiB size limit",
        )
        .with_details(serde_json::json!({
            "reason": "skill_too_large",
            "limit": crate::core::local_import::common::MAX_SKILL_BYTES,
        })));
    }
    Ok(())
}

fn validate_blob_size_output(output: &[u8], expected_count: usize) -> Result<()> {
    let output =
        std::str::from_utf8(output).map_err(|_| AppError::internal("invalid Git object sizes"))?;
    let mut total = 0_u64;
    let mut count = 0;
    for line in output.lines() {
        let fields: Vec<_> = line.split_whitespace().collect();
        let size = match fields.as_slice() {
            [_, "blob", size] => size.parse::<u64>().ok(),
            _ => None,
        }
        .ok_or_else(|| AppError::internal("Git blob is missing after batch download"))?;
        total = total.saturating_add(size);
        validate_total_bytes(total)?;
        count += 1;
    }
    if count != expected_count {
        return Err(AppError::internal("Git returned incomplete object sizes"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_snapshot_actions_apply_current_settings_and_task_budget() {
        let mut snapshot = RepositorySnapshot::for_test(tempfile::tempdir().unwrap());
        snapshot.revision = "a".repeat(40);
        let mut network = NetworkSettings {
            proxy: ProxySettings {
                mode: crate::core::model::ProxyMode::Custom,
                custom_url: Some("http://127.0.0.1:45873".into()),
            },
            ..Default::default()
        };
        network.github_mirror.enabled = true;
        network.github_mirror.url = "auto".into();
        let observer = crate::core::operations::test_context(false);
        let route = GithubRoute::new(
            &network,
            "https://github.com/a/b.git",
            &observer.github_routes(),
        )
        .unwrap();
        let _: Result<()> = route.run(
            |_| Err(AppError::new(ErrorCode::Git, "connection reset")),
            |_| crate::core::network::RouteFailure::Temporary,
        );
        *snapshot.route.lock().unwrap() = Some(route);
        snapshot.refresh_network(&network, &observer).unwrap();
        let preserved = snapshot.route.lock().unwrap().clone().unwrap();
        let mut attempts = 0;
        let _: Result<()> = preserved.run(
            |_| {
                attempts += 1;
                Err(AppError::new(ErrorCode::Git, "connection reset"))
            },
            |_| crate::core::network::RouteFailure::Temporary,
        );
        assert_eq!(attempts, 1);
        let next = crate::core::operations::test_context(false);
        snapshot.refresh_network(&network, &next).unwrap();
        let refreshed = snapshot.route.lock().unwrap().clone().unwrap();
        let mut attempts = 0;
        let _: Result<()> = refreshed.run(
            |_| {
                attempts += 1;
                Err(AppError::new(ErrorCode::Git, "connection reset"))
            },
            |_| crate::core::network::RouteFailure::Temporary,
        );
        assert_eq!(attempts, 3);
        network.proxy = ProxySettings {
            mode: crate::core::model::ProxyMode::None,
            custom_url: None,
        };
        network.github_mirror.enabled = false;
        snapshot.refresh_network(&network, &observer).unwrap();
        let changed = snapshot.route.lock().unwrap().clone().unwrap();
        assert_eq!(changed.remote().unwrap(), "https://github.com/a/b.git");
        assert_eq!(changed.network(), &network);
        assert_eq!(snapshot.revision, "a".repeat(40));
    }

    #[test]
    fn fetch_revision_requires_a_full_hex_object_id() {
        validate_revision(&"a".repeat(40)).unwrap();
        validate_revision(&"B".repeat(64)).unwrap();
        for revision in [
            "HEAD",
            "--upload-pack=other",
            "abc",
            &"z".repeat(40),
            &format!("{}\n", "a".repeat(39)),
        ] {
            assert_eq!(
                validate_revision(revision).unwrap_err().code,
                ErrorCode::InvalidInput
            );
        }
    }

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
    fn validates_blob_size_budget_separately_from_tree_structure() {
        let limit = crate::core::local_import::common::MAX_SKILL_BYTES;
        assert_eq!(
            validate_tree(b"100644 blob oid\tSKILL.md\0", "").unwrap(),
            ["oid"]
        );
        validate_total_bytes(limit).unwrap();
        let error = validate_total_bytes(limit + 1).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidSkill);
        assert_eq!(error.details.as_ref().unwrap()["reason"], "skill_too_large");
        let output = format!(
            "same-oid blob {}\nsame-oid blob {}\n",
            limit / 2 + 1,
            limit / 2 + 1
        );
        let error = validate_blob_size_output(output.as_bytes(), 2).unwrap_err();
        assert_eq!(error.details.as_ref().unwrap()["reason"], "skill_too_large");
        assert!(validate_blob_size_output(b"oid missing\n", 1).is_err());
        assert!(validate_blob_size_output(b"oid blob 1\n", 2).is_err());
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

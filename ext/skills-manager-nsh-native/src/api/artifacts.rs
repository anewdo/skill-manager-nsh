use std::collections::BTreeMap;
use std::sync::{Arc, OnceLock, mpsc};

use nsh_core::element::Instance;
use nsh_core::prelude::*;

use crate::api::native::js_error;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::local_import::common::{ArchiveDir, display_path};
use crate::core::metadata::SkillMetadata;
use crate::core::model::SkillSource;
use crate::core::sources::common::DownloadedSkill;
use crate::core::sources::github::snapshot::RepositorySnapshot as CoreRepositorySnapshot;

type Cleanup = Box<dyn FnOnce() + Send>;

pub(crate) fn cleanup_in_background(cleanup: impl FnOnce() + Send + 'static) {
    static CLEANUP: OnceLock<Option<mpsc::Sender<Cleanup>>> = OnceLock::new();
    let sender = CLEANUP.get_or_init(|| {
        let (sender, receiver) = mpsc::channel::<Cleanup>();
        match std::thread::Builder::new()
            .name("artifact-cleanup".to_owned())
            .spawn(move || {
                for cleanup in receiver {
                    cleanup();
                }
            }) {
            Ok(_) => Some(sender),
            Err(error) => {
                log::warn!("failed to start artifact cleanup worker: {error}");
                None
            }
        }
    });
    let cleanup: Cleanup = Box::new(cleanup);
    if let Some(sender) = sender
        && sender.send(cleanup).is_err()
    {
        log::warn!("artifact cleanup worker stopped; temporary files were released locally");
    }
}

#[cfg(test)]
pub(crate) fn wait_for_cleanup() {
    let (sender, receiver) = mpsc::channel();
    cleanup_in_background(move || sender.send(()).unwrap());
    receiver
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
}

#[derive(Debug, Clone, JsObject)]
pub struct SnapshotCandidate {
    pub path: String,
    #[prop(nullable)]
    pub metadata: Option<SkillMetadata>,
    /// Canonical source built by the Rust URL source constructor.
    #[prop(nullable)]
    pub source: Option<SkillSource>,
    #[prop(nullable)]
    pub source_error: Option<AppError>,
}

/// One staged or downloaded Skill whose temporary directory lives with the JS instance.
#[class]
pub struct StagedSkill {
    inner: Option<DownloadedSkill>,
    source: Option<SkillSource>,
}

impl Drop for StagedSkill {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.take() {
            cleanup_in_background(move || drop(inner));
        }
    }
}

impl StagedSkill {
    pub(crate) fn from_downloaded(
        downloaded: DownloadedSkill,
        source: Option<SkillSource>,
    ) -> Self {
        Self {
            inner: Some(downloaded),
            source,
        }
    }

    /// Takes the staged download exactly once so a commit consumes the instance.
    pub(crate) fn take_downloaded(&mut self) -> Result<DownloadedSkill> {
        self.inner.take().ok_or_else(consumed_error)
    }

    fn downloaded(&self) -> std::result::Result<&DownloadedSkill, JsError> {
        self.inner
            .as_ref()
            .ok_or_else(|| js_error(consumed_error()))
    }
}

fn consumed_error() -> AppError {
    AppError::new(
        ErrorCode::Conflict,
        "staged skill was already committed or consumed",
    )
}

#[class]
impl StagedSkill {
    /// Root directory of the staged files on disk.
    #[getter]
    pub fn root(&self) -> std::result::Result<String, JsError> {
        Ok(display_path(&self.downloaded()?.skill_root))
    }

    /// Skill root relative to the staged artifact root, for previews.
    #[getter]
    pub fn relative_root(&self) -> std::result::Result<String, JsError> {
        Ok(self.downloaded()?.relative_root.clone())
    }

    /// Remote revision captured by the download, if any.
    #[getter]
    pub fn revision(&self) -> Option<String> {
        self.inner
            .as_ref()
            .and_then(|downloaded| downloaded.revision.clone())
    }

    /// Content digest captured by the download, if any.
    #[getter]
    pub fn digest(&self) -> Option<String> {
        self.inner
            .as_ref()
            .and_then(|downloaded| downloaded.digest.clone())
    }

    /// Source bound when the skill was staged or downloaded.
    #[getter]
    pub fn source(&self) -> Option<SkillSource> {
        self.source.clone()
    }
}

/// One fetched Git checkout kept alive by its JS instance (or until `dispose()`).
#[class]
pub struct RepositorySnapshot {
    inner: Option<Arc<CoreRepositorySnapshot>>,
    repository: String,
    candidates: Vec<SnapshotCandidate>,
    source: Option<SkillSource>,
}

impl Drop for RepositorySnapshot {
    fn drop(&mut self) {
        if let Some(inner) = self.inner.take() {
            cleanup_in_background(move || drop(inner));
        }
    }
}

impl RepositorySnapshot {
    pub(crate) fn new(
        inner: CoreRepositorySnapshot,
        repository: String,
        candidates: Vec<SnapshotCandidate>,
    ) -> Self {
        Self {
            inner: Some(Arc::new(inner)),
            repository,
            candidates,
            source: None,
        }
    }

    pub(crate) fn for_source(inner: CoreRepositorySnapshot, source: SkillSource) -> Self {
        let mut snapshot = Self::new(inner, source.repository.clone().unwrap(), Vec::new());
        snapshot.source = Some(source);
        snapshot
    }

    pub(crate) fn validate_source(&self, source: SkillSource) -> Result<SkillSource> {
        let source = crate::core::sources::common::canonical_source(source)?;
        let bound = self
            .source
            .as_ref()
            .ok_or_else(|| AppError::invalid_input("snapshot has no bound GitHub source"))?;
        if source.source_type != bound.source_type
            || source.repository != bound.repository
            || source.git_ref != bound.git_ref
        {
            return Err(AppError::invalid_input(
                "GitHub source does not match the snapshot repository and reference",
            ));
        }
        Ok(source)
    }

    pub(crate) fn core(&self) -> Arc<CoreRepositorySnapshot> {
        Arc::clone(self.shared())
    }

    fn shared(&self) -> &Arc<CoreRepositorySnapshot> {
        self.inner.as_ref().unwrap()
    }

    pub(crate) fn sources_for_roots(&self, roots: &[String]) -> Result<Vec<SkillSource>> {
        let sources: BTreeMap<_, _> = self
            .candidates
            .iter()
            .filter_map(|candidate| {
                candidate
                    .source
                    .as_ref()
                    .map(|source| (candidate.path.as_str(), source))
            })
            .collect();
        roots
            .iter()
            .map(|root| {
                let source = sources
                    .get(root.as_str())
                    .ok_or_else(|| AppError::invalid_input("URL root has no discovered source"))?;
                Ok((*source).clone())
            })
            .collect()
    }
}

#[class]
impl RepositorySnapshot {
    /// Repository reference resolved for this checkout.
    #[getter]
    pub fn reference(&self) -> String {
        self.shared().reference.clone()
    }

    /// Commit revision of this checkout.
    #[getter]
    pub fn revision(&self) -> String {
        self.shared().revision.clone()
    }

    /// Repository identity (`owner/repo`) for discoveries and source snapshots.
    #[getter]
    pub fn repository(&self) -> String {
        self.repository.clone()
    }

    /// Skill candidates found when this snapshot was discovered.
    #[getter]
    pub fn candidates(&self) -> Vec<SnapshotCandidate> {
        self.candidates.clone()
    }
}

/// Result of staging one URL root into its own isolated temporary directory.
#[class]
pub struct PreparedUrlRoot {
    root: String,
    staged: Option<Instance<StagedSkill>>,
    error: Option<AppError>,
}

impl PreparedUrlRoot {
    pub(crate) fn with_staged(root: String, staged: StagedSkill) -> Self {
        Self {
            root,
            staged: Some(Instance::new(staged)),
            error: None,
        }
    }

    pub(crate) fn failed(root: String, error: AppError) -> Self {
        Self {
            root,
            staged: None,
            error: Some(error),
        }
    }
}

#[class]
impl PreparedUrlRoot {
    /// Snapshot path this preparation item belongs to.
    #[getter]
    pub fn root(&self) -> String {
        self.root.clone()
    }

    /// Per-root failure, or null when this root staged successfully.
    #[getter]
    pub fn error(&self) -> Option<AppError> {
        self.error.clone()
    }

    /// The staged skill instance on success; null when preparation failed.
    pub fn staged(&self) -> Option<Instance<StagedSkill>> {
        self.staged.clone()
    }
}

/// An extracted ZIP archive in a temporary directory owned by the JS instance.
#[class]
pub struct ExtractedArchive {
    archive: Option<ArchiveDir>,
    root: String,
    digest: String,
}

impl Drop for ExtractedArchive {
    fn drop(&mut self) {
        if let Some(archive) = self.archive.take() {
            cleanup_in_background(move || drop(archive));
        }
    }
}

impl ExtractedArchive {
    pub(crate) fn new(archive: ArchiveDir, root: String, digest: String) -> Self {
        Self {
            archive: Some(archive),
            root,
            digest,
        }
    }
}

#[class]
impl ExtractedArchive {
    /// Directory containing the extracted ZIP entries.
    #[getter]
    pub fn root(&self) -> String {
        self.root.clone()
    }

    /// SHA-256 digest of the ZIP archive bytes.
    #[getter]
    pub fn digest(&self) -> String {
        self.digest.clone()
    }
}

/// Helper for module functions that need a live staged download from an instance.
pub(crate) fn take_staged_instance(
    staged: &Instance<StagedSkill>,
) -> std::result::Result<DownloadedSkill, JsError> {
    if staged.is_disposed() {
        return Err(js_error(AppError::new(
            ErrorCode::NotFound,
            "staged skill was disposed",
        )));
    }
    staged
        .with_mut(StagedSkill::take_downloaded)
        .map_err(js_error)
}

/// Clones the snapshot `Arc` before an async call leaves the engine thread.
pub(crate) fn snapshot_core_of(
    snapshot: &Instance<RepositorySnapshot>,
) -> std::result::Result<Arc<CoreRepositorySnapshot>, JsError> {
    if snapshot.is_disposed() {
        return Err(js_error(AppError::new(
            ErrorCode::NotFound,
            "snapshot was disposed",
        )));
    }
    Ok(snapshot.with(RepositorySnapshot::core))
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::core::central_repo::CentralRepo;
    use crate::core::library::{common, install};
    use crate::core::local_import::staging::stage_skill;
    use crate::core::metadata::parse_skill_md;
    use crate::core::operations::test_context;
    use crate::core::store::Store;

    #[test]
    fn disposing_staged_instance_removes_its_temp_directory() {
        let outer: tempfile::TempDir = tempfile::tempdir().unwrap();
        let source = outer.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(
            source.join("SKILL.md"),
            "---\nname: demo\ndescription: demo skill\n---\nbody\n",
        )
        .unwrap();
        let staging = outer.path().join("staging");
        fs::create_dir(&staging).unwrap();
        let expected = parse_skill_md(&source).unwrap();
        let downloaded =
            stage_skill(&staging, &source, &expected, None, &test_context(false)).unwrap();
        let temp_parent = downloaded.skill_root.parent().unwrap().to_path_buf();
        assert!(temp_parent.is_dir());

        let instance = Instance::new(StagedSkill::from_downloaded(downloaded, None));
        instance.dispose();

        assert!(instance.is_disposed());
        wait_for_cleanup();
        assert!(!temp_parent.exists());
        instance.dispose();
    }

    #[test]
    fn consumed_commit_moves_staging_into_library_and_rejects_second_take() {
        let outer: tempfile::TempDir = tempfile::tempdir().unwrap();
        let source = outer.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(
            source.join("SKILL.md"),
            "---\nname: demo\ndescription: demo skill\n---\nbody\n",
        )
        .unwrap();
        let repo = CentralRepo::new(outer.path().join("repo"));
        repo.ensure().unwrap();
        let store = Store::open(&repo).unwrap();
        let staging = repo.staging_dir();
        let expected = parse_skill_md(&source).unwrap();
        let record_source = SkillSource::folder(&source);
        let downloaded = stage_skill(
            &staging,
            &source,
            &expected,
            Some(&record_source),
            &test_context(false),
        )
        .unwrap();
        assert!(downloaded.source_baseline.is_none());
        let temp_parent = downloaded.skill_root.parent().unwrap().to_path_buf();

        let instance = Instance::new(StagedSkill::from_downloaded(
            downloaded,
            Some(record_source.clone()),
        ));
        let taken = instance
            .with_mut(StagedSkill::take_downloaded)
            .expect("first take succeeds");
        let outcome = install::commit_prepared(
            &repo,
            &store,
            &taken,
            instance.with(StagedSkill::source),
            None,
            &test_context(false),
            common::progress("installing", false),
        )
        .unwrap();
        drop(taken);

        assert!(!temp_parent.exists());
        assert_eq!(store.list_skills().unwrap().len(), 1);
        assert_eq!(
            outcome.skill.source.unwrap().source_key,
            record_source.source_key
        );
        assert!(
            repo.skill_path(&outcome.skill.root_relpath)
                .unwrap()
                .join("SKILL.md")
                .is_file()
        );

        let second = instance.with_mut(StagedSkill::take_downloaded);
        assert!(second.is_err());
        instance.dispose();
        assert!(instance.is_disposed());
    }

    #[test]
    fn disposing_snapshot_keeps_a_workers_shared_checkout_alive() {
        let snapshot = CoreRepositorySnapshot::for_test(tempfile::tempdir().unwrap());
        let checkout = snapshot.checkout.clone();
        let instance = Instance::new(RepositorySnapshot::new(snapshot, String::new(), Vec::new()));
        let worker = instance.with(RepositorySnapshot::core);
        instance.dispose();
        wait_for_cleanup();
        assert!(checkout.is_dir());
        std::thread::spawn(move || drop(worker)).join().unwrap();
        assert!(!checkout.exists());
    }

    #[test]
    fn shared_source_snapshot_checks_repository_and_reference_for_each_skill() {
        use crate::core::sources::github::input::source;
        use crate::core::sources::skills_sh::marketplace_source;

        let snapshot = RepositorySnapshot::for_source(
            CoreRepositorySnapshot::for_test(tempfile::tempdir().unwrap()),
            marketplace_source("owner/repo", "one").unwrap(),
        );
        let other_skill = marketplace_source("owner/repo", "two").unwrap();
        assert_eq!(
            snapshot
                .validate_source(other_skill.clone())
                .unwrap()
                .source_key,
            other_skill.source_key
        );
        let resolved = source("owner/repo", None, "skills/two").unwrap();
        snapshot.validate_source(resolved).unwrap();
        for other_source in [
            marketplace_source("other/repo", "two").unwrap(),
            source("owner/repo", Some("refs/heads/main"), "skills/two").unwrap(),
        ] {
            assert_eq!(
                snapshot.validate_source(other_source).unwrap_err().code,
                ErrorCode::InvalidInput
            );
        }

        let explicit = RepositorySnapshot::for_source(
            CoreRepositorySnapshot::for_test(tempfile::tempdir().unwrap()),
            source("owner/repo", Some("refs/tags/v1"), "skills/one").unwrap(),
        );
        explicit
            .validate_source(source("owner/repo", Some("refs/tags/v1"), "skills/two").unwrap())
            .unwrap();
        assert!(explicit.validate_source(other_skill).is_err());
    }
}

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tempfile::NamedTempFile;

use super::agents::{common::is_link, paths, registry};
use super::central_repo::CentralRepo;
use super::deploy::{copy, link};
use super::error::{AppError, Result};
use super::model::DeployMode;
use super::naming;
use super::store::Store;

const CONFIG: &str = "storage.json";

#[derive(Default, Serialize, Deserialize)]
struct Location {
    current: Option<PathBuf>,
    pending: Option<PathBuf>,
    // Kept until every managed link has been checked, including after a restart.
    relink_from: Option<PathBuf>,
}

impl Location {
    fn read(base: &Path) -> Result<Self> {
        match fs::read_to_string(base.join(CONFIG)) {
            Ok(json) => Ok(serde_json::from_str(&json)?),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error.into()),
        }
    }

    fn save(&self, base: &Path) -> Result<()> {
        let mut file = NamedTempFile::new_in(base)?;
        serde_json::to_writer(file.as_file_mut(), self)?;
        file.as_file().sync_all()?;
        file.persist(base.join(CONFIG)).map_err(|e| e.error)?;
        Ok(())
    }
}

pub(crate) struct Storage {
    pub repo: CentralRepo,
    pub store: Store,
    pub pending: Option<PathBuf>,
    pub relink_pending: bool,
    pub failure: Option<AppError>,
}

pub(crate) fn schedule(
    base: &Path,
    repo: &CentralRepo,
    store: &Store,
    target: Option<&Path>,
) -> Result<Option<PathBuf>> {
    let mut location = Location::read(base)?;
    if location.relink_from.is_some()
        || !paths::same_path(location.current.as_deref().unwrap_or(base), repo.root())
    {
        return Err(AppError::path_conflict(
            "data directory changed or links are awaiting repair",
        ));
    }
    location.pending = target.map(|path| validate(repo, store, path)).transpose()?;
    location.save(base)?;
    Ok(location.pending)
}

fn validate(repo: &CentralRepo, store: &Store, target: &Path) -> Result<PathBuf> {
    if !target.is_absolute() || !fs::metadata(target)?.is_dir() {
        return Err(AppError::invalid_path("select an existing directory"));
    }
    let target = paths::normalize(&fs::canonicalize(target)?);
    let key = paths::path_key(&target);
    let overlaps = |other: &Path| {
        let path = fs::canonicalize(other).unwrap_or_else(|_| other.to_owned());
        let other = paths::path_key(&path);
        Path::new(&key).starts_with(&other) || Path::new(&other).starts_with(&key)
    };
    let home = paths::home_directory()?;
    if overlaps(repo.root())
        || registry::FIRST_BATCH
            .iter()
            .any(|agent| overlaps(&registry::skills_path(agent, &home)))
        || store
            .agent_records()?
            .iter()
            .any(|agent| overlaps(Path::new(&agent.global_skills_path)))
        || store
            .deploy_targets()?
            .iter()
            .any(|entry| overlaps(Path::new(&entry.root_path)))
    {
        return Err(AppError::path_conflict(
            "data directory overlaps the library or an Agent directory",
        ));
    }
    if fs::read_dir(&target)?.next().transpose()?.is_some() {
        return Err(AppError::invalid_path("data directory must be empty"));
    }
    NamedTempFile::new_in(&target)?.close()?;
    Ok(target)
}

pub(crate) fn open(base: &Path) -> Result<Storage> {
    let mut location = Location::read(base)?;
    let repo = CentralRepo::new(location.current.as_deref().unwrap_or(base));
    if (location.current.is_some() || location.pending.is_some())
        && (!repo.root().is_absolute()
            || !repo.database_path().is_file()
            || !repo.skills_root().is_dir())
    {
        return Err(AppError::invalid_path(format!(
            "data directory unavailable: {}",
            repo.root().display()
        )));
    }
    let store = Store::open(&repo)?;
    let mut storage = Storage {
        repo,
        store,
        pending: location.pending.clone(),
        relink_pending: false,
        failure: None,
    };
    if let Some(target) = &location.pending {
        let result = migrate(base, &storage, target);
        match result {
            Ok((repo, store, saved)) => {
                storage.repo = repo;
                storage.store = store;
                storage.pending = None;
                location = saved;
            }
            Err(error) => storage.failure = Some(error),
        }
    }
    if let Some(previous) = location.relink_from.take()
        && let Err(error) = relink(&storage.store, &CentralRepo::new(previous), &storage.repo)
            .and_then(|()| location.save(base))
    {
        storage.relink_pending = true;
        storage.failure = Some(error);
    }
    Ok(storage)
}

fn migrate(base: &Path, source: &Storage, target: &Path) -> Result<(CentralRepo, Store, Location)> {
    let root = validate(&source.repo, &source.store, target)?;
    if !paths::same_path(target, &root) {
        return Err(AppError::invalid_path("the selected directory has moved"));
    }
    let dest = CentralRepo::new(&root);
    let staged = tempfile::tempdir_in(&root)?;
    let database = NamedTempFile::new_in(&root)?;
    copy::stage(&source.repo.skills_root(), staged.path())?;
    source.store.snapshot(database.path())?;
    database
        .persist_noclobber(dest.database_path())
        .map_err(|e| e.error)?;
    copy::publish(staged.path(), &dest.skills_root())?;
    fs::create_dir(dest.staging_dir())?;
    let store = Store::open(&dest)?;
    let location = Location {
        current: Some(root),
        pending: None,
        relink_from: Some(source.repo.root().to_owned()),
    };
    location.save(base)?;
    Ok((dest, store, location))
}

fn relink(store: &Store, previous: &CentralRepo, repo: &CentralRepo) -> Result<()> {
    for skill in store.list_skills()? {
        for record in store.deployment_records_for_skill(&skill.id)? {
            if record.mode != DeployMode::Link {
                continue;
            }
            naming::validate_manual_name(&record.dir_name)?;
            let entry = Path::new(&record.target_root).join(&record.dir_name);
            let old = previous.skill_path(&skill.root_relpath)?;
            let new = repo.skill_path(&skill.root_relpath)?;
            replace_link(&entry, &old, &new)?;
        }
    }
    Ok(())
}

fn matches_link(entry: &Path, target: &Path) -> Result<bool> {
    match fs::symlink_metadata(entry) {
        Ok(metadata) if is_link(&metadata) => link::points_to(entry, target),
        Ok(_) => Ok(false),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn replace_link(entry: &Path, old: &Path, new: &Path) -> Result<()> {
    let backup = entry.with_file_name(format!(
        ".skills-manager-move-{}",
        entry.file_name().unwrap().to_string_lossy()
    ));
    if matches_link(&backup, old)? {
        if matches_link(entry, new)? {
            return link::remove(&backup);
        }
        if fs::symlink_metadata(entry).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
            fs::rename(&backup, entry)?;
        }
    }
    if !matches_link(entry, old)? {
        return Ok(());
    }
    if fs::symlink_metadata(&backup).is_ok() {
        return Err(AppError::path_conflict(
            "deployment link backup already exists",
        ));
    }
    fs::rename(entry, &backup)?;
    if let Err(error) = link::create(new, entry) {
        fs::rename(&backup, entry)?;
        return Err(error);
    }
    link::remove(&backup)
}

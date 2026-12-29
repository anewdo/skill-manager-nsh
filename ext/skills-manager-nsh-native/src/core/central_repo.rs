use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::OnceLock;

use super::error::{AppError, Result};

type AppDirs = (PathBuf, PathBuf);

static APP_DIRS: OnceLock<AppDirs> = OnceLock::new();

/// Resolves the app's data and cache directories from NSH's engine context.
/// Native calls that hand work to a blocking thread must call this on the
/// engine thread first, since NSH's ambient directories are thread-local.
pub fn capture_app_dirs() -> Result<()> {
    if APP_DIRS.get().is_some() {
        return Ok(());
    }
    // Hosts without a per-app directory (such as the headless test runner) keep
    // the desktop app's own home directory fallback.
    let data_dir = nsh_core::data_dir()
        .or_else(|| dirs::home_dir().map(|home| home.join(".skills-manager-nsh")))
        .ok_or_else(|| AppError::internal("cannot determine the app data directory"))?;
    let cache_dir = nsh_core::cache_dir().unwrap_or_else(|| data_dir.join("cache"));
    let _ = APP_DIRS.set((data_dir, cache_dir));
    Ok(())
}

#[derive(Debug, Clone)]
pub struct CentralRepo {
    root: PathBuf,
    cache_root: PathBuf,
}

impl CentralRepo {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        let root = root.into();
        let cache_root = root.join("cache");
        Self { root, cache_root }
    }

    pub fn default_location() -> Result<Self> {
        capture_app_dirs()?;
        let Some((root, cache_root)) = APP_DIRS.get() else {
            return Err(AppError::internal(
                "cannot determine the app data directory",
            ));
        };
        Ok(Self {
            root: root.clone(),
            cache_root: cache_root.clone(),
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn database_path(&self) -> PathBuf {
        self.root.join("skills-manager.db")
    }

    pub fn skills_root(&self) -> PathBuf {
        self.root.join("skills")
    }

    pub fn git_cache_dir(&self) -> PathBuf {
        self.cache_root.join("git")
    }

    pub fn market_cache_dir(&self) -> PathBuf {
        self.cache_root.join("market")
    }

    pub fn staging_dir(&self) -> PathBuf {
        self.root.join("staging")
    }

    pub fn ensure(&self) -> Result<()> {
        for path in [
            self.root.clone(),
            self.skills_root(),
            self.git_cache_dir(),
            self.market_cache_dir(),
            self.staging_dir(),
        ] {
            fs::create_dir_all(path)?;
        }
        Ok(())
    }

    pub fn skill_path(&self, relative: &str) -> Result<PathBuf> {
        resolve_within(&self.skills_root(), relative)
    }

    pub fn staging_path(&self, relative: &str) -> Result<PathBuf> {
        resolve_within(&self.staging_dir(), relative)
    }

    /// Removes leftover staging entries at startup, before any operation task
    /// can hold a staged artifact or backup there. Returns how many entries
    /// were removed; individual entries that fail to delete are left for the
    /// next startup.
    pub fn sweep_staging_orphans(&self) -> Result<usize> {
        let entries = match fs::read_dir(self.staging_dir()) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
            Err(error) => return Err(error.into()),
        };
        let mut removed = 0;
        for entry in entries {
            let Ok(entry) = entry else {
                continue;
            };
            let path = entry.path();
            let Ok(metadata) = fs::symlink_metadata(&path) else {
                continue;
            };
            let result = if metadata.file_type().is_symlink() || !metadata.is_dir() {
                fs::remove_file(&path)
            } else {
                fs::remove_dir_all(&path)
            };
            if result.is_ok() {
                removed += 1;
            }
        }
        Ok(removed)
    }
}

pub fn resolve_within(base: &Path, relative: &str) -> Result<PathBuf> {
    if relative.is_empty() {
        return Err(AppError::unsafe_path("relative path cannot be empty"));
    }

    if relative
        .split(['/', '\\'])
        .any(|segment| segment == "." || segment == "..")
    {
        return Err(AppError::unsafe_path(format!(
            "unsafe relative path: {relative}"
        )));
    }

    let path = Path::new(relative);
    let mut names = Vec::new();
    for component in path.components() {
        match component {
            Component::Normal(name) => names.push(name),
            Component::CurDir
            | Component::ParentDir
            | Component::RootDir
            | Component::Prefix(_) => {
                return Err(AppError::unsafe_path(format!(
                    "unsafe relative path: {relative}"
                )));
            }
        }
    }

    if names.is_empty() {
        return Err(AppError::unsafe_path("relative path cannot be empty"));
    }

    let mut resolved = base.to_path_buf();
    for name in names {
        resolved.push(name);
        match fs::symlink_metadata(&resolved) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(AppError::unsafe_path(format!(
                    "symbolic links are not allowed: {}",
                    resolved.display()
                )));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::test_support::TempDir;

    #[test]
    fn creates_only_the_independent_repository_layout() {
        let temp = TempDir::new();
        let sentinel = temp.path().join(".skills-manager");
        fs::write(&sentinel, b"do not touch").unwrap();
        let repo = CentralRepo::new(temp.path().join(".skills-manager-nsh"));

        repo.ensure().unwrap();

        assert!(repo.database_path().ends_with("skills-manager.db"));
        assert!(repo.skills_root().is_dir());
        assert!(repo.git_cache_dir().is_dir());
        assert!(repo.market_cache_dir().is_dir());
        assert!(repo.staging_dir().is_dir());
        assert!(!repo.root().join("logs").exists());
        assert!(!repo.root().join("trash").exists());
        assert_eq!(fs::read(sentinel).unwrap(), b"do not touch");
    }

    #[test]
    fn rejects_absolute_and_traversing_paths() {
        let temp = TempDir::new();
        for path in ["../escape", "a/../../escape", ".", "a/./b", "/absolute"] {
            assert!(
                resolve_within(temp.path(), path).is_err(),
                "accepted {path}"
            );
        }
        #[cfg(windows)]
        assert!(resolve_within(temp.path(), r"C:\absolute").is_err());
    }

    #[test]
    fn resolves_normal_nested_paths() {
        let temp = TempDir::new();
        let path = resolve_within(temp.path(), "@owner/repo/skill").unwrap();
        assert_eq!(path, temp.path().join("@owner/repo/skill"));
    }

    #[test]
    fn staging_orphan_sweep_removes_only_staging_children() {
        let temp = TempDir::new();
        let repo = CentralRepo::new(temp.path().join("repo"));
        assert_eq!(repo.sweep_staging_orphans().unwrap(), 0);
        repo.ensure().unwrap();
        fs::create_dir_all(repo.staging_path("delete-1").unwrap().join("skill")).unwrap();
        fs::create_dir_all(repo.staging_path("local-import-1").unwrap()).unwrap();
        fs::write(repo.staging_path("stray-file").unwrap(), b"tmp").unwrap();
        let library_file = repo.skills_root().join("keep.txt");
        fs::write(&library_file, b"keep").unwrap();

        assert_eq!(repo.sweep_staging_orphans().unwrap(), 3);
        assert_eq!(fs::read_dir(repo.staging_dir()).unwrap().count(), 0);
        assert!(library_file.is_file());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_ancestors() {
        let temp = TempDir::new();
        let outside = TempDir::new();
        std::os::unix::fs::symlink(outside.path(), temp.path().join("linked")).unwrap();

        let error = resolve_within(temp.path(), "linked/skill").unwrap_err();
        assert_eq!(error.code, super::super::error::ErrorCode::UnsafePath);
    }
}

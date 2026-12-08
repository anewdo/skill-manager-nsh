use std::fs;
use std::path::Path;
use std::thread;
use std::time::{Duration, Instant};

use super::model::{OperationSnapshot, OperationState};
use super::operations::OperationQueue;

/// Temporary directory for tests whose removal is prepared before it is
/// retried: git writes read-only object files, which Windows refuses to delete,
/// and concurrent removals can leave entries briefly visible after the first
/// pass.
pub(crate) struct TempDir {
    inner: Option<tempfile::TempDir>,
}

impl TempDir {
    pub(crate) fn new() -> Self {
        Self::adopt(tempfile::tempdir().expect("create a temporary directory"))
    }

    pub(crate) fn in_dir(base: &Path, prefix: &str) -> Self {
        Self::adopt(
            tempfile::Builder::new()
                .prefix(prefix)
                .tempdir_in(base)
                .expect("create a temporary directory"),
        )
    }

    pub(crate) fn path(&self) -> &Path {
        self.inner
            .as_ref()
            .expect("temporary directory is present")
            .path()
    }

    fn adopt(inner: tempfile::TempDir) -> Self {
        Self { inner: Some(inner) }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let Some(inner) = self.inner.take() else {
            return;
        };
        let path = inner.path().to_path_buf();
        #[cfg(windows)]
        clear_read_only(&path);
        if inner.close().is_ok() {
            return;
        }
        for _ in 0..25 {
            thread::sleep(Duration::from_millis(100));
            if fs::remove_dir_all(&path).is_ok() || !path.exists() {
                return;
            }
        }
    }
}

#[cfg(windows)]
#[allow(clippy::permissions_set_readonly_false)]
fn clear_read_only(path: &Path) {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return;
    };
    if metadata.file_type().is_symlink() {
        return;
    }
    if metadata.is_dir()
        && let Ok(entries) = fs::read_dir(path)
    {
        for entry in entries.flatten() {
            clear_read_only(&entry.path());
        }
    }
    if metadata.permissions().readonly() {
        let mut permissions = metadata.permissions();
        permissions.set_readonly(false);
        let _ = fs::set_permissions(path, permissions);
    }
}

pub(crate) fn wait_terminal(queue: &OperationQueue, id: &str) -> OperationSnapshot {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(snapshot) = queue.snapshot(id)
            && matches!(
                snapshot.state,
                OperationState::Succeeded | OperationState::Failed | OperationState::Cancelled
            )
        {
            return snapshot;
        }
        assert!(Instant::now() < deadline, "operation {id} did not finish");
        thread::sleep(Duration::from_millis(2));
    }
}

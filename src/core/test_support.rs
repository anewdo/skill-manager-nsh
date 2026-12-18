use std::fs;
use std::path::Path;
use std::sync::{Arc, mpsc};
use std::thread;
use std::time::Duration;

use super::error::{AppError, Result};
use super::model::OperationKind;
use super::operations::{JobEventSink, OperationContext, OperationQueue};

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

pub(crate) fn silent_sink() -> JobEventSink {
    Arc::new(|_| {})
}

pub(crate) fn run_blocking<T: Send + 'static>(
    queue: &OperationQueue,
    kind: OperationKind,
    id: String,
    sink: JobEventSink,
    job: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> Result<T> {
    let (sender, receiver) = mpsc::channel();
    queue.submit(kind, id, sink, job, move |result| {
        let _ = sender.send(result);
    })?;
    receiver
        .recv()
        .map_err(|_| AppError::internal("operation worker stopped"))?
}

pub(crate) fn run_job<T: Send + 'static>(
    queue: &OperationQueue,
    kind: OperationKind,
    job: impl FnOnce(OperationContext) -> Result<T> + Send + 'static,
) -> Result<T> {
    run_blocking(
        queue,
        kind,
        uuid::Uuid::new_v4().to_string(),
        silent_sink(),
        job,
    )
}

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use chrono::Utc;

use super::error::AppError;

static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Sets the directory that receives application logs. Call once during startup.
pub fn init(directory: PathBuf) {
    let _ = LOG_DIR.set(directory);
}

/// Appends one diagnostic line; logging failures are ignored so they never
/// interrupt the operation being recorded.
pub fn write(category: &str, message: &str) {
    let Some(directory) = LOG_DIR.get() else {
        return;
    };
    write_to(directory, category, message);
}

/// Records a failed operation with its subject, path and structured error.
pub fn failure(category: &str, subject: &str, path: &str, error: &AppError) {
    let detail = serde_json::to_string(error).unwrap_or_else(|_| error.to_string());
    write(
        category,
        &format!("failed subject={subject:?} path={path:?} error={detail}"),
    );
}

fn write_to(directory: &Path, category: &str, message: &str) {
    if fs::create_dir_all(directory).is_err() {
        return;
    }
    let Ok(mut file) = OpenOptions::new()
        .create(true)
        .append(true)
        .open(directory.join("app.log"))
    else {
        return;
    };
    let line = format!("{} [{category}] {message}\n", Utc::now().to_rfc3339());
    let _ = file.write_all(line.as_bytes());
}

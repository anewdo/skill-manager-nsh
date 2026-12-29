use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;

use walkdir::WalkDir;

use super::common::{
    MAX_ENTRIES, MAX_SKILL_BYTES, check_ancestors, check_file_type, include_entry, open_regular,
    read_metadata,
};
use crate::core::deploy::baseline;
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::metadata::{SkillCandidate, SkillMetadata, relative_path};
use crate::core::skill_path::safe_relative_path;
use crate::core::sources::common::{DownloadObserver, DownloadProgress, DownloadedSkill};

pub(crate) fn stage_skill(
    staging_dir: &Path,
    source_root: &Path,
    expected: &SkillMetadata,
    context: &dyn DownloadObserver,
) -> Result<DownloadedSkill> {
    stage_tree(staging_dir, source_root, expected, context, true, false)
}

/// Stages a Git snapshot checkout: the tree already came from Git objects and
/// `source_baseline` is only consumed by local takeover, so skip the two full
/// source directory hashes and report copy progress instead.
pub(crate) fn stage_git_checkout(
    staging_dir: &Path,
    source_root: &Path,
    expected: &SkillMetadata,
    context: &dyn DownloadObserver,
) -> Result<DownloadedSkill> {
    stage_tree(staging_dir, source_root, expected, context, false, true)
}

fn stage_tree(
    staging_dir: &Path,
    source_root: &Path,
    expected: &SkillMetadata,
    context: &dyn DownloadObserver,
    verify_source_baseline: bool,
    report_progress: bool,
) -> Result<DownloadedSkill> {
    check_ancestors(source_root)?;
    if !fs::symlink_metadata(source_root)?.is_dir() {
        return Err(AppError::unsafe_path(
            "candidate root must be a real directory",
        ));
    }
    if staging_dir
        .canonicalize()?
        .starts_with(source_root.canonicalize()?)
    {
        return Err(AppError::unsafe_path(
            "candidate contains the application's staging directory",
        ));
    }
    let source_baseline = if verify_source_baseline {
        Some(baseline::compute(source_root)?)
    } else {
        None
    };
    let total_entries = if report_progress {
        Some(
            WalkDir::new(source_root)
                .follow_links(false)
                .into_iter()
                .filter_entry(include_entry)
                .count() as u64,
        )
    } else {
        None
    };
    let temp = tempfile::Builder::new()
        .prefix("local-import-")
        .tempdir_in(staging_dir)?;
    let root = temp.path().join("skill");
    fs::create_dir(&root)?;
    let walker = WalkDir::new(source_root)
        .follow_links(false)
        .into_iter()
        .filter_entry(include_entry);
    let mut remaining = MAX_SKILL_BYTES;
    for (count, entry) in walker.enumerate() {
        context.check_cancelled()?;
        if report_progress && (count % 128 == 0 || total_entries == Some(count as u64 + 1)) {
            context.report(DownloadProgress {
                current: count as u64,
                total: total_entries,
                bytes: None,
                bytes_total: None,
                detail: Some("staging files".to_string()),
            })?;
        }
        if count > MAX_ENTRIES {
            return Err(AppError::invalid_input(format!(
                "skill contains more than {MAX_ENTRIES} entries"
            )));
        }
        let entry = entry.map_err(|error| AppError::new(ErrorCode::Io, error.to_string()))?;
        check_ancestors(entry.path())?;
        let metadata = fs::symlink_metadata(entry.path())?;
        check_file_type(&metadata, entry.path())?;
        if entry.depth() == 0 {
            continue;
        }
        let relative = relative_path(source_root, entry.path())?;
        let target = root.join(safe_relative_path(&relative)?);
        if metadata.is_dir() {
            fs::create_dir_all(target)?;
        } else {
            let mut input = open_regular(entry.path())?;
            let mut output = OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)?;
            let mut buffer = [0u8; 64 * 1024];
            loop {
                context.check_cancelled()?;
                let read = input.read(&mut buffer)?;
                if read == 0 {
                    break;
                }
                if read as u64 > remaining {
                    return Err(AppError::new(
                        ErrorCode::InvalidSkill,
                        "skill exceeds the 100 MiB size limit",
                    )
                    .with_details(serde_json::json!({
                        "reason": "skill_too_large",
                        "limit": MAX_SKILL_BYTES,
                    })));
                }
                output.write_all(&buffer[..read])?;
                remaining -= read as u64;
            }
        }
    }
    let metadata = read_metadata(&root)?;
    if &metadata != expected {
        return Err(AppError::new(
            ErrorCode::Conflict,
            "candidate metadata changed; rescan and select again",
        )
        .with_details(serde_json::json!({ "path": source_root.display().to_string(), "rescanRequired": true })));
    }
    if let Some(expected_baseline) = &source_baseline
        && baseline::compute(source_root)? != expected_baseline.as_str()
    {
        return Err(AppError::new(
            ErrorCode::Conflict,
            "candidate files changed while staging; rescan and select again",
        )
        .with_details(serde_json::json!({ "path": source_root.display().to_string(), "rescanRequired": true })));
    }
    if report_progress {
        context.report(DownloadProgress {
            current: total_entries.unwrap_or(0),
            total: total_entries,
            bytes: None,
            bytes_total: None,
            detail: Some("staging files".to_string()),
        })?;
    }
    let base = temp.path().to_path_buf();
    let mut downloaded = DownloadedSkill::from_candidate(
        temp,
        &base,
        SkillCandidate {
            root,
            relative_root: "skill".into(),
            metadata,
        },
        None,
        None,
    )?;
    downloaded.source_baseline = source_baseline;
    Ok(downloaded)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::core::sources::common::DownloadProgress;

    #[derive(Default)]
    struct RecordingObserver {
        reports: Mutex<Vec<DownloadProgress>>,
    }

    impl DownloadObserver for RecordingObserver {
        fn check_cancelled(&self) -> crate::core::error::Result<()> {
            Ok(())
        }

        fn report(&self, progress: DownloadProgress) -> crate::core::error::Result<()> {
            self.reports.lock().unwrap().push(progress);
            Ok(())
        }
    }

    #[test]
    fn git_checkout_staging_skips_source_baseline_and_reports_progress() {
        let source = crate::core::test_support::TempDir::new();
        let staging = crate::core::test_support::TempDir::new();
        fs::create_dir_all(source.path().join("assets")).unwrap();
        fs::write(
            source.path().join("SKILL.md"),
            "---\nname: demo\ndescription: demo skill\n---\nbody\n",
        )
        .unwrap();
        for index in 0..300 {
            fs::write(
                source.path().join(format!("assets/a{index}.svg")),
                format!("<svg>{index}</svg>"),
            )
            .unwrap();
        }
        let expected = crate::core::metadata::parse_skill_md(source.path()).unwrap();
        let observer = RecordingObserver::default();

        let staged =
            stage_git_checkout(staging.path(), source.path(), &expected, &observer).unwrap();

        assert!(staged.source_baseline.is_none());
        assert!(staged.skill_root.join("assets/a299.svg").is_file());
        assert!(source.path().join("assets/a299.svg").is_file());
        let reports = observer.reports.lock().unwrap();
        assert!(reports.len() >= 3);
        assert!(
            reports
                .iter()
                .all(|r| r.detail.as_deref() == Some("staging files"))
        );
        assert!(reports.iter().any(|r| r.total == Some(303)));
    }
}

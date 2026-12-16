use super::common::{
    DiscoveryIssue, ImportStatus, LocalDiscovery, LocalImportItem, LocalSource, LocalSourceKind,
};
use crate::core::log;

const CATEGORY: &str = "local-import";

pub(super) fn discovery(action: &str, discovery: &LocalDiscovery) {
    for source in &discovery.sources {
        source_entry(action, source);
    }
    for issue in &discovery.issues {
        issue_entry(action, issue);
    }
}

pub(super) fn import_item(item: &LocalImportItem) {
    log::write(
        CATEGORY,
        &format!(
            "item status={} subject={:?} path={:?}",
            status_label(item.status),
            item.name,
            item.path
        ),
    );
    if let Some(error) = &item.error {
        log::failure(CATEGORY, &item.name, &item.path, error);
    }
}

fn source_entry(action: &str, source: &LocalSource) {
    log::write(
        CATEGORY,
        &format!(
            "{action} source kind={} status={} candidates={} path={:?}",
            kind_label(source.kind),
            source.status,
            source.candidate_count,
            source.path
        ),
    );
}

fn issue_entry(action: &str, issue: &DiscoveryIssue) {
    log::failure(
        CATEGORY,
        &format!("{action}-discovery"),
        &issue.path,
        &issue.error,
    );
}

fn kind_label(kind: LocalSourceKind) -> &'static str {
    match kind {
        LocalSourceKind::Folder => "folder",
        LocalSourceKind::Zip => "zip",
        LocalSourceKind::Agent => "agent",
    }
}

fn status_label(status: ImportStatus) -> &'static str {
    match status {
        ImportStatus::Added => "added",
        ImportStatus::Existing => "existing",
        ImportStatus::Updated => "updated",
        ImportStatus::Failed => "failed",
        ImportStatus::Cancelled => "cancelled",
    }
}

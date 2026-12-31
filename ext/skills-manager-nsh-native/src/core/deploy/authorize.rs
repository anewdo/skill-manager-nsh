use std::path::Path;

use crate::core::agents::paths;
use crate::core::directory_scan;

/// What the target name holds, judged without following a link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EntryState {
    /// The name is genuinely absent; no other read error counts as this.
    Missing,
    LinkToSkill,
    LinkElsewhere {
        detail: String,
    },
    DanglingLink {
        detail: String,
    },
    RealDirectory,
    File,
    Special,
    Unreadable {
        message: String,
    },
}

/// Classifies one deployment name under a Skills root.
///
/// 没有库路径时，有效链接归为外部链接；失效与读取失败仍按磁盘事实区分。
pub fn classify(path: &Path, skill_root: Option<&Path>) -> EntryState {
    let info = directory_scan::inspect_entry(path);
    if let Some(message) = info.error {
        return EntryState::Unreadable { message };
    }
    if !info.exists {
        return EntryState::Missing;
    }
    if info.is_link {
        let detail = info
            .link_target
            .as_deref()
            .unwrap_or_else(|| {
                info.link_error
                    .as_deref()
                    .unwrap_or("the link target could not be read")
            })
            .to_owned();
        if let Some(message) = info.target_error {
            return EntryState::Unreadable { message };
        }
        if !info.target_exists {
            return EntryState::DanglingLink { detail };
        }
        let Some(source) = skill_root.filter(|_| info.target_is_dir) else {
            return EntryState::LinkElsewhere { detail };
        };
        let source_info = directory_scan::inspect(source);
        let points = match (info.canonical, source_info.canonical) {
            (Some(target), Some(source)) => {
                paths::same_path(Path::new(&target), Path::new(&source))
            }
            _ => match info.link_target {
                Some(target) => paths::same_path(Path::new(&target), source),
                None => {
                    return EntryState::Unreadable {
                        message: info.link_error.or(info.canonical_error).unwrap_or(detail),
                    };
                }
            },
        };
        return if points {
            EntryState::LinkToSkill
        } else {
            EntryState::LinkElsewhere { detail }
        };
    }
    if info.is_dir {
        EntryState::RealDirectory
    } else if info.is_file {
        EntryState::File
    } else {
        EntryState::Special
    }
}
/// The structured reason a blocked entry shows, with the path worth naming.
pub fn blocked_reason(state: &EntryState) -> (&'static str, Option<String>) {
    match state {
        EntryState::Missing => ("", None),
        EntryState::LinkToSkill => ("name_conflict", Some("link".to_owned())),
        EntryState::LinkElsewhere { detail } => ("foreign_link", Some(detail.clone())),
        EntryState::DanglingLink { detail } => ("dangling_link", Some(detail.clone())),
        EntryState::RealDirectory => ("name_conflict", None),
        EntryState::File => ("file_conflict", None),
        EntryState::Special => ("special_file", None),
        EntryState::Unreadable { message } => ("unreadable", Some(message.clone())),
    }
}

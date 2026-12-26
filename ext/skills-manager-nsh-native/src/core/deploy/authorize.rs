use std::fs;
use std::io;
use std::path::Path;

use crate::core::agents::common::is_link;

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
/// A missing `skill_root` (the library files are gone) judges a link as
/// foreign without trying to resolve it.
pub fn classify(path: &Path, skill_root: Option<&Path>) -> EntryState {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return EntryState::Missing,
        Err(error) => {
            return EntryState::Unreadable {
                message: error.to_string(),
            };
        }
    };

    if is_link(&metadata) {
        let detail = super::link::read_target(path)
            .unwrap_or_else(|| "the link target could not be read".to_owned());
        let Some(skill_root) = skill_root else {
            return EntryState::LinkElsewhere { detail };
        };
        return match fs::metadata(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                EntryState::DanglingLink { detail }
            }
            Err(error) => EntryState::Unreadable {
                message: error.to_string(),
            },
            Ok(_) => match super::link::points_to(path, skill_root) {
                Ok(true) => EntryState::LinkToSkill,
                Ok(false) => EntryState::LinkElsewhere { detail },
                Err(error) => EntryState::Unreadable {
                    message: error.to_string(),
                },
            },
        };
    }

    if metadata.is_dir() {
        EntryState::RealDirectory
    } else if metadata.is_file() {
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

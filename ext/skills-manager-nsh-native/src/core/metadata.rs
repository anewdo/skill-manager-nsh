use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use nsh_core::prelude::JsObject;
use serde::{Deserialize, Serialize};
use walkdir::WalkDir;

use super::error::{AppError, ErrorCode, Result};
use crate::core::local_import::common::{MAX_SKILL_MD_BYTES, read_limited};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsObject)]
pub struct SkillMetadata {
    pub name: String,
    pub description: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillCandidate {
    pub root: PathBuf,
    pub relative_root: String,
    pub metadata: SkillMetadata,
}

#[derive(Debug, Clone)]
pub struct DiscoveryIssue {
    pub relative_root: String,
    pub error: AppError,
}

#[derive(Debug, Clone)]
pub struct SkillDiscovery {
    pub candidates: Vec<SkillCandidate>,
    pub issues: Vec<DiscoveryIssue>,
}

#[derive(Deserialize)]
struct Frontmatter {
    name: Option<String>,
    description: Option<String>,
}

pub fn parse_skill_md(skill_root: &Path) -> Result<SkillMetadata> {
    let path = skill_root.join("SKILL.md");
    let bytes = read_limited(&path, MAX_SKILL_MD_BYTES, "skill_md_too_large")?;
    let content = String::from_utf8(bytes).map_err(|error| {
        AppError::new(
            ErrorCode::InvalidSkill,
            format!("{} is not UTF-8: {error}", path.display()),
        )
        .with_details(serde_json::json!({ "reason": "not_utf8" }))
    })?;
    parse_skill_md_content(&content, &path.display().to_string())
}

/// Reads a UTF-8 text file through `open_regular` in one bounded `take` pass.
/// Returns `Ok(None)` when the target is missing or not a regular file.
pub fn read_limited_text_file(path: &Path, limit: u64) -> Result<Option<String>> {
    let resolved = match fs::canonicalize(path) {
        Ok(resolved) => resolved,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(AppError::from(error)),
    };
    if !fs::metadata(&resolved)?.is_file() {
        return Ok(None);
    }
    let bytes = read_limited(&resolved, limit, "skill_md_too_large")?;
    String::from_utf8(bytes).map(Some).map_err(|_| {
        AppError::new(ErrorCode::InvalidSkill, "file is not valid UTF-8")
            .with_details(serde_json::json!({ "reason": "not_utf8" }))
    })
}

pub fn parse_skill_md_content(content: &str, label: &str) -> Result<SkillMetadata> {
    if content.len() > MAX_SKILL_MD_BYTES as usize {
        return Err(AppError::new(
            ErrorCode::InvalidSkill,
            format!("{label} exceeds the {MAX_SKILL_MD_BYTES} byte limit"),
        )
        .with_details(serde_json::json!({
            "reason": "skill_md_too_large",
            "limit": MAX_SKILL_MD_BYTES,
        })));
    }
    let yaml = frontmatter(content).ok_or_else(|| {
        AppError::new(
            ErrorCode::InvalidSkill,
            format!("{label} has no complete YAML frontmatter"),
        )
        .with_details(serde_json::json!({ "reason": "missing_frontmatter" }))
    })?;
    let frontmatter: Frontmatter = serde_yaml::from_str(yaml).map_err(|error| {
        AppError::new(
            ErrorCode::InvalidSkill,
            format!("{label} has invalid YAML frontmatter: {error}"),
        )
        .with_details(serde_json::json!({ "reason": "invalid_frontmatter" }))
    })?;
    let name = frontmatter.name.unwrap_or_default().trim().to_owned();
    let description = frontmatter
        .description
        .unwrap_or_default()
        .trim()
        .to_owned();
    validate_name(&name)?;
    if description.is_empty() {
        return Err(
            AppError::new(ErrorCode::InvalidSkill, "SKILL.md description is required")
                .with_details(serde_json::json!({ "reason": "missing_description" })),
        );
    }
    if description.chars().count() > 1024 {
        return Err(AppError::new(
            ErrorCode::InvalidSkill,
            "SKILL.md description exceeds 1024 characters",
        )
        .with_details(serde_json::json!({ "reason": "description_too_long" })));
    }
    Ok(SkillMetadata { name, description })
}

pub fn discover_candidates(root: &Path) -> Result<SkillDiscovery> {
    let metadata = fs::symlink_metadata(root)?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err(AppError::unsafe_path(format!(
            "Skill discovery root must be a real directory: {}",
            root.display()
        )));
    }

    let mut candidates = Vec::new();
    let mut issues = Vec::new();
    let walker = WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_entry(|entry| entry.depth() == 0 || entry.file_name().to_string_lossy() != ".git");
    for entry in walker {
        let entry = entry.map_err(|error| AppError::new(ErrorCode::Io, error.to_string()))?;
        let file_type = entry.file_type();
        if file_type.is_symlink() {
            return Err(AppError::unsafe_path(format!(
                "symbolic links are not allowed: {}",
                entry.path().display()
            )));
        }
        if !file_type.is_dir() && !file_type.is_file() {
            return Err(AppError::unsafe_path(format!(
                "special files are not allowed: {}",
                entry.path().display()
            )));
        }
        if !file_type.is_file() || entry.file_name().to_string_lossy() != "SKILL.md" {
            continue;
        }
        let Some(skill_root) = entry.path().parent() else {
            continue;
        };
        let relative_root = relative_path(root, skill_root)?;
        match parse_skill_md(skill_root) {
            Ok(metadata) => candidates.push(SkillCandidate {
                root: skill_root.to_path_buf(),
                relative_root,
                metadata,
            }),
            Err(error) => issues.push(DiscoveryIssue {
                relative_root,
                error,
            }),
        }
    }
    candidates.sort_by(|left, right| left.relative_root.cmp(&right.relative_root));
    issues.sort_by(|left, right| left.relative_root.cmp(&right.relative_root));
    Ok(SkillDiscovery { candidates, issues })
}

pub fn discover_single(root: &Path) -> Result<SkillCandidate> {
    let discovery = discover_candidates(root)?;
    match discovery.candidates.len() {
        0 => {
            if let Some(issue) = discovery.issues.into_iter().next() {
                return Err(issue.error);
            }
            Err(AppError::new(
                ErrorCode::InvalidSkill,
                format!("no valid SKILL.md candidate under {}", root.display()),
            ))
        }
        1 => Ok(discovery.candidates.into_iter().next().unwrap()),
        _ => Err(AppError::new(
            ErrorCode::AmbiguousSkill,
            "multiple valid SKILL.md candidates found",
        )
        .with_details(serde_json::json!({
            "candidates": discovery.candidates.iter().map(|candidate| &candidate.relative_root).collect::<Vec<_>>()
        }))),
    }
}

fn frontmatter(content: &str) -> Option<&str> {
    if content.lines().next()?.trim_end() != "---" {
        return None;
    }
    let start = content.find('\n')? + 1;
    let remainder = &content[start..];
    let mut offset = 0;
    for line in remainder.split_inclusive('\n') {
        if line.trim_end().is_empty() {
            offset += line.len();
            continue;
        }
        if line.trim_end() == "---" {
            return Some(&remainder[..offset]);
        }
        offset += line.len();
    }
    if remainder[offset..].trim_end() == "---" {
        return Some(&remainder[..offset]);
    }
    None
}

fn validate_name(name: &str) -> Result<()> {
    let length = name.chars().count();
    let valid = (1..=64).contains(&length)
        && name.chars().all(|character| {
            character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-'
        })
        && name
            .chars()
            .next()
            .is_some_and(|character| character.is_ascii_alphanumeric())
        && name
            .chars()
            .last()
            .is_some_and(|character| character.is_ascii_alphanumeric())
        && !name.contains("--");
    if valid {
        Ok(())
    } else {
        Err(AppError::new(
            ErrorCode::InvalidSkill,
            "SKILL.md name must be 1-64 lowercase alphanumeric characters or single hyphens",
        )
        .with_details(serde_json::json!({ "reason": "invalid_name" })))
    }
}

pub(crate) fn relative_path(root: &Path, path: &Path) -> Result<String> {
    let relative = path
        .strip_prefix(root)
        .map_err(|error| AppError::unsafe_path(error.to_string()))?;
    if relative.as_os_str().is_empty() {
        return Ok(".".to_owned());
    }
    let mut parts = Vec::new();
    for component in relative.components() {
        match component {
            Component::Normal(part) => parts.push(
                part.to_str()
                    .ok_or_else(|| AppError::unsafe_path("Skill path is not valid UTF-8"))?,
            ),
            _ => {
                return Err(AppError::unsafe_path(
                    "Skill path escapes its discovery root",
                ));
            }
        }
    }
    Ok(parts.join("/"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::test_support::TempDir;

    fn write_skill(root: &Path, name: &str) {
        fs::create_dir_all(root).unwrap();
        fs::write(
            root.join("SKILL.md"),
            format!("---\nname: {name}\ndescription: A useful skill\n---\n# Body\n"),
        )
        .unwrap();
    }

    #[test]
    fn parses_required_frontmatter_without_requiring_resource_directories() {
        let temp = TempDir::new();
        write_skill(temp.path(), "directory-independent-name");

        let metadata = parse_skill_md(temp.path()).unwrap();
        assert_eq!(metadata.name, "directory-independent-name");
        assert_eq!(metadata.description, "A useful skill");
        assert!(!temp.path().join("scripts").exists());
    }

    #[test]
    fn rejects_missing_or_malformed_required_fields() {
        let temp = TempDir::new();
        for content in [
            "# No frontmatter",
            "---\nname: valid-name\n---\n",
            "---\ndescription: Missing name\n---\n",
            "---\nname: Invalid_Name\ndescription: Invalid name\n---\n",
            "---\nname: double--hyphen\ndescription: Invalid name\n---\n",
        ] {
            fs::write(temp.path().join("SKILL.md"), content).unwrap();
            assert!(parse_skill_md(temp.path()).is_err(), "accepted {content}");
        }
    }

    #[test]
    fn discovers_valid_nested_candidates_and_reports_invalid_ones_as_issues() {
        let temp = TempDir::new();
        write_skill(&temp.path().join("z/last"), "last-skill");
        write_skill(&temp.path().join("a/first"), "first-skill");
        fs::create_dir_all(temp.path().join("invalid")).unwrap();
        fs::write(temp.path().join("invalid/SKILL.md"), "invalid").unwrap();

        let discovery = discover_candidates(temp.path()).unwrap();
        let names: Vec<_> = discovery
            .candidates
            .iter()
            .map(|candidate| candidate.relative_root.as_str())
            .collect();
        assert_eq!(names, ["a/first", "z/last"]);
        assert_eq!(discovery.issues.len(), 1);
        assert_eq!(discovery.issues[0].relative_root, "invalid");
        assert_eq!(discovery.issues[0].error.code, ErrorCode::InvalidSkill);
    }

    #[test]
    fn frontmatter_parser_table_covers_types_multiline_escapes_and_size_limit() {
        struct Case {
            label: &'static str,
            content: String,
            expected: Option<(&'static str, String)>,
        }
        let cases = [
            Case {
                label: "null name",
                content: "---\nname: null\ndescription: ok\n---\n".to_owned(),
                expected: None,
            },
            Case {
                label: "sequence description",
                content: "---\nname: demo\ndescription: [x]\n---\n".to_owned(),
                expected: None,
            },
            Case {
                label: "literal block scalar",
                content: "---\nname: demo\ndescription: |\n  first line\n  second line\n---\n"
                    .to_owned(),
                expected: Some(("demo", "first line\nsecond line".to_owned())),
            },
            Case {
                label: "folded block scalar",
                content: "---\nname: demo\ndescription: >-\n  first line\n  second line\n---\n"
                    .to_owned(),
                expected: Some(("demo", "first line second line".to_owned())),
            },
            Case {
                label: "hex escape",
                content: "---\nname: \"\\x61bc\"\ndescription: \"\\x41 description\"\n---\n"
                    .to_owned(),
                expected: Some(("abc", "A description".to_owned())),
            },
            Case {
                label: "missing frontmatter",
                content: "# no frontmatter\n".to_owned(),
                expected: None,
            },
        ];
        for case in cases {
            let result = parse_skill_md_content(&case.content, case.label);
            match case.expected {
                Some((name, description)) => {
                    let metadata = result.unwrap_or_else(|error| panic!("{}: {error}", case.label));
                    assert_eq!(metadata.name, name, "{}", case.label);
                    assert_eq!(metadata.description, description, "{}", case.label);
                }
                None => {
                    let error = result.expect_err(case.label);
                    assert_eq!(error.code, ErrorCode::InvalidSkill, "{}", case.label);
                }
            }
        }

        let oversized = format!(
            "---\nname: demo\ndescription: {}\n---\n",
            "x".repeat(1024 * 1024)
        );
        let error = parse_skill_md_content(&oversized, "oversized string").unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidSkill);
        assert_eq!(error.details.unwrap()["reason"], "skill_md_too_large");

        let temp = TempDir::new();
        fs::write(temp.path().join("SKILL.md"), oversized.as_bytes()).unwrap();
        let error = parse_skill_md(temp.path()).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidSkill);
        assert_eq!(error.details.unwrap()["reason"], "skill_md_too_large");
        let error =
            read_limited_text_file(&temp.path().join("SKILL.md"), MAX_SKILL_MD_BYTES).unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidSkill);
        assert_eq!(error.details.unwrap()["reason"], "skill_md_too_large");
    }

    #[test]
    fn single_candidate_reports_empty_and_ambiguous_results() {
        let empty = TempDir::new();
        assert_eq!(
            discover_single(empty.path()).unwrap_err().code,
            ErrorCode::InvalidSkill
        );

        write_skill(&empty.path().join("one"), "one");
        write_skill(&empty.path().join("two"), "two");
        let error = discover_single(empty.path()).unwrap_err();
        assert_eq!(error.code, ErrorCode::AmbiguousSkill);
        assert_eq!(
            error.details.unwrap()["candidates"],
            serde_json::json!(["one", "two"])
        );
    }

    #[test]
    fn limited_text_file_reads_once_and_rejects_missing_dirs_and_oversized() {
        let temp = TempDir::new();
        let missing = read_limited_text_file(&temp.path().join("SKILL.md"), 1024).unwrap();
        assert_eq!(missing, None);
        assert_eq!(
            read_limited_text_file(temp.path(), 1024).unwrap(),
            None,
            "directory must return None"
        );

        let manifest = temp.path().join("SKILL.md");
        fs::write(&manifest, b"hello utf8").unwrap();
        assert_eq!(
            read_limited_text_file(&manifest, 1024).unwrap(),
            Some("hello utf8".to_owned())
        );
        assert_eq!(
            read_limited_text_file(&manifest, 4).unwrap_err().code,
            ErrorCode::InvalidSkill
        );
        fs::write(&manifest, [0xff, 0xfe]).unwrap();
        assert_eq!(
            read_limited_text_file(&manifest, 1024).unwrap_err().code,
            ErrorCode::InvalidSkill
        );
    }

    #[cfg(unix)]
    #[test]
    fn discovery_rejects_symbolic_links() {
        let temp = TempDir::new();
        let outside = TempDir::new();
        std::os::unix::fs::symlink(outside.path(), temp.path().join("linked")).unwrap();

        assert_eq!(
            discover_candidates(temp.path()).unwrap_err().code,
            ErrorCode::UnsafePath
        );
    }
}

use crate::core::error::{AppError, Result};
use crate::core::model::{SkillSource, SourceType};

pub fn marketplace_source(source: &str, skill_id: &str) -> Result<SkillSource> {
    let source = source.trim();
    let skill_id = normalize_skill_id(skill_id)?;
    if source.contains('/') {
        github_source(source, skill_id)
    } else {
        well_known_source(source, skill_id)
    }
}

fn github_source(source: &str, skill_id: &str) -> Result<SkillSource> {
    let mut segments = source.split('/');
    let (Some(owner), Some(repository), None) = (segments.next(), segments.next(), segments.next())
    else {
        return Err(AppError::invalid_input(
            "GitHub source must use the owner/repository form",
        ));
    };
    if !valid_github_owner(owner) {
        return Err(AppError::invalid_input("invalid GitHub repository owner"));
    }
    let repository = repository
        .strip_suffix(".git")
        .unwrap_or(repository)
        .to_ascii_lowercase();
    if !valid_github_repository(&repository) {
        return Err(AppError::invalid_input("invalid GitHub repository name"));
    }

    let owner = owner.to_ascii_lowercase();
    let repository = format!("{owner}/{repository}");
    Ok(SkillSource {
        source_type: SourceType::GitHub,
        marketplace_skill_id: Some(skill_id.to_string()),
        source_key: format!("github:{repository}/{skill_id}"),
        repository: Some(repository.clone()),
        git_ref: None,
        subpath: None,
        url: Some(format!("https://github.com/{repository}.git")),
        path: None,
        digest: None,
    })
}

fn well_known_source(domain: &str, skill_id: &str) -> Result<SkillSource> {
    let domain = domain.to_ascii_lowercase();
    if !valid_domain(&domain) {
        return Err(AppError::invalid_input("invalid skills.sh website domain"));
    }
    Ok(SkillSource {
        source_type: SourceType::WellKnown,
        marketplace_skill_id: None,
        source_key: format!("well_known:{domain}/{skill_id}"),
        repository: None,
        git_ref: None,
        subpath: None,
        url: Some(format!("https://skills.sh/site/{domain}/{skill_id}")),
        path: None,
        digest: None,
    })
}

fn normalize_skill_id(skill_id: &str) -> Result<&str> {
    let skill_id = skill_id.trim();
    if skill_id.is_empty()
        || skill_id.contains(['\\', ':', '?', '#'])
        || skill_id.chars().any(char::is_control)
        || skill_id
            .split('/')
            .any(|segment| segment.is_empty() || matches!(segment, "." | ".."))
    {
        return Err(AppError::invalid_input("invalid skills.sh skill ID"));
    }
    Ok(skill_id)
}

pub(crate) fn valid_github_owner(owner: &str) -> bool {
    !owner.is_empty()
        && !owner.starts_with('-')
        && !owner.ends_with('-')
        && owner
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '-')
}

fn valid_github_repository(repository: &str) -> bool {
    !repository.is_empty()
        && !matches!(repository, "." | "..")
        && repository.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
        })
}

fn valid_domain(domain: &str) -> bool {
    !domain.is_empty()
        && domain.len() <= 253
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .chars()
                    .all(|character| character.is_ascii_alphanumeric() || character == '-')
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_github_and_website_sources() {
        let github = marketplace_source("Owner/Repo.git", "nested/skill").unwrap();
        assert_eq!(github.source_key, "github:owner/repo/nested/skill");
        assert_eq!(github.repository.as_deref(), Some("owner/repo"));
        assert_eq!(github.subpath, None);
        assert_eq!(github.marketplace_skill_id.as_deref(), Some("nested/skill"));
        assert_eq!(
            github.url.as_deref(),
            Some("https://github.com/owner/repo.git")
        );

        let website = marketplace_source("WWW.Example.COM", "ui").unwrap();
        assert_eq!(website.source_type, SourceType::WellKnown);
        assert_eq!(website.source_key, "well_known:www.example.com/ui");
    }

    #[test]
    fn rejects_unsafe_or_ambiguous_sources() {
        for (source, skill_id) in [
            ("owner/repo/extra", "skill"),
            ("-owner/repo", "skill"),
            ("owner/repo", "../skill"),
            ("owner/repo", "nested//skill"),
            ("owner/repo", "C:skill"),
            ("bad_domain", "skill"),
            ("example.com.", "skill"),
            ("https://example.com", "skill"),
        ] {
            assert!(
                marketplace_source(source, skill_id).is_err(),
                "{source}/{skill_id}"
            );
        }
    }
}

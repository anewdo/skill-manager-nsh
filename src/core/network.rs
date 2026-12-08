use reqwest::Url;

use super::error::{AppError, Result};
use super::model::{GithubMirror, ProxySettings, Settings};

const GITHUB_PREFIX: &str = "https://github.com/";

/// Everything a remote download needs from the settings: the proxy that carries
/// the traffic and the mirror that fronts GitHub.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NetworkSettings {
    pub proxy: ProxySettings,
    pub github_mirror: GithubMirror,
}

impl Settings {
    pub fn network(&self) -> NetworkSettings {
        NetworkSettings {
            proxy: self.proxy.clone(),
            github_mirror: self.github_mirror.clone(),
        }
    }
}

/// Validates the mirror and stores it with an explicit scheme and no trailing slash.
pub fn normalize_github_mirror(mirror: &GithubMirror) -> Result<GithubMirror> {
    let raw = mirror.url.trim();
    if raw.is_empty() {
        return Err(AppError::invalid_input("GitHub mirror URL is required"));
    }
    let with_scheme = if raw.contains("://") {
        raw.to_string()
    } else {
        format!("https://{raw}")
    };
    let parsed = Url::parse(&with_scheme)
        .map_err(|_| AppError::invalid_input("GitHub mirror URL is invalid"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(AppError::invalid_input(
            "GitHub mirror must be an HTTP(S) URL with a host",
        ));
    }
    if parsed.host_str() == Some("github.com") {
        return Err(AppError::invalid_input(
            "GitHub mirror must not be github.com itself",
        ));
    }
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(AppError::invalid_input(
            "GitHub mirror URL must not carry credentials, a query or a fragment",
        ));
    }
    Ok(GithubMirror {
        enabled: mirror.enabled,
        url: with_scheme.trim_end_matches('/').to_string(),
    })
}

/// Prefixes a GitHub URL with the configured mirror; every other URL is
/// returned unchanged so local and non-GitHub remotes keep working.
pub fn github_remote_url(network: &NetworkSettings, url: &str) -> String {
    let mirror = &network.github_mirror;
    if !mirror.enabled || !url.starts_with(GITHUB_PREFIX) {
        return url.to_string();
    }
    let mirrored = format!("{}/{url}", mirror.url.trim_end_matches('/'));
    mirrored
}

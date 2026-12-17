use super::error::{AppError, Result};
use super::model::{GithubMirror, ProxySettings, Settings};

const GITHUB_PREFIX: &str = "https://github.com/";

/// The GitHub acceleration mirrors offered in the settings.
pub const GITHUB_MIRRORS: [&str; 5] = [
    "https://gh-proxy.com",
    "https://ghfast.top",
    "https://ghproxy.net",
    "https://ghproxy.cc",
    "https://hub.gitmirror.com",
];

pub const DEFAULT_GITHUB_MIRROR: &str = GITHUB_MIRRORS[0];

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

/// Whether a mirror URL is one of the offered mirrors, ignoring a trailing slash.
pub fn is_known_github_mirror(url: &str) -> bool {
    let trimmed = url.trim().trim_end_matches('/');
    GITHUB_MIRRORS.contains(&trimmed)
}

/// Validates that the mirror is one of the offered mirrors and stores its canonical URL.
pub fn normalize_github_mirror(mirror: &GithubMirror) -> Result<GithubMirror> {
    let raw = mirror.url.trim().trim_end_matches('/');
    let canonical = GITHUB_MIRRORS
        .iter()
        .find(|candidate| **candidate == raw || candidate.trim_start_matches("https://") == raw);
    let Some(url) = canonical else {
        return Err(AppError::invalid_input(
            "GitHub mirror must be one of the offered mirrors",
        ));
    };
    Ok(GithubMirror {
        enabled: mirror.enabled,
        url: (*url).to_string(),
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

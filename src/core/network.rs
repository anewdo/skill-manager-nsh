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

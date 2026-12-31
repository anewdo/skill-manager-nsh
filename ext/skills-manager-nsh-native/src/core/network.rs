use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use super::error::{AppError, ErrorCode, Result};
use super::model::{ConnectivityCheck, ConnectivityTarget, GithubMirror, ProxySettings, Settings};

const GITHUB_PREFIX: &str = "https://github.com/";
const SUCCESS_TTL: Duration = Duration::from_secs(20 * 60);
const FAILURE_COOLDOWN: Duration = Duration::from_secs(5 * 60);
pub(crate) const GITHUB_MIRROR_URLS: [&str; 5] = [
    "https://gh-proxy.com",
    "https://gh-proxy.org",
    "https://ghproxy.net",
    "https://fastgit.cc",
    "https://gh.monlor.com",
];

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

fn remote_url(url: &str, mirror: Option<&str>) -> String {
    mirror.map_or_else(
        || url.to_string(),
        |mirror| format!("{}/{url}", mirror.trim_end_matches('/')),
    )
}

struct RouteHealth {
    proxy: String,
    mirror: Option<String>,
    updated: Instant,
    latency_ms: Option<u64>,
    ok: bool,
    cooldown: Duration,
}

static HEALTH: OnceLock<Mutex<Vec<RouteHealth>>> = OnceLock::new();

fn health() -> &'static Mutex<Vec<RouteHealth>> {
    HEALTH.get_or_init(|| Mutex::new(Vec::new()))
}

fn record(
    proxy: &str,
    mirror: Option<&str>,
    ok: bool,
    probe_latency: Option<u64>,
    cooldown: Duration,
) {
    let mut cache = health()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let latency_ms = probe_latency.or_else(|| {
        cache
            .iter()
            .find(|entry| entry.proxy == proxy && entry.mirror.as_deref() == mirror && entry.ok)
            .and_then(|entry| entry.latency_ms)
    });
    cache.retain(|entry| entry.proxy == proxy && entry.mirror.as_deref() != mirror);
    cache.push(RouteHealth {
        proxy: proxy.to_string(),
        mirror: mirror.map(str::to_string),
        updated: Instant::now(),
        latency_ms,
        ok,
        cooldown,
    });
}

pub(crate) fn record_probe_results(network: &NetworkSettings, results: &[ConnectivityCheck]) {
    let Ok(proxy) = super::http::proxy_cache_key(&network.proxy) else {
        return;
    };
    for result in results
        .iter()
        .filter(|result| result.target == ConnectivityTarget::GitHub)
    {
        record(
            &proxy,
            result.mirror_url.as_deref(),
            result.ok,
            result.ok.then_some(result.latency_ms),
            FAILURE_COOLDOWN,
        );
    }
}

fn candidates(proxy: &str, cache: &[RouteHealth], now: Instant) -> Vec<Option<String>> {
    let mut candidates: Vec<_> = std::iter::once(None)
        .chain(
            GITHUB_MIRROR_URLS
                .into_iter()
                .map(|url| Some(url.to_string())),
        )
        .filter_map(|mirror| {
            let recent = cache
                .iter()
                .find(|entry| entry.proxy == proxy && entry.mirror == mirror);
            match recent {
                Some(entry) if !entry.ok && now.duration_since(entry.updated) < entry.cooldown => {
                    None
                }
                Some(entry) if entry.ok && now.duration_since(entry.updated) < SUCCESS_TTL => {
                    Some((0, entry.latency_ms.unwrap_or(u64::MAX), mirror))
                }
                _ => Some((1, 0, mirror)),
            }
        })
        .collect();
    candidates.sort_by_key(|(priority, latency, _)| (*priority, *latency));
    candidates
        .into_iter()
        .map(|(_, _, mirror)| mirror)
        .collect()
}

#[derive(Debug)]
struct RouteState {
    candidates: Vec<Option<String>>,
    index: usize,
}

struct TaskRoute {
    network: NetworkSettings,
    url: String,
    state: Arc<Mutex<RouteState>>,
}

/// 同一任务的引用解析、快照与文件下载共享切换次数。
#[derive(Clone, Default)]
pub struct GithubRoutes {
    routes: Arc<Mutex<Vec<TaskRoute>>>,
    switches: Arc<AtomicUsize>,
}

#[derive(Clone)]
pub(crate) struct GithubRoute {
    network: NetworkSettings,
    url: String,
    state: Arc<Mutex<RouteState>>,
    automatic: bool,
    proxy_key: String,
    switches: Arc<AtomicUsize>,
}

impl std::fmt::Debug for GithubRoute {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("GithubRoute")
            .field("automatic", &self.automatic)
            .finish_non_exhaustive()
    }
}

pub(crate) enum RouteFailure {
    Temporary,
    RateLimited(Duration),
    Stop,
}

impl GithubRoute {
    #[cfg(test)]
    pub(crate) fn network(&self) -> &NetworkSettings {
        &self.network
    }
    pub(crate) fn source_url(&self) -> &str {
        &self.url
    }
    pub(crate) fn proxy(&self) -> &ProxySettings {
        &self.network.proxy
    }
    pub(crate) fn remote(&self) -> Result<String> {
        let state = self.state.lock().map_err(AppError::internal)?;
        Ok(remote_url(
            &self.url,
            state.candidates[state.index].as_deref(),
        ))
    }
    pub(crate) fn new(network: &NetworkSettings, url: &str, routes: &GithubRoutes) -> Result<Self> {
        let automatic = network.github_mirror.enabled
            && network.github_mirror.url == "auto"
            && url.starts_with(GITHUB_PREFIX);
        let proxy_key = super::http::proxy_cache_key(&network.proxy)?;
        let mut tasks = routes.routes.lock().map_err(AppError::internal)?;
        let state = if let Some(previous) = tasks
            .iter()
            .find(|entry| entry.network == *network && entry.url == url)
        {
            previous.state.clone()
        } else {
            let options = if automatic {
                candidates(
                    &proxy_key,
                    &health().lock().map_err(AppError::internal)?,
                    Instant::now(),
                )
            } else {
                vec![
                    (network.github_mirror.enabled && url.starts_with(GITHUB_PREFIX))
                        .then(|| network.github_mirror.url.clone()),
                ]
            };
            if options.is_empty() {
                return Err(
                    AppError::new(ErrorCode::Network, "GitHub routes are cooling down")
                        .retryable(true)
                        .with_details(serde_json::json!({"reason":"routes_cooling_down"})),
                );
            }
            let state = Arc::new(Mutex::new(RouteState {
                candidates: options,
                index: 0,
            }));
            tasks.push(TaskRoute {
                network: network.clone(),
                url: url.to_string(),
                state: state.clone(),
            });
            state
        };
        Ok(Self {
            network: network.clone(),
            url: url.to_string(),
            state,
            automatic,
            proxy_key,
            switches: routes.switches.clone(),
        })
    }

    pub(crate) fn run<T>(
        &self,
        mut work: impl FnMut(&str) -> Result<T>,
        classify: impl Fn(&AppError) -> RouteFailure,
    ) -> Result<T> {
        let mut state = self.state.lock().map_err(AppError::internal)?;
        loop {
            let mirror = state.candidates[state.index].as_deref();
            let remote = remote_url(&self.url, mirror);
            match work(&remote) {
                Ok(value) => {
                    record(&self.proxy_key, mirror, true, None, FAILURE_COOLDOWN);
                    return Ok(value);
                }
                Err(error) => match classify(&error) {
                    RouteFailure::Temporary => {
                        record(&self.proxy_key, mirror, false, None, FAILURE_COOLDOWN);
                        if !self.automatic
                            || state.index + 1 == state.candidates.len()
                            || self
                                .switches
                                .try_update(Ordering::Relaxed, Ordering::Relaxed, |count| {
                                    (count < 2).then_some(count + 1)
                                })
                                .is_err()
                        {
                            return Err(error);
                        }
                        state.index += 1;
                    }
                    RouteFailure::RateLimited(cooldown) => {
                        record(
                            &self.proxy_key,
                            mirror,
                            false,
                            None,
                            cooldown.max(FAILURE_COOLDOWN),
                        );
                        return Err(error);
                    }
                    RouteFailure::Stop => return Err(error),
                },
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_route(switches: Arc<AtomicUsize>) -> GithubRoute {
        GithubRoute {
            network: NetworkSettings::default(),
            url: "https://github.com/owner/repository.git".into(),
            state: Arc::new(Mutex::new(RouteState {
                candidates: vec![
                    None,
                    Some(GITHUB_MIRROR_URLS[0].into()),
                    Some(GITHUB_MIRROR_URLS[1].into()),
                    Some(GITHUB_MIRROR_URLS[2].into()),
                ],
                index: 0,
            })),
            automatic: true,
            proxy_key: "route-unit-test".into(),
            switches,
        }
    }

    #[test]
    fn task_switch_budget_is_shared_by_refs_snapshot_and_other_repositories() {
        let switches = Arc::new(AtomicUsize::new(0));
        let route = test_route(switches.clone());
        let mut attempts = Vec::new();
        let mut first = true;
        route
            .run(
                |remote| {
                    attempts.push(remote.to_string());
                    if std::mem::take(&mut first) {
                        Err(AppError::new(ErrorCode::Git, "connection reset"))
                    } else {
                        Ok(())
                    }
                },
                |_| RouteFailure::Temporary,
            )
            .unwrap();
        assert_eq!(attempts.len(), 2);
        let mut fetch_attempts = 0;
        let _: Result<()> = route.run(
            |_| {
                fetch_attempts += 1;
                Err(AppError::new(ErrorCode::Git, "connection reset"))
            },
            |_| RouteFailure::Temporary,
        );
        assert_eq!(fetch_attempts, 2);
        assert_eq!(switches.load(Ordering::Relaxed), 2);
        let other = test_route(switches);
        let mut other_attempts = 0;
        let _: Result<()> = other.run(
            |_| {
                other_attempts += 1;
                Err(AppError::new(ErrorCode::Git, "connection reset"))
            },
            |_| RouteFailure::Temporary,
        );
        assert_eq!(other_attempts, 1);
    }

    #[test]
    fn cancellation_authentication_and_rate_limits_stop_without_switching() {
        for failure in [
            RouteFailure::Stop,
            RouteFailure::RateLimited(Duration::from_secs(900)),
        ] {
            let switches = Arc::new(AtomicUsize::new(0));
            let route = test_route(switches.clone());
            let mut attempts = 0;
            let _: Result<()> = route.run(
                |_| {
                    attempts += 1;
                    Err(AppError::new(
                        ErrorCode::Cancelled,
                        "operation was cancelled",
                    ))
                },
                |_| match failure {
                    RouteFailure::Stop => RouteFailure::Stop,
                    _ => RouteFailure::RateLimited(Duration::from_secs(900)),
                },
            );
            assert_eq!(attempts, 1);
            assert_eq!(switches.load(Ordering::Relaxed), 0);
        }
    }

    #[test]
    fn recent_success_precedes_unknown_and_failures_cool_down() {
        let now = Instant::now();
        let proxy = "system";
        let cache = [
            RouteHealth {
                proxy: proxy.into(),
                mirror: None,
                updated: now,
                latency_ms: None,
                ok: false,
                cooldown: FAILURE_COOLDOWN,
            },
            RouteHealth {
                proxy: proxy.into(),
                mirror: Some(GITHUB_MIRROR_URLS[2].into()),
                updated: now,
                latency_ms: Some(25),
                ok: true,
                cooldown: FAILURE_COOLDOWN,
            },
        ];
        let ordered = candidates(proxy, &cache, now);
        assert_eq!(
            ordered.first().unwrap().as_deref(),
            Some(GITHUB_MIRROR_URLS[2])
        );
        assert!(!ordered.contains(&None));
        assert_eq!(candidates(proxy, &cache, now + SUCCESS_TTL)[0], None);
        let other = "none";
        assert_eq!(candidates(other, &cache, now)[0], None);
    }

    #[test]
    fn automatic_selection_is_explicit() {
        let mut network = NetworkSettings::default();
        network.proxy.mode = super::super::model::ProxyMode::None;
        network.github_mirror.url = "auto".into();
        let routes = GithubRoutes::default();
        let origin = "https://github.com/a/b.git";
        assert_eq!(
            GithubRoute::new(&network, origin, &routes)
                .unwrap()
                .remote()
                .unwrap(),
            origin
        );
        network.github_mirror.enabled = true;
        assert!(
            GithubRoute::new(&network, origin, &routes)
                .unwrap()
                .automatic
        );
        network.github_mirror.url = GITHUB_MIRROR_URLS[0].into();
        assert_eq!(
            GithubRoute::new(&network, origin, &routes)
                .unwrap()
                .remote()
                .unwrap(),
            "https://gh-proxy.com/https://github.com/a/b.git"
        );
        let local = GithubRoute::new(&network, "local-repo", &routes).unwrap();
        assert_eq!(local.remote().unwrap(), "local-repo");
        assert!(!local.automatic);
    }
}

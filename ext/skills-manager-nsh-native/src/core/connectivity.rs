use std::thread;
use std::time::{Duration, Instant};

use super::error::{AppError, ErrorCode, Result};
use super::http::HttpClient;
use super::model::{ConnectivityCheck, ConnectivityTarget};
use super::network::{GITHUB_MIRROR_URLS, NetworkSettings};
use super::sources::github::process::probe_github;

const GITHUB_REPOSITORY: &str = "https://github.com/vercel-labs/skills.git";
const SEARCH_URL: &str = "https://www.skills.sh/api/search?q=skills&limit=1";
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);

pub fn test_connectivity(
    http: &HttpClient,
    network: &NetworkSettings,
    all_mirrors: bool,
) -> Result<Vec<ConnectivityCheck>> {
    let targets = targets(network, all_mirrors);
    run_probes(&targets, &|target, mirror| match target {
        ConnectivityTarget::GitHub => {
            let remote = mirror.map_or_else(
                || GITHUB_REPOSITORY.to_string(),
                |url| format!("{url}/{GITHUB_REPOSITORY}"),
            );
            probe_github(&remote, &network.proxy)
        }
        ConnectivityTarget::SkillsSh => {
            let body = http.get_text(&network.proxy, SEARCH_URL, PROBE_TIMEOUT, 1024 * 1024)?;
            validate_search(&body)
        }
    })
}

fn targets(
    network: &NetworkSettings,
    all_mirrors: bool,
) -> Vec<(ConnectivityTarget, Option<String>)> {
    let mut targets = vec![(ConnectivityTarget::GitHub, None)];
    if all_mirrors || (network.github_mirror.enabled && network.github_mirror.url == "auto") {
        targets.extend(
            GITHUB_MIRROR_URLS
                .into_iter()
                .map(|url| (ConnectivityTarget::GitHub, Some(url.to_string()))),
        );
    } else if network.github_mirror.enabled {
        targets.push((
            ConnectivityTarget::GitHub,
            Some(network.github_mirror.url.clone()),
        ));
    }
    targets.push((ConnectivityTarget::SkillsSh, None));
    targets
}

fn run_probes(
    targets: &[(ConnectivityTarget, Option<String>)],
    probe: &(impl Fn(ConnectivityTarget, Option<&str>) -> Result<()> + Sync),
) -> Result<Vec<ConnectivityCheck>> {
    thread::scope(|scope| {
        let workers: Vec<_> = targets
            .iter()
            .map(|(target, mirror)| {
                scope.spawn(move || {
                    let started = Instant::now();
                    let result = probe(*target, mirror.as_deref());
                    ConnectivityCheck {
                        target: *target,
                        mirror_url: mirror.clone(),
                        ok: result.is_ok(),
                        latency_ms: started.elapsed().as_millis() as u64,
                        // 检测结果只返回分类，避免代理凭据进入日志或界面。
                        error: result.err().map(|error| probe_error(&error)),
                    }
                })
            })
            .collect();
        workers
            .into_iter()
            .map(|worker| {
                worker
                    .join()
                    .map_err(|_| AppError::internal("connectivity worker failed"))
            })
            .collect()
    })
}

fn validate_search(body: &str) -> Result<()> {
    let value = serde_json::from_str::<serde_json::Value>(body).ok();
    let valid = value
        .as_ref()
        .and_then(|value| {
            value
                .as_array()
                .or_else(|| value.get("skills").and_then(|skills| skills.as_array()))
        })
        .is_some_and(|skills| {
            skills.iter().all(|skill| {
                skill
                    .get("source")
                    .and_then(|value| value.as_str())
                    .is_some_and(|source| !source.trim().is_empty())
                    && ["skillId", "skill_id", "id"].iter().any(|key| {
                        skill
                            .get(key)
                            .and_then(|value| value.as_str())
                            .is_some_and(|id| !id.trim().is_empty())
                    })
            })
        });
    if valid {
        Ok(())
    } else {
        Err(AppError::new(
            ErrorCode::Network,
            "invalid skills.sh search response",
        ))
    }
}

fn probe_error(error: &AppError) -> String {
    if error
        .details
        .as_ref()
        .and_then(|details| details.get("reason"))
        .and_then(|reason| reason.as_str())
        == Some("timeout")
    {
        return "TIMEOUT".to_string();
    }
    if let Some(status) = error
        .details
        .as_ref()
        .and_then(|details| details.get("status"))
        .and_then(|status| status.as_u64())
    {
        return format!("HTTP {status}");
    }
    error.code.as_str().to_string()
}

#[cfg(test)]
mod tests {
    use std::sync::Barrier;

    use super::*;

    #[test]
    fn detects_enabled_routes_and_all_automatic_candidates() {
        let mut network = NetworkSettings::default();
        assert_eq!(targets(&network, false).len(), 2);
        assert_eq!(targets(&network, true).len(), 7);
        network.github_mirror.enabled = true;
        assert_eq!(targets(&network, false).len(), 3);
        network.github_mirror.url = "auto".to_string();
        assert_eq!(targets(&network, false).len(), 7);
    }

    #[test]
    fn probes_run_concurrently_and_keep_route_identity_without_credentials() {
        let targets = targets(&NetworkSettings::default(), true);
        let barrier = Barrier::new(targets.len());
        let results = run_probes(&targets, &|_, mirror| {
            barrier.wait();
            if mirror.is_some() {
                Err(AppError::new(
                    ErrorCode::Git,
                    "http://user:secret@proxy.invalid",
                ))
            } else {
                Ok(())
            }
        })
        .unwrap();
        assert_eq!(results.len(), 7);
        for (result, (target, mirror)) in results.iter().zip(targets) {
            assert_eq!(result.target, target);
            assert_eq!(result.mirror_url, mirror);
            assert_eq!(result.ok, mirror.is_none());
            assert_eq!(result.error.as_deref(), mirror.as_ref().map(|_| "GIT"));
        }
    }

    #[test]
    fn rejects_html_and_invalid_search_structures() {
        for body in [
            "<html>sign in</html>",
            "{}",
            r#"{"skills":{}}"#,
            r#"{"skills":[{}]}"#,
            r#"{"skills":[{"source":"example/repo","skillId":""}]}"#,
        ] {
            assert!(validate_search(body).is_err(), "{body}");
        }
        for body in [
            r#"{"skills":[]}"#,
            r#"{"skills":[{"source":"example/repo","skillId":"demo"}]}"#,
            r#"[{"source":"example/repo","id":"demo"}]"#,
        ] {
            validate_search(body).unwrap();
        }
    }

    #[test]
    fn exposes_only_structured_status_or_timeout() {
        let error = AppError::new(ErrorCode::Network, "http://user:secret@proxy.invalid");
        assert_eq!(probe_error(&error), "NETWORK");
        assert_eq!(
            probe_error(
                &error
                    .clone()
                    .with_details(serde_json::json!({"status": 429}))
            ),
            "HTTP 429"
        );
        assert_eq!(
            probe_error(&error.with_details(serde_json::json!({"reason": "timeout"}))),
            "TIMEOUT"
        );
    }

    #[test]
    #[ignore = "manual live network check"]
    fn live_routes() {
        let started = Instant::now();
        let checks =
            test_connectivity(&HttpClient::default(), &NetworkSettings::default(), true).unwrap();
        for check in &checks {
            println!(
                "{:?} {} ok={} latency_ms={}",
                check.target,
                check.mirror_url.as_deref().unwrap_or("origin"),
                check.ok,
                check.latency_ms
            );
        }
        assert_eq!(checks.len(), 7);
        assert!(started.elapsed() < Duration::from_secs(12));
    }
}

use std::ffi::OsString;
use std::io::{Read, Write};
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::http;
use crate::core::model::ProxySettings;
use crate::core::sources::common::{DownloadObserver, DownloadProgress, SilentObserver};

const MAX_GIT_STDERR_BYTES: usize = 8_000;
const MAX_GIT_STDERR_LINE_BYTES: usize = 4_096;
const GIT_POLL_INTERVAL: Duration = Duration::from_millis(10);
const GIT_FETCH_LOW_SPEED_SECONDS: u64 = 20;

#[derive(Clone, Copy)]
pub(super) enum GitOperation {
    Local { retryable: bool },
    LsRemote,
    Probe,
    Fetch,
}

impl GitOperation {
    fn timeout(self) -> Option<Duration> {
        match self {
            Self::Local { .. } => None,
            Self::LsRemote => Some(Duration::from_secs(10)),
            Self::Probe => Some(Duration::from_secs(5)),
            Self::Fetch => Some(Duration::from_secs(120)),
        }
    }

    fn retryable(self) -> bool {
        !matches!(self, Self::Local { retryable: false })
    }
}

pub(super) fn git_command() -> Command {
    let mut command = Command::new("git");
    command
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env("LC_ALL", "C");
    command
}

fn configure_proxy(
    command: &mut Command,
    proxy: &ProxySettings,
    remote: &str,
) -> Result<Option<String>> {
    let effective = http::effective_proxy_url(proxy, remote)?;
    for variable in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "NO_PROXY",
        "no_proxy",
    ] {
        command.env_remove(variable);
    }
    command.env(
        "SKILLS_MANAGER_GIT_PROXY",
        effective.as_deref().unwrap_or(""),
    );
    // 精确 URL 和 origin 覆盖 URL-scoped/global 配置；凭据仅经子进程环境传入。
    for key in [
        "http.proxy".to_string(),
        format!("http.{remote}.proxy"),
        "remote.origin.proxy".to_string(),
    ] {
        command.arg(format!("--config-env={key}=SKILLS_MANAGER_GIT_PROXY"));
    }
    Ok(effective)
}

fn remote_url(args: &[OsString]) -> Result<Option<String>> {
    if let Some(remote) = args
        .iter()
        .filter_map(|arg| arg.to_str())
        .find(|arg| arg.starts_with("https://") || arg.starts_with("http://"))
    {
        return Ok(Some(remote.to_string()));
    }
    let Some(pair) = args.windows(2).find(|pair| pair[0] == "-C") else {
        return Ok(None);
    };
    // 快照由应用创建，origin URL 是未引用的单行值。
    let path = std::path::Path::new(&pair[1]).join(".git/config");
    let contents = std::fs::read_to_string(path)?;
    let mut origin = false;
    for line in contents.lines().map(str::trim) {
        if line.starts_with('[') {
            origin = line == "[remote \"origin\"]";
        } else if origin
            && let Some((key, value)) = line.split_once('=')
            && key.trim() == "url"
        {
            return Ok(Some(value.trim().to_string()));
        }
    }
    Ok(None)
}

pub(crate) fn probe_github(remote: &str, proxy: &ProxySettings) -> Result<()> {
    let output = run_git(
        ["ls-remote", "--exit-code", "--", remote, "HEAD"].map(OsString::from),
        proxy,
        GitOperation::Probe,
        None,
        &SilentObserver,
    )?;
    let valid = std::str::from_utf8(&output.stdout)
        .ok()
        .is_some_and(|text| {
            text.lines().any(|line| {
                line.split_once('\t').is_some_and(|(oid, name)| {
                    name == "HEAD"
                        && matches!(oid.len(), 40 | 64)
                        && oid.bytes().all(|byte| byte.is_ascii_hexdigit())
                })
            })
        });
    if !valid {
        return Err(git_error("Git HEAD reference is invalid", false));
    }
    Ok(())
}

/// Runs git and returns what it printed; a non-zero exit becomes an error.
/// `initial_step` labels the progress event emitted before Git writes its first
/// stderr progress line (for example while connecting or resolving refs).
/// Passing `Some` also enables streaming stderr progress lines; local plumbing
/// commands pass `None` so they never reset or report progress.
pub(super) fn run_git(
    args: impl IntoIterator<Item = OsString>,
    proxy: &ProxySettings,
    operation: GitOperation,
    initial_step: Option<&str>,
    observer: &dyn DownloadObserver,
) -> Result<Output> {
    run_git_with_input(args, proxy, operation, initial_step, None, observer)
}

pub(super) fn run_git_with_input(
    args: impl IntoIterator<Item = OsString>,
    proxy: &ProxySettings,
    operation: GitOperation,
    initial_step: Option<&str>,
    input: Option<Vec<u8>>,
    observer: &dyn DownloadObserver,
) -> Result<Output> {
    run_git_inner(args, proxy, operation, initial_step, input, &[], observer)
}

pub(super) fn run_git_with_env(
    args: impl IntoIterator<Item = OsString>,
    proxy: &ProxySettings,
    operation: GitOperation,
    initial_step: Option<&str>,
    envs: &[(&str, &std::ffi::OsStr)],
    observer: &dyn DownloadObserver,
) -> Result<Output> {
    run_git_inner(args, proxy, operation, initial_step, None, envs, observer)
}

pub(super) fn run_git_with_input_and_env(
    args: impl IntoIterator<Item = OsString>,
    proxy: &ProxySettings,
    operation: GitOperation,
    initial_step: Option<&str>,
    input: Option<Vec<u8>>,
    envs: &[(&str, &std::ffi::OsStr)],
    observer: &dyn DownloadObserver,
) -> Result<Output> {
    run_git_inner(args, proxy, operation, initial_step, input, envs, observer)
}

fn run_git_inner(
    args: impl IntoIterator<Item = OsString>,
    proxy: &ProxySettings,
    operation: GitOperation,
    initial_step: Option<&str>,
    input: Option<Vec<u8>>,
    envs: &[(&str, &std::ffi::OsStr)],
    observer: &dyn DownloadObserver,
) -> Result<Output> {
    observer.check_cancelled()?;
    if let Some(step) = initial_step {
        observer.report(DownloadProgress {
            current: 0,
            total: None,
            bytes: Some(0),
            bytes_total: None,
            detail: Some(step.to_string()),
        })?;
    }
    let args = args.into_iter().collect::<Vec<_>>();
    let remote = if matches!(operation, GitOperation::Local { .. }) {
        None
    } else {
        remote_url(&args)?
    };
    let mut command = git_command();
    command.envs(envs.iter().copied());
    let _anonymous_home = remote
        .as_deref()
        .map(|remote| super::anonymous::configure(&mut command, remote))
        .transpose()?;
    let effective_proxy = remote
        .as_deref()
        .map(|remote| configure_proxy(&mut command, proxy, remote))
        .transpose()?
        .flatten();
    if !matches!(operation, GitOperation::Local { .. }) {
        command
            .env(
                "GIT_HTTP_MAX_RETRIES",
                if matches!(operation, GitOperation::Probe) {
                    "0"
                } else {
                    "1"
                },
            )
            .env("GIT_HTTP_RETRY_AFTER", "2")
            .env("GIT_HTTP_MAX_RETRY_TIME", "3");
    }
    if matches!(operation, GitOperation::Fetch) {
        // Git 按真实 HTTP 传输速度检测停滞，元数据请求无需进度回调。
        command.env("GIT_HTTP_LOW_SPEED_LIMIT", "1").env(
            "GIT_HTTP_LOW_SPEED_TIME",
            GIT_FETCH_LOW_SPEED_SECONDS.to_string(),
        );
    }
    command
        .args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| git_error(format!("failed to run git: {error}"), false))?;
    let writer = input.map(|input| {
        let mut stdin = child.stdin.take().expect("stdin was piped");
        thread::spawn(move || {
            let _ = stdin.write_all(&input);
        })
    });
    let output = wait_git_child(
        &mut child,
        initial_step.is_some(),
        operation.timeout(),
        observer,
    )?;
    if let Some(writer) = writer {
        let _ = writer.join();
    }
    if output.status.success() {
        return Ok(output);
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let detail: String = stderr.trim().chars().take(MAX_GIT_STDERR_BYTES).collect();
    let mut error = git_error(
        if detail.is_empty() {
            format!("git exited with status {}", output.status)
        } else {
            format!("git failed: {detail}")
        },
        operation.retryable(),
    );
    let failure = super::routing::classify(&error);
    let details = error.details.as_mut().expect("Git errors have details");
    details["routeFailure"] = match failure {
        crate::core::network::RouteFailure::Temporary => "temporary",
        crate::core::network::RouteFailure::Stop => "stop",
        crate::core::network::RouteFailure::RateLimited(duration) => {
            details["retry_after_seconds"] = duration.as_secs().into();
            "rateLimited"
        }
    }
    .into();
    error.message = http::redact_proxy_credentials(&error.message, effective_proxy.as_deref());
    Err(error)
}

/// Reads both pipes in worker threads while git runs. The loop forwards git's
/// transfer progress and kills the whole process tree as soon as the operation
/// is cancelled, so `git-remote-https` does not linger.
pub(super) fn wait_git_child(
    child: &mut Child,
    report_progress: bool,
    timeout: Option<Duration>,
    observer: &dyn DownloadObserver,
) -> Result<Output> {
    let stdout = child.stdout.take().expect("stdout was piped");
    let stderr = child.stderr.take().expect("stderr was piped");
    let stdout_reader = thread::spawn(move || read_all(stdout));
    let (progress_sender, progress_receiver) = mpsc::channel::<GitProgress>();
    let stderr_reader = thread::spawn(move || read_git_stderr(stderr, progress_sender));

    let started = Instant::now();
    let mut stopped: Option<AppError> = None;
    let mut status: Option<ExitStatus> = None;
    let mut bytes: Option<u64> = None;
    while status.is_none() {
        while let Ok(update) = progress_receiver.try_recv() {
            if update.bytes.is_some() {
                bytes = update.bytes;
            }
            if let Err(error) = report_git_progress(observer, report_progress, update, bytes) {
                terminate_tree(child);
                return Err(error);
            }
        }
        match child.try_wait() {
            Ok(Some(exit)) => status = Some(exit),
            Ok(None) => {}
            Err(error) => {
                terminate_tree(child);
                return Err(git_error(format!("failed to wait for git: {error}"), false));
            }
        }
        if status.is_none() {
            if let Err(error) = observer.check_cancelled() {
                stopped = Some(error);
            } else if let Some(timeout) = timeout
                && started.elapsed() >= timeout
            {
                stopped = Some(git_timeout_error(timeout.as_secs()));
            }
            if stopped.is_some() {
                terminate_tree(child);
                break;
            }
        }
        if status.is_none() {
            thread::sleep(GIT_POLL_INTERVAL);
        }
    }

    if status.is_some_and(|exit| !exit.success()) {
        terminate_tree(child);
    }

    observer.check_cancelled()?;
    if let Some(error) = stopped {
        // 清理受限时后代仍可能持有管道，让 I/O 线程自行结束。
        return Err(error);
    }
    let stdout = stdout_reader
        .join()
        .map_err(|_| AppError::internal("git stdout reader panicked"))?;
    let stderr = stderr_reader
        .join()
        .map_err(|_| AppError::internal("git stderr reader panicked"))?;
    observer.check_cancelled()?;
    while let Ok(update) = progress_receiver.try_recv() {
        if update.bytes.is_some() {
            bytes = update.bytes;
        }
        report_git_progress(observer, report_progress, update, bytes)?;
    }
    let status = status.expect("the loop only ends with an exit status or an error");
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

fn report_git_progress(
    observer: &dyn DownloadObserver,
    report_progress: bool,
    update: GitProgress,
    bytes: Option<u64>,
) -> Result<()> {
    if !report_progress {
        return Ok(());
    }
    let is_transfer = update.kind == GitProgressKind::Transfer;
    observer.report(DownloadProgress {
        current: update.current,
        total: Some(update.total),
        bytes: if is_transfer { bytes } else { None },
        bytes_total: None,
        detail: Some(format!(
            "{} ({}/{})",
            match update.kind {
                GitProgressKind::Transfer => "Receiving objects",
                GitProgressKind::Checkout => "Writing files",
                GitProgressKind::Resolving => "Resolving deltas",
            },
            update.current,
            update.total
        )),
    })
}

fn read_all(mut reader: impl Read) -> Vec<u8> {
    let mut bytes = Vec::new();
    let _ = reader.read_to_end(&mut bytes);
    bytes
}

/// One progress line git rewrites in place with `\r` (or ends with `\n`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GitProgressKind {
    Transfer,
    Checkout,
    Resolving,
}

#[derive(Debug, Clone, Copy)]
struct GitProgress {
    current: u64,
    total: u64,
    kind: GitProgressKind,
    /// The transferred amount git reports next to the ratio, in bytes.
    bytes: Option<u64>,
}

/// Collects stderr for error messages and forwards every transfer progress
/// line, splitting on `\r` as well as `\n` because git redraws them in place.
fn read_git_stderr(mut reader: impl Read, sender: mpsc::Sender<GitProgress>) -> Vec<u8> {
    let mut collected = Vec::new();
    let mut line = Vec::new();
    let mut truncated = false;
    let mut buffer = [0u8; 4096];
    loop {
        let read = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => read,
            Err(_) => break,
        };
        for byte in &buffer[..read] {
            if matches!(*byte, b'\n' | b'\r') {
                if !line.is_empty() {
                    if let Ok(text) = std::str::from_utf8(&line)
                        && let Some(update) = parse_git_progress(text)
                    {
                        let _ = sender.send(update);
                    }
                    if !truncated {
                        collected.extend_from_slice(&line);
                        collected.push(b'\n');
                        let excess = collected.len().saturating_sub(MAX_GIT_STDERR_BYTES);
                        collected.drain(..excess);
                    }
                    line.clear();
                    truncated = false;
                }
            } else if line.len() < MAX_GIT_STDERR_LINE_BYTES {
                line.push(*byte);
            } else {
                truncated = true;
            }
        }
    }
    if !truncated && !line.is_empty() {
        collected.extend_from_slice(&line);
        let excess = collected.len().saturating_sub(MAX_GIT_STDERR_BYTES);
        collected.drain(..excess);
    }
    collected
}

fn parse_git_progress(line: &str) -> Option<GitProgress> {
    let (label, rest) = line.split_once(':')?;
    let kind = match label.trim() {
        "Receiving objects" => GitProgressKind::Transfer,
        "Updating files" | "Checking out files" => GitProgressKind::Checkout,
        "Resolving deltas" => GitProgressKind::Resolving,
        _ => return None,
    };
    let open = rest.find('(')?;
    let close = open + rest[open..].find(')')?;
    let (current, total) = rest[open + 1..close].split_once('/')?;
    let current = current.trim().parse::<u64>().ok()?;
    let total = total.trim().parse::<u64>().ok()?;
    if total == 0 {
        return None;
    }
    Some(GitProgress {
        current,
        total,
        kind,
        bytes: parse_git_bytes(&rest[close + 1..]),
    })
}

/// Reads git's `, 5.60 MiB` suffix: the ratio above counts objects, this is
/// what actually crossed the wire.
fn parse_git_bytes(rest: &str) -> Option<u64> {
    let amount = rest.split('|').next()?.trim();
    let amount = amount.trim_start_matches(',').trim();
    let (number, unit) = amount.split_once(char::is_whitespace)?;
    let number = number.trim().parse::<f64>().ok()?;
    let factor = match unit.trim() {
        "bytes" | "byte" | "B" => 1,
        "KiB" | "KB" => 1024,
        "MiB" | "MB" => 1024 * 1024,
        "GiB" | "GB" => 1024 * 1024 * 1024,
        "TiB" | "TB" => 1024_u64.pow(4),
        _ => return None,
    };
    if !number.is_finite() || number < 0.0 {
        return None;
    }
    Some((number * factor as f64) as u64)
}

/// `git` leaves transport helpers behind; killing the process tree stops them
/// from holding files in the temporary checkout on Windows.
fn terminate_tree(child: &mut Child) -> bool {
    #[cfg(windows)]
    let tree_terminated = {
        let terminated = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|status| status.success());
        // `taskkill` can miss a direct child that exited between the two
        // calls; killing it as well guarantees its pipes close.
        let _ = child.kill();
        terminated
    };
    #[cfg(not(windows))]
    let tree_terminated = child.kill().is_ok();
    let _ = child.wait();
    tree_terminated
}

pub(super) fn git_error(message: impl Into<String>, retryable: bool) -> AppError {
    let message = message.into();
    let lower = message.to_ascii_lowercase();
    let reason = if [
        "operation too slow",
        "curl 28",
        "operation timed out",
        "connection timed out",
        "timeout was reached",
    ]
    .iter()
    .any(|part| lower.contains(part))
    {
        "timeout"
    } else if super::routing::http_status(&lower, 429) || lower.contains("rate limit") {
        "rate_limited"
    } else if lower.contains("repository not found")
        || lower.contains("does not appear to be a git repository")
    {
        "repository_not_found"
    } else if lower.contains("authentication failed")
        || lower.contains("could not read username")
        || [401, 403, 407]
            .iter()
            .any(|status| super::routing::http_status(&lower, *status))
    {
        "authentication_required"
    } else if lower.contains("couldn't find remote ref")
        || lower.contains("not a valid object name")
    {
        "reference_not_found"
    } else {
        "network"
    };
    AppError::new(ErrorCode::Git, message)
        .retryable(
            retryable
                && !matches!(
                    reason,
                    "authentication_required" | "repository_not_found" | "reference_not_found"
                ),
        )
        .with_details(serde_json::json!({ "reason": reason }))
}

fn git_timeout_error(seconds: u64) -> AppError {
    AppError::new(
        ErrorCode::Git,
        format!("git timed out after {seconds} seconds"),
    )
    .retryable(true)
    .with_details(serde_json::json!({
        "reason": "timeout",
        "timeout": "total",
        "timeoutSeconds": seconds,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::operations::cancelled_error;
    use crate::core::sources::common::SilentObserver;

    #[test]
    fn explicit_proxy_overrides_git_config_without_command_line_credentials() {
        use crate::core::model::ProxyMode;
        let remote = "https://github.com/example/repo.git";
        for custom_url in [None, Some("socks5h://name:secret@127.0.0.1:1080")] {
            let settings = ProxySettings {
                mode: if custom_url.is_some() {
                    ProxyMode::Custom
                } else {
                    ProxyMode::None
                },
                custom_url: custom_url.map(str::to_string),
            };
            let mut command = git_command();
            command
                .env("GIT_CONFIG_COUNT", "3")
                .env("GIT_CONFIG_KEY_0", "http.proxy")
                .env("GIT_CONFIG_VALUE_0", "http://wrong.invalid:1")
                .env("GIT_CONFIG_KEY_1", format!("http.{remote}.proxy"))
                .env("GIT_CONFIG_VALUE_1", "http://wrong.invalid:2")
                .env("GIT_CONFIG_KEY_2", "core.pager")
                .env("GIT_CONFIG_VALUE_2", "preserved");
            configure_proxy(&mut command, &settings, remote).unwrap();
            assert!(
                command
                    .get_args()
                    .all(|arg| !arg.to_string_lossy().contains("secret"))
            );
            let output = command
                .args(["config", "--get-urlmatch", "http.proxy", remote])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
            assert_eq!(
                String::from_utf8(output.stdout).unwrap().trim(),
                custom_url.unwrap_or("")
            );
            let mut command = git_command();
            command
                .env("GIT_CONFIG_COUNT", "1")
                .env("GIT_CONFIG_KEY_0", "core.pager")
                .env("GIT_CONFIG_VALUE_0", "preserved");
            configure_proxy(&mut command, &settings, remote).unwrap();
            let output = command
                .args(["config", "--get", "core.pager"])
                .output()
                .unwrap();
            assert_eq!(
                String::from_utf8(output.stdout).unwrap().trim(),
                "preserved"
            );
        }
    }

    fn test_child(mode: &str) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "core::sources::github::process::tests::git_process_helper",
                "--nocapture",
            ])
            .env("SKILLS_MANAGER_GIT_TEST_MODE", mode)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        command
    }

    #[test]
    fn git_process_helper() {
        let Ok(mode) = std::env::var("SKILLS_MANAGER_GIT_TEST_MODE") else {
            return;
        };
        let child = if mode == "tree" {
            let child = test_child("wait")
                .stdout(Stdio::inherit())
                .stderr(Stdio::inherit())
                .spawn()
                .unwrap();
            std::fs::write(
                std::env::var_os("SKILLS_MANAGER_GIT_TEST_PID").unwrap(),
                child.id().to_string(),
            )
            .unwrap();
            Some(child)
        } else {
            None
        };
        let test_dir = std::env::var_os("SKILLS_MANAGER_GIT_TEST_PID")
            .map(std::path::PathBuf::from)
            .map(|path| path.parent().unwrap().to_path_buf());
        let duration = if mode == "finish" {
            Duration::from_millis(80)
        } else {
            Duration::from_secs(30)
        };
        let started = Instant::now();
        while started.elapsed() < duration && test_dir.as_ref().is_none_or(|path| path.exists()) {
            thread::sleep(GIT_POLL_INTERVAL);
        }
        if let Some(mut child) = child {
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    #[test]
    fn only_remote_operations_have_total_time_limits() {
        assert_eq!(GitOperation::Probe.timeout(), Some(Duration::from_secs(5)));
        assert_eq!(
            GitOperation::LsRemote.timeout(),
            Some(Duration::from_secs(10))
        );
        assert_eq!(
            GitOperation::Fetch.timeout(),
            Some(Duration::from_secs(120))
        );
        for retryable in [false, true] {
            assert_eq!(GitOperation::Local { retryable }.timeout(), None);
        }
        let mut child = test_child("finish").spawn().unwrap();
        assert!(
            wait_git_child(&mut child, false, None, &SilentObserver)
                .unwrap()
                .status
                .success()
        );
    }

    #[test]
    fn silent_git_process_times_out_and_is_reaped() {
        let mut child = test_child("wait").spawn().unwrap();
        let error = wait_git_child(
            &mut child,
            false,
            Some(Duration::from_millis(30)),
            &SilentObserver,
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::Git);
        assert!(error.retryable);
        assert_eq!(error.details.unwrap()["reason"], "timeout");
        assert!(child.try_wait().unwrap().is_some());
    }

    #[test]
    fn cancellation_takes_priority_over_timeout() {
        struct CancelledObserver;
        impl DownloadObserver for CancelledObserver {
            fn check_cancelled(&self) -> Result<()> {
                Err(cancelled_error())
            }
            fn report(&self, _: DownloadProgress) -> Result<()> {
                self.check_cancelled()
            }
        }
        let mut child = test_child("wait").spawn().unwrap();
        let error = wait_git_child(&mut child, false, Some(Duration::ZERO), &CancelledObserver)
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Cancelled);
        assert!(child.try_wait().unwrap().is_some());
    }

    #[cfg(windows)]
    fn spawn_test_tree() -> (tempfile::TempDir, Child) {
        let temp = tempfile::tempdir().unwrap();
        let pid_path = temp.path().join("child.pid");
        let mut child = test_child("tree")
            .env("SKILLS_MANAGER_GIT_TEST_PID", &pid_path)
            .spawn()
            .unwrap();
        let started = Instant::now();
        while !pid_path.exists() && started.elapsed() < Duration::from_secs(5) {
            thread::sleep(GIT_POLL_INTERVAL);
        }
        if !pid_path.exists() {
            terminate_tree(&mut child);
            panic!("transport descendant did not start");
        }
        (temp, child)
    }

    #[cfg(windows)]
    #[test]
    fn timeout_returns_promptly_with_inherited_pipes() {
        let (_temp, mut child) = spawn_test_tree();
        let started = Instant::now();
        let result = wait_git_child(
            &mut child,
            false,
            Some(Duration::from_millis(30)),
            &SilentObserver,
        );
        assert_eq!(result.unwrap_err().details.unwrap()["reason"], "timeout");
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(child.try_wait().unwrap().is_some());
    }

    #[cfg(windows)]
    #[test]
    fn successful_tree_cleanup_closes_descendant_pipes() {
        let (_temp, mut child) = spawn_test_tree();
        let started = Instant::now();
        if terminate_tree(&mut child) {
            // 后代继承管道；树清理成功后读取线程也必须及时结束。
            let output = wait_git_child(&mut child, false, None, &SilentObserver).unwrap();
            assert!(!output.status.success());
        }
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(child.try_wait().unwrap().is_some());
    }

    #[test]
    fn keeps_timeout_errors_after_verbose_progress() {
        let mut stderr = "Receiving objects:  45% (450/1001), 1.20 MiB | 2.00 MiB/s\r".repeat(200);
        stderr.push_str("error: RPC failed; curl 28 Operation too slow. Less than 1 bytes/sec transferred the last 20 seconds\n");
        let (sender, _receiver) = mpsc::channel();
        let captured = read_git_stderr(stderr.as_bytes(), sender);
        assert!(captured.len() <= MAX_GIT_STDERR_BYTES);
        let error = git_error(String::from_utf8_lossy(&captured), true);
        assert_eq!(error.details.unwrap()["reason"], "timeout");
        assert!(error.retryable);
        let error = git_error("RPC failed; curl 28 Connection timed out", true);
        assert_eq!(error.details.unwrap()["reason"], "timeout");
    }

    #[test]
    fn git_failures_keep_distinct_reasons_and_retryability() {
        for (message, reason, retryable) in [
            ("HTTP 429 rate limit", "rate_limited", true),
            ("Authentication failed", "authentication_required", false),
            (
                "Repository not found; could not read Username",
                "repository_not_found",
                false,
            ),
            (
                "couldn't find remote ref refs/heads/missing",
                "reference_not_found",
                false,
            ),
            ("Could not resolve host", "network", true),
        ] {
            let error = git_error(message, true);
            assert_eq!(error.details.unwrap()["reason"], reason);
            assert_eq!(error.retryable, retryable);
        }
    }

    #[test]
    fn parses_git_transfer_progress() {
        let receiving =
            parse_git_progress("Receiving objects:  45% (450/1001), 1.20 MiB | 2.00 MiB/s")
                .unwrap();
        assert_eq!((receiving.current, receiving.total), (450, 1001));
        let updating = parse_git_progress("Updating files: 100% (10/10), done.").unwrap();
        assert_eq!((updating.current, updating.total), (10, 10));
        let resolving = parse_git_progress("Resolving deltas:  60% (6/10)").unwrap();
        assert_eq!((resolving.current, resolving.total), (6, 10));
        assert_eq!(resolving.kind, GitProgressKind::Resolving);
        assert!(parse_git_progress("remote: Enumerating objects: 10, done.").is_none());
        assert!(parse_git_progress("Receiving objects:  45%").is_none());
        assert!(parse_git_progress("Receiving objects: 0% (0/0)").is_none());
    }
}

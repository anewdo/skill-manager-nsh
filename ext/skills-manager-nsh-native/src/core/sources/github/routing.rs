use std::ffi::OsString;
use std::process::Output;
use std::time::Duration;

use super::process::{GitOperation, run_git};
use crate::core::error::{AppError, ErrorCode, Result};
use crate::core::model::ProxySettings;
use crate::core::network::{GithubRoute, RouteFailure};
use crate::core::sources::common::DownloadObserver;

pub(super) fn classify(error: &AppError) -> RouteFailure {
    if error.code != ErrorCode::Git {
        return RouteFailure::Stop;
    }
    if let Some(details) = &error.details {
        match details["routeFailure"].as_str() {
            Some("temporary") => return RouteFailure::Temporary,
            Some("rateLimited") => {
                return RouteFailure::RateLimited(Duration::from_secs(
                    details["retry_after_seconds"].as_u64().unwrap_or(300),
                ));
            }
            Some("stop") => return RouteFailure::Stop,
            _ => {}
        }
    }
    let message = error.message.to_ascii_lowercase();
    if http_status(&message, 429)
        || [
            "too many requests",
            "rate limit exceeded",
            "rate limit reached",
        ]
        .iter()
        .any(|part| message.contains(part))
    {
        let seconds = error
            .details
            .as_ref()
            .and_then(|details| details["retry_after_seconds"].as_u64())
            .unwrap_or(300);
        return RouteFailure::RateLimited(Duration::from_secs(seconds));
    }
    if [401, 403, 404, 407]
        .iter()
        .any(|status| http_status(&message, *status))
        || [
            "authentication failed",
            "authorization failed",
            "invalid username or token",
            "could not read username",
            "could not read password",
            "repository not found",
            "repository does not exist",
            "couldn't find remote ref",
            "not our ref",
            "certificate verify failed",
            "certificate verification failed",
            "certificate problem",
            "unable to get local issuer certificate",
            "self-signed certificate",
            "proxy authentication",
        ]
        .iter()
        .any(|part| message.contains(part))
    {
        return RouteFailure::Stop;
    }
    if error
        .details
        .as_ref()
        .is_some_and(|details| details["reason"] == "timeout")
        || [408, 500, 502, 503, 504]
            .iter()
            .any(|status| http_status(&message, *status))
        || [
            "operation timed out",
            "connection timed out",
            "could not resolve host",
            "could not resolve proxy",
            "couldn't resolve host",
            "failed to connect to",
            "couldn't connect to",
            "connection reset",
            "connection refused",
            "connection closed",
            "connection was aborted",
            "connection aborted",
            "tls handshake",
            "gnutls_handshake",
            "gnutls recv error",
            "tls connection",
            "ssl_connect",
            "ssl_read",
            "ssl_error_syscall",
            "http/2 stream",
            "http2 stream",
            "empty reply from server",
            "early eof",
            "remote end hung up",
            "unexpected disconnect",
            "recv failure",
            "send failure",
        ]
        .iter()
        .any(|part| message.contains(part))
    {
        RouteFailure::Temporary
    } else {
        RouteFailure::Stop
    }
}

pub(super) fn http_status(message: &str, status: u16) -> bool {
    [
        format!("returned error: {status}"),
        format!("http code = {status}"),
        format!("http status {status}"),
        format!("http {status}"),
    ]
    .iter()
    .any(|part| {
        message.match_indices(part).any(|(offset, _)| {
            !message
                .as_bytes()
                .get(offset + part.len())
                .is_some_and(u8::is_ascii_digit)
        })
    })
}

pub(super) fn ls_remote(
    route: &GithubRoute,
    proxy: &ProxySettings,
    refs: &[&str],
    observer: &dyn DownloadObserver,
) -> Result<Output> {
    route.run(
        |remote| {
            observer.check_cancelled()?;
            let mut args = Vec::new();
            args.extend(["ls-remote", "--symref", "--", remote].map(OsString::from));
            args.extend(refs.iter().map(OsString::from));
            run_git(
                args,
                proxy,
                GitOperation::LsRemote,
                Some("starting git"),
                observer,
            )
        },
        classify,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_only_temporary_git_network_failures() {
        for message in [
            "Failed to connect to github.com",
            "GnuTLS recv error",
            "HTTP/2 stream closed",
            "The requested URL returned error: 503",
        ] {
            assert!(matches!(
                classify(&AppError::new(ErrorCode::Git, message)),
                RouteFailure::Temporary
            ));
        }
        for message in [
            "Authentication failed",
            "repository not found",
            "couldn't find remote ref main",
            "The requested URL returned error: 403",
            "fatal: not our ref abc",
            "invalid object",
            "SSL certificate problem: certificate verify failed",
            "The requested URL returned error: 407",
            "unexpected repository https://github.com/owner/429-401-403-404-timeout-ssl-tls.git",
        ] {
            assert!(matches!(
                classify(&AppError::new(ErrorCode::Git, message)),
                RouteFailure::Stop
            ));
        }
        assert!(matches!(
            classify(&AppError::new(ErrorCode::Cancelled, "connection reset")),
            RouteFailure::Stop
        ));
        assert!(matches!(
            classify(&AppError::new(
                ErrorCode::Git,
                "The requested URL returned error: 429"
            )),
            RouteFailure::RateLimited(_)
        ));
    }

    #[test]
    fn http_status_requires_a_complete_status_code() {
        assert!(http_status("the requested url returned error: 403", 403));
        assert!(http_status("http 429 rate limit", 429));
        assert!(!http_status("http 4030", 403));
        assert!(!http_status("https://github.com/owner/repo403.git", 403));
    }
}

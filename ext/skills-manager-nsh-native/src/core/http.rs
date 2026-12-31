use std::io::Read;
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine;
use hyper_util::client::proxy::matcher::Matcher;
use reqwest::blocking::{Client, ClientBuilder, Response};
use sha2::{Digest, Sha256};

use super::error::{AppError, ErrorCode, Result};
use super::model::{ProxyMode, ProxySettings};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);

pub fn build_client(proxy: &ProxySettings, timeout: Duration) -> Result<Client> {
    client_builder(proxy)?
        .timeout(timeout)
        .build()
        .map_err(AppError::internal)
}

fn client_builder(proxy: &ProxySettings) -> Result<ClientBuilder> {
    let mut builder = Client::builder()
        .user_agent(concat!("skills-manager-nsh/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(CONNECT_TIMEOUT)
        .gzip(true)
        .https_only(true);

    match proxy.mode {
        ProxyMode::System => {}
        ProxyMode::None => {
            builder = builder.no_proxy();
        }
        ProxyMode::Custom => {
            let proxy_url =
                custom_proxy_url(proxy)?.expect("custom proxy mode requires a validated proxy URL");
            let configured = reqwest::Proxy::all(proxy_url)
                .map_err(|_| AppError::invalid_input("custom proxy URL is invalid"))?;
            builder = builder.no_proxy().proxy(configured);
        }
    }

    Ok(builder)
}

#[derive(Default)]
pub struct HttpClient {
    cached: Mutex<Option<(String, Client)>>,
}

impl HttpClient {
    fn client(&self, proxy: &ProxySettings) -> Result<Client> {
        let key = proxy_cache_key(proxy)?;
        let mut cached = self.cached.lock().map_err(AppError::internal)?;
        if let Some((previous, client)) = cached.as_ref()
            && previous == &key
        {
            return Ok(client.clone());
        }
        let client = client_builder(proxy)?.build().map_err(AppError::internal)?;
        *cached = Some((key, client.clone()));
        Ok(client)
    }

    /// Fetches a URL through the configured proxy and returns its UTF-8 body.
    pub fn get_text(
        &self,
        proxy: &ProxySettings,
        url: &str,
        timeout: Duration,
        max_bytes: u64,
    ) -> Result<String> {
        let bytes = self.get_bytes(proxy, url, timeout, max_bytes)?;
        String::from_utf8(bytes).map_err(|_| invalid_response("response is not UTF-8"))
    }

    pub(crate) fn get_bytes(
        &self,
        proxy: &ProxySettings,
        url: &str,
        timeout: Duration,
        max_bytes: u64,
    ) -> Result<Vec<u8>> {
        let response = self
            .client(proxy)?
            .get(url)
            .timeout(timeout)
            .send()
            .map_err(|error| network_error(url, error))?
            .error_for_status()
            .map_err(|error| network_error(url, error))?;
        read_bytes(response, url, max_bytes)
    }
}

fn read_bytes(response: Response, url: &str, max_bytes: u64) -> Result<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|length| length > max_bytes)
    {
        return Err(invalid_response("response exceeds the size limit"));
    }
    let mut bytes = Vec::new();
    response
        .take(max_bytes + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| {
            AppError::new(
                ErrorCode::Network,
                format!("failed to read response from {url}: {error}"),
            )
            .retryable(true)
        })?;
    if bytes.len() as u64 > max_bytes {
        return Err(invalid_response("response exceeds the size limit"));
    }
    Ok(bytes)
}

fn network_error(url: &str, error: reqwest::Error) -> AppError {
    let retryable = error.is_timeout()
        || error.is_connect()
        || error.status().is_some_and(|status| {
            status.as_u16() == 408 || status.as_u16() == 429 || status.is_server_error()
        });
    let details = serde_json::json!({
        "status": error.status().map(|status| status.as_u16()),
        "reason": if error.is_timeout() { "timeout" } else { "network" },
    });
    AppError::new(
        ErrorCode::Network,
        redact_proxy_credentials(&format!("request failed for {url}: {error}"), None),
    )
    .retryable(retryable)
    .with_details(details)
}

fn invalid_response(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::Network, message)
}

pub fn custom_proxy_url(proxy: &ProxySettings) -> Result<Option<String>> {
    if proxy.mode != ProxyMode::Custom {
        return Ok(None);
    }
    let proxy_url = proxy
        .custom_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .ok_or_else(|| AppError::invalid_input("custom proxy URL is required"))?;
    let normalized = if proxy_url.contains("://") {
        proxy_url.to_string()
    } else {
        format!("http://{proxy_url}")
    };
    let mut parsed = reqwest::Url::parse(&normalized)
        .map_err(|_| AppError::invalid_input("custom proxy URL is invalid"))?;
    if proxy_url
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
        || !matches!(parsed.scheme(), "http" | "https" | "socks5" | "socks5h")
        || parsed.host_str().is_none()
        || !matches!(parsed.path(), "" | "/")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(AppError::invalid_input(
            "custom proxy must be an HTTP(S) or SOCKS5 URL with a host and no path, query or fragment",
        ));
    }
    if matches!(parsed.scheme(), "socks5" | "socks5h") && parsed.port().is_none() {
        parsed
            .set_port(Some(1080))
            .expect("SOCKS proxy supports ports");
    }
    Ok(Some(parsed.as_str().trim_end_matches('/').to_string()))
}

/// 系统模式与 reqwest 使用同一解析器，包含环境变量、系统配置和 NO_PROXY。
pub(crate) fn effective_proxy_url(proxy: &ProxySettings, remote: &str) -> Result<Option<String>> {
    match proxy.mode {
        ProxyMode::None => Ok(None),
        ProxyMode::Custom => custom_proxy_url(proxy),
        ProxyMode::System => {
            let Some(intercept) = remote
                .parse()
                .ok()
                .and_then(|uri| Matcher::from_system().intercept(&uri))
            else {
                return Ok(None);
            };
            intercepted_proxy_url(&intercept).map(Some)
        }
    }
}

fn intercepted_proxy_url(
    intercept: &hyper_util::client::proxy::matcher::Intercept,
) -> Result<String> {
    let mut url = reqwest::Url::parse(&intercept.uri().to_string())
        .map_err(|_| AppError::invalid_input("system proxy URL is invalid"))?;
    let credentials = if let Some(auth) = intercept.basic_auth() {
        let encoded = auth
            .to_str()
            .ok()
            .and_then(|value| value.strip_prefix("Basic "))
            .ok_or_else(|| AppError::invalid_input("system proxy credentials are invalid"))?;
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .ok()
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .ok_or_else(|| AppError::invalid_input("system proxy credentials are invalid"))?;
        Some(
            decoded
                .split_once(':')
                .map(|(user, pass)| (user.to_owned(), pass.to_owned()))
                .unwrap_or((decoded, String::new())),
        )
    } else {
        intercept
            .raw_auth()
            .map(|(user, pass)| (user.to_owned(), pass.to_owned()))
    };
    if let Some((user, pass)) = credentials {
        url.set_username(&user)
            .map_err(|_| AppError::invalid_input("system proxy username is invalid"))?;
        url.set_password(Some(&pass))
            .map_err(|_| AppError::invalid_input("system proxy password is invalid"))?;
    }
    if matches!(url.scheme(), "socks5" | "socks5h") && url.port().is_none() {
        url.set_port(Some(1080))
            .expect("SOCKS proxy supports ports");
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

pub(crate) fn proxy_cache_key(proxy: &ProxySettings) -> Result<String> {
    let mut digest = Sha256::new();
    digest.update(format!("{:?}", proxy.mode));
    if proxy.mode == ProxyMode::System {
        for variable in [
            "HTTP_PROXY",
            "http_proxy",
            "HTTPS_PROXY",
            "https_proxy",
            "ALL_PROXY",
            "all_proxy",
            "NO_PROXY",
            "no_proxy",
            "REQUEST_METHOD",
        ] {
            digest.update(variable);
            let value = std::env::var_os(variable);
            digest.update(format!("{value:?}"));
        }
        #[cfg(windows)]
        if let Ok(settings) = windows_registry::CURRENT_USER
            .open("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings")
        {
            digest.update(settings.get_u32("ProxyEnable").unwrap_or(0).to_le_bytes());
            for key in ["ProxyServer", "ProxyOverride"] {
                digest.update(settings.get_string(key).unwrap_or_default());
                digest.update([0]);
            }
        }
        #[cfg(not(windows))]
        digest.update(format!("{:?}", Matcher::from_system()));
    } else if let Some(url) = custom_proxy_url(proxy)? {
        digest.update(url);
    }
    Ok(hex::encode(digest.finalize()))
}

pub(crate) fn redact_proxy_credentials(message: &str, proxy_url: Option<&str>) -> String {
    let mut sanitized = message.to_string();
    if let Some(url) = proxy_url.and_then(|value| reqwest::Url::parse(value).ok()) {
        for encoded in [Some(url.username()), url.password()]
            .into_iter()
            .flatten()
            .filter(|value| !value.is_empty())
        {
            let decoded = percent_encoding::percent_decode_str(encoded).decode_utf8_lossy();
            sanitized = sanitized
                .replace(encoded, "[redacted]")
                .replace(decoded.as_ref(), "[redacted]");
        }
    }
    let mut start = 0;
    while let Some(offset) = sanitized[start..].find("://") {
        let authority = start + offset + 3;
        let end = sanitized[authority..]
            .find(['/', ' ', '\r', '\n', '\t', '\'', '"'])
            .map_or(sanitized.len(), |offset| authority + offset);
        if let Some(at) = sanitized[authority..end].rfind('@') {
            sanitized.replace_range(authority..authority + at, "[redacted]");
            start = authority + "[redacted]".len() + 1;
        } else {
            start = end;
        }
    }
    sanitized
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    use std::thread;
    use std::time::Instant;

    use super::*;

    fn local_http_client() -> (HttpClient, ProxySettings) {
        let proxy = ProxySettings {
            mode: ProxyMode::None,
            custom_url: None,
        };
        let client = client_builder(&proxy)
            .unwrap()
            .https_only(false)
            .build()
            .unwrap();
        (
            HttpClient {
                cached: Mutex::new(Some((proxy_cache_key(&proxy).unwrap(), client))),
            },
            proxy,
        )
    }

    fn accept(listener: &TcpListener) -> TcpStream {
        listener.set_nonblocking(true).unwrap();
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match listener.accept() {
                Ok((stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    return stream;
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "no request reached the server");
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => panic!("failed to accept request: {error}"),
            }
        }
    }

    fn read_request(stream: &mut TcpStream) -> String {
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut reader = BufReader::new(stream);
        let mut request = String::new();
        while !request.ends_with("\r\n\r\n") {
            assert!(reader.read_line(&mut request).unwrap() > 0);
        }
        request
    }

    fn write_response(stream: &mut TcpStream, body: &[u8], headers: &str) -> std::io::Result<()> {
        write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n{headers}\r\n",
            body.len()
        )?;
        stream.write_all(body)
    }

    #[test]
    fn request_timeouts_do_not_change_other_requests() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let mut stream = accept(&listener);
            for _ in 0..2 {
                read_request(&mut stream);
                thread::sleep(Duration::from_millis(150));
                let _ = write_response(&mut stream, b"ok", "");
            }
            let mut stream = accept(&listener);
            read_request(&mut stream);
            thread::sleep(Duration::from_millis(150));
            write_response(&mut stream, b"ok", "").unwrap();
        });
        let (http, proxy) = local_http_client();
        assert_eq!(
            http.get_text(&proxy, &url, Duration::from_secs(2), 16)
                .unwrap(),
            "ok"
        );
        let error = http
            .get_text(&proxy, &url, Duration::from_millis(30), 16)
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        assert!(error.retryable);
        assert_eq!(
            http.get_text(&proxy, &url, Duration::from_secs(2), 16)
                .unwrap(),
            "ok"
        );
        server.join().unwrap();
    }

    #[test]
    fn reuses_connections_and_limits_decompressed_gzip() {
        let body = "a".repeat(4096);
        // 4096 个 ASCII a 的 gzip 数据。
        let compressed = [
            31, 139, 8, 0, 0, 0, 0, 0, 0, 10, 237, 193, 1, 13, 0, 0, 0, 194, 160, 172, 239, 95,
            194, 30, 14, 40, 0, 0, 0, 160, 115, 3, 115, 220, 153, 156, 0, 16, 0, 0,
        ];
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            let mut stream = accept(&listener);
            for _ in 0..2 {
                let request = read_request(&mut stream).to_ascii_lowercase();
                assert!(request.contains("accept-encoding: gzip\r\n"));
                write_response(&mut stream, &compressed, "Content-Encoding: gzip\r\n").unwrap();
            }
        });
        let (http, mut proxy) = local_http_client();
        assert_eq!(
            http.get_text(&proxy, &url, Duration::from_secs(2), 4096)
                .unwrap(),
            body
        );
        proxy.custom_url = Some("unused proxy URL".to_string());
        let error = http
            .get_text(&proxy, &url, Duration::from_secs(2), 128)
            .unwrap_err();
        assert_eq!(error.code, ErrorCode::Network);
        assert_eq!(error.message, "response exceeds the size limit");
        assert!(!error.retryable);
        server.join().unwrap();
    }

    #[test]
    fn new_requests_use_the_new_proxy() {
        let http = HttpClient::default();
        for _ in 0..2 {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let proxy = ProxySettings {
                mode: ProxyMode::Custom,
                custom_url: Some(format!("http://{}", listener.local_addr().unwrap())),
            };
            let server = thread::spawn(move || {
                let mut stream = accept(&listener);
                let request = read_request(&mut stream);
                assert!(request.starts_with("CONNECT example.invalid:443 HTTP/1.1\r\n"));
                stream
                    .write_all(
                        b"HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                    )
                    .unwrap();
            });
            assert!(
                http.get_text(
                    &proxy,
                    "https://example.invalid/",
                    Duration::from_secs(2),
                    16
                )
                .is_err()
            );
            server.join().unwrap();
        }
    }

    #[test]
    fn validates_custom_proxy_configuration() {
        for custom_url in [
            None,
            Some(""),
            Some("socks4://127.0.0.1:1080"),
            Some("http://proxy.local/path"),
            Some("http://proxy.local?query"),
            Some("http://proxy.local#fragment"),
            Some("http://user name@proxy.local"),
            Some("not a URL"),
        ] {
            let settings = ProxySettings {
                mode: ProxyMode::Custom,
                custom_url: custom_url.map(str::to_string),
            };
            assert!(build_client(&settings, Duration::from_secs(1)).is_err());
        }
    }

    #[test]
    fn accepts_all_supported_proxy_modes() {
        for settings in [
            ProxySettings::default(),
            ProxySettings {
                mode: ProxyMode::None,
                custom_url: None,
            },
            ProxySettings {
                mode: ProxyMode::Custom,
                custom_url: Some("http://127.0.0.1:7897".to_string()),
            },
            ProxySettings {
                mode: ProxyMode::Custom,
                custom_url: Some("127.0.0.1:7897".to_string()),
            },
            ProxySettings {
                mode: ProxyMode::Custom,
                custom_url: Some("socks5://user:password@127.0.0.1:1080".to_string()),
            },
            ProxySettings {
                mode: ProxyMode::Custom,
                custom_url: Some("socks5h://127.0.0.1".to_string()),
            },
        ] {
            build_client(&settings, Duration::from_secs(1)).unwrap();
        }
    }

    #[test]
    fn normalizes_custom_proxy_urls_to_an_http_scheme() {
        let bare = ProxySettings {
            mode: ProxyMode::Custom,
            custom_url: Some(" 127.0.0.1:7897 ".to_string()),
        };
        assert_eq!(
            custom_proxy_url(&bare).unwrap().as_deref(),
            Some("http://127.0.0.1:7897")
        );

        let secure = ProxySettings {
            mode: ProxyMode::Custom,
            custom_url: Some("https://proxy.local:8443".to_string()),
        };
        assert_eq!(
            custom_proxy_url(&secure).unwrap().as_deref(),
            Some("https://proxy.local:8443")
        );
        let socks = ProxySettings {
            mode: ProxyMode::Custom,
            custom_url: Some("socks5h://proxy.local".to_string()),
        };
        assert_eq!(
            custom_proxy_url(&socks).unwrap().as_deref(),
            Some("socks5h://proxy.local:1080")
        );
    }

    #[test]
    fn system_matcher_preserves_auth_and_no_proxy() {
        let matcher = Matcher::builder()
            .https("http://name:pass%40word@127.0.0.1:7897")
            .no(".internal.test,127.0.0.0/8")
            .build();
        for remote in [
            "https://internal.test/",
            "https://sub.internal.test/",
            "https://127.0.0.1/",
        ] {
            assert!(matcher.intercept(&remote.parse().unwrap()).is_none());
        }
        let intercept = matcher
            .intercept(&"https://example.invalid/".parse().unwrap())
            .unwrap();
        assert_eq!(
            intercepted_proxy_url(&intercept).unwrap(),
            "http://name:pass%40word@127.0.0.1:7897"
        );
        let matcher = Matcher::builder()
            .all("socks5h://name:pass%40word@127.0.0.1")
            .build();
        let intercept = matcher
            .intercept(&"https://example.invalid/".parse().unwrap())
            .unwrap();
        assert_eq!(
            intercepted_proxy_url(&intercept).unwrap(),
            "socks5h://name:pass%40word@127.0.0.1:1080"
        );
    }

    #[test]
    fn proxy_errors_hide_credentials() {
        let message = "proxy http://alice:pass%40word@localhost failed for alice pass@word";
        let sanitized =
            redact_proxy_credentials(message, Some("http://alice:pass%40word@localhost"));
        for secret in ["alice", "pass%40word", "pass@word"] {
            assert!(!sanitized.contains(secret));
        }
        assert!(
            !redact_proxy_credentials("invalid socks5h://name:secret@host/", None)
                .contains("secret")
        );
    }

    #[test]
    fn http_and_git_use_socks_auth_and_dns_policy() {
        use crate::core::sources::github::process::probe_github;
        for scheme in ["socks5", "socks5h"] {
            for git in [false, true] {
                let listener = TcpListener::bind("127.0.0.1:0").unwrap();
                let settings = ProxySettings {
                    mode: ProxyMode::Custom,
                    custom_url: Some(format!(
                        "{scheme}://name:secret@{}",
                        listener.local_addr().unwrap()
                    )),
                };
                let server = thread::spawn(move || {
                    let mut stream = accept(&listener);
                    stream
                        .set_read_timeout(Some(Duration::from_secs(3)))
                        .unwrap();
                    let mut greeting = [0; 2];
                    stream.read_exact(&mut greeting).unwrap();
                    assert_eq!(greeting[0], 5);
                    let mut methods = vec![0; greeting[1] as usize];
                    stream.read_exact(&mut methods).unwrap();
                    assert!(methods.contains(&2));
                    stream.write_all(&[5, 2]).unwrap();
                    let mut auth = [0; 2];
                    stream.read_exact(&mut auth).unwrap();
                    assert_eq!(auth, [1, 4]);
                    let mut username = [0; 4];
                    stream.read_exact(&mut username).unwrap();
                    assert_eq!(&username, b"name");
                    let mut size = [0];
                    stream.read_exact(&mut size).unwrap();
                    let mut password = vec![0; size[0] as usize];
                    stream.read_exact(&mut password).unwrap();
                    assert_eq!(password, b"secret");
                    stream.write_all(&[1, 0]).unwrap();
                    let mut request = [0; 4];
                    stream.read_exact(&mut request).unwrap();
                    assert_eq!(&request[..3], &[5, 1, 0]);
                    if scheme == "socks5h" {
                        assert_eq!(request[3], 3);
                    } else {
                        assert!(matches!(request[3], 1 | 4));
                    }
                    stream.write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0]).unwrap();
                });
                let remote = if scheme == "socks5h" {
                    "https://github.com/repo.git"
                } else {
                    "https://localhost/repo.git"
                };
                if git {
                    assert!(probe_github(remote, &settings).is_err());
                } else {
                    assert!(
                        build_client(&settings, Duration::from_secs(3))
                            .unwrap()
                            .get(remote)
                            .send()
                            .is_err()
                    );
                }
                server.join().unwrap();
            }
        }
    }

    #[test]
    fn system_proxy_child_helper() {
        let Ok(mode) = std::env::var("SKILLS_MANAGER_PROXY_TEST") else {
            return;
        };
        let proxy = ProxySettings::default();
        if mode == "bypass" {
            assert!(
                effective_proxy_url(&proxy, "https://github.com/repo.git")
                    .unwrap()
                    .is_none()
            );
            return;
        }
        let url = "https://github.com/repo.git";
        assert!(
            HttpClient::default()
                .get_text(&proxy, url, Duration::from_secs(2), 16)
                .is_err()
        );
        assert!(crate::core::sources::github::process::probe_github(url, &proxy).is_err());
    }

    #[test]
    fn system_http_and_git_share_environment_and_bypass_rules() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let proxy_url = format!("http://name:secret@{}", listener.local_addr().unwrap());
        let server = thread::spawn(move || {
            for _ in 0..2 {
                let mut stream = accept(&listener);
                assert!(
                    read_request(&mut stream).starts_with("CONNECT github.com:443 HTTP/1.1\r\n")
                );
                stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
            }
        });
        for mode in ["proxy", "bypass"] {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "core::http::tests::system_proxy_child_helper",
                    "--nocapture",
                ])
                .env("SKILLS_MANAGER_PROXY_TEST", mode)
                .env("HTTPS_PROXY", &proxy_url)
                .env("https_proxy", &proxy_url)
                .env("ALL_PROXY", "http://wrong.invalid:1")
                .env("all_proxy", "http://wrong.invalid:1")
                .env(
                    "NO_PROXY",
                    if mode == "bypass" {
                        ".github.com"
                    } else {
                        "example.internal"
                    },
                )
                .env(
                    "no_proxy",
                    if mode == "bypass" {
                        ".github.com"
                    } else {
                        "example.internal"
                    },
                )
                .env_remove("REQUEST_METHOD")
                .env("GIT_CONFIG_COUNT", "2")
                .env("GIT_CONFIG_KEY_0", "http.proxy")
                .env("GIT_CONFIG_VALUE_0", "http://wrong.invalid:2")
                .env("GIT_CONFIG_KEY_1", "http.https://github.com/repo.git.proxy")
                .env("GIT_CONFIG_VALUE_1", "http://wrong.invalid:3")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{} {}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        server.join().unwrap();
    }
}

use std::io::Read;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use reqwest::blocking::{Client, ClientBuilder, Response};

use super::error::{AppError, ErrorCode, Result};
use super::model::{ConnectivityCheck, ConnectivityTarget, ProxyMode, ProxySettings};

const CONNECTIVITY_TARGETS: [(ConnectivityTarget, &str); 2] = [
    (ConnectivityTarget::GitHub, "https://github.com/"),
    (ConnectivityTarget::SkillsSh, "https://skills.sh/"),
];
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
                .map_err(|error| AppError::invalid_input(error.to_string()))?;
            builder = builder.proxy(configured);
        }
    }

    Ok(builder)
}

#[derive(Default)]
pub struct HttpClient {
    cached: Mutex<Option<(ProxySettings, Client)>>,
}

impl HttpClient {
    fn client(&self, proxy: &ProxySettings) -> Result<Client> {
        let key = ProxySettings {
            mode: proxy.mode,
            custom_url: custom_proxy_url(proxy)?,
        };
        let mut cached = self.cached.lock().map_err(AppError::internal)?;
        if let Some((previous, client)) = cached.as_ref()
            && previous == &key
        {
            return Ok(client.clone());
        }
        let client = client_builder(&key)?.build().map_err(AppError::internal)?;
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
        let response = self
            .client(proxy)?
            .get(url)
            .timeout(timeout)
            .send()
            .map_err(|error| network_error(url, error))?
            .error_for_status()
            .map_err(|error| network_error(url, error))?;
        read_text(response, url, max_bytes)
    }
}

fn read_text(response: Response, url: &str, max_bytes: u64) -> Result<String> {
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
    String::from_utf8(bytes).map_err(|_| invalid_response("response is not UTF-8"))
}

fn network_error(url: &str, error: reqwest::Error) -> AppError {
    let retryable = error.is_timeout()
        || error.is_connect()
        || error.status().is_some_and(|status| {
            status.as_u16() == 408 || status.as_u16() == 429 || status.is_server_error()
        });
    AppError::new(
        ErrorCode::Network,
        format!("request failed for {url}: {error}"),
    )
    .retryable(retryable)
}

fn invalid_response(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::Network, message)
}

/// Probes every download source through the configured proxy.
pub fn test_connectivity(proxy: &ProxySettings) -> Result<Vec<ConnectivityCheck>> {
    let client = build_client(proxy, Duration::from_secs(10))?;
    let mut checks = Vec::with_capacity(CONNECTIVITY_TARGETS.len());
    for (target, url) in CONNECTIVITY_TARGETS {
        let started = Instant::now();
        let check = match client.head(url).send() {
            Ok(response) => {
                let status = response.status();
                ConnectivityCheck {
                    target,
                    ok: status.is_success(),
                    latency_ms: started.elapsed().as_millis() as u64,
                    error: (!status.is_success()).then(|| format!("HTTP {}", status.as_u16())),
                }
            }
            Err(error) => ConnectivityCheck {
                target,
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(error.to_string()),
            },
        };
        checks.push(check);
    }
    Ok(checks)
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
    let parsed = reqwest::Url::parse(&normalized)
        .map_err(|_| AppError::invalid_input("custom proxy URL is invalid"))?;
    if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
        return Err(AppError::invalid_input(
            "custom proxy must be an HTTP(S) URL with a host",
        ));
    }
    Ok(Some(normalized))
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    use std::thread;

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
                cached: Mutex::new(Some((proxy.clone(), client))),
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
            Some("socks5://127.0.0.1:1080"),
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
    }
}

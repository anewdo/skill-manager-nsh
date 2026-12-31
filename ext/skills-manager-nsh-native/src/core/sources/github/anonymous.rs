use std::ffi::OsString;
use std::process::{Command, Stdio};
use std::sync::OnceLock;

use tempfile::TempDir;

use crate::core::error::{AppError, ErrorCode, Result};

static TLS_CONFIG: OnceLock<Result<Vec<OsString>>> = OnceLock::new();

fn tls_config() -> Result<&'static [OsString]> {
    TLS_CONFIG
        .get_or_init(|| {
            let output = Command::new("git")
                .args(["config", "--get-regexp", "^http\\.(sslbackend|sslcainfo)$"])
                .stdin(Stdio::null())
                .output()
                .map_err(|_| {
                    AppError::new(ErrorCode::Git, "failed to read Git TLS configuration")
                })?;
            if !output.status.success() && output.status.code() != Some(1) {
                return Err(AppError::new(
                    ErrorCode::Git,
                    "failed to read Git TLS configuration",
                ));
            }
            let output = String::from_utf8(output.stdout)
                .map_err(|_| AppError::new(ErrorCode::Git, "Git TLS configuration is not UTF-8"))?;
            Ok(tls_args(&output))
        })
        .as_ref()
        .map(|values| values.as_slice())
        .map_err(Clone::clone)
}

fn tls_args(output: &str) -> Vec<OsString> {
    output
        .lines()
        .filter_map(|line| {
            let (key, value) = line.split_once(' ')?;
            matches!(
                key.to_ascii_lowercase().as_str(),
                "http.sslbackend" | "http.sslcainfo"
            )
            .then(|| {
                [
                    OsString::from("-c"),
                    OsString::from(format!("{key}={value}")),
                ]
            })
        })
        .flatten()
        .collect()
}

pub(super) fn configure(command: &mut Command, remote: &str) -> Result<Option<TempDir>> {
    let Ok(url) = reqwest::Url::parse(remote) else {
        return Ok(None);
    };
    if !matches!(url.scheme(), "http" | "https") || url.host_str() == Some("github.com") {
        return Ok(None);
    }
    let home = tempfile::Builder::new()
        .prefix("skills-manager-git-anonymous-")
        .tempdir()?;
    let directory = home.path();
    // 镜像只访问公开仓库，独立 HOME 与配置阻止 helper、header、cookie、netrc 泄漏。
    command
        .current_dir(directory)
        .env("HOME", directory)
        .env("USERPROFILE", directory)
        .env("CURL_HOME", directory)
        .env("XDG_CONFIG_HOME", directory)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", directory.join("empty.config"))
        .env("GIT_CONFIG_SYSTEM", directory.join("empty.config"))
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .env_remove("GIT_ASKPASS")
        .env_remove("SSH_ASKPASS")
        .env_remove("GIT_CONFIG")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_SSL_CERT")
        .env_remove("GIT_SSL_KEY")
        .env_remove("GIT_SSL_CERT_PASSWORD_PROTECTED")
        .env_remove("GIT_CONFIG_PARAMETERS")
        .env_remove("GIT_CONFIG_COUNT");
    for (key, _) in std::env::vars_os() {
        if key.to_str().is_some_and(|key| {
            key.starts_with("GIT_CONFIG_KEY_") || key.starts_with("GIT_CONFIG_VALUE_")
        }) {
            command.env_remove(key);
        }
    }
    command.args([
        "-c",
        "credential.helper=",
        "-c",
        "http.extraHeader=",
        "-c",
        "http.cookieFile=",
        "-c",
        "http.saveCookies=false",
    ]);
    command.args(tls_config()?);
    Ok(Some(home))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mirror_commands_have_isolated_credentials() {
        let mut command = Command::new("git");
        let _home = configure(
            &mut command,
            "https://gh-proxy.com/https://github.com/a/b.git",
        )
        .unwrap();
        let env: Vec<_> = command.get_envs().collect();
        assert!(env.iter().any(|(key, value)| *key == "GIT_CONFIG_NOSYSTEM"
            && *value == Some(std::ffi::OsStr::new("1"))));
        assert!(
            env.iter()
                .any(|(key, value)| *key == "GIT_CONFIG_COUNT" && value.is_none())
        );
        assert!(command.get_current_dir().is_some());
        let mut origin = Command::new("git");
        configure(&mut origin, "https://github.com/a/b.git").unwrap();
        assert_eq!(origin.get_envs().count(), 0);
        assert_eq!(origin.get_args().count(), 0);
    }

    #[test]
    fn preserves_only_whitelisted_git_tls_configuration() {
        let args = tls_args(
            "http.sslbackend openssl\nhttp.sslcainfo C:/Git CA/cert.pem\nhttp.extraheader Authorization: secret\nhttp.sslverify false\n",
        );
        assert_eq!(
            args,
            [
                "-c",
                "http.sslbackend=openssl",
                "-c",
                "http.sslcainfo=C:/Git CA/cert.pem"
            ]
            .map(OsString::from)
        );
    }
}

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::time::{Duration, SystemTime};

use base64::Engine;

use super::error::{AppError, ErrorCode, Result};
use super::http::HttpClient;
use super::model::ProxySettings;
use super::sources::skills_sh::valid_github_owner;

const CACHE_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const MAX_BYTES: u64 = 512 * 1024;
const TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) fn load(
    http: &HttpClient,
    proxy: &ProxySettings,
    cache_dir: &Path,
    owner: &str,
) -> Result<String> {
    load_with(cache_dir, owner, SystemTime::now(), |url| {
        http.get_bytes(proxy, url, TIMEOUT, MAX_BYTES)
    })
}

fn load_with(
    cache_dir: &Path,
    owner: &str,
    now: SystemTime,
    fetch: impl FnOnce(&str) -> Result<Vec<u8>>,
) -> Result<String> {
    let owner = owner.trim().to_ascii_lowercase();
    if owner.len() > 39 || owner.contains("--") || !valid_github_owner(&owner) {
        return Err(AppError::invalid_input("invalid GitHub avatar owner"));
    }
    // 固定前缀避免 con、nul 等合法 Owner 触发 Windows 保留文件名。
    let path = cache_dir.join(format!("avatar-{owner}.img"));
    if let Ok(file) = File::open(&path)
        && let Ok(metadata) = file.metadata()
        && metadata.len() <= MAX_BYTES
        && metadata
            .modified()
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age < CACHE_TTL)
    {
        let mut bytes = Vec::new();
        if file.take(MAX_BYTES + 1).read_to_end(&mut bytes).is_ok()
            && let Ok(data_url) = data_url(&bytes)
        {
            return Ok(data_url);
        }
    }

    let bytes = fetch(&format!("https://github.com/{owner}.png?size=80"))?;
    let data_url = data_url(&bytes)?;
    let cached = (|| -> std::io::Result<()> {
        fs::create_dir_all(cache_dir)?;
        let mut pending = tempfile::NamedTempFile::new_in(cache_dir)?;
        pending.write_all(&bytes)?;
        pending.persist(&path).map_err(|error| error.error)?;
        Ok(())
    })();
    if let Err(error) = cached {
        log::warn!("failed to cache GitHub avatar: {error}");
    }
    Ok(data_url)
}

fn data_url(bytes: &[u8]) -> Result<String> {
    let invalid = || AppError::new(ErrorCode::Network, "invalid GitHub avatar image");
    if bytes.len() as u64 > MAX_BYTES {
        return Err(invalid());
    }
    let mime = nsh_core::image_header::sniff(bytes).ok_or_else(invalid)?;
    let complete = match mime {
        "image/png" => bytes.ends_with(b"\0\0\0\0IEND\xaeB`\x82"),
        "image/jpeg" => bytes.ends_with(&[0xff, 0xd9]),
        _ => false,
    };
    let (width, height) = nsh_core::image_header::read_size(bytes).ok_or_else(invalid)?;
    if !complete || width == 0 || height == 0 || width > 512 || height > 512 {
        return Err(invalid());
    }
    Ok(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    ))
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    fn png() -> Vec<u8> {
        nsh_core::image::rgba_png(1, 1, &[255, 0, 0, 255])
    }

    #[test]
    fn normalizes_owners_and_reuses_disk_cache_after_restart() {
        let cache = tempfile::tempdir().unwrap();
        let first = load_with(cache.path(), " Vercel-Labs ", SystemTime::now(), |url| {
            assert_eq!(url, "https://github.com/vercel-labs.png?size=80");
            Ok(png())
        })
        .unwrap();
        assert!(first.starts_with("data:image/png;base64,"));
        let second = load_with(cache.path(), "vercel-labs", SystemTime::now(), |_| {
            panic!("fresh disk cache should not request the network")
        })
        .unwrap();
        assert_eq!(first, second);
        assert_eq!(fs::read_dir(cache.path()).unwrap().count(), 1);
    }

    #[test]
    fn refreshes_expired_and_corrupt_cache_atomically() {
        let cache = tempfile::tempdir().unwrap();
        let now = SystemTime::now();
        load_with(cache.path(), "con", now, |_| Ok(png())).unwrap();
        let path = cache.path().join("avatar-con.img");
        assert!(path.is_file());
        let called = Cell::new(false);
        load_with(
            cache.path(),
            "con",
            now + CACHE_TTL + Duration::from_secs(1),
            |_| {
                called.set(true);
                Ok(png())
            },
        )
        .unwrap();
        assert!(called.get());
        fs::write(&path, b"corrupt image").unwrap();
        load_with(cache.path(), "con", SystemTime::now(), |_| Ok(png())).unwrap();
        assert_eq!(fs::read(path).unwrap(), png());
        assert_eq!(fs::read_dir(cache.path()).unwrap().count(), 1);
    }

    #[test]
    fn invalid_owner_and_downloads_never_replace_cached_image() {
        let cache = tempfile::tempdir().unwrap();
        for owner in [
            "",
            "../owner",
            "a/b",
            "-owner",
            "owner-",
            "a--b",
            &"a".repeat(40),
        ] {
            assert_eq!(
                load_with(cache.path(), owner, SystemTime::now(), |_| panic!())
                    .unwrap_err()
                    .code,
                ErrorCode::InvalidInput
            );
        }
        assert_eq!(fs::read_dir(cache.path()).unwrap().count(), 0);
        let now = SystemTime::now();
        load_with(cache.path(), "owner", now, |_| Ok(png())).unwrap();
        let path = cache.path().join("avatar-owner.img");
        for bytes in [
            b"<html>error</html>".to_vec(),
            png()[..40].to_vec(),
            vec![0; MAX_BYTES as usize + 1],
            nsh_core::image::rgba_png(513, 1, &vec![0; 513 * 4]),
        ] {
            assert!(
                load_with(
                    cache.path(),
                    "owner",
                    now + CACHE_TTL + Duration::from_secs(1),
                    |_| Ok(bytes)
                )
                .is_err()
            );
            assert_eq!(fs::read(&path).unwrap(), png());
            assert_eq!(fs::read_dir(cache.path()).unwrap().count(), 1);
        }
        assert!(
            load_with(
                cache.path(),
                "owner",
                now + CACHE_TTL + Duration::from_secs(1),
                |_| Err(AppError::new(ErrorCode::Network, "failed"))
            )
            .is_err()
        );
        assert_eq!(fs::read(path).unwrap(), png());
    }

    #[test]
    fn unavailable_cache_still_returns_downloaded_image() {
        let cache = tempfile::NamedTempFile::new().unwrap();
        let result = load_with(cache.path(), "owner", SystemTime::now(), |_| Ok(png())).unwrap();
        assert_eq!(result, data_url(&png()).unwrap());
        assert_eq!(fs::metadata(cache.path()).unwrap().len(), 0);
    }

    #[test]
    #[ignore = "uses GitHub's live avatar endpoint"]
    fn live_avatar_download_then_reads_cache_with_unavailable_proxy() {
        let cache = tempfile::tempdir().unwrap();
        let http = HttpClient::default();
        let unavailable = ProxySettings {
            mode: super::super::model::ProxyMode::Custom,
            custom_url: Some("http://127.0.0.1:9".into()),
        };
        assert!(load(&http, &unavailable, cache.path(), "vercel-labs").is_err());
        assert_eq!(fs::read_dir(cache.path()).unwrap().count(), 0);
        let first = load(
            &http,
            &ProxySettings::default(),
            cache.path(),
            "vercel-labs",
        )
        .unwrap();
        assert_eq!(
            load(&http, &unavailable, cache.path(), "Vercel-Labs").unwrap(),
            first
        );
        assert!(first.starts_with("data:image/"));
        assert_eq!(fs::read_dir(cache.path()).unwrap().count(), 1);
    }
}

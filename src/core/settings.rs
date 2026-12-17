use super::error::Result;
use super::http;
use super::model::{Settings, SettingsPatch};
use super::network;
use super::store::Store;

pub fn update(store: &Store, patch: SettingsPatch) -> Result<Settings> {
    let mirror_url_patched = patch
        .github_mirror
        .as_ref()
        .is_some_and(|mirror| mirror.url.is_some());
    let mut updated = patch.apply_to(&store.settings()?);
    updated.proxy = http::normalize_proxy(&updated.proxy)?;
    if !mirror_url_patched && !network::is_known_github_mirror(&updated.github_mirror.url) {
        updated.github_mirror.url = network::DEFAULT_GITHUB_MIRROR.to_string();
    }
    updated.github_mirror = network::normalize_github_mirror(&updated.github_mirror)?;
    store.save_settings(&updated)?;
    Ok(updated)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::error::ErrorCode;
    use crate::core::model::{Language, ProxyMode, Theme};

    fn patch(value: serde_json::Value) -> SettingsPatch {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn update_merges_persists_and_normalizes_the_proxy() {
        let store = Store::in_memory().unwrap();

        let updated = update(
            &store,
            patch(serde_json::json!({
                "theme": "dark",
                "proxy": { "mode": "custom", "custom_url": "127.0.0.1:7897" }
            })),
        )
        .unwrap();
        assert_eq!(updated.language, Language::ZhCn);
        assert_eq!(updated.theme, Theme::Dark);
        assert_eq!(updated.proxy.mode, ProxyMode::Custom);
        assert_eq!(
            updated.proxy.custom_url.as_deref(),
            Some("http://127.0.0.1:7897")
        );

        let updated = update(&store, patch(serde_json::json!({ "language": "en" }))).unwrap();
        assert_eq!(updated.language, Language::En);
        assert_eq!(updated.theme, Theme::Dark);
        assert_eq!(store.settings().unwrap(), updated);
    }

    #[test]
    fn mirror_must_be_an_offered_line_and_legacy_urls_fall_back() {
        let store = Store::in_memory().unwrap();

        let updated = update(
            &store,
            patch(serde_json::json!({
                "github_mirror": { "enabled": true, "url": "https://ghfast.top/" }
            })),
        )
        .unwrap();
        assert_eq!(updated.github_mirror.url, "https://ghfast.top");

        let error = update(
            &store,
            patch(serde_json::json!({
                "github_mirror": { "enabled": true, "url": "https://mirror.example.com" }
            })),
        )
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::InvalidInput);

        let mut legacy = store.settings().unwrap();
        legacy.github_mirror.url = "https://mirror.example.com".to_string();
        store.save_settings(&legacy).unwrap();
        let updated = update(&store, patch(serde_json::json!({ "theme": "dark" }))).unwrap();
        assert_eq!(updated.github_mirror.url, "https://gh-proxy.com");
    }

    #[test]
    fn invalid_proxy_rejects_the_whole_patch_without_writing() {
        let store = Store::in_memory().unwrap();
        let before = store.settings().unwrap();

        for custom_url in [None, Some(""), Some("socks5://127.0.0.1:1080")] {
            let error = update(
                &store,
                patch(serde_json::json!({
                    "language": "en",
                    "proxy": { "mode": "custom", "custom_url": custom_url }
                })),
            )
            .unwrap_err();
            assert_eq!(error.code, ErrorCode::InvalidInput);
            assert_eq!(store.settings().unwrap(), before);
        }
    }
}

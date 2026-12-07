use crate::connection::code;
use tauri::Url;

/// What `update_client` does with the catalogue's entry: a package from anywhere but the saved
/// origin is refused; the version is installed only once the person confirmed that one (true),
/// otherwise offered (false). The plugin has already checked the signature by then.
pub fn decide(
    origin: &Url,
    download: &Url,
    version: &str,
    expected: Option<&str>,
) -> Result<bool, &'static str> {
    if download.origin() != origin.origin()
        || !download.username().is_empty()
        || download.password().is_some()
    {
        return Err(code::UPDATE_ORIGIN);
    }
    Ok(expected == Some(version))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use tauri_plugin_updater::UpdaterExt;

    #[test]
    fn installs_only_the_confirmed_version_from_the_saved_origin() {
        let origin = Url::parse("https://equipe.example").unwrap();
        let package = Url::parse("https://equipe.example/desktop/updates/0.2.0/x.tar.gz").unwrap();
        assert_eq!(decide(&origin, &package, "0.2.0", Some("0.2.0")), Ok(true));
        // Not confirmed yet, or confirmed for another version: offered, never installed.
        assert_eq!(decide(&origin, &package, "0.2.0", None), Ok(false));
        assert_eq!(decide(&origin, &package, "0.2.0", Some("0.1.9")), Ok(false));
        for other in [
            "https://cdn.example/desktop/updates/0.2.0/x.tar.gz",
            "http://equipe.example/desktop/updates/0.2.0/x.tar.gz",
            "https://equipe.example:8443/x.tar.gz",
            "https://user@equipe.example/x.tar.gz",
            "https://:secret@equipe.example/x.tar.gz",
        ] {
            let url = Url::parse(other).unwrap();
            assert_eq!(
                decide(&origin, &url, "0.2.0", Some("0.2.0")),
                Err(code::UPDATE_ORIGIN),
                "{other}"
            );
        }
    }

    // P5: the shipped updater configuration, with a test key from `pnpm test:native` in place of
    // the release key, accepts only the package signed for the announced version.
    #[test]
    fn the_updater_refuses_tampered_truncated_and_mis_signed_packages() {
        let path = std::env::var("CREWMUNK_UPDATE_VECTORS")
            .expect("run through `pnpm --filter @crewmunk/desktop test:native`");
        let vectors: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let bytes = |name: &str| -> Vec<u8> {
            let hex = vectors[name].as_str().unwrap();
            (0..hex.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
                .collect()
        };
        let shipped: Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let mut config = shipped["plugins"]["updater"].clone();
        assert_eq!(config["requireSignedVersion"], json!(true));
        assert!(config["pubkey"].as_str().is_some_and(|key| !key.is_empty()));
        config["pubkey"] = vectors["pubkey"].clone();
        let mut context = tauri::test::mock_context(tauri::test::noop_assets());
        context
            .config_mut()
            .plugins
            .0
            .insert("updater".into(), config);
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_updater::Builder::new().build())
            .build(context)
            .unwrap();
        // As update_client builds it: the saved origin's catalogue is the one endpoint.
        let catalogue = Url::parse("https://equipe.example/desktop/updates/latest.json").unwrap();
        let updater = app
            .updater_builder()
            .endpoints(vec![catalogue])
            .unwrap()
            .target("p5-test")
            .build()
            .unwrap();
        let offer = |signature: &str, version: &str| {
            updater
                .restore_update(json!({
                    "version": version,
                    "platforms": { "p5-test": {
                        "url": "https://equipe.example/desktop/updates/x.tar.gz",
                        "signature": signature,
                    }},
                }))
                .unwrap()
        };
        let signature = |name: &str| vectors["signatures"][name].as_str().unwrap().to_string();
        let version = vectors["version"].as_str().unwrap();
        let update = offer(&signature("good"), version).expect("a newer version is offered");
        assert!(update.verify(&bytes("package")).is_ok());
        assert!(update.verify(&bytes("tampered")).is_err());
        // An interrupted download is never installed: the bytes no longer match.
        assert!(update.verify(&bytes("truncated")).is_err());
        for refused in ["otherVersion", "unversioned", "otherKey"] {
            let update = offer(&signature(refused), version).unwrap();
            assert!(update.verify(&bytes("package")).is_err(), "{refused}");
        }
        // No automatic downgrade: going back is a reinstall of an earlier signed package.
        assert!(offer(&signature("good"), "0.0.1").is_none());
    }
}

use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::time::Duration;
use tauri::Url;

/// Stable error codes returned to the setup page, which shows them from `ui/messages.js`.
pub mod code {
    macro_rules! codes {
        ($($name:ident = $code:literal,)*) => {
            $(pub const $name: &str = $code;)*
            #[cfg(test)]
            pub const ALL: &[&str] = &[$($code),*];
        };
    }
    codes! {
        FORBIDDEN = "command.forbidden",
        CONFIG_DIR = "settings.unavailable",
        READ = "settings.read",
        WRITE = "settings.write",
        BUSY = "connection.busy",
        INVALID = "origin.invalid",
        SAVED = "origin.saved",
        TLS = "tls.unavailable",
        UNREACHABLE = "server.unreachable",
        INCOMPATIBLE = "server.incompatible",
        OPEN = "window.open",
        SHOW = "window.show",
        CLOSE = "window.close",
        UNCONNECTED = "update.unconnected",
        UPDATER = "update.config",
        CATALOGUE = "update.catalogue",
        UPDATE_ORIGIN = "update.origin",
        INSTALL = "update.install",
        SOLO_DATA = "solo.data",
        SOLO_RUNNING = "solo.running",
        SOLO_UNAVAILABLE = "solo.unavailable",
        SOLO_START = "solo.start",
        SOLO_CHOICE = "solo.choice",
    }
}

use code::INVALID;
const PROTOCOL: &str = "1";
const SETTINGS: &str = "instance";

pub fn origin(input: &str) -> Result<Url, &'static str> {
    let input = input.trim();
    if input.len() > 2048
        || !input
            .get(..8)
            .is_some_and(|s| s.eq_ignore_ascii_case("https://"))
        || input
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err(INVALID);
    }
    let rest = &input[8..];
    let authority = rest.strip_suffix('/').unwrap_or(rest);
    if authority.is_empty() || authority.contains(['@', '/', '?', '#']) {
        return Err(INVALID);
    }
    let url = Url::parse(input).map_err(|_| INVALID)?;
    if !web_target(&url) {
        return Err(INVALID);
    }
    Ok(url)
}

pub fn web_target(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && !matches!(
            url.host_str().map(|name| name.trim_end_matches('.')),
            None | Some("tauri.localhost" | "ipc.localhost" | "asset.localhost")
        )
}

/// The solo window's only origin: the loopback server this app started. Team windows keep
/// `web_target`, which never allows plain HTTP.
pub fn solo_target(url: &Url, port: u16) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(port)
        && url.username().is_empty()
        && url.password().is_none()
}

pub fn read(dir: &Path) -> Result<Option<String>, &'static str> {
    match fs::read_to_string(dir.join(SETTINGS)) {
        Ok(text) => origin(&text)
            .map(|url| Some(url.origin().ascii_serialization()))
            .map_err(|_| code::SAVED),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(code::READ),
    }
}

pub fn save(dir: &Path, url: &Url) -> Result<(), &'static str> {
    let write = || -> io::Result<()> {
        fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        file.write_all(url.origin().ascii_serialization().as_bytes())?;
        file.as_file().sync_all()?;
        file.persist(dir.join(SETTINGS))?;
        Ok(())
    };
    write().map_err(|_| code::WRITE)
}

pub async fn check(url: &Url) -> Result<(), &'static str> {
    let client = reqwest::Client::builder()
        .https_only(true)
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| code::TLS)?;
    let mut endpoint = url.clone();
    endpoint.set_path("/api/desktop");
    let response = client
        .get(endpoint)
        .send()
        .await
        .map_err(|_| code::UNREACHABLE)?;
    if response.status() != 204
        || response
            .headers()
            .get("x-crewmunk-desktop-protocol")
            .and_then(|v| v.to_str().ok())
            != Some(PROTOCOL)
    {
        return Err(code::INCOMPATIBLE);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_an_https_origin() {
        assert_eq!(
            origin(" https://EQUIPE.example:443/ ").unwrap().as_str(),
            "https://equipe.example/"
        );
        assert_eq!(origin("https://[::1]:8443").unwrap().port(), Some(8443));
        for invalid in [
            "",
            "http://host",
            "https://",
            "https://name@host",
            "https://@host",
            "https://host/x/..",
            "https://host/?",
            "https://host/#",
            "https://host\\x",
            "https:///host",
            "https://TAURI.localhost.",
            "https://ipc.localhost",
            "https://host\n/path",
        ] {
            assert_eq!(origin(invalid).unwrap_err(), "origin.invalid", "{invalid}");
        }
    }
    #[test]
    fn plain_http_on_127_0_0_1_is_allowed_for_the_solo_window_only() {
        let solo = Url::parse("http://127.0.0.1:4321/api/e1/local-access?token=x").unwrap();
        assert!(solo_target(&solo, 4321));
        assert!(solo_target(
            &Url::parse("http://127.0.0.1:4321/projects").unwrap(),
            4321
        ));
        for other in [
            "http://127.0.0.1:4322/",
            "http://127.0.0.1/",
            "http://localhost:4321/",
            "http://[::1]:4321/",
            "https://127.0.0.1:4321/",
            "http://user@127.0.0.1:4321/",
            "http://:secret@127.0.0.1:4321/",
            "https://equipe.example/",
        ] {
            assert!(!solo_target(&Url::parse(other).unwrap(), 4321), "{other}");
        }
        // A team address or team window navigation never reaches the loopback server.
        assert!(!web_target(&solo));
        assert_eq!(
            origin("http://127.0.0.1:4321").unwrap_err(),
            "origin.invalid"
        );
    }
    // P5: the release manifest signs the server's value and the host updater refuses a change.
    #[test]
    fn speaks_the_protocol_the_server_announces() {
        let contracts = include_str!("../../../../packages/contracts/src/e1.ts");
        assert!(contracts.contains(&format!("export const DESKTOP_PROTOCOL = \"{PROTOCOL}\";")));
    }
    #[test]
    fn replaces_the_saved_origin_across_launches() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(read(dir.path()).unwrap(), None);
        for name in ["https://equipe.example", "https://pilote.example:8443"] {
            save(dir.path(), &origin(name).unwrap()).unwrap();
            assert_eq!(read(dir.path()).unwrap().as_deref(), Some(name));
        }
        fs::write(dir.path().join(SETTINGS), "http://obsolete").unwrap();
        assert_eq!(read(dir.path()).unwrap_err(), "origin.saved");
    }
}

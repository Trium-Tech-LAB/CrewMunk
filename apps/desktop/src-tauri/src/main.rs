#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod connection;
mod solo;
mod update;

use connection::code;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tauri::async_runtime::Mutex;
use tauri::menu::{Menu, MenuBuilder, SubmenuBuilder};
use tauri::webview::NewWindowResponse;
use tauri::{
    AppHandle, Manager, RunEvent, Runtime, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};
use tauri_plugin_updater::UpdaterExt;

const SETUP: &str = "setup";
const SOLO_WINDOW: &str = "workspace-solo";
static NEXT_WINDOW: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, PartialEq)]
enum Lang {
    En,
    Fr,
}

impl Lang {
    /// "fr", "fr-CA"… give French; any other or missing tag falls back to English.
    fn parse(tag: Option<&str>) -> Self {
        match tag.and_then(|t| t.split(['-', '_']).next()) {
            Some(base) if base.eq_ignore_ascii_case("fr") => Lang::Fr,
            _ => Lang::En,
        }
    }
}

/// The menu item that brings the setup page back (D46).
const SWITCH: &str = "switch";

/// Custom menu labels: (switch item, quit item, edit submenu).
fn labels(lang: Lang) -> (&'static str, &'static str, &'static str) {
    match lang {
        Lang::En => ("Switch workspace…", "Quit Crewmunk", "Edit"),
        Lang::Fr => ("Changer d’espace…", "Quitter Crewmunk", "Édition"),
    }
}

// Undo, cut, copy… stay predefined items so the OS localizes them.
fn menu<R: Runtime, M: Manager<R>>(app: &M, lang: Lang) -> tauri::Result<Menu<R>> {
    let (switch, quit, edit) = labels(lang);
    let instance = SubmenuBuilder::new(app, "Crewmunk")
        .text(SWITCH, switch)
        .separator()
        .quit_with_text(quit)
        .build()?;
    let edit = SubmenuBuilder::new(app, edit)
        .undo()
        .redo()
        .separator()
        .cut()
        .copy()
        .paste()
        .select_all()
        .build()?;
    MenuBuilder::new(app).item(&instance).item(&edit).build()
}

static FRENCH_MENU: AtomicBool = AtomicBool::new(false);

/// Rebuilds the menu when the locale changes. It is cosmetic and never fails the command, but on
/// Windows and Linux Tauri removes the old menu before setting the new one, so a failed swap can
/// leave a window without a menu; the language is only recorded on success, so the next call retries.
fn localize_menu<R: Runtime>(app: &AppHandle<R>, locale: Option<&str>) {
    let lang = Lang::parse(locale);
    let french = lang == Lang::Fr;
    if FRENCH_MENU.load(Ordering::Relaxed) != french
        && menu(app, lang).and_then(|m| app.set_menu(m)).is_ok()
    {
        FRENCH_MENU.store(french, Ordering::Relaxed);
    }
}

/// D46 launch sizes in points, (width, height): the page a window aims to show, and the window's
/// minimum.
const MAIN: (f64, f64) = (1440.0, 900.0);
const MAIN_MIN: (f64, f64) = (620.0, 460.0);
const SETUP_SIZE: (f64, f64) = (960.0, 680.0);
const SETUP_MIN: (f64, f64) = (450.0, 420.0);
/// What Tauri's inner height holds above the page: on macOS the title bar, drawn over a full-size
/// content view (28 points, 32 measured on macOS 26); on Windows and Linux the menu bar each window
/// carries, added once the window is sized (about 20).
const CHROME_INSIDE: f64 = if cfg!(target_os = "macos") {
    32.0
} else {
    20.0
};
/// Room kept between the inner size and the usable area's edges: 48 across; down, 24, plus on
/// Windows and Linux the title bar, outside the inner size there (about 32).
const MARGIN: (f64, f64) = if cfg!(target_os = "macos") {
    (48.0, 24.0)
} else {
    (48.0, 56.0)
};

/// A window's inner size at launch: room for a `page` of the target size, capped to the usable
/// `area` less `MARGIN`, never under `min`; the target when the screen cannot be read.
fn launch_size(page: (f64, f64), min: (f64, f64), area: Option<(f64, f64)>) -> (f64, f64) {
    let target = (page.0, page.1 + CHROME_INSIDE);
    let (width, height) = area.map_or(target, |(width, height)| {
        (
            target.0.min(width - MARGIN.0),
            target.1.min(height - MARGIN.1),
        )
    });
    (width.max(min.0), height.max(min.1))
}

/// The usable area (no menu bar, Dock or taskbar) of the primary screen, where `center` puts a new
/// window, in points: the pixels Windows reports are divided by that screen's own scale.
fn work_area<R: Runtime>(app: &AppHandle<R>) -> Option<(f64, f64)> {
    let monitor = app.primary_monitor().ok().flatten()?;
    let area = monitor
        .work_area()
        .size
        .to_logical::<f64>(monitor.scale_factor());
    Some((area.width, area.height))
}

/// A team or solo workspace window, hidden until it is ready, sized to the screen.
fn workspace_window<'a, R: Runtime>(
    app: &'a AppHandle<R>,
    label: &str,
    url: Url,
) -> WebviewWindowBuilder<'a, R, AppHandle<R>> {
    let (width, height) = launch_size(MAIN, MAIN_MIN, work_area(app));
    WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .title("Crewmunk")
        .inner_size(width, height)
        .min_inner_size(MAIN_MIN.0, MAIN_MIN.1)
        .center()
        .visible(false)
        .disable_drag_drop_handler()
}

fn local_page(url: &Url) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    )
}

fn settings_dir(window: &WebviewWindow) -> Result<PathBuf, &'static str> {
    if window.label() != SETUP || !window.url().is_ok_and(|url| local_page(&url)) {
        return Err(code::FORBIDDEN);
    }
    window.path().app_config_dir().map_err(|_| code::CONFIG_DIR)
}

/// An HTTPS link from a workspace opens in its own window, held to that link's origin.
fn open_link<R: Runtime>(app: &AppHandle<R>, link: Url) -> NewWindowResponse<R> {
    if connection::web_target(&link) {
        let app = app.clone();
        let allowed = link.origin();
        let label = format!("link-{}", NEXT_WINDOW.fetch_add(1, Ordering::Relaxed));
        // On Windows, create the independent webview outside the WebView2 callback.
        tauri::async_runtime::spawn(async move {
            let title = format!("Crewmunk · {}", link.host_str().unwrap_or_default());
            let _ = WebviewWindowBuilder::new(&app, label, WebviewUrl::External(link))
                .title(title)
                .on_navigation(move |target| {
                    connection::web_target(target) && target.origin() == allowed
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .disable_drag_drop_handler()
                .build();
        });
    }
    NewWindowResponse::Deny
}

#[tauri::command]
fn saved_origin(
    window: WebviewWindow,
    locale: Option<String>,
) -> Result<(Option<String>, bool), &'static str> {
    let dir = settings_dir(&window)?;
    // The setup page calls this first at every launch, with or without a saved address.
    localize_menu(window.app_handle(), locale.as_deref());
    // D46: with a remembered solo choice the page starts solo itself, and keeps the saved address
    // (if readable) for the full page should that start fail.
    let local = window.path().app_local_data_dir();
    let saved = connection::read(&dir);
    if local.is_ok_and(|local| solo::remembered(&local)) {
        return Ok((saved.ok().flatten(), true));
    }
    Ok((saved?, false))
}

#[tauri::command]
async fn connect(
    window: WebviewWindow,
    address: String,
    locale: Option<String>,
) -> Result<(), &'static str> {
    let dir = settings_dir(&window)?;
    let local = window
        .path()
        .app_local_data_dir()
        .map_err(|_| code::SOLO_CHOICE)?;
    let mutex = window.state::<Mutex<()>>();
    let _guard = mutex.try_lock().map_err(|_| code::BUSY)?;
    let url = connection::origin(&address)?;
    localize_menu(window.app_handle(), locale.as_deref());
    connection::check(&url).await?;
    let old = window
        .webview_windows()
        .into_values()
        .find(|w| w.label().starts_with("workspace-"));
    if let Some(existing) = old
        .as_ref()
        .filter(|w| w.url().is_ok_and(|u| u.origin() == url.origin()))
    {
        existing
            .show()
            .and_then(|_| existing.set_focus())
            .map_err(|_| code::OPEN)?;
        return window.hide().map_err(|_| code::CLOSE);
    }
    let allowed = url.origin();
    let app = window.app_handle().clone();
    let label = format!("workspace-{}", NEXT_WINDOW.fetch_add(1, Ordering::Relaxed));
    let workspace = workspace_window(window.app_handle(), &label, url.clone())
        .on_navigation(move |target| {
            target.origin() == allowed
                && target.username().is_empty()
                && target.password().is_none()
        })
        .on_new_window(move |link, _| open_link(&app, link))
        .build()
        .map_err(|_| code::OPEN)?;
    if let Err(error) = keep_team(&dir, &local, &url) {
        let _ = workspace.destroy();
        return Err(error);
    }
    workspace
        .show()
        .and_then(|_| workspace.set_focus())
        .map_err(|_| code::SHOW)?;
    if let Some(previous) = old {
        let _ = previous.destroy();
    }
    window.hide().map_err(|_| code::CLOSE)
}

/// A team just connected becomes the last choice: the solo choice is forgotten first, or the
/// connection fails with the reason, so the next launch never goes solo behind the person's back.
fn keep_team(dir: &Path, local: &Path, url: &Url) -> Result<(), &'static str> {
    solo::forget(local)?;
    connection::save(dir, url)
}

/// The solo server started by this app instance, stopped with its window or the app.
#[derive(Default)]
struct SoloServer(std::sync::Mutex<Option<solo::Server>>);

impl SoloServer {
    fn stop(&self) {
        let server = self.0.lock().ok().and_then(|mut server| server.take());
        if let Some(server) = server {
            server.stop();
        }
    }
}

fn stop_solo<R: Runtime>(app: &AppHandle<R>) {
    app.state::<SoloServer>().stop();
}

/// D11: starts the bundled solo server and opens its workspace, signed in by the launch token.
#[tauri::command]
async fn start_solo(window: WebviewWindow, locale: Option<String>) -> Result<(), &'static str> {
    settings_dir(&window)?;
    let mutex = window.state::<Mutex<()>>();
    let _guard = mutex.try_lock().map_err(|_| code::BUSY)?;
    localize_menu(window.app_handle(), locale.as_deref());
    let app = window.app_handle().clone();
    if let Some(existing) = app.get_webview_window(SOLO_WINDOW) {
        existing
            .show()
            .and_then(|_| existing.set_focus())
            .map_err(|_| code::SHOW)?;
        return window.hide().map_err(|_| code::CLOSE);
    }
    let data = app
        .path()
        .app_local_data_dir()
        .map_err(|_| code::SOLO_DATA)?
        .join("solo");
    let resources = app
        .path()
        .resource_dir()
        .map_err(|_| code::SOLO_UNAVAILABLE)?
        .join("solo");
    // Tauri installs the `node` externalBin beside the app's own executable.
    let node = std::env::current_exe()
        .map_err(|_| code::SOLO_UNAVAILABLE)?
        .with_file_name(if cfg!(windows) { "node.exe" } else { "node" });
    let starting = solo::spawn(&node, &resources, &data)?;
    // Kept from the start: quitting while it starts stops it too (RunEvent::Exit).
    if let Ok(mut slot) = app.state::<SoloServer>().0.lock() {
        *slot = Some(starting.server);
    }
    let ready = starting.ready;
    let waited = tauri::async_runtime::spawn_blocking(move || solo::wait_ready(ready)).await;
    let url = match waited {
        Ok(Ok(url)) => url,
        failed => {
            let app = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || stop_solo(&app)).await;
            return Err(match failed {
                Ok(Err(error)) => error,
                _ => code::SOLO_START,
            });
        }
    };
    // The port main-solo reported (access_url requires one); the solo window stays on it.
    let Some(port) = url.port() else {
        let app = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || stop_solo(&app)).await;
        return Err(code::SOLO_START);
    };
    let old = window
        .webview_windows()
        .into_values()
        .find(|w| w.label().starts_with("workspace-"));
    let links = app.clone();
    let built = workspace_window(&app, SOLO_WINDOW, url)
        .on_navigation(move |target| connection::solo_target(target, port))
        .on_new_window(move |link, _| open_link(&links, link))
        .build();
    let Ok(workspace) = built else {
        let app = app.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || stop_solo(&app)).await;
        return Err(code::OPEN);
    };
    workspace
        .show()
        .and_then(|_| workspace.set_focus())
        .map_err(|_| code::SHOW)?;
    if let Some(previous) = old {
        let _ = previous.destroy();
    }
    window.hide().map_err(|_| code::CLOSE)
}

/// "Switch workspace…" without its windows: stops the solo server as quitting does (stdin closed,
/// then PostgreSQL), waits for a start or connection still running, forgets the solo choice, then
/// runs `windows` before the next command can start.
fn leave_solo(server: &SoloServer, busy: &Mutex<()>, local: Option<&Path>, windows: impl FnOnce()) {
    // Before the lock: a solo start in progress then fails at once instead of being waited for.
    server.stop();
    let _guard = busy.blocking_lock();
    // Again, for a start that got its server between the first stop and the lock.
    server.stop();
    // Not forgotten: the reloaded setup page says so (`saved_origin` still reports solo).
    if let Some(local) = local {
        let _ = solo::forget(local);
    }
    windows();
}

/// Run off the main thread: a stop can take 10 s.
fn switch_workspace<R: Runtime>(app: &AppHandle<R>) {
    if let Some(solo) = app.get_webview_window(SOLO_WINDOW) {
        let _ = solo.hide();
    }
    let local = app.path().app_local_data_dir().ok();
    let busy = app.state::<Mutex<()>>();
    leave_solo(&app.state::<SoloServer>(), &busy, local.as_deref(), || {
        if let Some(solo) = app.get_webview_window(SOLO_WINDOW) {
            let _ = solo.destroy();
        }
        if let Some(setup) = app.get_webview_window(SETUP) {
            // `?switch`: the reloaded page offers every choice instead of reopening the saved one.
            if let Ok(mut page) = setup.url() {
                page.set_query(Some("switch"));
                let _ = setup.navigate(page);
            }
            let _ = setup.show().and_then(|_| setup.set_focus());
        }
    });
}

#[tauri::command]
async fn update_client(
    window: WebviewWindow,
    expected: Option<String>,
) -> Result<Option<String>, &'static str> {
    let dir = settings_dir(&window)?;
    let mutex = window.state::<Mutex<()>>();
    let _guard = mutex.try_lock().map_err(|_| code::BUSY)?;
    let saved = connection::read(&dir)?.ok_or(code::UNCONNECTED)?;
    let origin = connection::origin(&saved)?;
    let mut endpoint = origin.clone();
    endpoint.set_path("/desktop/updates/latest.json");
    let updater = window
        .updater_builder()
        .endpoints(vec![endpoint])
        .and_then(|b| {
            b.timeout(Duration::from_secs(30))
                .configure_client(|c| {
                    c.https_only(true)
                        .redirect(reqwest::redirect::Policy::none())
                })
                .build()
        })
        .map_err(|_| code::UPDATER)?;
    let Some(update) = updater.check().await.map_err(|_| code::CATALOGUE)? else {
        return Ok(None);
    };
    if !update::decide(
        &origin,
        &update.download_url,
        &update.version,
        expected.as_deref(),
    )? {
        return Ok(Some(update.version));
    }
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|_| code::INSTALL)?;
    window.app_handle().restart()
}

fn main() {
    tauri::Builder::default()
        .manage(Mutex::new(()))
        .manage(SoloServer::default())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            saved_origin,
            connect,
            start_solo,
            update_client
        ])
        // English until the setup page sends its locale with `saved_origin` or `connect`.
        .menu(|app| menu(app, Lang::En))
        .on_menu_event(|app, event| {
            if event.id().as_ref() == SWITCH {
                let app = app.clone();
                std::thread::spawn(move || switch_workspace(&app));
            }
        })
        .on_window_event(|window, event| {
            if matches!(event, WindowEvent::Destroyed) && window.label() == SOLO_WINDOW {
                let app = window.app_handle().clone();
                std::thread::spawn(move || stop_solo(&app));
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label().starts_with("link-") {
                    return;
                }
                if window.label() == SETUP
                    && window
                        .webview_windows()
                        .keys()
                        .any(|label| label.starts_with("workspace-"))
                {
                    api.prevent_close();
                    let _ = window.hide();
                } else if window.label() == SETUP
                    || !window
                        .get_webview_window(SETUP)
                        .is_some_and(|w| w.is_visible().unwrap_or(false))
                {
                    window.app_handle().exit(0);
                }
            }
        })
        .setup(|app| {
            let (width, height) = launch_size(SETUP_SIZE, SETUP_MIN, work_area(app.handle()));
            WebviewWindowBuilder::new(app, SETUP, WebviewUrl::App("index.html".into()))
                .title("Crewmunk")
                .inner_size(width, height)
                .min_inner_size(SETUP_MIN.0, SETUP_MIN.1)
                .center()
                // The page sets its localized <title>; Tauri does not copy it to the title bar itself.
                .on_document_title_changed(|window, title| {
                    if !title.is_empty() {
                        let _ = window.set_title(&title);
                    }
                })
                .on_navigation(local_page)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build()?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to start Crewmunk")
        .run(|app, event| {
            // Quitting, or closing the last window, stops the solo server (at most 10 s).
            if let RunEvent::Exit = event {
                stop_solo(app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_or_unknown_locale_falls_back_to_english() {
        for (tag, lang) in [
            (None, Lang::En),
            (Some(""), Lang::En),
            (Some("de-DE"), Lang::En),
            (Some("en-GB"), Lang::En),
            (Some("fry"), Lang::En),
            (Some("fr"), Lang::Fr),
            (Some("FR-ca"), Lang::Fr),
            (Some("fr_BE"), Lang::Fr),
        ] {
            assert_eq!(Lang::parse(tag), lang, "{tag:?}");
        }
    }

    #[test]
    fn menu_labels_follow_the_locale() {
        assert_eq!(
            labels(Lang::En),
            ("Switch workspace…", "Quit Crewmunk", "Edit")
        );
        assert_eq!(
            labels(Lang::Fr),
            ("Changer d’espace…", "Quitter Crewmunk", "Édition")
        );
    }

    #[test]
    fn launch_windows_fill_the_usable_screen_area_within_their_minimum() {
        // D46: the sizes are what the page gets; Tauri's inner size also holds `CHROME_INSIDE`.
        let page = |(width, height): (f64, f64)| (width, height - CHROME_INSIDE);
        // A 13-inch MacBook's usable area is about 1440 x 860 points.
        #[cfg(target_os = "macos")]
        {
            // A 1392 x 836 window (12 points to spare above and below), its page 1392 x 804.
            assert_eq!(
                launch_size(MAIN, MAIN_MIN, Some((1440.0, 860.0))),
                (1392.0, 836.0)
            );
            assert_eq!(
                page(launch_size(MAIN, MAIN_MIN, Some((1280.0, 740.0)))),
                (1232.0, 684.0)
            );
        }
        // Windows and Linux put the title bar outside the inner size, the menu bar inside.
        #[cfg(not(target_os = "macos"))]
        assert_eq!(
            page(launch_size(MAIN, MAIN_MIN, Some((1440.0, 860.0)))),
            (1392.0, 784.0)
        );
        // The setup page gets its whole 960 x 680 there; a large screen gets the target, not more.
        assert_eq!(
            page(launch_size(SETUP_SIZE, SETUP_MIN, Some((1440.0, 860.0)))),
            SETUP_SIZE
        );
        assert_eq!(
            page(launch_size(MAIN, MAIN_MIN, Some((2560.0, 1415.0)))),
            MAIN
        );
        // No screen to read: the target.
        assert_eq!(page(launch_size(MAIN, MAIN_MIN, None)), MAIN);
        assert_eq!(page(launch_size(SETUP_SIZE, SETUP_MIN, None)), SETUP_SIZE);
        // A tiny screen never takes a window under its minimum.
        assert_eq!(launch_size(MAIN, MAIN_MIN, Some((600.0, 400.0))), MAIN_MIN);
        assert_eq!(
            launch_size(SETUP_SIZE, SETUP_MIN, Some((480.0, 300.0))),
            SETUP_MIN
        );
    }

    #[test]
    fn connecting_to_a_team_forgets_the_solo_choice_or_says_it_could_not() {
        let root = tempfile::tempdir().unwrap();
        let (settings, local) = (root.path().join("config"), root.path().join("local"));
        std::fs::create_dir(&local).unwrap();
        std::fs::write(local.join("workspace"), "solo").unwrap();
        let url = connection::origin("https://equipe.example").unwrap();
        keep_team(&settings, &local, &url).unwrap();
        assert!(!solo::remembered(&local));
        assert_eq!(
            connection::read(&settings).unwrap().as_deref(),
            Some("https://equipe.example")
        );
        // Not forgotten (a folder in its place): reported, and no address kept either, so the
        // next launch never goes solo silently.
        let other = root.path().join("other");
        std::fs::create_dir(local.join("workspace")).unwrap();
        assert_eq!(keep_team(&other, &local, &url).unwrap_err(), "solo.choice");
        assert_eq!(connection::read(&other).unwrap(), None);
    }

    #[cfg(unix)]
    #[test]
    fn switching_stops_the_solo_server_then_forgets_the_choice() {
        use solo::tests::{answers, fake_server, no_spawn_meanwhile};
        use std::path::Path;
        use std::time::Instant;
        // A start in progress (never ready) holds the command lock, as `start_solo` does; once the
        // switch stops it, a second start gets its server before the lock is released.
        let (first, data) = fake_server("while read -r _; do :; done\n");
        let (second, _) = fake_server(&answers(0, 4321));
        let local = data.parent().unwrap().to_path_buf();
        let _serial = no_spawn_meanwhile();
        let server = SoloServer::default();
        let busy = Mutex::new(());
        let (held, holding) = std::sync::mpsc::channel();
        let begun = Instant::now();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let _guard = busy.blocking_lock();
                let sh = Path::new("/bin/sh");
                let starting = solo::spawn(sh, &first.path().join("resources"), &data).unwrap();
                *server.0.lock().unwrap() = Some(starting.server);
                held.send(()).unwrap();
                let stopped = starting.ready.recv_timeout(Duration::from_secs(5));
                assert!(
                    matches!(stopped, Ok(Err(_))),
                    "the switch must stop the start"
                );
                // Its data dir is free once the switch's stop has returned.
                let mut next = solo::spawn(sh, &second.path().join("resources"), &data);
                for _ in 0..250 {
                    if !matches!(next, Err("solo.running")) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                    next = solo::spawn(sh, &second.path().join("resources"), &data);
                }
                let next = next.unwrap();
                *server.0.lock().unwrap() = Some(next.server);
                assert_eq!(solo::wait_ready(next.ready).unwrap().port(), Some(4321));
                assert!(solo::remembered(&local));
            });
            holding.recv().unwrap();
            leave_solo(&server, &busy, Some(&local), || {});
        });
        // The first start was stopped, not waited for (two minutes), and so was the second.
        assert!(begun.elapsed() < Duration::from_secs(10));
        assert!(!solo::remembered(&local));
        let _free_again = solo::lock(&data).unwrap();
    }

    #[test]
    fn workspace_windows_team_or_solo_get_no_ipc() {
        let json = |text: &str| serde_json::from_str::<serde_json::Value>(text).unwrap();
        // The effective capability list: the base config, which no platform overlay changes.
        let base = json(include_str!("../tauri.conf.json"));
        assert_eq!(
            base["app"]["security"]["capabilities"],
            serde_json::json!(["setup"])
        );
        for overlay in [
            include_str!("../tauri.macos.conf.json"),
            include_str!("../tauri.windows.conf.json"),
        ] {
            assert!(json(overlay).get("app").is_none());
        }
        let setup = json(include_str!("../capabilities/setup.json"));
        assert_eq!(setup["identifier"], "setup");
        assert_eq!(setup["windows"], serde_json::json!([SETUP]));
        assert!(setup.get("webviews").is_none() && setup.get("remote").is_none());
    }

    #[test]
    fn every_error_code_has_one_live_entry_per_locale() {
        let source = include_str!("../../ui/messages.js");
        for code in connection::code::ALL {
            let key = format!("\"error.{code}\":");
            let entries = source
                .lines()
                .filter(|line| line.trim_start().starts_with(&key))
                .count();
            assert_eq!(
                entries, 2,
                "error.{code} needs one entry in en and one in fr"
            );
        }
    }
}

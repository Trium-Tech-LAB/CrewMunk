//! D11 local solo mode: the bundled Node runs `main-solo.js` on this computer's data dir.
use crate::connection::code;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use tauri::Url;

/// The longest ready line accepted; the real one (a 127.0.0.1 origin and a 43-character token)
/// is about 110 bytes.
const READY_LIMIT: usize = 256;
/// The first launch runs initdb and every migration.
const READY_WAIT: Duration = Duration::from_secs(120);
const STOP_WAIT: Duration = Duration::from_secs(10);
/// The only variables the server inherits (no CREWMUNK_DATABASE_URL, no NODE_OPTIONS); the
/// Windows ones let pg_ctl find cmd and main-solo recognise LOCALAPPDATA.
const PASSED_ENV: &[&str] = &[
    "PATH",
    "HOME",
    "TMPDIR",
    "LANG",
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
];

/// The access URL from the server's one ready line, on the loopback port main-solo picked and
/// reports (it retries a taken one). Errors are a fixed code: the line carries the per-launch
/// token and is never echoed.
pub fn access_url(line: &[u8]) -> Result<Url, &'static str> {
    let fail = code::SOLO_START;
    if line.len() > READY_LIMIT {
        return Err(fail);
    }
    let fields: serde_json::Map<String, serde_json::Value> =
        serde_json::from_slice(line).map_err(|_| fail)?;
    let text = |key| fields.get(key).and_then(|value| value.as_str());
    let (Some("solo-ready"), Some(origin), Some(token)) =
        (text("event"), text("origin"), text("token"))
    else {
        return Err(fail);
    };
    // Exactly `http://127.0.0.1:<port>`, the port in canonical decimal form, 1 to 65535.
    let port = origin
        .strip_prefix("http://127.0.0.1:")
        .and_then(|port| port.parse::<u16>().ok())
        .filter(|port| *port != 0);
    if fields.len() != 3
        || port.is_none_or(|port| origin != format!("http://127.0.0.1:{port}"))
        || token.len() != 43
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(fail);
    }
    Url::parse(&format!("{origin}/api/e1/local-access?token={token}")).map_err(|_| fail)
}

/// Reads only the first stdout line, at most `READY_LIMIT` bytes, leaving the rest in `reader`.
pub fn read_ready<R: Read>(reader: &mut BufReader<R>) -> Result<Url, &'static str> {
    let mut line = Vec::new();
    reader
        .by_ref()
        .take(READY_LIMIT as u64 + 1)
        .read_until(b'\n', &mut line)
        .map_err(|_| code::SOLO_START)?;
    match line.strip_suffix(b"\n") {
        Some(line) => access_url(line),
        None => Err(code::SOLO_START),
    }
}

/// The port of the last ready line, kept in the data dir so the origin (and the web app's
/// per-origin preferences, language and theme) stays the same from one launch to the next.
const PORT_FILE: &str = "solo.port";

/// The remembered port, or 0 (main-solo picks one) when the file is missing, unreadable or not a
/// port at least 1024 in canonical form.
fn remembered_port(dir: &Path) -> u16 {
    fs::read_to_string(dir.join(PORT_FILE))
        .ok()
        .and_then(|text| {
            text.parse::<u16>()
                .ok()
                .filter(|port| text == port.to_string())
        })
        .filter(|port| *port >= 1024)
        .unwrap_or(0)
}

/// D46: the solo choice, `solo` in `workspace` beside the data dir, in the app's local data folder
/// (which a Windows roaming profile does not carry to another computer). Any other content, or
/// none, leaves the launch to the setup page.
const WORKSPACE: &str = "workspace";
const SOLO: &str = "solo";

pub fn remembered(local: &Path) -> bool {
    fs::read(local.join(WORKSPACE)).is_ok_and(|text| text == SOLO.as_bytes())
}

pub fn forget(local: &Path) -> Result<(), &'static str> {
    match fs::remove_file(local.join(WORKSPACE)) {
        Err(err) if err.kind() != io::ErrorKind::NotFound => Err(code::SOLO_CHOICE),
        _ => Ok(()),
    }
}

/// Best effort: a port or a choice not remembered only means main-solo picks a new port, or the
/// setup page shows, next time. Written to a new owner-only file then renamed over `path`, which
/// replaces a symlink or a looser file there instead of writing through it.
fn remember(path: &Path, text: &str) {
    let mut temporary = path.as_os_str().to_owned();
    temporary.push(".tmp");
    let temporary = Path::new(&temporary);
    // A leftover (or a symlink) in its place: removed, never followed (create_new below).
    let _ = fs::remove_file(temporary);
    let mut options = OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let written = options.open(temporary).and_then(|mut file| {
        io::Write::write_all(&mut file, text.as_bytes())?;
        drop(file);
        fs::rename(temporary, path)
    });
    if written.is_err() {
        let _ = fs::remove_file(temporary);
    }
}

/// Creates the data dir private to this user and locks it for this app instance; the lock goes
/// with the file handle, so a crashed instance never leaves it held.
pub fn lock(dir: &Path) -> Result<File, &'static str> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    let mut options = OpenOptions::new();
    options.create(true).truncate(false).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
        builder.mode(0o700);
        options.mode(0o600);
    }
    builder.create(dir).map_err(|_| code::SOLO_DATA)?;
    let file = options
        .open(dir.join("desktop.lock"))
        .map_err(|_| code::SOLO_DATA)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(fs::TryLockError::WouldBlock) => Err(code::SOLO_RUNNING),
        Err(_) => Err(code::SOLO_DATA),
    }
}

/// A running solo server and the data dir lock it holds.
pub struct Server {
    child: Child,
    _lock: File,
}

impl Server {
    /// Closes the server's stdin, upon which main-solo stops the API then PostgreSQL; kills it
    /// if it is still running after 10 s.
    pub fn stop(mut self) {
        drop(self.child.stdin.take());
        let deadline = Instant::now() + STOP_WAIT;
        while Instant::now() < deadline {
            if !matches!(self.child.try_wait(), Ok(None)) {
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A solo server whose ready line has not come yet. The app keeps `server` from the start, so
/// quitting meanwhile still stops it.
pub struct Starting {
    pub server: Server,
    pub ready: mpsc::Receiver<Result<Url, &'static str>>,
}

/// The path without Windows' verbatim prefix when it is not needed: Tauri canonicalizes the app's
/// own path, so its resource dir is `\\?\C:\…`, which PostgreSQL's tools cannot use.
fn plain(path: &Path) -> &Path {
    dunce::simplified(path)
}

/// Spawns `resources/server/dist/main-solo.js` with the bundled Node, without waiting for it.
pub fn spawn(node: &Path, resources: &Path, data: &Path) -> Result<Starting, &'static str> {
    let (node, resources, data) = (plain(node), plain(resources), plain(data));
    let lock = lock(data)?;
    let mut command = Command::new(node);
    command
        .arg(resources.join("server/dist/main-solo.js"))
        .env_clear()
        .envs(
            std::env::vars_os()
                .filter(|(key, _)| PASSED_ENV.iter().any(|name| key.eq_ignore_ascii_case(name))),
        )
        // The last launch's port first; main-solo falls back to a free loopback port when it is
        // taken (or picks one for PORT=0), and reports the port it got when ready.
        .env("PORT", remembered_port(data).to_string())
        .env("CREWMUNK_SOLO_DATA_DIR", data)
        .env("CREWMUNK_PG_BIN_DIR", resources.join("postgres/bin"))
        .env("CREWMUNK_WEB_ROOT", resources.join("web"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command.spawn().map_err(|_| code::SOLO_UNAVAILABLE)?;
    let stdout = child.stdout.take();
    let server = Server { child, _lock: lock };
    let Some(stdout) = stdout else {
        server.stop();
        return Err(code::SOLO_START);
    };
    let (send, ready) = mpsc::channel();
    let data = data.to_path_buf();
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let ready = read_ready(&mut reader);
        if let Some(port) = ready.as_ref().ok().and_then(Url::port) {
            remember(&data.join(PORT_FILE), &port.to_string());
            // D46: the next launch starts solo directly.
            if let Some(local) = data.parent() {
                remember(&local.join(WORKSPACE), SOLO);
            }
        }
        let _ = send.send(ready);
        // Nothing else is expected; draining keeps a stray write from blocking the server.
        let _ = io::copy(&mut reader, &mut io::sink());
    });
    Ok(Starting { server, ready })
}

/// The access URL once the ready line came, or the error (a refusal, an early exit, or no line
/// within `READY_WAIT`); the caller then stops the server.
pub fn wait_ready(ready: mpsc::Receiver<Result<Url, &'static str>>) -> Result<Url, &'static str> {
    ready
        .recv_timeout(READY_WAIT)
        .unwrap_or(Err(code::SOLO_START))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Cursor;

    const TOKEN: &str = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde";

    /// Held by the tests that spawn and by the lock test: a child being spawned shares every open
    /// file for an instant, the lock file included, so a relock right after a drop could fail.
    pub(crate) fn no_spawn_meanwhile() -> std::sync::MutexGuard<'static, ()> {
        static SPAWNS: std::sync::Mutex<()> = std::sync::Mutex::new(());
        SPAWNS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn line(event: &str, origin: &str, token: &str) -> String {
        format!(r#"{{"event":"{event}","origin":"{origin}","token":"{token}"}}"#)
    }

    #[test]
    fn the_ready_line_gives_the_access_url_on_the_port_the_server_reports() {
        assert_eq!(TOKEN.len(), 43);
        let ready = line("solo-ready", "http://127.0.0.1:4321", TOKEN);
        assert_eq!(
            access_url(ready.as_bytes()).unwrap().as_str(),
            format!("http://127.0.0.1:4321/api/e1/local-access?token={TOKEN}")
        );
        // main-solo picks its own port (PORT=0) and reports it: any loopback port is accepted.
        for port in ["1", "65535"] {
            let other = line("solo-ready", &format!("http://127.0.0.1:{port}"), TOKEN);
            assert_eq!(
                access_url(other.as_bytes())
                    .unwrap()
                    .port()
                    .map(|p| p.to_string()),
                Some(port.to_string())
            );
        }
        let padded = format!("{ready}{}", " ".repeat(256 - ready.len()));
        assert!(access_url(padded.as_bytes()).is_ok());
        for bad in [
            line("solo-ready", "http://127.0.0.1:0", TOKEN),
            line("solo-ready", "http://127.0.0.1:04321", TOKEN),
            line("solo-ready", "http://127.0.0.1:65536", TOKEN),
            line("solo-ready", "http://127.0.0.1:+4321", TOKEN),
            line("solo-ready", "http://127.0.0.1", TOKEN),
            line("solo-ready", "http://127.0.0.1:", TOKEN),
            line("solo-ready", "http://127.0.0.1:4321?x=1", TOKEN),
            line("solo-ready", "http://127.0.0.1:4321#x", TOKEN),
            line("solo-ready", "http://user@127.0.0.1:4321", TOKEN),
            line("solo-started", "http://127.0.0.1:4321", TOKEN),
            line("solo-ready", "http://localhost:4321", TOKEN),
            line("solo-ready", "https://127.0.0.1:4321", TOKEN),
            line("solo-ready", "http://127.0.0.1:4321/", TOKEN),
            line("solo-ready", "http://127.0.0.1:4321", &TOKEN[1..]),
            line("solo-ready", "http://127.0.0.1:4321", &format!("{TOKEN}a")),
            line(
                "solo-ready",
                "http://127.0.0.1:4321",
                &TOKEN.replacen('A', "&", 1),
            ),
            ready.replace(r#""}"#, r#"","extra":1}"#),
            ready.replace(r#""event":"solo-ready","#, ""),
            format!("[{ready}]"),
            format!("{ready}{}", " ".repeat(257 - ready.len())),
            String::new(),
        ] {
            let error = access_url(bad.as_bytes()).unwrap_err();
            assert_eq!(error, "solo.start", "{bad}");
            assert!(!error.contains(&TOKEN[..8]));
        }
        // The token in the wrong field is still refused without being echoed.
        let swapped = format!(r#"{{"event":"solo-ready","origin":"{TOKEN}","token":"{TOKEN}"}}"#);
        assert!(!access_url(swapped.as_bytes()).unwrap_err().contains(TOKEN));
    }

    #[test]
    fn only_the_first_bounded_line_of_stdout_is_read() {
        let ready = line("solo-ready", "http://127.0.0.1:4321", TOKEN);
        let mut reader = BufReader::new(Cursor::new(format!("{ready}\nlater output\n")));
        assert!(read_ready(&mut reader).is_ok());
        let mut rest = String::new();
        reader.read_to_string(&mut rest).unwrap();
        assert_eq!(rest, "later output\n");
        for bad in [
            ready.clone(),
            format!("{}\n", "x".repeat(10_000)),
            format!("log line\n{ready}\n"),
            String::new(),
        ] {
            let mut reader = BufReader::new(Cursor::new(bad));
            assert_eq!(read_ready(&mut reader).unwrap_err(), "solo.start");
        }
    }

    /// A stand-in for the bundled Node: `/bin/sh` running `resources/server/dist/main-solo.js`.
    #[cfg(unix)]
    pub(crate) fn fake_server(script: &str) -> (tempfile::TempDir, std::path::PathBuf) {
        let root = tempfile::tempdir().unwrap();
        let dist = root.path().join("resources/server/dist");
        fs::create_dir_all(&dist).unwrap();
        fs::write(dist.join("main-solo.js"), script).unwrap();
        let data = root.path().join("solo");
        (root, data)
    }

    #[cfg(unix)]
    #[test]
    fn a_started_server_hands_its_access_url_over() {
        // The app asks main-solo to pick its port (PORT=0), then follows the one it reports.
        let script = format!(
            "[ \"$PORT\" = 0 ] || exit 1\nprintf '{{\"event\":\"solo-ready\",\"origin\":\"http://127.0.0.1:4321\",\"token\":\"{TOKEN}\"}}\\n'\nwhile read -r _; do :; done\n"
        );
        let (root, data) = fake_server(&script);
        let _serial = no_spawn_meanwhile();
        let starting = spawn(Path::new("/bin/sh"), &root.path().join("resources"), &data).unwrap();
        let (server, ready) = (starting.server, starting.ready);
        let url = wait_ready(ready).unwrap();
        assert_eq!(url.port(), Some(4321));
        assert!(url.as_str().ends_with(&format!("?token={TOKEN}")));
        let begun = Instant::now();
        server.stop();
        assert!(begun.elapsed() < Duration::from_secs(5));
    }

    /// One launch of `script` on `data`; the port the app got, or the start error.
    #[cfg(unix)]
    fn launch_on(root: &Path, data: &Path, script: &str) -> Result<u16, &'static str> {
        fs::write(root.join("resources/server/dist/main-solo.js"), script).unwrap();
        let _serial = no_spawn_meanwhile();
        let starting = spawn(Path::new("/bin/sh"), &root.join("resources"), data)?;
        let url = wait_ready(starting.ready);
        starting.server.stop();
        url.map(|url| url.port().unwrap())
    }

    /// Reports `reported` when the app asked for port `asked`, and refuses any other request.
    #[cfg(unix)]
    pub(crate) fn answers(asked: u16, reported: u16) -> String {
        format!(
            "[ \"$PORT\" = {asked} ] || exit 1\nprintf '{{\"event\":\"solo-ready\",\"origin\":\"http://127.0.0.1:{reported}\",\"token\":\"{TOKEN}\"}}\\n'\nwhile read -r _; do :; done\n"
        )
    }

    #[cfg(unix)]
    #[test]
    fn the_next_launch_asks_for_the_port_of_the_last_one() {
        // A stable origin keeps the web app's per-origin preferences (language, theme).
        let (root, data) = fake_server("");
        let remembered = data.join("solo.port");
        assert_eq!(launch_on(root.path(), &data, &answers(0, 4321)), Ok(4321));
        assert_eq!(fs::read_to_string(&remembered).unwrap(), "4321");
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&remembered).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert_eq!(
            launch_on(root.path(), &data, &answers(4321, 4321)),
            Ok(4321)
        );
        // That port was taken: main-solo fell back to another one, remembered from then on.
        assert_eq!(
            launch_on(root.path(), &data, &answers(4321, 5432)),
            Ok(5432)
        );
        assert_eq!(fs::read_to_string(&remembered).unwrap(), "5432");
        assert_eq!(
            launch_on(root.path(), &data, &answers(5432, 5432)),
            Ok(5432)
        );
        // A failed start leaves the remembered port alone.
        assert!(launch_on(root.path(), &data, "exit 1\n").is_err());
        assert_eq!(fs::read_to_string(&remembered).unwrap(), "5432");
    }

    #[cfg(unix)]
    #[test]
    fn the_remembered_port_replaces_a_symlink_or_loose_file_instead_of_writing_through() {
        use std::os::unix::fs::PermissionsExt;
        let (root, data) = fake_server("");
        let remembered = data.join("solo.port");
        fs::create_dir_all(&data).unwrap();
        let other = root.path().join("other");
        fs::write(&other, "keep").unwrap();
        std::os::unix::fs::symlink(&other, &remembered).unwrap();
        assert_eq!(launch_on(root.path(), &data, &answers(0, 4321)), Ok(4321));
        assert_eq!(fs::read_to_string(&other).unwrap(), "keep");
        let info = fs::symlink_metadata(&remembered).unwrap();
        assert!(info.is_file());
        assert_eq!(info.permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::read_to_string(&remembered).unwrap(), "4321");
        // An existing file readable by others is replaced by an owner-only one.
        fs::set_permissions(&remembered, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            launch_on(root.path(), &data, &answers(4321, 5432)),
            Ok(5432)
        );
        let mode = fs::metadata(&remembered).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
        assert_eq!(fs::read_to_string(&remembered).unwrap(), "5432");
        // No temporary file is left behind.
        let mut names: Vec<_> = fs::read_dir(&data)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names, ["desktop.lock", "solo.port"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_corrupt_or_unreadable_remembered_port_falls_back_to_port_0() {
        let (root, data) = fake_server("");
        let remembered = data.join("solo.port");
        fs::create_dir_all(&data).unwrap();
        for bad in ["", "abc", "0", "1023", "65536", "-1", "4321x", "4321\n4322"] {
            fs::write(&remembered, bad).unwrap();
            assert_eq!(
                launch_on(root.path(), &data, &answers(0, 4321)),
                Ok(4321),
                "{bad:?}"
            );
        }
        fs::write(&remembered, [0xff, 0xfe]).unwrap();
        assert_eq!(launch_on(root.path(), &data, &answers(0, 4321)), Ok(4321));
        // Unreadable (a directory in its place): the start still goes on with PORT=0.
        fs::remove_file(&remembered).unwrap();
        fs::create_dir(&remembered).unwrap();
        assert_eq!(launch_on(root.path(), &data, &answers(0, 4321)), Ok(4321));
    }

    #[cfg(unix)]
    #[test]
    fn a_ready_server_remembers_the_solo_choice_beside_its_data_until_forgotten() {
        // D46: in the app's local data folder, beside `solo/`, which a Windows roaming profile
        // does not carry to another computer.
        let (root, data) = fake_server("");
        let local = root.path();
        assert!(!remembered(local));
        assert!(launch_on(local, &data, "exit 1\n").is_err());
        assert!(!remembered(local));
        assert_eq!(launch_on(local, &data, &answers(0, 4321)), Ok(4321));
        assert_eq!(fs::read_to_string(local.join("workspace")).unwrap(), "solo");
        assert!(remembered(local));
        forget(local).unwrap();
        assert!(!remembered(local));
        forget(local).unwrap();
    }

    #[test]
    fn a_missing_or_corrupt_solo_choice_falls_back_to_the_setup_page() {
        let root = tempfile::tempdir().unwrap();
        let local = root.path();
        let file = local.join("workspace");
        for corrupt in [
            &b""[..],
            b"Solo",
            b"solo\n",
            b" solo",
            b"team",
            &[0xff, 0xfe],
        ] {
            fs::write(&file, corrupt).unwrap();
            assert!(!remembered(local), "{corrupt:?}");
        }
        // Unreadable (a directory in its place), and then it cannot be forgotten either.
        fs::remove_file(&file).unwrap();
        fs::create_dir(&file).unwrap();
        assert!(!remembered(local));
        assert_eq!(forget(local).unwrap_err(), "solo.choice");
    }

    #[cfg(unix)]
    #[test]
    fn a_server_still_starting_can_be_stopped_before_its_ready_line() {
        // Never ready; leaves on stdin EOF like main-solo during its setup.
        let (root, data) = fake_server("while read -r _; do :; done\n");
        let _serial = no_spawn_meanwhile();
        let starting = spawn(Path::new("/bin/sh"), &root.path().join("resources"), &data).unwrap();
        // The data dir is already held while the server starts.
        assert_eq!(lock(&data).unwrap_err(), "solo.running");
        let begun = Instant::now();
        starting.server.stop();
        assert!(begun.elapsed() < Duration::from_secs(5));
        assert_eq!(wait_ready(starting.ready).unwrap_err(), "solo.start");
        let _free_again = lock(&data).unwrap();
    }

    #[test]
    fn the_server_gets_plain_paths_not_windows_verbatim_ones() {
        // Tauri canonicalizes the app's own path, so on Windows its resource dir is verbatim
        // (`\\?\C:\…`), and initdb then cannot find postgres.exe beside itself.
        #[cfg(windows)]
        assert_eq!(
            plain(Path::new(r"\\?\C:\Users\me\AppData\Local\Crewmunk\solo")),
            Path::new(r"C:\Users\me\AppData\Local\Crewmunk\solo")
        );
        let ordinary = Path::new("/Applications/Crewmunk.app/Contents/Resources/solo");
        assert_eq!(plain(ordinary), ordinary);
    }

    #[test]
    fn one_app_instance_at_a_time_holds_the_private_data_dir() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("solo");
        let _serial = no_spawn_meanwhile();
        let first = lock(&dir).unwrap();
        assert_eq!(lock(&dir).unwrap_err(), "solo.running");
        drop(first);
        let _again = lock(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&dir).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
    }
}

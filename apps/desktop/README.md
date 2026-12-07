# Crewmunk on the computer

Install the 0.1.1 package that matches the computer. The administrator provides the HTTPS address of the Crewmunk instance and an individual account.

| Computer | Installation |
| --- | --- |
| Mac Apple Silicon | Open the DMG and drag Crewmunk into Applications. |
| Windows x64 | Run the `x64-setup.exe` installer in the user's session. The client uses Edge WebView2. |
| Debian or Ubuntu x86-64 | Open the `.deb` package or run `sudo apt install ./Crewmunk_0.1.1_amd64.deb`. APT installs GTK 3 and WebKitGTK 4.1 if needed. |

Launch **Crewmunk**, enter the team's address, choose **Ouvrir l’espace** [English: Open the workspace], then sign in. The client remembers the address after checking the certificate and the API's response. On the next launch, it finds the same VPS again. A session that is still valid reopens the member's projects. An expired or revoked session returns to the sign-in screen.

The **Crewmunk → Changer d’espace…** menu (EN **Switch workspace…**) reopens the local window to change instance, switch to solo or check for an update. If the VPS is unavailable at launch, the address stays displayed and editable. The client writes only the HTTPS origin to its connection file. Session cookies are managed by the computer's WebView. [Configure the VPS front end](../../infra/README.md#relay-the-e1-api-behind-a-single-https-origin)

## Solo mode on the computer

On Mac Apple Silicon and Windows x64, **Local (solo)** runs Crewmunk on the computer, without an account or a VPS (D11). The client starts the Node and PostgreSQL 18 it bundles, with the data in the application's local folder (`solo/`), then opens the workspace already signed in. Closing the solo window or quitting Crewmunk stops the server and its database. Only one Crewmunk instance can hold solo mode at a time. The client remembers the solo choice (D46): when the server announces it is ready, it writes `solo` to the `workspace` file in the application's local folder, beside `solo/` (not inside it) and never in the Windows roaming configuration folder; at the next launch, the local window shows « Ouverture de votre espace » [English: Opening your workspace] and starts solo by itself. A missing or unreadable value returns to the full local window, like a failed start, which keeps the saved VPS address; signing in to a VPS forgets the choice, or fails and says so if it cannot be forgotten. **Changer d’espace…** hides the solo window, stops the server as quitting does (stdin closed, then PostgreSQL), forgets the choice and reloads the local window with `?switch`, which reopens nothing by itself and reports a choice that could not be forgotten. The windows open at the size of the main screen's usable area, minus a margin, without going below their minimum: the main page aims for 1440 × 900 and the local page 960 × 680, plus the title bar (macOS) or the menu bar (Windows). Quitting during startup interrupts it and stops PostgreSQL. If the server does not stop within 10 s, the client kills it; the PostgreSQL detached by `pg_ctl` then stays running until the next launch, which stops it before starting a new one. The rest of recovering a stale postmaster belongs to the server lot. The server picks its own ports on 127.0.0.1 (three attempts if one is taken) and the client follows the one it announces. The client remembers this API port in `solo/solo.port` and asks for it again at the next launch: the origin stays the same, so the language and the theme do too; if that port is taken or reserved by the system, the server takes another one, which the client remembers in turn. Before any new migration, it writes a `pg_dump` to `solo/backups/` (the last two are kept); it refuses data written by a newer version of Crewmunk or by another major version of PostgreSQL. The bundled binaries and their licences are listed in [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).

## Building outside CI

Use the repository's package manager, Rust and the target's Tauri prerequisites. From the root, `pnpm install --frozen-lockfile` installs the project's CLI. The following commands build the packages into `apps/desktop/src-tauri/target/release/bundle/`. Run them on the target's host. The Linux build container can also produce the NSIS installer via MinGW-w64, the Rust target `x86_64-pc-windows-gnu`, NSIS 3.11 and the Tauri option `--target x86_64-pc-windows-gnu`.

The Mac and Windows packages bundle the solo runtime. `node apps/desktop/fetch-runtime.mjs` (after `pnpm build`) downloads once, into `.cache/desktop-runtime/`, the Node.js and EDB PostgreSQL archives pinned in [runtime.lock.json](runtime.lock.json), refuses any different SHA-256 digest, then prepares `stage/` for the host's target. `gpg` and `gpgv` are required: Node's `SHASUMS256.txt` is accepted only when signed by the pinned release key ([node-release-key.asc](node-release-key.asc)). On Mac, every PostgreSQL program and library must pass `codesign --verify --strict` with an Apple-anchored requirement for the pinned EDB team. On Windows, the build host must have Visual Studio with the MSVC v143 x64 tools: `vcruntime140.dll`, `vcruntime140_1.dll` and `msvcp140.dll` are taken from `VC\Redist\MSVC\<version>\x64\Microsoft.VC143.CRT`, verified with Authenticode (Microsoft signer), copied beside `postgres.exe`, and their SHA-256 is shown in the build output. **The owner approved shipping these Microsoft DLLs (D42, 2026-11-29), and only these files: the build refuses any other version of these three DLLs, even one signed by Microsoft (their SHA-256 is pinned in `runtime.lock.json`).** The `package` command runs it by itself. On Mac and Windows, `dev` and `test:native` read the same `stage/`: prepare it once beforehand. The Linux package has no solo mode. `node apps/desktop/smoke-solo.mjs <node> <Resources/solo>` checks a built package without a UI.

```sh
pnpm --filter @crewmunk/desktop dev
pnpm --filter @crewmunk/desktop test:native
pnpm --filter @crewmunk/desktop package --bundles app,dmg -- --locked
pnpm --filter @crewmunk/desktop package --bundles nsis -- --locked
pnpm --filter @crewmunk/desktop package --bundles deb -- --locked
```

On Windows, from Windows PowerShell 5.1 (verified on Windows 11 x64, D27):

- `gpg` and `gpgv` come from Git for Windows. Add their folder **at the end** of the `PATH`, so that `tar` stays the Windows one: `$env:Path = "$env:Path;C:\Program Files\Git\usr\bin"`.
- PowerShell strips a bare `--` before passing it to `pnpm`: without quotes, `tauri build` receives `--locked` as an unknown option. Write `pnpm --filter @crewmunk/desktop package --bundles nsis '--' --locked`.
- The Tauri CLI downloads NSIS and its plugins into `%LOCALAPPDATA%\tauri` on the first `package`.
- The installer is `apps/desktop/src-tauri/target/release/bundle/nsis/Crewmunk_0.1.1_x64-setup.exe`.

The installers' icon uses the Iris colours on an ink tile. Its source is [icon.svg](icon.svg). The command `pnpm --filter @crewmunk/desktop exec tauri icon icon.svg --output <dossier>` produces the formats to copy into `src-tauri/icons/`.

## Distributing an update

Keep the private distribution key out of the repository and off the VPS. Its public key is embedded in the client. For a release, give the same version to `package.json`, `Cargo.toml` and `tauri.conf.json` and refresh `Cargo.lock`. Provide the Tauri private key to the signing machine. The software's system signature is a matter of Developer ID and notarisation on Mac, and of Authenticode on Windows.

1. Build the Mac package with `--config '{"bundle":{"createUpdaterArtifacts":true}}'` and the signing key to get `Crewmunk.app.tar.gz` and its `.sig`. Also keep the DMG for the first installation.
2. Sign the NSIS, the DEB and the DMG with `pnpm --filter @crewmunk/desktop exec tauri signer sign --private-key-path "$CLE_PRIVEE" --app-version "$VERSION" "$FICHIER"`. Use absolute paths. The version is part of the signed data.
3. Gather the packages and their `.sig` files in the same folder. Generate the catalogue with `node apps/desktop/update-manifest.mjs "$ORIGINE_HTTPS" "$DOSSIER" > latest.json`. On the VPS, put the update packages in `/desktop/updates/<version>/` and publish `/desktop/updates/latest.json` last.
4. From the local window, choose **Vérifier les mises à jour** [English: Check for updates], then confirm the offered version. The client checks the provenance, the signature and the version before installing. Keep the previous packages. To withdraw a release, restore the previous catalogue and manually reinstall the compatible signed package on the affected computers. The VPS setting belongs to the user profile.

The E8 distribution uses a pilot Tauri signature, an ad hoc signature on Mac and a Windows build without an Authenticode certificate. The E9 acceptance run covers installation on the three computers, the trust policies of those computers and the update cycle. [Acceptance run on the computers](../../implementation/E9_PILOT_RECETTE.md#e9-f52-01--client-desktop-sur-les-trois-postes)

# Install and test Crewmunk alone

French version: [Installer et tester Crewmunk seul](INSTALLER_ET_TESTER.md).

## What this build is

A private test build of the Crewmunk desktop app, version 0.1.1, for the owner testing alone.

- **Not signed.** macOS and Windows warn before the first launch. The steps below get past the
  warning for this build only.
- **Local solo mode.** **Local (solo)** runs Crewmunk on this computer: no account, no server, no
  team. The app starts the Node.js and PostgreSQL it bundles and keeps the data in a local folder.
  Once chosen, solo is remembered: the next launches start it directly. **Crewmunk → Switch
  workspace…** brings the choice back.
- **No paid model.** No AI model is connected. Runs are simulated: each finished task gives a
  simulation receipt, and nothing is sent outside the computer.

Labels below are quoted in English. With the app in French, use the French guide.

## Install on macOS (Apple Silicon)

1. Open `Crewmunk_0.1.1_aarch64.dmg`.
2. Drag **Crewmunk** onto **Applications**.
3. An older Crewmunk app may already be in Applications. It has the same bundle id
   (`com.crewmunk.desktop`), so macOS treats the new one as a replacement: quit the older app
   first, then choose **Replace** when Finder asks.
4. First launch of an unsigned app:
   - Open **Crewmunk** from Applications. macOS says it cannot be opened; choose **Done** (or
     **OK**).
   - Open **System Settings → Privacy & Security**, scroll to the message about Crewmunk and choose
     **Open Anyway**, then confirm with your password or Touch ID.
   - On macOS 14 or earlier you can instead right-click (or Control-click) **Crewmunk** in
     Applications, choose **Open**, then **Open** again.
   - macOS asks only once. If it says the app is damaged instead, stop and report the message.

**Where the data lives.** `~/Library/Application Support/com.crewmunk.desktop/solo`. The
PostgreSQL log is `postgres.log` in that folder.

**Reset.** Quit Crewmunk (**Crewmunk → Quit Crewmunk**), then move the `solo` folder above to the
Trash. The next solo launch starts from an empty database. Do this only to start over: it deletes
every solo project.

**Remembered choice.** The solo choice is the file `workspace` in
`~/Library/Application Support/com.crewmunk.desktop`, beside the `solo` folder (not inside it).
**Crewmunk → Switch workspace…** deletes it.

## Install on Windows (x64)

Built and tested natively on Windows 11 x64 (D27): installer `Crewmunk_0.1.1_x64-setup.exe` from
commit `cf68fe7a` ([evidence](../implementation/evidence/desktop-solo/windows-4168717e/README.md)).
It ships the Microsoft Visual C++ runtime files that the bundled PostgreSQL needs (D42), so no
separate Visual C++ Redistributable is required.

1. Run `Crewmunk_0.1.1_x64-setup.exe` in your own Windows session. No administrator rights are
   needed: it installs for your account only.
2. A downloaded copy is unsigned, so Windows warns before it runs:
   - **Open File - Security Warning**, "The publisher could not be verified. Are you sure you
     want to run this software?", publisher **Unknown Publisher**: choose **Run**. This is what a
     copy marked as downloaded from the Internet showed when tested, on a French Windows (the
     English labels here are Windows' own wording, not seen in the test);
   - or SmartScreen's **Windows protected your PC**: choose **More info**, then **Run anyway**.
     Windows may show this one instead when the copy is opened from File Explorer; it was not seen
     in the test.
3. The installer is in English: **Welcome to Crewmunk Setup** → **Next >**; **Choose Install
   Location** (default `%LOCALAPPDATA%\Crewmunk`, about 230 MB) → **Next >**; **Installation
   Complete** → **Next >**; **Completing Crewmunk Setup**, with **Run Crewmunk** and **Create
   desktop shortcut** both ticked → **Finish**.
4. Crewmunk starts. Later, launch it from the Start menu or the desktop shortcut.

The app follows the Windows display language: on a French Windows it opens in French, and the
window title reads "Connexion à Crewmunk".

**Where the data lives.** `%LOCALAPPDATA%\com.crewmunk.desktop\solo`, with `postgres.log` in it. The
remembered solo choice is the file `workspace` beside that folder: it stays on this computer and
never travels with a roaming Windows profile. To reset, quit Crewmunk and delete that `solo` folder.
If the app does not start, send `postgres.log` from that folder (see [When something
fails](#when-something-fails)). To uninstall, use **Settings → Apps → Installed apps → Crewmunk**,
or run `uninstall.exe` from the install folder. Your `solo` data stays unless you delete it: leave
the uninstaller's "Delete the application data" box unticked, since ticking it deletes
`%LOCALAPPDATA%\com.crewmunk.desktop`, every solo project, its backups and the remembered solo
choice (`workspace`) included, and `%APPDATA%\com.crewmunk.desktop`, the setup window's saved VPS
address (`instance`). **Crewmunk → Switch workspace…** forgets the solo choice without uninstalling.

## Test script

Do the steps in order. Each step says what you should see. If a step fails, stop and see
[When something fails](#when-something-fails).

1. **Launch.** Open Crewmunk.
   Expected: the window **Join your workspace**, with the **VPS address** field, the sentence
   "Working alone? Run Crewmunk on this computer, without an account." and **Local (solo)**,
   all visible without scrolling.
2. **Local (solo).** Choose **Local (solo)**.
   Expected: "Starting Crewmunk on this computer…", then the workspace opens without any sign-in,
   on the screen **Which project are we starting?** There is no top bar. The column on the left
   (the rail) lists **Projects**, with **New project** (with a plus icon), then **Settings**, and ends with one
   line, **Local (solo) · Details** (shown in capitals). **Details** says "Crewmunk runs on this
   computer, with no account. Whatever is simulated is flagged where it appears." There is no
   **Sign out**. The first launch can take longer while the database is created. Crewmunk now
   remembers this choice.
3. **Create a project.** In the form **Which project are we starting?**, fill in
   **Project name** and **Need**. Open **Details (optional)** and fill in **Target audience**, **First expected
   result** and at least one line in **Success criteria (one per line)**: step 4 needs them. Then
   choose **Create the project**.
   Expected: the project's **Chat** opens, and the rail now shows the project with **Chat**,
   **Requests**, **Work** and **Review** under its name.
4. **Submit a request.** In the rail, choose **Requests**: the **Brief** is there, with the button
   **Prepare the first request**. Choose it. Read the preview: its audience
   reads "Only you, on this computer, while Crewmunk stays solo". Choose
   **Confirm this submission**, then **Send to the project**.
   Expected: "First request created." and the button **Open the first request**.
5. **Triage it.** Choose **Open the first request**. At the bottom of the request, open **Details**
   then **Triage**, set **Channel** to **Application** and **Risk** to **Low**, leave
   **Acceptance priority (0 to 10)** at 0, then choose **Save the triage**.
   Expected: at the top of the request, "This request has no plan yet." and **Write the plan**.
6. **Write the plan.** At the top of the request, choose **Write the plan**: the task "Check the
   local acceptance run" is already filled in from the template (**Start again from the
   template** restores it). Leave **Plan cap in euros** empty (it shows **Manual launch**), then choose
   **Save the plan**.
   Expected: the plan shows **v1** and its task on one line; at the top, the decision card reads
   "Version 1 of the plan is waiting for a decision."
   Where the server lets Iris call the model in the project, the plan section of a request with
   no plan also offers **Ask Iris to propose a plan** (one paid call, EUR 0.25 held). Her proposal
   is saved under your name as **v1**, marked "drafted by Iris", and waits for a decision like a
   written plan. In this local test Iris's model calls are off, so the action does not appear.
7. **Set the rule.** The mandate is in the **Review** area: choose **Review** in the rail
   and open the request. Open **Define the mandate and its rule**. Set **Rule** to
   **One named person** and **Named validator** to yourself (**Owner**), then choose
   **Save the mandate**.
   Expected: the decision card is labelled **Solo decision** and reads "Approve or refuse plan
   v1."
8. **Cast the solo decision.** Choose **Approve the plan**.
   Expected: the card reads **Approved**, "Version 1 of the plan is approved." and "The plan is
   approved."
9. **Run it (simulated).** Choose **Work** in the rail: the board shows the columns **To start**,
   **In progress**, **Blocked** and **Done**, and the task is a card under **To start**. On that
   card, choose **Start**, then **Start “Check the local acceptance run”**.
   Expected: "Check the local acceptance run is started." and the card moves under
   **In progress**, then under **Done** with **Done (simulation)** (choose **Refresh requests** if
   it seems stuck). Choose the card: the request opens beside the board, with a card "Check the
   local acceptance run ran as a local simulation, with no external call."; its **Details** show a
   **Simulation receipt** and "External calls: 0". **Close** closes the request.
10. **Review.** Choose **Requests** in the rail.
    Expected: the request is listed as **Done (simulation)**.
11. **Language and theme.** In the rail, choose **Settings**. Under **For you**, choose
    **Language** and set it to **Français**, then back to **English**. Choose **Appearance** and set
    **Theme** to **Dark**, then **Light**, then **System**. Choose **Back**.
    Expected: the texts and the theme change at once, and **Back** returns to the page you left.
12. **Quit and relaunch.** After step 11's **Back** you are on **Requests**: choose **Settings** in
    the rail again. In **Settings › Appearance**, set **Theme** to **Dark**, then choose
    **Back**. Choose **Crewmunk → Quit Crewmunk**. Launch Crewmunk again, without choosing
    anything.
    Expected: the window says **Opening your workspace** and "To switch workspace: Crewmunk menu ›
    Switch workspace…", then the workspace opens by itself, on the **Chat** of the project you used
    last. The project, its request, the approved plan and the finished run are still there, and
    the theme is still dark. Language and theme
    come back to their defaults, once, only if the app's remembered local port is unavailable at
    this launch: another program took it, or the system reserved it (Windows can reserve port
    ranges after a reboot). Note it in your report if they do.
13. **Switch workspace.** Choose **Crewmunk → Switch workspace…**. On macOS the **Crewmunk** menu
    is in the menu bar at the top of the screen; from the keyboard, press Control-F2 (Fn-Control-F2
    on a MacBook keyboard), then the arrow keys and Return. On Windows it is in the window's own
    menu bar, under the title bar; from the keyboard, press Alt, then the arrow keys and Enter.
    Expected: the workspace window closes while Crewmunk stops its local server (a few seconds at
    most), then **Join your workspace** appears with **Local (solo)**, and nothing starts by
    itself. Quit Crewmunk and launch it again: it no longer starts solo by itself. It shows this
    page again, or, if a VPS address is saved on this computer, reconnects to that VPS as before
    (**Crewmunk → Switch workspace…** brings this page back). Choose **Local (solo)**: your project
    is still there.

Switching a solo instance to team mode is **not** part of this test. Do not try it: the switch
cannot be undone.

## When something fails

Send back:

- a screenshot of the window;
- the step number and what you did just before;
- the exact message shown, if any;
- the macOS or Windows version;
- if the app did not start or stopped, `postgres.log` from the data folder (macOS
  `~/Library/Application Support/com.crewmunk.desktop/solo`, Windows
  `%LOCALAPPDATA%\com.crewmunk.desktop\solo`).

**Never send the access token**: do not copy the window's address, and leave out any text that
contains `token=`. Send no other file from the `solo` folder.

## Known limits

- No real AI runs: every run is simulated and no model is called.
- No forge: no GitHub or GitLab repository, publication, review or tracking.
- Git import is unavailable in solo: **New project** opens the idea form directly, with no
  **A Git repository** or **An invitation** choice, and **Work** has an **Architecture** tab but no
  **Branches** tab.
- No AI workshop, invitations or team members in solo.
- The app is unsigned: macOS and Windows warn before the first launch.
- Only one Crewmunk can run in solo mode on a computer at a time.
- **Switch workspace…** and **Quit Crewmunk** give the local server 10 seconds to stop. If it needs
  longer (a long database update, for example), Crewmunk ends it; PostgreSQL may then keep running
  until the next launch, which stops it first. If you quit while **Switch workspace…** is stopping
  the server, Crewmunk no longer watches that stop: the server finishes it alone, or PostgreSQL
  stays running until the next launch stops it.
- This test covers the Mac Apple Silicon and Windows x64 builds. The Linux package has no solo
  mode.

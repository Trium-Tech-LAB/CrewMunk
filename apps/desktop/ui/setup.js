import { pickLocale, text } from "./messages.js";

const locale = pickLocale(navigator.language);
const t = (key, values) => text(locale, key, values);
// A native error is a stable code; anything else (for example a Tauri error) is shown as is.
const failure = (error) => t(`error.${error}`) ?? String(error);
const form = document.getElementById("connection");
const address = document.getElementById("address");
const open = document.getElementById("open");
const update = document.getElementById("update");
const solo = document.getElementById("solo");
const status = document.getElementById("status");
const invoke = window.__TAURI__.core.invoke;
let pendingVersion = null;

document.documentElement.lang = locale;
for (const node of document.querySelectorAll("[data-i18n]"))
  node.textContent = t(node.dataset.i18n);
address.placeholder = t("address.placeholder");
// The Linux package bundles no solo runtime (only macOS and Windows do).
if (/Linux/.test(navigator.userAgent)) document.querySelector(".edge").hidden = true;
open.prepend(`${t("open")} `);

function message(text, error = false) {
  status.textContent = text;
  status.toggleAttribute("data-error", error);
}

function busy(value) {
  form.setAttribute("aria-busy", String(value));
  address.disabled = value;
  open.disabled = value;
  update.disabled = value;
  solo.disabled = value;
}

async function connect() {
  busy(true);
  message(t("status.connecting"));
  try {
    await invoke("connect", { address: address.value, locale });
    pendingVersion = null;
    update.hidden = false;
    update.textContent = t("update.check");
    message(t("status.saved"));
  } catch (error) {
    message(failure(error), true);
  } finally {
    busy(false);
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!open.disabled) void connect();
});

// D46: a remembered solo launch shows only "Opening your workspace" while the server starts.
function opening(on) {
  document.querySelector("main").toggleAttribute("data-opening", on);
  document.getElementById("title").textContent = t(on ? "opening.heading" : "heading");
  document.querySelector(".intro").textContent = t(on ? "opening.intro" : "intro");
}

async function startSolo(remembered) {
  busy(true);
  opening(remembered);
  message(t(remembered ? "status.switch" : "status.soloStarting"));
  try {
    await invoke("start_solo", { locale });
    message(t("status.solo"));
  } catch (error) {
    opening(false);
    message(failure(error), true);
  } finally {
    busy(false);
  }
}

solo.addEventListener("click", () => startSolo(false));

update.addEventListener("click", async () => {
  busy(true);
  message(t(pendingVersion ? "status.installing" : "status.searching"));
  try {
    pendingVersion = await invoke("update_client", { expected: pendingVersion });
    update.textContent = pendingVersion
      ? t("update.install", { version: pendingVersion })
      : t("update.check");
    message(t(pendingVersion ? "status.restart" : "status.upToDate"));
  } catch (error) {
    pendingVersion = null;
    update.textContent = t("update.check");
    message(failure(error), true);
  } finally {
    busy(false);
  }
});

async function start() {
  busy(true);
  // "Switch workspace…" reloads this page with ?switch: every choice is offered, none reopened.
  const switching = new URLSearchParams(location.search).has("switch");
  try {
    const [saved, soloRemembered] = await invoke("saved_origin", { locale });
    if (saved) {
      address.value = saved;
      update.hidden = false;
    }
    // After a switch, a solo choice still there could not be forgotten: say so.
    if (soloRemembered && switching) message(t("error.solo.choice"), true);
    else if (soloRemembered) await startSolo(true);
    else if (saved && !switching) await connect();
  } catch (error) {
    message(failure(error), true);
  } finally {
    busy(false);
    address.focus();
  }
}

void start();

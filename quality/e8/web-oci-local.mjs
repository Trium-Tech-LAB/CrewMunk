import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ROOT } from "../e2/run.mjs";
import { finishLinuxProbe } from "./backup-handoff-linux.mjs";
import { containerRuntime } from "./container-runtime.mjs";
import {
  Refusal,
  apple,
  cachedImageLayer,
  compile,
  createLayout,
  engineStatus,
  layerMedia,
  output,
  pack,
  requireCheck,
  sha256,
  signAndVerify,
  tar,
  text,
  verifyImportedImage,
  write,
} from "./oci-release-local.mjs";

// Use the two cached E4 build layers from before OpenCode and the E4 code were copied.
const baseLayers = [
  {
    digest: "sha256:6b59a28fa20117e6048ad0616b8d8c901877ef15ff4c7f18db04e4f01f43bc39",
    size: 4138069,
    diffId: "sha256:0e64f2360a448b389c83fcbc3705e1364ccf43f004bb55233c689e7ce59a1ae9",
  },
  {
    digest: "sha256:99799067208357521c809f743633e5787dbfa170e2bcb14af31412926392d1fa",
    size: 21246932,
    diffId: "sha256:bacab5634a27a5468a18dd8bc2bfa55da81642fd0ba1f398322f2288f67f4114",
  },
];
const launcher = "/usr/bin/python3.12";
const launcherSha256 = "fcb8097ce3f0973319a51b2aac2a6248924da46f638a548723328e141495803f";
const launcherArgs = [
  "-B",
  "-m",
  "http.server",
  "8080",
  "--bind",
  "127.0.0.1",
  "--directory",
  "/srv/crewmunk",
];
const user = "65534:65534";
const report = {
  control: "E8-WEB-OCI-LOCAL",
  status: "FAIL",
  containerRuntime: containerRuntime.name,
  checks: {},
};
const native = (args) => output(apple, args);
const nativeJson = (args) => JSON.parse(native(args));

function addWebLayer(source, lab, store) {
  const from = join(source, "apps/web/dist");
  const target = join(lab, "layer");
  const directory = join(target, "srv/crewmunk");
  const files = {};
  const added = [];
  function collect(relative = "") {
    const path = join(from, relative);
    const stat = lstatSync(path);
    requireCheck(
      !stat.isSymbolicLink() && realpathSync(path) === path,
      "fichier-web-non-canonique",
    );
    if (stat.isDirectory()) {
      mkdirSync(join(directory, relative), { recursive: true, mode: 0o755 });
      for (const name of readdirSync(path).sort()) {
        requireCheck(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(name), "nom-web-refuse");
        collect(relative ? `${relative}/${name}` : name);
      }
      return;
    }
    requireCheck(
      stat.isFile() && stat.size > 0 && stat.size <= 10 * 1024 * 1024,
      "fichier-web-refuse",
    );
    const bytes = readFileSync(path);
    requireCheck(!bytes.includes(source) && !bytes.includes(ROOT), "chemin-source-dans-le-build");
    const installed = join(directory, relative);
    write(installed, bytes);
    chmodSync(installed, 0o644);
    utimesSync(installed, 0, 0);
    files[relative === "index.html" ? "/" : `/${relative}`] = {
      bytes: bytes.length,
      sha256: sha256(bytes),
    };
    added.push(`srv/crewmunk/${relative}`);
  }
  collect();
  requireCheck(
    files["/"] &&
      added.some((path) => path.endsWith(".js")) &&
      added.some((path) => path.endsWith(".css")),
    "build-web-incomplet",
  );
  const layer = output(tar, [
    "-cf",
    "-",
    "--format",
    "ustar",
    "--uid",
    "0",
    "--gid",
    "0",
    "--uname",
    "root",
    "--gname",
    "root",
    "--no-xattrs",
    "--no-mac-metadata",
    "-C",
    target,
    ...added,
  ]);
  requireCheck(layer.length <= 20 * 1024 * 1024, "couche-web-trop-grande");
  report.checks.publicAssetsOnlyFromCompiledDistribution = true;
  return { layer: store(layerMedia, layer), files };
}

function assemble(source, lab, alias, commit) {
  const { store, finish } = createLayout(lab, "web");
  const layers = baseLayers.map((layer) => cachedImageLayer(store, layer));
  report.checks.cachedLinuxBaseCompressedAndUncompressedDigestsVerified = true;
  const { layer, files } = addWebLayer(source, lab, store);
  const image = finish(
    alias,
    {
      User: user,
      Entrypoint: [launcher],
      Cmd: launcherArgs,
      Env: ["PATH=/usr/bin:/bin", "PYTHONDONTWRITEBYTECODE=1"],
      Labels: {
        "org.opencontainers.image.revision": commit,
        "org.opencontainers.image.title": "Crewmunk Web · recette locale",
      },
    },
    [...layers, layer],
    [...baseLayers.map(({ diffId }) => diffId), layer.digest],
  );
  return { ...image, files };
}

async function serve(archive, alias, id, image) {
  requireCheck(engineStatus() === 1, "moteur-doit-etre-arrete");
  let engineStarted = false;
  let imageRequested = false;
  let guestRequested = false;
  const containers = () => nativeJson(["list", "--all", "--format", "json"]);
  const images = () => nativeJson(["image", "list", "--format", "json"]);
  const lookup = () => images().find((item) => item.reference === alias);
  const owned = () => containers().find((item) => item.configuration.id === id);
  const label = "crewmunk.e8.web-oci";
  let before;
  try {
    engineStarted = true;
    native(["system", "start", "--disable-kernel-install", "--timeout", "15"]);
    requireCheck(text(apple, ["list", "--quiet"]) === "", "invites-actifs");
    requireCheck(!lookup() && !owned(), "identites-de-recette-deja-presentes");
    const inventory = () =>
      images()
        .map(({ reference, descriptor }) => [reference, descriptor.digest])
        .sort();
    before = inventory();
    phase = "import-archive-oci";
    requireCheck(
      sha256(readFileSync(archive)) === report.archiveSha256,
      "archive-changee-avant-import",
    );
    imageRequested = true;
    native(["image", "load", "--input", archive]);
    const importedDigest = verifyImportedImage(image, lookup()?.descriptor.digest);
    report.image.importedDigest = importedDigest;
    report.checks.importedIndexAndBlobsResolveToSignedManifest = true;
    phase = "creation-invite-web";
    guestRequested = true;
    native([
      "create",
      "--scheme",
      "http",
      "--name",
      id,
      "--label",
      `${label}=${id}`,
      "--platform",
      "linux/arm64",
      "--network",
      "none",
      "--no-dns",
      "--read-only",
      "--cpus",
      "1",
      "--memory",
      "512M",
      alias,
    ]);
    const [guest] = nativeJson(["inspect", id]);
    const config = guest.configuration;
    const actualUser = config.initProcess.user;
    const profile = {
      owner: config.id === id && config.labels[label] === id,
      signedImage: [importedDigest, image.digest].includes(config.image.descriptor.digest),
      entrypoint: config.initProcess.executable === launcher,
      arguments: JSON.stringify(config.initProcess.arguments) === JSON.stringify(launcherArgs),
      user:
        actualUser?.raw?.userString === user ||
        (actualUser?.id?.uid === 65534 && actualUser?.id?.gid === 65534),
      readOnly: config.readOnly === true,
      mounts: config.mounts?.length === 0,
      networks: config.networks?.length === 0,
      publishedPorts: config.publishedPorts?.length === 0,
      publishedSockets: config.publishedSockets?.length === 0,
    };
    report.guestProfile = profile;
    requireCheck(Object.values(profile).every(Boolean), "profil-invite-different");
    report.checks.defaultImageEntryWithoutNetworkMountOrPublication = true;
    native(["start", id]);
    phase = "lecture-http-depuis-invite";
    const program = `
import hashlib, json, os, platform, sys, urllib.request
assert os.getuid() == 65534 and os.getgid() == 65534
assert sys.executable == "${launcher}"
with open(sys.executable, "rb") as python:
    launcher_sha256 = hashlib.file_digest(python, "sha256").hexdigest()
assert launcher_sha256 == "${launcherSha256}"
assert platform.system() == "Linux" and platform.machine() == "aarch64"
assert sorted(os.listdir("/sys/class/net")) == ["lo"]
assert os.statvfs("/").f_flag & os.ST_RDONLY
server_arguments = json.loads('${JSON.stringify([launcher, ...launcherArgs])}')
server_pids = []
for pid in os.listdir("/proc"):
    if not pid.isdigit(): continue
    try:
        with open(f"/proc/{pid}/cmdline", "rb") as command:
            arguments = command.read(4096).decode(errors="replace").rstrip(chr(0)).split(chr(0))
        if arguments == server_arguments:
            server_pids.append(pid)
    except OSError:
        continue
assert len(server_pids) == 1
server = f"/proc/{server_pids[0]}"
with open(server + "/status", encoding="ascii") as status:
    ids = {line.split()[0]: line.split()[1:] for line in status if line.startswith(("Uid:", "Gid:"))}
assert ids == {"Uid:": ["65534"] * 4, "Gid:": ["65534"] * 4}
with open(server + "/exe", "rb") as executable:
    assert hashlib.file_digest(executable, "sha256").hexdigest() == launcher_sha256
files = {}
for route in json.loads(sys.argv[1]):
    url = "http://127.0.0.1:8080" + route
    with urllib.request.urlopen(url, timeout=2) as response:
        body = response.read(10 * 1024 * 1024 + 1)
        assert response.status == 200 and response.geturl() == url and len(body) <= 10 * 1024 * 1024
        mime = response.headers.get_content_type()
        if route == "/": assert mime == "text/html"
        if route.endswith(".js"): assert mime in ("application/javascript", "text/javascript")
        if route.endswith(".css"): assert mime == "text/css"
        files[route] = {"bytes": len(body), "sha256": hashlib.sha256(body).hexdigest()}
print(json.dumps({"files": files, "platform": "linux/arm64", "uid": os.getuid(), "readOnlyRootfs": True, "serverProcessVerified": True, "python": platform.python_version(), "launcherSha256": launcher_sha256}))`;
    let observed;
    for (let attempt = 0; attempt < 12; attempt++) {
      const result = execute(
        apple,
        [
          "exec",
          "--user",
          user,
          id,
          launcher,
          "-B",
          "-c",
          program,
          JSON.stringify(Object.keys(image.files)),
        ],
        { allowFailure: true },
      );
      if (result.status === 0) {
        observed = JSON.parse(result.stdout);
        break;
      }
      await delay(250);
    }
    requireCheck(
      observed && JSON.stringify(observed.files) === JSON.stringify(image.files),
      "octets-http-differents-du-build",
    );
    report.runtime = observed;
    report.checks.httpServedExactHtmlJavascriptCssAndOtherAssets = true;
  } finally {
    finishLinuxProbe(id, alias, {
      guest() {
        if (!guestRequested) return;
        const guest = owned();
        if (guest) {
          requireCheck(guest.configuration.labels[label] === id, "invitation-non-possedee");
          native(["delete", "--force", id]);
        }
        requireCheck(!owned(), "invite-encore-present");
      },
      image() {
        if (!imageRequested) return;
        const candidate = lookup();
        if (candidate) {
          verifyImportedImage(image, candidate.descriptor.digest);
          native(["image", "delete", alias]);
        }
        requireCheck(
          JSON.stringify(
            images()
              .map(({ reference, descriptor }) => [reference, descriptor.digest])
              .sort(),
          ) === JSON.stringify(before),
          "inventaire-images-modifie",
        );
      },
      engine() {
        if (engineStarted && engineStatus() === 0) {
          requireCheck(text(apple, ["list", "--quiet"]) === "", "autre-invite-actif");
          native(["system", "stop"]);
        }
        requireCheck(engineStatus() === 1, "moteur-encore-actif");
      },
    });
    report.checks.ownedGuestAndImportRemovedAndEngineRestored = true;
  }
}

let phase = "preflight";
let lab;
try {
  const [mode, extra] = process.argv.slice(2);
  requireCheck(
    (mode === undefined || mode === "--prepare-only") && extra === undefined,
    "arguments-inattendus",
  );
  requireCheck(
    process.platform === "darwin" &&
      process.arch === "arm64" &&
      process.versions.node === "26.14.0",
    "plateforme-du-banc-differente",
  );
  const commit = text("git", ["rev-parse", "HEAD"]);
  requireCheck(/^[a-f0-9]{40}$/.test(commit), "commit-invalide");
  mkdirSync(join(ROOT, ".cache"), { recursive: true, mode: 0o700 });
  lab = realpathSync(mkdtempSync(join(ROOT, ".cache/e8-web-oci-")));
  const id = `crewmunk-e8-web-${randomUUID()}`;
  const alias = `127.0.0.1:0/${id}:local`;
  report.commit = commit;
  phase = "compilation-hors-ligne";
  const source = compile(
    lab,
    commit,
    ["@crewmunk/contracts", "@crewmunk/web"],
    ["quality/e6/tls-loopback.mjs", "quality/e6/tls-loopback.d.mts"],
  );
  report.checks.compiledWebFromExactCommit = true;
  phase = "assemblage-oci";
  const image = assemble(source, lab, alias, commit);
  report.image = { digest: image.digest, layers: image.layers, platform: "linux/arm64" };
  report.assets = image.files;
  phase = "verification-archive-signee";
  report.releaseSha256 = signAndVerify(source, lab, commit, { web: image.digest });
  report.checks.releaseV2AndMigrationJournalVerified = true;
  report.checks.wrongCommitRefused = true;
  const { archive, archiveSha256 } = pack(lab, "web", image);
  report.archiveSha256 = archiveSha256;
  report.checks.archiveContainsExactlyVerifiedLayout = true;
  for (const entry of ["source", "source.tar", "layer"])
    rmSync(join(lab, entry), { recursive: true });
  if (mode !== "--prepare-only") {
    phase = "preflight-moteur";
    await serve(archive, alias, id, image);
  }
  report.status = mode === "--prepare-only" ? "PREPARED" : "PASS";
} catch (error) {
  report.failure = { phase, reason: error instanceof Refusal ? error.message : undefined };
  if (error.recovery) report.recovery = error.recovery;
}
if (lab) {
  report.privateReceipt = join(lab, "RESULT.json");
  write(report.privateReceipt, Buffer.from(`${JSON.stringify(report, null, 2)}\n`));
}
console.log(JSON.stringify(report));
if (report.status === "FAIL") process.exitCode = 1;

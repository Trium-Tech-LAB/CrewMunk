# E8-LAB-01 — Local backup and restore

This check covers part of E8.6 and E8.7 on synthetic data, following the [maintenance requirements](../../10_DEPLOYMENT_UPDATES.md) and the [E8 backlog](../../13_IMPLEMENTATION_BACKLOG.md#e8--installation-maintenance-et-reprise). It has its own test identifier.

From the batch worktree, under Node 26.14.0 and pnpm 10.33.0, with the Apple Container engine and the PostgreSQL 18 image already cached:

```sh
pnpm build
node quality/e8/restore-local.mjs
```

Reserve an exclusive window for Apple Container tests. The script creates two disposable instances in sequence and only picks free loopback ports. It uses the Crewmunk schema and writes an attachment to E2 storage from a synthetic conversation. The backup bundles the PostgreSQL dump and the artefact, authenticated with AES-256-GCM using an ephemeral in-memory key. The check detects tampering with the archive before the restore.

After one more write and the removal of the first instance, the script restores into the second, blank instance. The expected result is `status: PASS` with positive checks for the transactional restore, the migrations, the attachment reference with its authorisation, the attachment bytes and the preserved snapshot revision. The second instance has no network service and no job consumer. Each phase checks the removal of its instance, the preservation of existing resources and the release of the port. The archive is deleted at the end. The private directory shown holds the lifecycle receipts to review locally. The publishable evidence is limited to the checks and their result.

This check stays local to the Mac. Off-host backup, durable key management and the return to service remain to be qualified.

The E7-DATA-03 sub-check also verifies the replay of a logical removal
made after the backup. It uses a test register separate
from the archive and keeps a control attachment. The blob of the removed attachment
stays present on the isolated copy. [Receipt](../../implementation/evidence/e7-local/review/RETENTION_RESTORE_RESULT.json).

The E8-LAB-09 sub-check uses the same archive and the same disposable
instances. The local application produces an E6 request with a verified target and
two revisions. Three distinct API sessions observe the corrected
candidate, the evidence, the valid decision and the history. The application
stops before the capture. After the restore, SQL reads in a
`READ ONLY` transaction find the versions, mandates and events with the
same fingerprint. The JSON blobs, manifests, HTML, screenshots and diffs are
restored and their bytes verified. [E8-LAB-09 receipt](../../implementation/evidence/e8-local/review/ACCEPTED_WORKFLOW_RESTORE_RESULT.json).

A pg-boss control job, with no associated run, is created after the source
consumer stops. It stays in the `created` state with no attempt and no
processing timestamp in the recovery copy. This check
verifies that the data are kept and that nothing is consumed in
this isolated test. Resuming a real job and the return to service
remain to be qualified on authorised staging.

The **E8-LAB-10** sub-check then opens E1 through local injection,
with a new secret. Three accounts log in again and get back
their capabilities. All of them receive a 404 refusal on a real neighbouring
project. Session records are excluded from the dump. After
E1 is closed, the E6 projection, the drain and the control job remain
identical. The return to service and the off-host recovery of the backup
key remain to be qualified.
[E8-LAB-10 receipt](../../implementation/evidence/e8-local/review/RESTORED_AUTHENTICATION_RESULT.json).

The **E8-LAB-12** sub-check continues the same command after
the removal register is reapplied. Three new sessions
read the E5 result, the E6 register, the screenshots and the diff through the
usual routes. The fingerprints match the source instance.
An account from another project stays authenticated in its own space
and receives a refusal on the known request. The command,
administration and preview routes and the SSE stream are absent in recovery.

The control job is eligible during the inspection. It stays queued and
the worker lock stays free. The sessions are closed and the removal
stays applied. The reads are injected locally, without an HTTP
server. The scheduler and the executors stay stopped.
[E8-LAB-12 receipt](../../implementation/evidence/e8-local/review/RECOVERY_GALLERY_READBACK_RESULT.json).

## E8-LAB-11 — Restore in a new process

From the test worktree, reserve the same Apple Container window
as for E8-LAB-01 and run both commands with Node 26.14.0.

```sh
pnpm build
node quality/e8/archive-process-local.mjs
```

The first process produces the encrypted archive and places the key in
another private directory. The check waits for the process to exit and for
its database to be removed. A fresh process then rejects the missing key,
the wrong key, the symbolic link and the tampered archive before creating
a database. With both files verified, it restores onto a blank PostgreSQL 18
and compares the request fingerprint, the artefacts, the state of the
queued job and the absence of sessions. The archive, the key and the test
target are removed after the check.

The command uses the synthetic archives produced by the test bench.
The copy stays in quarantine and the validation reads are
done in SQL. The evidence covers a normal process stop,
on the same host and under the same account. The off-host copy, a separate
identity and key vault, the behaviour after a machine failure and
the actual reopening remain to be qualified.
[E8-LAB-11 receipt](../../implementation/evidence/e8-local/review/SEPARATE_RESTORE_RESULT.json).

## E8-LAB-02 — Install, update, roll back to the previous version

This check runs in a disposable worktree dedicated to the test Mac. It
uses two commits with the same lockfile and the same migration tree.
The update runs on the local sources and build. The versions
used in the [receipt](../../implementation/evidence/e8-local/review/TRANSITION_RESULT.json)
are `d842256` then `387e4d7`.

1. Start from the first commit with the dependencies cached. Run
   `pnpm install --offline --frozen-lockfile` twice, then `pnpm build`. The second
   install leaves the lockfile unchanged and resolves no dependency.
2. Run `pnpm e6:local` and follow the [E6 runbook](../../implementation/E6_RUNBOOK.md)
   up to the acceptance of the corrected candidate. Keep the fingerprints of
   the state exposed to the three sessions and of the served JavaScript file. Stop the
   runner cleanly and check the PostgreSQL volume and the ports.
3. In the same worktree, switch to the second commit and rebuild. Resume
   the same instance and reconnect three fresh sessions. Check the candidate,
   the evidence, the acceptance, the annotation and the bytes of the historical screenshot.
   The served JavaScript must have a different fingerprint. Stop cleanly.
4. Switch back to the first commit and rebuild. Check that the served client
   gets back its starting fingerprint and that the accepted state stays identical
   in the three sessions. Stop the runner without modifying the database.

This check exercises normal stops with the same schema and a synthetic
database. It covers the compatible application rollback. Still to be qualified:
schema migrations, the drain, mixed N/N−1 binaries, release
signing, identities, off-host and authorised staging.

## E8-LAB-03 — Verify the signed manifest of a version

[The verifier](../../infra/verify-release-manifest.mjs) works on three
local files. The operator supplies the trusted Ed25519 public key in
PEM SPKI format and the full SHA of the expected commit from their release
decision.

```sh
node infra/verify-release-manifest.mjs release.json release.sig release.pub "$CREWMUNK_EXPECTED_COMMIT"
```

The `crewmunk-release/v1` format requires these five fields.

| Field | Signed value |
| --- | --- |
| `format` | `crewmunk-release/v1` |
| `commit` | Git SHA of 40 lowercase hexadecimal characters |
| `images` | Non-empty object mapping a component name to an OCI digest `sha256:` followed by 64 lowercase hexadecimal characters |
| `versions` | Object containing `platform`, `schema`, `api` and `runner` as non-empty strings |
| `migrations` | Non-empty list of `file` and `sha256` pairs, in the order of their four-digit numeric prefixes, with distinct prefixes |

The signer produces compact UTF-8 JSON with `JSON.stringify` and signs
these bytes without a trailing newline. The `release.sig` file contains the 64
binary bytes of the detached signature. The command returns the verified
bytes and exit code 0. A refusal writes a diagnostic and returns exit code 1
with nothing on standard output.

```sh
node --test quality/e8/release-manifest.test.mjs
```

The test uses two ephemeral Ed25519 keys and synthetic metadata.
It covers the pinned commit, modification after signing, the wrong
key and invalid formats. The verification authenticates the declared
references. Installing the trusted public key, renewing it,
matching the digests against the published artefacts, compatibility in
staging and restore remain to be exercised separately.

## E8-LAB-04 — migrate a persistent E6 test instance

From the same worktree as the local test, rebuild the sources of
the new version. With a verified backup and the runner stopped,
run the explicit update.

```sh
pnpm build
pnpm e6:local --migrate
pnpm e6:local
```

The update requires an owned local instance, its database identity verified
before any write, and an applied history that matches a prefix
of the checkout's migrations. The command opens
only PostgreSQL and then stops it. The workshop services and the worker
stay stopped. The ordinary start keeps the strict schema
check. The update can be repeated, with zero pending migrations after
success. An interruption before application cancels the submission of the
migrations. After the interruption of an already submitted transaction, reread the
receipt and the version on restart before resuming.

The [receipt](../../implementation/evidence/e8-local/review/UPGRADE_RESULT.json)
covers 0013→0014. The three sessions find the candidate, its history
and its decision with an identical fingerprint. The old version refuses
schema 0014 before the application starts. Rolling back to an earlier binary
with an incompatible schema requires recovering the state under the backup
rules and an appropriate authorisation. This scenario remains to be qualified
in staging, with the drain and mixed compatibility.


### Application rollback after a request with a screen target

The submission format accepts the `verified_screen` target since E6-CIBLE-01.
The contracts of earlier binaries only recognise `unqualified`.
An identical PostgreSQL schema is therefore no longer enough to allow rolling back
to an old version after this write. The LAB-02 check predates this
format. The rollback must be qualified with a binary that can reread the state
or with a consistent restore approved beforehand. List the writes
made after the restore point before the rollback decision.

## E8-LAB-05 — Bind the bytes of local images to the signed release

After placing the artefacts in a frozen private directory, use the same
trusted key and the same expected commit as in E8-LAB-03.

```sh
node infra/verify-release-manifest.mjs release.json release.sig release.pub "$CREWMUNK_EXPECTED_COMMIT" --images ./images
node --test quality/e8/release-manifest.test.mjs
```

The directory contains one OCI layout per signed component name. For example,
the `api` component uses `images/api/` with `oci-layout`, `index.json`
and `blobs/sha256/`. The index must reference the exact signed digest
directly. The verifier rereads all image manifests of this reference,
the configurations and the layers. For each blob, the size and the
SHA-256 are checked. Layers are read in chunks. Internal symbolic
links, missing blobs and indexes without the pinned digest
cause a refusal. Standard output stays empty on refusal.

Then use the same frozen set of artefacts for the offline
import, selecting only the verified digests. This check covers OCI 1.0 images and their stored bytes.
The check leaves the validation of the decompressed layers
and of the platform target to the engine. The import, the engine's reuse of digests
and the qualification of the release package in staging remain to be exercised.
[OCI layout specification](https://specs.opencontainers.org/image-spec/image-layout/).


## E8-LAB-06 — Suspend admissions and confirm that local executions have finished

Build the target version. From its worktree, use an owned persistent E6
instance whose schema matches this version.

```sh
node quality/e8/execution-maintenance.mjs drain
node quality/e8/execution-maintenance.mjs status
```

The close command waits for committed admission transactions.
New E2 and E3 admissions and PR analyses receive
HTTP 503 after closing. The pilot also refuses a new proposal,
its first approval and any new switch send. A terminal result
already known or reconciled by a read stays accessible.
Reads, cancellations and replays remain possible. The
`state=draining` receipt confirms a close with work in progress.
Wait for `state=drained` before stopping the services. The status examines
E2 attempts, E3 runs, their reservations and the acknowledgement of
the queue. The `pending.prAnalyses` field covers analyses already admitted,
including those whose outcome remains to be reconciled after a stop.
`pending.githubPublications` covers `pushing` or
`opening` publications and `sending` merges. `pending.pilotOperations` covers
`authorized` or `unknown` operations, including for a target that has become
unavailable. A terminal state no longer feeds these indicators.
A non-terminal run with no job running or waiting shows up
as `orphanedWorkflow` and prevents this verdict. The command keeps the
services running and leaves the other writes accessible.
A backup or a migration must also plan for pausing them.

If `pending.prAnalyses` persists for an unknown outcome, record only the
identifiers and admission dates in `github_pr_analysis_admissions`.
Keep admissions closed, and isolate then stop the API processes that
could still send the analysis. Check that processing has finished on the
model side. Record this evidence before removing the single reconciled row,
then reread the status. The age of the row alone does not prove that processing has finished.
Resuming replays no analysis.

For a pending publication, merge or switch effect,
reconcile the journal with the repository or the target before reopening. The
`authorized` pilot status also covers the window between approval and send.
A close at that moment keeps the mandate to reconcile, even if the
served version has not changed. If the observation remains insufficient,
keep admissions closed and continue reconciling by reading. The E8 bench
checks the counters in SQL on a disposable copy with a rollback of all
its writes.
[E7 check](../../implementation/evidence/e7-local/review/EFFECTS_DRAIN_RESULT.json).

Serialise operator commands. The lock timeout can expire while
an effect or its final verification holds the maintenance guard. If the close remains
unconfirmed, reread `status` before retrying it. As long as the version and its schema
remain compatible, a local stop and resume keep the
close. After checking health and state, reopen
explicitly with `node quality/e8/execution-maintenance.mjs resume`.
The same command lets you deliberately abandon an unfinished
maintenance. Check the operational risk before this decision.
[Local drain receipt](../../implementation/evidence/e8-local/review/DRAIN_RESULT.json).


## E8-LAB-07 — Resume an existing E6 test instance on schema 0015

Replay E8-LAB-04 in the same transition worktree, going from schema
0014 to schema 0015. The normal start must first refuse the pending
migration. The explicit command applies one migration. The second
run of the command must apply none.

In the new version, check the project with the three test
identities. Compare the candidate, the decision, the evidence, the history,
the screenshot and the register with the fingerprint obtained before migration.
Stop the instance without losing its data.

The 0014 test binary must refuse to resume schema 0015 at
`validate-resume`, with exit code 1 and no application process started.
Put version 0015 back and reopen the same instance. Check the
fingerprint again in the three sessions, then stop cleanly. Rolling back
data is handled by the restore procedure and requires
its own test. [Receipt](../../implementation/evidence/e8-local/review/UPGRADE_0015_RESULT.json).


## E8-LAB-08 — Verify the journal and migrations of a release

The signed `crewmunk-release/v2` manifest keeps the v1 format fields
and adds `migrationJournalSha256`, the SHA-256 of the bytes of
`meta/_journal.json`. Drizzle uses this journal to choose the SQL files
and the order of application. An SQL fingerprint alone leaves this order
and the timestamps outside the signature. The directory check requires v2.

```sh
node infra/verify-release-manifest.mjs release.json release.sig release.pub "$CREWMUNK_EXPECTED_COMMIT" --images ./images --migrations ./migrations
node --test quality/e8/release-manifest.test.mjs
```

The check rereads the format 7 PostgreSQL journal, then the exact SQL
files in UTF-8. It verifies their list, the link to the journal, the strict
order of timestamps and each signed SHA-256. A missing file,
an undeclared file or a file replaced by a link causes a refusal. The v1 format
remains usable for E8-LAB-03 and E8-LAB-05. Keep these artefacts
frozen until the migration. The evidence covers the integrity of the
migrator's inputs. The drain, reconciliation with the existing database,
the executed migrations and the rollback belong to separate tests.
[Receipt](../../implementation/evidence/e8-local/review/SIGNED_MIGRATIONS_RESULT.json).


### Keeping decisions made before explicit mandates

Replay E8-LAB-07 from schema 0015 to schema 0016 on a synthetic
instance that already carries evidence and an acceptance. Compare in
the three sessions the existing fields of the result and of the register
as well as the screenshot of the first candidate. Check the new
register fields separately. The explicit mandate history
is initially empty on an old request. The historical result
stays readable at its original fingerprint.

The 0015 binary must refuse schema 0016 before starting the application.
Restore version 0016 and check the same fingerprint again before
stopping. The test does not replace the check of a data rollback
on staging. [Receipt](../../implementation/evidence/e8-local/review/UPGRADE_0016_RESULT.json).

### Updating a used instance to schema 0017

Replay E8-LAB-07 on PostgreSQL 18 from the two commits given
in the receipt. Open three sessions before the migration. Assign the
verification and decision mandates, correct and accept a
candidate, then record the evidence, the history and the cursor.
Keep the same worktree path and the same instance when changing
binary.

The new binary must refuse the ordinary start on 0016. Run
the explicit migration, then repeat it and check the counters 1 and 0
with no application service. Reopen with the new binary and compare
the same sessions. Check the new test setting at revision 1,
write revision 2 as the manager and read it back from the three
sessions. Check that a later mutation propagates through SSE.

After a clean stop, rebuild version 0016 and check its refusal
before the API and the Web. Put version 0017 back and find the candidate
again from the three sessions and the exact setting from the manager.
The check covers a safe refusal and a reopening. Restoring
a pre-migration backup belongs to a separate test.
[Local 0017 receipt](../../implementation/evidence/e8-local/review/UPGRADE_0017_RESULT.json).


## E8-LAB-CLIENT-01 — old browser and current API

This check uses the real Web build of `9e2a131` and a current server
on the E6 test instance. Keep the Apple Container window reserved. From a
disposable worktree, with Chrome and the dependencies already cached, extract
the old commit into a fresh directory. With pnpm 10.33.0, build the old commit
under Node 24.22.1 (its own `engines`) and the current one under Node 26.14.0.

```sh
mkdir -p .cache
mkdir .cache/e8-legacy-src
git archive 9e2a131aa7fc78403127601ca14abbe1e3e12168 | tar -x -C .cache/e8-legacy-src
pnpm --dir .cache/e8-legacy-src install --offline --frozen-lockfile
pnpm --dir .cache/e8-legacy-src build
pnpm build
node quality/e8/mixed-client-local.mjs
```

The browser receives the old static files on the same origin
as the API. Sessions, commands and events go through the test
server. Check that the project opens and that the requests and the
register can be read with vacant mandates. Revoke B's mandate from the
current client while B is writing their evidence in the old tab.
Check that their input stays visible, that the command disappears and that the
server refuses a stale submission. The current client must keep
the added capabilities and read the vacancy in its current form.

The `--filter-capabilities-for-diagnosis` option isolates the second
break on the earlier base. It filters two values on test GET
responses. Qualifying the fix uses the standard mode.

The trial covers two versions present at the same time in the local
test. Intermediate builds such as `c483a0f`, which lack the
representation signal, also receive the capabilities of the old
contract. Their mandate form can lose options. The switch
during a deployment, saving after a reload and the handshake
of a worker remain to be qualified.

[E8-LAB-CLIENT-01 receipt](../../implementation/evidence/e8-local/review/MIXED_CLIENT_RESULT.json).

## E8-WORKER-01 — check the protocol before handing over a job

Run `pnpm test:e3:api` under Node 26.14.0 in the local
PostgreSQL 18 window. The test admits a task through the API and defers its job.
Once eligible, the same job stays queued until the compatible
peer starts. The server refuses five protocol configurations
before preparing the artefacts, taking the lease and subscribing.
The compatible executor runs the same work only once.

The check covers the local E3 worker. The old monolithic
binaries and the protocol with a deployed runner remain to be exercised.
[E8-WORKER-01 receipt](../../implementation/evidence/e8-local/review/LOCAL_WORKER_PROTOCOL_RESULT.json).

## E8-LAB-13 — install and restart the signed build on the Mac

In a dedicated worktree, with Node 26.14.0, pnpm 10.33.0, the dependencies
cached and PostgreSQL 18 available for Apple Container, run
`node quality/e8/host-release-local.mjs`. Reserve the engine window.
The `--install-only` variant checks the install and the refusals without
starting any service.

The bench signs the real Web, API and internal package builds, the
launch scripts, the lockfile and the migrations. It refuses a
modified signed file, installs an offline copy and also refuses
to reuse this copy if its dependencies or a signed binary are
missing or have changed. After restoring only the test
fixtures, the first start serves the verified HTML and JavaScript.
The API process is tied to the signed entry point.

The second call to the installer keeps the copy. The second
start finds the volume, the instance, the session, the request and the
simulated E3 receipt. The bench then removes only the resources it
created. [E8-LAB-13 receipt](../../implementation/evidence/e8-local/review/HOST_INSTALL_RESULT.json).

The trial qualifies a local host install and its repetition on
macOS arm64. The lockfile is signed. The bytes of the dependencies
installed from the cache stay within pnpm's scope. The product's OCI
images, a new release to activate and real staging
remain to be exercised.


## E8-LAB-14 — serve the signed release over local HTTPS

In the same environment, reserve the engine and free the internal
ports 3203 and 4176. Run the check from a clean commit.

```sh
node quality/e8/host-release-local.mjs --tls
```

The bench creates a certificate authority and a test key in
a private directory. It opens the Web front over HTTPS on a local
loopback and picks a free port. The client verifies the authority, the name
and the session. The check covers the refusal of plain HTTP on this port,
of the wrong Host, of the wrong origin and of a missing CSRF token. It opens
an authenticated E6 stream, confirms the PostgreSQL major version and
finds the volume, the session, the request and the simulated receipt after
reinstall and restart.

The optional profile `pnpm e6:local --tls PORT CERTIFICAT CLE` expects
canonical paths to two files owned by the current account,
in mode 0600. The certificate must cover `127.0.0.1`. The client must
trust its authority. The HTTP profile remains the usual path.

The API and the gallery preview keep their HTTP listeners on local
loopback. The qualification covers the Web front of the local host
release with exercise data. The private network or MFA of staging,
the remote preview and the protection of internal off-host streams
remain to be qualified.
[E8-LAB-14 receipt](../../implementation/evidence/e8-local/review/HOST_TLS_INSTALL_RESULT.json).


## E8-HTTPS-PROXY-01 — exercise the API's HTTPS entry point

After `pnpm build`, run
`node quality/e8/https-proxy-origin-local.mjs` on the test Mac
with PostgreSQL 18 already available in the Apple Container cache.
The bench creates a disposable database and an ephemeral certificate for
`crewmunk.test`. It only reaches the local loopback with this explicit TLS
name. The same front serves the bytes of the Web build and relays
requests to the E1 API.

The check requires a secure session limited to the host, the certificate,
origin and CSRF refusals, then reading only the
authorised projects, and logging out. Addresses and origins
invented in forwarding headers influence neither the session
nor the shared rate limiter. The test client is Node.
[Instance configuration](../../infra/README.md#relay-the-e1-api-behind-a-single-https-origin).

At schema 0032, the same test starts the API under a PostgreSQL role
without object creation rights. Two sessions receive the revisions resulting
from E1 invitations and removals. A second project keeps its presence and
its revision. Removing a member and logging out close the stream
and then forbid reopening it. Resuming with a stale cursor
finds the persisted revision after the API restarts.
[HTTPS stream evidence](../../implementation/evidence/e8-local/review/PROJECT_LIVE_HTTPS_RESULT.json).

## E8-WORKFLOW-HTTPS-01 — exercise a job and the requests over HTTPS

From a compiled copy and with Chromium already cached, run
the additional path of the test HTTPS front.

```sh
PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/ms-playwright" node quality/e8/https-proxy-origin-local.mjs --workflow
```

The bench prepares a fresh PostgreSQL 18 database and volume, exercises the
replay of provisioning, then starts the real E3 staging server.
A reviewer approves the synthetic plan. Their admission attempt
is refused. The author admits it and the worker runs the deterministic job.
Replaying the same admission returns the same run. After a restart,
the HTTP receipt and the PostgreSQL job state are unchanged.

The bench sets the ceiling to one admission per project. The operator closes
admissions before the first launch and observes the HTTP 503 refusal.
The same admission succeeds after reopening. After a restart, the
replay still works and a new key receives the quota's HTTP 409
refusal. The SQL check verifies the single run and the release of its
reservation.

Two distinct Chromium contexts open the React build under the same
origin. A request is created, qualified and revised through the interface.
The other session receives the change without reloading the page, finds
the record again after a network cut and an API restart, then loses this
access after revocation.

The test pins the ephemeral certificate and stays on loopback.
The runtime PostgreSQL session is not allowed to create objects.
The workshop and Git correction routes return 404 for the authenticated
session. The finding covers the deterministic executor and its receipt.
Network isolation of the process and restore on the pilot
target remain to be exercised.
The same command without `--workflow` keeps the E1 and SSE check with a
Node client.
[Configuration](../../infra/README.md#open-e3-requests-on-a-staging-instance).

### Restore the deterministic staging onto a fresh pair

```sh
PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/ms-playwright" node quality/e8/https-proxy-origin-local.mjs --restore-workflow
```

The bench adds a restore between the terminal job and the Chromium
test. It captures with PostgreSQL 18 and the API stopped after draining.
It seals the dump without sessions, the 0033 marker, the snapshots and
a private control file with no SQL reference.
It rereads the encrypted and attested archive while keeping the trusted key
outside the transfer directory. A tampered copy is refused before
any write to the database or to the target volume.

The source stays isolated with its draft written after the capture. The target
is a second fresh PostgreSQL. Another directory takes the expected canonical
path in the local sandbox, after the source volume is moved.
The reads of the copy check the schema, the files and the finished
job before any API start. The first HTTPS start serves
only the E1 and E6 profile, with a new secret and the worker stopped.
The explicit resume of E3 finds the same job and the same receipt.

The restored TOTP factors stay encrypted with the source's secret.
On the copy, the login of an enrolled member therefore receives the 409 refusal
`SECOND_FACTOR_RESET_REQUIRED`, with no session and no pending challenge. The bench
then runs `staging:accounts reset-2fa` for each member on the
restored database, and each one re-enrols with the activation code handed over
([E9 runbook](../../implementation/E9_STAGING_RUNBOOK.md), S2.5).

The test uses ephemeral keys and two instances on the same host.
The off-host transfer and the maintenance test on the pilot target
remain to be exercised for this profile.

### Wait for the job to finish and the queue to be acknowledged

Compile the repository, then run the real staging profile through the local
loopback HTTPS front.

```sh
node quality/e8/https-proxy-origin-local.mjs --drain-workflow
```

The two test requests are approved in two projects.
PostgreSQL locks limited to the control job hold back its business completion
and then the queue acknowledgement. The staging profile runs its deterministic
test with its usual rights. The check reads in turn
the job and its current reservation, the acknowledgement alone, then the finished
drain. The other project's request receives the maintenance refusal
before and after the restart. The replay finds the same job, the same receipt
and zero new attempts. The locks and triggers are removed
before the restart.

### Install and switch signed staging releases

On the macOS bench, compile the test libraries from the
checkout with `pnpm build`, then use the local Chromium cache.

```sh
PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/ms-playwright" node quality/e8/host-release-local.mjs --signed-staging
```

The bench builds A and B offline from pinned commits.
It checks the signatures, the staging entries and the journal of
schema 0033. Both installs are replayed. A signed package
missing its initialiser is refused before its destination is created.

A runs the deterministic job. The test operator closes
admissions, stops A and switches to B following the signed plan. The front
serves the Web files of the active slot and the server reads the same job
on the same database-volume pair. After resuming, B refuses a new
admission beyond the quota. Switching back to A keeps admissions
closed and refuses the same attempt through the maintenance guard.
B is reactivated before the Chromium check.

The test keeps the same schema and fits on one host. The transition
with a migration, the off-host transfer and the pilot target remain
separate checks.

### Migrate from schema 0032 to schema 0033 and restore 0032

After `pnpm build`, run the test of the two pinned versions.

```sh
node quality/e8/host-release-local.mjs --signed-staging-migration
```

The bench checks the 33 shared signed migrations and the addition of only the
0033 SQL. On A, a project and its E6 revision are read back over HTTPS.
Admissions are closed, the server is stopped and the database alone
is backed up. The archive is signed and encrypted, with no sessions and no
0033 working volume.

The migrator from package B applies one migration, then zero on
replay. B initialises its volume, refuses an admission during
maintenance, then runs the synthetic job after reopening.
Once B is stopped, A refuses the migrated database before listening and leaves
the journal and the job unchanged.

The rollback restores the verified capture into a second blank PostgreSQL 18.
A finds the captured project and revision through a new
session. The job created under B stays on the source database. The archives
and databases of this check stay on the same host.

## E8-LAB-15 — reconcile removals after the archive transfer

From the local PostgreSQL 18 bench, reserve the Apple
Container window and run the separate-process variant of the check.

```sh
node quality/e8/archive-process-local.mjs --reconcile-withdrawals
```

The source process stops after an encrypted capture and a synthetic
removal. The bench transfers the archive into a separate private directory
and reconciles its bytes with the expected fingerprint. The key and the removal
register live in separate directories. The resume
process refuses a missing or substituted register, one tied to another archive
or one targeting another object, before any opening of the target PostgreSQL.

The resume process reapplies the removal and restarts the cluster.
The E5 and E6 reads use three new sessions in the application
without a listener, worker or SSE stream. Check that the removal,
the history and the eligible job are kept before removing the bench resources.
Trust rests on the test parent and its private IPC on a single
host and account. The durable vault, the off-host transfer and the promotion
of the copy remain to be qualified.
[E8-LAB-15 receipt](../../implementation/evidence/e8-local/review/ARCHIVE_RECONCILIATION_RESULT.json).


## E8-LAB-16 — activate two signed builds then roll back to the first

On the macOS bench, reserve Apple Container and keep the
Node 24.22.1, pnpm 10.33.0 and PostgreSQL 18 caches. Use a
checkout containing the three commits pinned by the script. They predate the
switch to Node 26 (D69), so this bench stays on Node 24.22.1.

```sh
node quality/e8/host-release-local.mjs --signed-transition
```

The bench rebuilds and signs three releases. After draining and
stopping, it places the copies in turn at the same private
path and re-verifies their signatures. The second release closes
admissions until an explicit reopening. The signed control at
schema 0015 refuses the 0016 journal of the same database before
any Web or API listening. Rolling back to the first build finds
the initial Web bytes, the two controls and the SQL
projection verified before the refusal.

The bench signs the builds compiled with `NODE_ENV=production`
and refuses the compilation root path in the Web assets.
Two rebuilds produced the same signed inventories and
the same served HTML and JavaScript bytes. The test runs
out of service, with the same schema for both activated releases. E8-LAB-18
covers the process being cut between the two renames. Migration
during the switch, data rollback and staging remain to be qualified.
[E8-LAB-16 receipt](../../implementation/evidence/e8-local/review/SIGNED_HOST_TRANSITION_RESULT.json).


## E8-LAB-17 — verify the signed transfer before restoring

Reserve the Apple Container engine. Check that the pinned images
are present in the cache. The Linux check is optional and uses a guest
with no network and no shared mount.

```sh
node quality/e8/archive-process-local.mjs --reconcile-signed-withdrawals --verify-linux
```

The `crewmunk-backup-handoff/v1` manifest signs the capture identity,
the size and the SHA-256 of the archive and of the register. The verifier receives
the expected identity and the public key separately. It checks the bytes
and the link between register and archive before any decryption. The AES
key stays with the restore process on the host. The bench refuses a
substituted capture before opening the target PostgreSQL database.

The same package is verified under macOS and Linux arm64, then restored
on local PostgreSQL 18. The evidence covers two execution environments
on the same physical machine, with a test signing key.
Off-machine export, durable retention and rotation of keys,
physical purge and resumption of service remain to be qualified.
[E8-LAB-17 receipt](../../implementation/evidence/e8-local/review/SIGNED_BACKUP_HANDOFF_RESULT.json).

## E8-LAB-18 — resume a switch interrupted between two renames

In a worktree containing the commits pinned by the bench, use
Node 24.22.1, pnpm 10.33.0 and the cached dependencies. The check
runs out of service and without starting the Apple Container engine.

```sh
node quality/e8/host-release-local.mjs --signed-transition --interrupt-switch
```

The bench signs and syncs the plan to disk before the switch. It
kills the subprocess with `SIGKILL` after the initial release has been moved,
before the next one is activated. While the active path
is missing, it checks that the read-only installer refuses it
and does not create it. Another process then refuses to move the
copies when the active path is occupied by the control directory.

On the interrupted state, the resume verifies the signatures, the initial
copy and the next copy with `--verify-only`. It puts the
initial release back at the active path, keeping its binary and its inode.
A second resume returns `unchanged`. On failure after the plan has been
opened, the receipt can provide `recoveryDirectory`, the private directory
kept for inspection.

After checking that the bench has stopped and ruling out any concurrent action,
reread the directory and replay the explicit resume from the same worktree.

```sh
node quality/e8/host-switch-local.mjs --recover DOSSIER_PRIVE
```

This check assumes a single operator and covers a cut of the
process with the same file system. Concurrent writes
from another process of the same account, the loss of the host or its disk,
PostgreSQL resumption in this check and the switch in staging remain to be qualified.
[E8-LAB-18 receipt](../../implementation/evidence/e8-local/review/INTERRUPTED_HOST_SWITCH_RESULT.json).

## E8-LAB-19 — find the same instance after a switch cut

Use the E8-LAB-16 prerequisites and reserve Apple Container. Port
3203, gallery port 4176 and the private ports chosen by the
bench must stay free apart from the services owned by the test.

```sh
node quality/e8/host-release-local.mjs --signed-transition --interrupt-persistent-switch
```

The bench starts the signed initial release. A request with a
simulated execution serves as the control. The bench closes admissions,
waits for executions to finish, records a read-only PostgreSQL
projection and stops the services. It then kills the process
that moves the releases, at the boundary qualified by E8-LAB-18.

While the active path is missing, the start is refused and the
ports of the API, the Web, the gallery and PostgreSQL are free.
Another process restores the initial bytes from the signed
plan. After the start, the bench finds the same instance and the same
PostgreSQL volume, the session, the request and its receipt. It checks the
SQL projection and the refusal of a new admission before explicitly
reopening admissions. After reopening, the bench replays the
same admission and waits for the receipt of a second simulated execution.
It then stops the services.

The trial covers a cut of the switch process after a drained
stop, with a single operator and a simulated executor. The E6 worker
restarts with no pending job. Admissions stay closed until
the explicit command. Machine failure, data rollback and
resumption in staging remain to be qualified.
[E8-LAB-19 receipt](../../implementation/evidence/e8-local/review/INTERRUPTED_PERSISTENT_HOST_SWITCH_RESULT.json).

## E8-WEB-OCI-LOCAL — import and serve the signed Web build

Reserve Apple Container and start from a worktree on the SHA to exercise.
The bench requires Node 26.14.0, the pnpm cache and the first two
Linux arm64 layers of the E4 build already cached. These layers contain
Alpine and Python. The bench builds the Web from a Git archive,
assembles the OCI layout, verifies the V2 manifest and rereads each member
of the TAR. `--prepare-only` stops at this stage, without any Apple command.

```sh
node quality/e8/web-oci-local.mjs --prepare-only
node quality/e8/web-oci-local.mjs
```

The second call rebuilds the archive and then imports its verified bytes. It
checks that the indirect index produced by Apple matches
the single signed arm64 manifest and compares all imported blobs. The
image entry point serves the Web on the guest's loopback. The bench
checks the server process, its executable, its UID and GID, the effective
read-only state and the fingerprints of the HTTP responses. The guest runs
with no external network interface, mount or published port. The alias and the guest
are deleted, then the engine returns to stopped. The receipt and the archive
stay in the worktree's private `.cache/e8-web-oci-*` directory.

The ephemeral signing key and the Alpine/Python base serve this local
bench. The complete OCI release, the API and PostgreSQL on a private network, the
trust anchors, Compose and the staging test remain to be qualified.
[Web OCI receipt](../../implementation/evidence/e8-local/review/WEB_OCI_LOCAL_RESULT.json).

## E8-API-OCI-LOCAL — prepare the signed API and check Node in the image

Start from a clean worktree at the SHA to exercise, on an arm64 Mac with Node
26.14.0, pnpm and the pinned Linux layers already cached (the Node 26.14.0 layer
comes with `container image pull
docker.io/library/node@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c`). The bench compiles
the API and its packages from a Git archive, installs offline without
scripts, then prepares the production pnpm deployment. It compares the
compiled files with their copy in the layer, verifies the V2 signature and
the embedded migrations, then rereads the OCI TAR.

```sh
umask 077
node quality/e8/api-oci-local.mjs --prepare-only
node quality/e8/api-oci-local.mjs
```

The first call produces `PREPARED` without calling Apple Container. For the
second, reserve Apple Container and start with the engine stopped. The bench imports
the verified archive and replaces the command with a short Node check. It
rereads the Linux executable and the `main-e3.js` and
`workflow/worker.js` files in the guest. The root file system is
read-only. The guest uses UID and GID 65534 and only has
the loopback, with no mount and no published port. The alias and the guest are
deleted and the four inventories must return to their initial state.
`NODE_VERIFIED` confirms this isolated check. The archive and the receipt stay
in `.cache/e8-api-oci-*`. Two separate preparations at the qualified SHA
give the same layers, the same image digest and the same bytes of the
V2 manifest.

Starting the API with PostgreSQL remains to be qualified. In the local
contrast run, Apple refused the process on a `hostOnly` network with
`Invalid argument` and the attached client exceeded its bound in the case
with the volume alone. No API HTTP and no pg-boss job were observed. The
Debian base from the cache and the ephemeral signature serve the local
test. The production image, the private network with PostgreSQL, the
trust anchors and staging remain open.
[API OCI receipt](../../implementation/evidence/e8-local/review/API_OCI_LOCAL_RESULT.json).

## E8-API-PG-OCI-LOCAL — run the signed API layer with PostgreSQL

Reserve a stopped Apple Container on an arm64 Mac, with Node 26.14.0,
pnpm and the layers already present in the cache. The bench prepares the
API build of the current commit, verifies its V2 release and reuses its application
layer unchanged in a second signed OCI image. This image
adds the pinned arm64 layers of PostgreSQL 18.0. The bench checks the
compressed and decompressed digests, then the imported bytes.

```sh
umask 077
node quality/e8/api-pg-oci-local.mjs --probe-only
node quality/e8/api-pg-oci-local.mjs
```

The first call checks both binaries in the same isolated Linux
guest. The second initialises a database and synthetic identities.
PostgreSQL listens on 127.0.0.1 in the guest and the API uses the
`crewmunk_test` database path required by the product. The bench applies and verifies
the embedded migrations, runs the real `main-e3.js` under UID and GID
65534, rereads the three health responses and submits a task over HTTP
after authentication. The HTTP response provides the receipt of the simulated run with
zero external calls. A separate SQL read reconciles the identifier, the
pg-boss job data and its states with this admission.

The guest only has the loopback. It has no published mount, port or
socket. Its ephemeral file system is writable for the cluster
and the fixture. Before and after the run, the bench compares the fingerprints of
the Node executable, of `main-e3.js`, of `workflow/worker.js` and of the migration
journal. It stops the API and PostgreSQL, removes its guest and its
alias, then compares the inventories.
The private receipt stays in `.cache/e8-api-pg-oci-*`.

This evidence covers a separate local composition. It leaves
open the network between separate services, persistence, the production
release, the remote registry and staging.
[API and PostgreSQL OCI receipt](../../implementation/evidence/e8-local/review/API_PG_OCI_LOCAL_RESULT.json).

## E8-API-PG-OCI-RESTORE — restore a project in another guest

On the same authorised host and from the same caches as the previous OCI
check, run the capture, the transfer and the restore.

```sh
umask 077
node quality/e8/api-pg-oci-local.mjs --restore-archive
```

The first guest runs the simulated run under the real API entry point
and waits for the finished pg-boss job. After the API stops, it produces a
PostgreSQL dump in custom format without session rows and captures the
controlled files of the fixture and of the artefacts. It encrypts the
content with AES-256-GCM before the transfer. The driver copies
the envelope into another private directory and verifies its Ed25519
attestation, bound to the commit, to the OCI image and to the capture identity.
Substituted bytes or a substituted identity are refused before the
target guest is launched. The trusted public key is kept outside the
transported directory on the host side. The guest then receives the public key
and the envelope in the same private frame provided by the host. The AES key
is ephemeral.

After the source is deleted, a second guest verifies the envelope
before decryption and PostgreSQL initialisation. It restores in a single
transaction, rewrites the files with their application owner and
compares the fingerprints. The PostgreSQL identities and the Linux boot identities
are different. The logical identities of the instance, the project and the
run are kept. A new authentication with a renewed secret
finds the run and its receipt over HTTP. The check also verifies
the finished pg-boss job in the restored database.

On the current schema, the bench puts a Git origin (0019)
and a private association (0020) in the dump. It modifies the associated branch after
capture and checks that the SQL behaviour observed on the source changes.
The second guest finds the fingerprints of the two records
backed up before starting the API. The branch modified after capture
is not restored.
[Repository check](../../implementation/evidence/e8-local/review/OCI_PROJECT_REPOSITORIES_RESTORE_RESULT.json).

Both guests stay on loopback only, with no volume and no published port.
An engine that is already running stays in service and the bench removes only its
own guests and aliases. The evidence covers the transfer between guests
on a single Mac, with synthetic data and a simulated E3 run.
The corrected E6 gallery, the durability of host storage, durable key
management, the off-machine copy and staging remain to be
qualified in this topology.
[OCI restore receipt](../../implementation/evidence/e8-local/review/API_PG_OCI_RESTORE_RESULT.json).

At schema 0032, the receiver also rereads the project revision in
a read-only transaction before the API opens. It
matches the capture point. The increment written after the dump stays
on the source.

On a schema that includes `0025_github_pr_advice`, the same bench records
four synthetic pieces of advice in the `draft`, `confirmed`, `sending`
and `published` states. The receiver checks them read-only before the API.
It finds their fingerprints and that of the binding generation.
A switch to read-only and a synthetic publication that happened
after capture modify the source and stay out of the restored copy.
[Advice journal receipt](../../implementation/evidence/e8-local/review/OCI_PR_ADVICE_RESTORE_RESULT.json).
On schema 0029, one piece of advice restored in the `sending` state is enough to
keep the drain pending. The bench confirms the switch to
`drained` after the advice is settled, then rolls back
all the check writes.
[Advice drain receipt](../../implementation/evidence/e7-local/review/GITHUB_PR_ADVICE_DRAIN_RESULT.json).
At schema 0030, a fifth piece of advice is detached before the capture. The copy
finds its control without the original advice. The control alone keeps the
drain pending and its SQL settlement under rollback makes the drain finished.
[Reconciliation procedure](../../implementation/E7_DATA_RUNBOOK.md#rapprocher-un-avis-github-après-le-retrait-du-dépôt).

The E8-OCI-RESTORE-EFFECTS-01 check includes, on schema 0028, two
publications in the `pushing` and `opening` states and two pilot
operations in the `authorized` and `unknown` states. After the archive is
sealed, test writes advance one state in each
source journal. The target finds the states and fingerprints of the capture
in a read-only transaction, with no API and no session. The E3 HTTP control
that follows keeps these journals with a fresh session, then logs out.
[Operation journals receipt](../../implementation/evidence/e8-local/review/OCI_EFFECT_JOURNALS_RESTORE_RESULT.json).

In a real recovery, keep publications closed until the GitHub comments,
branches and PRs and the access removals since the
capture point have been reconciled. For the pilot, also compare the operation and the fingerprint
served by the target with the restored journal before allowing a switch.
An older archive can lose the local reservation of a
publication made after the capture.
[Restore and removal reapplication procedure](../../implementation/E7_DATA_RUNBOOK.md#restauration-et-non-réapparition).

## E8-OCI-ROLLBACK-0018 — restore A after an incompatible migration

The bench uses the same prerequisites as the OCI restore. It compiles
the historical versions `01b544f` and `b78870a` from their Git archive.

```sh
umask 077
node quality/e8/api-pg-oci-local.mjs --rollback-0018
```

1. Start A in the signed composition that contains both application
   layers. Wait for the first simulated run and its finished job.
   Drain and stop the API before capturing the encrypted archive.
2. Apply the `0018_project_idea_briefs.sql` migration on the same cluster.
   The second pass applies zero migrations. Start B, reopen
   admissions, submit another run and wait for its job. After B
   stops, check that the A binary exits with an error on the migrated database.
3. Verify the signed envelope, bound to the source composition and containing
   the expected digest of the restore image. Restore into a second
   guest containing only A. In quarantine, check the drain, the A schema,
   the absence of API listening on IPv4 and IPv6 and the absence of run B in SQL.
4. Explicitly reopen admissions in this test guest, then
   start A. After re-authentication, read the first run and
   its receipt back over HTTP, check its five files and its finished job. The run created
   under B remains absent in SQL and returns 404 over HTTP, consistent with the
   restore point.

The guests stay on loopback with ephemeral storage. The
inventories and the initial state of the engine are checked. The test covers
a historical transition and two clusters on the same Mac. The recovery
time on staging, the off-host copy and durable key management
remain to be qualified.
[Rollback receipt](../../implementation/evidence/e8-local/review/OCI_ROLLBACK_0018_RESULT.json).

## COLLAB19-OLD-WRITER — restore an older backup with the old worker and sessions alive

After `pnpm build`, under `.cache/CONTAINER_LOCK` (two Apple Container
PostgreSQL 18 instances at once):

```sh
node quality/e8/restore-local.mjs --old-writer
```

The source runs the product API with an in-process worker (two slots).
Request R1 is admitted and its run is held in the executor after its
dispatch intent. The backup is taken live, as `infra/backup-r2.mjs` does:
admissions open, session rows excluded, and the dump inside the backup
marker of migration 0067 (D67, contract 2.11): a separate session takes the
backup lock and commits the backup id, `pg_dump` runs, then the marker is
cleared and the lock released. After the capture, the old worker's R1
result lands, then the access manager removes member b. On the source,
b's approval of request R2 no longer admits (`DECISION_REQUIRED`). The old
backup is restored into a second, fresh PostgreSQL with the workflow files,
and served by the product API and a new worker under the source's auth
secret (the runbook rebuild keeps `api.env`). The old app, its worker and
its sessions stay alive throughout. The operator then reconciles with
`apps/api/dist/restore-reconcile.js` (`pnpm restore:reconcile`), naming the
access manager as the audited actor (a member of every organisation with
members; no grant). The same dump is also restored by hand into the
target cluster's `crewmunk` database, with a second organisation whose
only member is in no other, for the race and orphan cases.

Each check is evaluated even when another fails. The single failure line
lists the red ones, each ID followed by a space:

- `COLLAB19-BACKUP-01`: the live source is not quarantined during or after
  its backup and its marker is cleared; the dump carries the marker.
- `COLLAB19-RACE-01`: with a guard read held open in a REPEATABLE READ
  transaction on the un-entered manual copy, another session still sees
  it quarantined, the maintenance reopen is refused and entry happens.
- `COLLAB19-MANUAL-01`: the manual copy is quarantined with the backup's
  id and the cause `restored_copy`.
- `COLLAB19-ORPHAN-01`: on the manual copy, after every member of the
  fixture's organisation is removed (the actor last), the removed actor
  cannot resume (`ACTOR_REMOVED`) and the second organisation's member
  cannot either: `NOT_RECONCILED: organisations with projects and no
  kept member`.
- `COLLAB19-WORKER-01`: the old worker's database credentials are refused
  by the copy (`28P01`).
- `COLLAB19-QUARANTINE-02`: the new API's worker start quarantines the
  copy before recovery: marker cleared, quarantined, admissions drained,
  every member pending, the session row inserted before entry gone, one
  audit row.
- `COLLAB19-SESSION-01`: every pre-restore cookie gets 401, an admission
  write included.
- `COLLAB19-WORKER-02`: the run in flight at the capture is not
  dispatched again; recovery ends it (`SESSION_ENDED`) and keeps its slot
  reservation.
- `COLLAB19-AUTHORITY-01`: b signs in afresh (200) but its project read,
  the organisation list and a project creation all answer 403
  `REAUTHORIZATION_REQUIRED`.
- `COLLAB19-QUARANTINE-01`: no admission before reconciliation, R2 on b's
  pre-removal approval included (403, no new run).
- `COLLAB19-EFFECT-01`: R1's task, whose result landed after the backup,
  is not admitted again.
- `COLLAB19-QUARANTINE-03`: the maintenance reopen is refused by the
  database while quarantined.
- `COLLAB19-QUARANTINE-04`: direct writes are refused by the database
  with the quarantine's message: an admission, a dispatch, an effect
  intent and its send, an account cap, a budget binding, an Iris call.
- `COLLAB19-RECONCILE-01`: `resume` refuses with members pending, an
  intent left sending and the spend unstated; `status` shows b's
  organisation grants and project capabilities and the cause `restored
  copy`; removing the access manager is refused (`LAST_ACCESS_MANAGER`);
  after the decisions (b removed, the others kept) a resume by b is
  refused (`ACTOR_REMOVED`), the owner's still waits for the intent and
  the spend, and each kept member carries the sign-in warning.
- `COLLAB19-GATE-01`: a kept member reads its session (200) but its
  project and the organisation list answer 503 `RESTORE_QUARANTINED`
  until resume.
- `COLLAB19-RESUME-01`: with R1 unstopped for a moment (as data), its
  prepared intent is still sendable (0 cents inert): `spend 0
  --inert-not-sent` is refused (`NOTHING_INERT`) and `spend 0` is
  accepted; R1 stopped again, `effects` lists the sending intent and the
  prepared one as inert (1 intent, 100 cents of ceiling); `resume` refuses
  for the sending intent; `effects observe` settles it (`not-sent` refuses
  the inert one, `INERT`); `resume` then refuses for the stale statement
  (`spend stated below the inert intents' ceiling (0 < 100 cents)`);
  `spend 50` is refused (`SPEND_BELOW_INERT`) and `spend 50
  --inert-not-sent` lowers the account cap from 6,000,000 to 5,500,000
  micros; a further prepared intent of the stopped run (30 cents) makes
  `resume` refuse again (`50 < 130 cents, 100 covered by
  --inert-not-sent`) until `spend 50 --inert-not-sent` is restated with
  new evidence; the stored covered total then lets `resume` pass; after
  the maintenance reopen, a, c
  and the access
  manager read the project, b's sign-in answers 401, b's session row put
  back by hand cannot create a project (403), R2 on b's old approval is
  refused (422 `DECISION_REQUIRED`) and R1 stays frozen by its handover
  (`HANDOVER_REQUIRED`, no new run).

- `COLLAB19-CAUSE-01`: on the source, once its app is closed, a backup
  whose session dies is labelled `interrupted_backup`; the old dump then
  restored in place into the same database is labelled `restored_copy`
  (its backup session row stays out of the dump, as both marked tools
  leave `restore_backup_sessions`' data out), and so is a dump taken by
  another tool during the same backup, session row kept (the marker row's
  xmin is the restore's, not the backup start's).

The two intents are synthetic: R1 is unbudgeted, so no product path makes
one; they are written past the triggers as the backup's data.

LOCAL, 2026-12-02. **RED** at `44d400ef` (before D67): AUTHORITY-01 and
QUARANTINE-01 (the copy came back open and admitted R2). After the review
of `016f7ff8`, **RED** at `8375678b`: RACE-01 (the concurrent guard read
false, the reopen passed, entry was skipped), MANUAL-01, AUTHORITY-01 (the
organisation list answered 200), QUARANTINE-04 (the Iris guard fired
second), RECONCILE-01, GATE-01, RESUME-01 and ORPHAN-01 (no actor without
the grant). **PASS** at `d9e05fd5`, 16 checks. After the delta review of
`9726e53c`, **RED** at `cc7a7e01` on the reviewed product: CAUSE-01 (the
in-place restore was labelled `interrupted_backup`) and RESUME-01 (`spend
50` accepted with an inert 100-cent intent). **PASS** at `8ad3ed96`, 17
checks; `restore-gate-reauthorization` rerun there, still detected (the
organisation list answers 200 without the gate's check). After the narrow
delta review of `20d7779b`, **RED** at `13b763bb` on the reviewed product:
RESUME-01 (`resume` accepted a `spend 0` stated while R1 could still send,
below the 100-cent ceiling once R1 stopped); **RED** at `9becf597` (before
the xmin fence): CAUSE-01 (the foreign dump restored in place was labelled
`interrupted_backup`). After the final review of `a363b661`, **RED** at
`d84c1197`: RESUME-01 (`spend 0 --inert-not-sent` accepted with nothing
inert, and `resume` passed once a further intent turned inert). A disk-level
copy taken during a backup read `interrupted_backup`: red at `b35c9a65` in
`apps/api/test/restore-cause-postgres.test.ts` (PostgreSQL binaries, run by
the integrated retest's `restore-cause-postgres` step), which also checks
that an interruption on the running server still reads `interrupted_backup`
and that a restart after one reads `restored_copy`. Fault controls in
`quality/e6/fault-controls-local.mjs`, ten for COLLAB19, each detected (six at
`d9e05fd5`, four at `8cacf347`): `restore-backup-marker` (BACKUP-01,
AUTHORITY-01), `restore-quarantine-entry` and `restore-session-deletion`
(QUARANTINE-02), `restore-db-admission-guard` (QUARANTINE-04: the bare
insert reaches the not-null check), `restore-gate-reauthorization`
(AUTHORITY-01: b reads the project), `restore-gate-quarantine` (GATE-01: a
kept member reads everything before resume), `restore-remove-revocation`
(ORPHAN-01, RESUME-01), `restore-resume-precondition`,
`restore-resume-intents` and `restore-resume-actor` (RECONCILE-01).
Listed in `implementation/integration-retest/specs.txt` as
`e8-restore-old-writer`. The P5 rollback path is covered by
P5-UPDATE-LOCAL. Not covered: a paid call as the post-backup effect, a
real (product-made) unknown intent, `effects not-sent` on a sendable
intent, an old worker with valid credentials (T4), the other E8 restore
helpers (`restore-local.mjs` default and archive modes,
`staging-workflow-backup.mjs`, `api-pg-oci-workload.mjs`), whose dumps
are taken without the marker, the solo desktop's own backup, and
off-host transfer.

## Container runtime selector

`CREWMUNK_CONTAINER_RUNTIME` chooses the CLI the E8 recipes shell out to:
`container` (Apple Container at `/usr/local/bin/container`, the default and
the only runtime these recipes are qualified on) or `docker` (the first of
`/usr/bin/docker` and `/usr/local/bin/docker` that exists). Any other value,
or `docker` without one of those binaries, refuses at import. The selection
lives in `container-runtime.mjs`, is passed to the child recipes
(`restore-local.mjs`, `https-proxy-origin-local.mjs`), and appears as
`containerRuntime` in the E8-LAB-01, E8-LAB-11/15/17, E8-HTTPS-PROXY-ORIGIN-01,
E8-WEB-OCI-LOCAL, E8-API-OCI-LOCAL and E8-API-PG-OCI-LOCAL receipts and in
the Linux handoff probe result.

Under `docker`, only `exec` reaches the CLI, because its argv and the way the
recipes read its output are the same in both CLIs. Every other command
(`system start/stop/status`, `list`/`image list` JSON, `inspect`, `create`,
`delete`, `image load/tag/delete`) is Apple-shaped and refuses before it runs.
`createPostgresResource` in `quality/e2/run.mjs` still drives
`/usr/local/bin/container` directly, so it refuses as its first step whenever
`CREWMUNK_CONTAINER_RUNTIME` is set to anything but `container`; without that
gate, `restore-local.mjs` and `https-proxy-origin-local.mjs` would have run
PostgreSQL on Apple Container and labelled the receipt `docker`. A docker run
therefore refuses at import or at its first container step, before it starts
an engine or creates a container, volume or image; local lab files, builds and
certificates written before that step stay in the private lab root. The
recipes are **not yet runnable end to end with Docker**. Three things still
need a port, each with its own receipt:

- the PostgreSQL 18 instance from `quality/e2/run.mjs` (`createPostgresResource`),
  which every restore recipe uses and which is Apple-only (engine start, volume
  sizing and permissions, kernel and inspect checks); the gate also makes the
  E3 to E6 recipes that use it refuse under `docker`;
- the engine lifecycle and JSON inventories in `web-oci-local.mjs`,
  `api-oci-native.mjs`, `api-pg-oci-local.mjs` and `backup-handoff-linux.mjs`;
- the base layers read from the Apple Container content store in
  `oci-release-local.mjs`, and the `darwin` platform checks.

Check the selector without an engine:

```sh
node --test quality/e8/container-runtime.test.mjs
```

LOCAL, 2026-11-26: before the module existed the test exited 1; with it,
5/5 pass (exit 0) and the four existing E8 test files pass 33/33 (exit 0).
With the default runtime, `engineStatus()` still calls
`/usr/local/bin/container system status` (exit 0, read-only). Docker is
absent from this Mac (`command -v docker` exit 1), so
`CREWMUNK_CONTAINER_RUNTIME=docker` refuses at import (exit 1): every docker
run is **NOT_RUN**.

LOCAL/SYNTHETIC, 2026-11-27: three tests now pin the refusals under `docker`,
with `/usr/bin/docker` stubbed as present (no docker CLI runs). Before the
PostgreSQL gate the test file exited 1 (7/8, the resource rejected on `lstat`
instead); with it, 8/8 pass (exit 0) and the 33 existing E8 tests still pass
(exit 0). Deleting the gate in `execute()` and the one in the Linux probe's
`native()` makes both of their tests fail (exit 1, the stub binary is spawned
and reports `ENOENT`); restoring them passes again.

## D10 — migrations 0048 and 0049 (MFA) and N/N-1 compatibility

0048 adds the TOTP factor and 0049 the second-factor proof carried by the
session and the activation codes. No N/N-1 window is supported:
a binary older than 0048 would ignore the factor and let a
password-only session through. The exact-history guard already refuses to let an
N-1 binary start on this schema behind the HTTPS front. Neither of the two
migrations has a rollback: going back before them requires restoring
the pre-update backup. Activations, resets and
recovery codes used after this backup are lost; the affected
members go through `pnpm staging:accounts reset-2fa <email>`. A rotation
of `CREWMUNK_AUTH_SECRET` also makes every factor unreadable and requires a
`reset-2fa` per account (`implementation/E9_STAGING_RUNBOOK.md`, H5b).

## P5-UPDATE-LOCAL — update, refuse, interrupt and roll back the server release

R10 and COLLAB20 on today's build, on this Mac, through the host updater
(`infra/update-host-release.mjs`, [infra README](../../infra/README.md#update-a-host-release-and-roll-it-back-p5)).
No container: PostgreSQL 18.7 runs natively from the desktop runtime's
binaries, in UTC like the image. Run after `pnpm build` and
`node apps/desktop/fetch-runtime.mjs` (or set `CREWMUNK_PG_BIN_DIR` to a
directory with `initdb`, `pg_ctl`, `postgres`, `pg_dump` and `pg_restore`).

```sh
node quality/e8/p5-update-local.mjs
node quality/e8/p5-update-local.mjs --collab20   # stops after the first rollback (COLLAB20)
node --test quality/e8/update-host-release.test.mjs quality/e8/release-manifest.test.mjs
```

The recipe signs, with an Ed25519 key made in memory, N (this checkout's
build) and candidates derived from it, each with a higher signed platform
version: N+1 with one expansion migration, slow enough to be killed inside
its transaction, that also widens the capability and role history checks as releases have
(COLLAB20-RIGHTS-01), and a marked web bundle (twice, for two cycles), and N+1c
with only a marked web bundle (a code-only update). N runs as the staging
profile (`main.js`, in-process deterministic worker, TOTP sign-in, a facade
standing in for Caddy that reads the web bundle through `ROOT/release`). A
request is approved and run on N, a second one approved.

1. **Refusals before any change.** `plan` refuses, with the host, the slots,
   the kept packages, the database history, the drain state and the API's
   readiness unchanged: another desktop protocol (`desktop-protocol`), a
   manifest that signs protocol 1 over an API announcing 2
   (`desktop-protocol-mismatch`), an edited applied migration
   (`migration-history`), a rewritten Drizzle timestamp that the migrator
   would silently skip (`migration-order`), the same release, a changed
   payload byte (`payload-digest`), an edited release manifest
   (`manifest-mismatch`), an edited host inventory or another signing key
   (`host-signature`), a release manifest signed by another key
   (`release-signature`), another expected commit (`host-mismatch`), and after
   the update N itself (`schema-downgrade,release-downgrade`) and an older
   signed release with N+1's schema (`release-downgrade`): 13 refusals.
2. **Controlled update.** `apply` drains (a new admission gets 503
   `MAINTENANCE_DRAINING`), waits for the stop, dumps, migrates once and swaps
   the link. N then refuses the migrated database before listening. N+1
   serves its own web bundle and protocol 1, keeps the run's receipt, and
   admits the request approved under N.
3. **Rollback by restore.** After a run, a revoked right, an account
   revoked with `staging-accounts.js revoke` and an Iris reply of 250 cents
   billed to a budget of its own organization under N+1, `rollback` drains
   first (exit 3 `awaiting-stop` with admissions closed while the API still
   runs), restores the pre-update dump, revokes every session, the right and
   the account's credential the update had revoked (its sign-in gets 401),
   carries the rights granted under N+1, skips and reports the one N's
   schema refuses and moves the authority counters forward
   (COLLAB20-RIGHTS-01 below),
   keeps the N+1 database as `crewmunk_test_after_<plan>` and leaves
   admissions closed. Its output lists the work the restore dropped
   (`postBackup`: the backup time, the N+1 run and the Iris reply by id, the
   run's request, an acknowledgement digest) and lowers each of the budget's
   three caps by the 250 cents it no longer counts. A pull the backup holds
   as tracked and N+1 merged is listed under `postBackup.changed`. `reopen`
   without that digest is refused (`post-backup-unacknowledged`); with it,
   the restored copy, whose dump carries the backup marker (D67), is still
   refused (`restore-quarantined`) until the operator runs N's
   `restore-reconcile.js`: every member kept, no intent sending or unknown,
   `spend 0` acknowledged, `resume` (admissions stay drained); reopen then
   succeeds. The interrupted rollback (4) is quarantined and reconciled the
   same way; the code-only one (5) is not quarantined. N serves its
   bundle again with the first run's identical receipt; the run made under
   N+1 is absent (404) and kept in the aside database. The report lists the
   tables whose row counts differ: the documented loss window.
4. **Interruptions.** While another session holds the operator lock, the
   second update's `apply` is refused (`operator-busy`) with nothing changed
   and no journal written; after its backup, one changed byte in the staged
   `apps/api/dist/main.js` makes it refuse (`installed-release`) with N's
   history intact. It is killed inside the installer, after
   its stage, once the drain flag is set, once drained, before and after the
   backup's renames, inside the migration transaction, after its commit,
   between the new link and its rename, after the rename and after the
   reopening (11 kills); its rollback is killed after its drain (the API
   still running), after the restore, after the reconciliation, between and
   after the two database renames, between and after the workflow files'
   swap, and before and after the link's rename (9 kills). At each of the 21
   stops (with the one at `awaiting-start`) the active path is a verified
   release, the database holds exactly one release's history (or none
   between the two renames), and a start of the active release serves only
   when its schema matches, otherwise exits 1 before listening. Each rerun of
   the same command completes.
5. **Code-only update.** N → N+1c plans no migration. Starting N by mistake
   at `awaiting-start` is refused (`health-release`: same schema and
   protocol, another commit). After a run admitted under N+1c, `rollback`
   drains, waits for the stop, swaps the link back without a restore (no
   aside database) and leaves admissions closed until `reopen`; N then
   serves with that run's receipt and its author's session intact.
6. **Abandoned plan.** A plan killed after its stage, before the drain, rolls
   back without a stop and leaves admissions open.
7. **Instance database (Q3).** N's migrator, given `--instance-database`,
   migrates a blank `crewmunk` database to N's exact history; `plan` run with
   `CREWMUNK_ALLOW_INSTANCE_DATABASE=1` on it records `crewmunk` in
   `plan.json`, and `apply` of that plan on `crewmunk_test` is refused
   (`plan-database`). No update or rollback is run on `crewmunk` here.

### COLLAB20 — attempts pinned across the update and the rollback

The same recipe; `--collab20` stops after the first rollback (about 75 s),
the full run evaluates the same checks. Three clients stand side by side:
the current web client (`a`, representation 3), the N-1 web client of
`9e2a131` (`b`, no representation header, the contract E8-LAB-CLIENT-01
drives in a browser) and an API session (`c`, representation 2). Attempt A1
is admitted by the current client under N before the update, A2 under N+1
before the rollback, each on a request approved under N. Each stays
admitted and queued (slot reserved; plan revision, basis and session
pinned) until the updater has closed admissions: the recipe locks the
attempt's pg-boss job as soon as the admission commits, and the release's
worker skips a locked job. Should the worker win that race (it polls every
2 s), the attempt runs and a spare approved request is admitted instead.
Each check is evaluated even when another fails; the failure line (`FAIL
COLLAB20 red: …`) names every red one, each ID followed by a space.

- `COLLAB20-VERSION-01`: the 11 refusals of step 1 (incompatible and
  tampered packages) run while A1 is admitted and the three clients read it
  queued; A1 is not claimed (contract 2.11).
- `COLLAB20-PIN-01`: `apply` closes admissions and waits at its drain while
  A1 is held (no stop, backup or switch; N still active); released, A1 runs
  once under N before apply stops for the operator: one claim, one
  dispatch, the executor called, the receipt's plan hash that of the pinned
  plan revision. N+1 neither dispatches it again nor changes it.
- `COLLAB20-CLIENTS-01`: the three sessions cross the update; each reads A1's
  request in its own representation (only 3 carries the decision fields and
  the run's executor flag) with one request version, run state and receipt.
- `COLLAB20-UNTRUSTED-01`: under N+1, A1's command captured before the
  update and replayed by a's N-1 tab (same cookie, no header) returns the
  same run (200); a new command built on that stale state is refused with
  exactly 409 `REVISION_CONFLICT`; one run, one dispatch.
- `COLLAB20-PIN-02`: the rollback closes admissions and waits at its drain
  while A2 is held (no stop or restore; N+1 still active); released, A2 runs
  once under N+1 before the stop. The restore lists A2 and its request in
  `postBackup` and keeps A2 in the aside database with that one dispatch.
- `COLLAB20-DUP-01`: A1, finished before the backup, is restored with its
  one dispatch and is not listed as dropped; N runs nothing on A2's request
  after its start, the reconciliation, the reopening and two worker sweeps.
- `COLLAB20-CLIENTS-02`: every pre-rollback session of the three clients
  and of the access manager answers 401; after a fresh sign-in each client
  reads A1 in its own representation with one business state.
- `COLLAB20-UNTRUSTED-02`: A2's command replayed with a's pre-rollback cookie
  is refused (401) and A2's run id is unknown to a fresh session on the
  restored copy (404). Outside the checks, under
  `collab20.observedOpen.reAdmissionAfterReopen`, the receipt records a fresh
  session replaying A2's exact command (same `requestKey`) after the
  acknowledged reopen: today it is admitted as a new run that runs once
  (202). That is the documented loss window, an open item: the copy holds
  neither A2's run nor its idempotency record, and the operator's
  acknowledgement of the listed request is the only fence. Closing it
  changes the observation, not a check.
- `COLLAB20-RIGHTS-01`: after the rollback, the reconciliation (every member
  kept) and the reopening, the rights equal those current when the rollback
  ran, less two: c's right revoked after the backup stays revoked, the right
  granted to c after the backup (`project.admit_recipe`) is kept, and the
  right N+1 granted that N's schema refuses (`project.p5_probe`, inserted
  through SQL since N+1's API does not know it) is skipped and reported
  (`reconciled[].skipped`: its key, code `23514`) instead of aborting the
  rollback. So is a change of c's design role with an action N's schema
  refuses (`p5_probe`, also through SQL): skipped and reported with its
  key, and c's design role, granted under N+1, removed and listed in
  `removedRoles` (fail closed). c's `project.accept_candidate` (sensitive) and
  `project.review_plans`, held at the backup, revoked and granted again
  under N+1: the accept grant id after the rollback is neither the backup's
  nor N+1's (a designation bound to either stays dead). No authority counter
  of any member goes back below its value when the rollback ran
  (generation, capability version, plan author and reviewer generations,
  formal roles revision); c's reviewer generation, for one, goes 4 at the
  backup, 6 under N+1, 7 after. The formal roles switch N+1 turned on stays
  on, and c's quality role change count (1 at the backup, 3 under N+1)
  stays 3. Votes and designations compare exactly these values; reading one
  back through the API is not exercised (the recipe's one voter, b, holds
  the approvals A2 needs).
- `COLLAB20-AUTHORITY-01`: the database the rollback kept aside
  (`crewmunk_test_after_<plan>`) holds no session and opens read-only (the
  swap's fence), and N+1 started on it does not serve it: the release's own
  `createDatabase` refuses the name (it accepts only `crewmunk_test`, or
  `crewmunk` on the explicit opt-in) and the API exits 1 before listening,
  so the access manager's pre-rollback session writes nothing and the
  copy's rights are unchanged. One business authority.

"Runs once" and "one dispatch" are read from the run's database fields:
`lease_generation` 2 (claimed once, then settled), `local_dispatch_generation`
1 and `local_executor_called` true. The release's executor is the in-process
deterministic one, with no external effect to count.

LOCAL, 2026-12-03, Node 24.22.1. **RED** at `6d117871` (main's product):
RIGHTS-01 only, the right granted after the backup was lost (the rollback
carried removals, not grants). Fixed in `infra/update-host-release.mjs`:
the reconciliation inserts each authority row the updated database holds
and the copy lacks, parents first, one row at a time, skipping a row whose
member, project or organisation the copy lacks (fail closed). **PASS** at
`762e6501`, 10 checks, 75 s with `--collab20`; the full run passes at
`3a747ec2` in 122 s, 13 refusals, the 10 checks included. Four fault
controls in `quality/e6/fault-controls-local.mjs`, each detected at
`3a747ec2` (about 80 s each): `collab20-drain-wait` (the release's drain
reads drained with A1 queued: PIN-01 and PIN-02, `drainDone` true while
held), `collab20-admission-replay` (no replay lookup: UNTRUSTED-01, the
replay answers 409), `collab20-carry-grants` (no carried grant:
RIGHTS-01) and `collab20-database-name` (`createDatabase` serves any
name: AUTHORITY-01, N+1 starts on the aside copy and the access
manager's grant there answers 200).

Review of `b7083434` (non-author, NO-GO), fixed red first. **RED** at
`758c1e96`: the rollback stopped with `update refused: internal (23514)`,
since N's capability check refused the right N+1 granted and the carry
aborted the reconcile on every rerun. Fixed at `2b3f2b54` (skip `23514`
like `23503`, report each skipped key). Then still **RED**: RIGHTS-01 (the
accept grant id after the rollback was the backup's) and AUTHORITY-01 (the
aside copy held 4 sessions, read-write). Fixed at `9c249462` (grant id in
the removal match, counters moved past both copies, role history carried,
formal roles switch carried) and `6ff17075` (the swap fences the aside
copy). **PASS**: 10 checks, 76 s with `--collab20` at `47fa6974`; the full run at
`0ca04940` in 124 s, 13 refusals, the 10 checks included. Ten fault
controls, each detected at `0ca04940` (62 to 86 s each): the four above,
then `collab20-skip-unknown-right` (the carry rethrows `23514`: the
rollback stops with `update refused: internal (23514)`),
`collab20-grant-id-match` (RIGHTS-01: the backup's grant id kept),
`collab20-counters-forward` (RIGHTS-01: c's generation 21→19, capability
version 24→21), `collab20-role-history` (RIGHTS-01: c's quality role
removed, fail closed, the changes not carried), `collab20-formal-roles`
(RIGHTS-01: formal roles back off) and `collab20-aside-fence`
(AUTHORITY-01: 4 sessions, read-write). With the name guard removed
(`collab20-database-name`), N+1 now starts on the aside copy, but the
fence answers the access manager's write 401; the check stays red on the
guard probe.

Delta review of `aacbc992` (GO, one round): the role history carry was one
INSERT, so a change N's schema refuses aborted the reconcile like B1.
**RED** at `12918d92`: the rollback stopped with `update refused: internal
(23514)`. Fixed at `11ff02f7`: rights and role changes go through one
per-row carry that skips and reports what N cannot hold, and the removed
roles are listed by key. UNTRUSTED-02 now asserts only the 401 and the 404;
the re-admission moved to `collab20.observedOpen`. **PASS**: 10 checks, 75 s
with `--collab20` at `11ff02f7`; the full run at `1e203ef0` in 124 s,
13 refusals, the 10 checks included. Detected at `1e203ef0`:
`collab20-skip-unknown-right` (one per-row skip for both carries: the
rollback stops with `23514`), `collab20-role-history` (RIGHTS-01),
`collab20-carry-grants` (RIGHTS-01) and the new `collab20-role-removal`
(RIGHTS-01: the design role kept, `removedRoles` empty), 62 to 85 s each.

Not covered (also in the receipt's `collab20.open`): an attempt
mid-execution during `apply` or `rollback` (the release's deterministic
executor ends at once inside the API process, so A1 and A2 are held
before delivery); a person admitting the dropped attempt's task again
after the operator's acknowledgement (recorded under `collab20.observedOpen`; owner
decision: carry it as an uncertain run, or accept the documented loss
window); real browsers during an update (the three clients are HTTP
sessions speaking each client's representation); imported Nod state
(CrewMunk holds no Nod code or store, ADR-015 baseline C: the untrusted
writes exercised are client replays and the aside copy); a vote or
designation read back through the API after the rollback (RIGHTS-01
checks the values they compare); a member, or a role change's author,
created after the backup, or a role change N's schema refuses (the copy
cannot hold it, so the right is not carried and the role the change counts
is removed, fail closed); a
`rollback` rerun after the reconciliation committed but before the journal
recorded it lowers the caps by the dropped spend a second time
(pre-existing, not fixed here).

LOCAL, 2026-11-29, Node 24.22.1: PASS in about 115 s, 13 refusals without
change, 21 stops all consistent; the unit tests pass 10/10 and the manifest
tests 22/22. LOCAL, 2026-12-02, at `e8edffee` (COLLAB19, D67): PASS with the
quarantine and the reconciliation above (5 members pending, then resumed);
again at `d9e05fd5` with the access manager as the audited actor and no
`can_reconcile_budget` grant (COLLAB19 review, B2). Mutations turn the recipe red: without the rights
reconciliation (`revoked right resurrected`), with a restore after a
code-only update (`a code-only rollback restores nothing`), without the
sign-in mirror (`an account revoked after the backup signs in again`),
without the cap lowering (the caps keep 9, 8 and 6 million micros),
ignoring the operator lock (`apply` reaches `awaiting-stop`), and without
the re-verification before the migrator (`the database moved past N`).
[Receipt](../../implementation/evidence/p5-local/review/P5_UPDATE_ROLLBACK_RESULT.json) · [desktop receipt](../../implementation/evidence/p5-local/review/P5_DESKTOP_UPDATER_RESULT.json).

The desktop client's side runs in `pnpm --filter @crewmunk/desktop test:native`:
`update::decide` installs only the confirmed version from the saved origin, and
the shipped updater settings, loaded with a minisign test key that
`apps/desktop/test-native.mjs` makes in memory, accept the package signed for
the announced version and refuse its tampered or truncated bytes, a signature
for another version, one without a version, one by another key, and an older
version (18/18; a good signature made with the other key turns it red). A
real download, install and relaunch over HTTPS needs the owner's key and a
trusted HTTPS host, so it is not run here.

LOCAL, synthetic data, one Mac, one operator, test keys. N+1 is N's code with
one added migration, not a second commit. Not covered here: the owner's real
signing key, the Linux VPS form (P5-UPDATE-LINUX-LOCAL below), off-host
backup, a concurrent second operator (the lock is taken, not contested
here), and in-place updates after the backup (the aside database keeps them;
the report lists new rows by id and row counts, not changed rows).

## P5-UPDATE-LINUX-LOCAL — the VPS form on `crewmunk` in a Linux Docker Engine

The host updater's VPS form (`CREWMUNK_SERVICES=compose`,
[infra README](../../infra/README.md#the-vps-form-linux-packages-and-the-compose-project))
in a real Linux Docker Engine: a colima VM of its own (Ubuntu 24.04, arm64),
the compose project `infra/vps/compose.yaml` with PostgreSQL 18 in its pod and
no published port, and the instance database `crewmunk`. Run on the Mac after
`pnpm build`, under `.cache/CONTAINER_LOCK`, with a lab `DOCKER_CONFIG` (its
`config.json` sets `cliPluginsExtraDirs` to `/opt/homebrew/lib/docker/cli-plugins`;
`~/.docker` is never touched):

```sh
DOCKER_CONFIG=$PWD/.cache/p5-linux-lab/docker colima start -p crewmunk-p5 --cpu 2 --memory 4
node quality/e8/p5-update-linux-local.mjs
DOCKER_CONFIG=$PWD/.cache/p5-linux-lab/docker colima stop -p crewmunk-p5
```

The script provisions the VM (the Node image's own `node`, this Mac's pnpm
10.33.0, root's pnpm store fed from the lockfile with `pnpm fetch`, the
PostgreSQL, Node 26.14.0 bookworm-slim and Caddy 2.11 alpine images), then runs the
lab there as root; it refuses any host but `colima-crewmunk-p5`. It signs,
with Ed25519 keys made in memory, A (this checkout's build with `infra/vps`,
its two unpinned images replaced by the lab's) and B and B2 (a higher
platform version, one expansion migration, a marked web bundle), each as a
`linux`/`arm64` host package. Following the VPS runbook, `init` installs A
under `/opt/crewmunk/p5` (copy `0755`/`0644`, root `0700`),
`/opt/crewmunk/release` links to `p5/release`, `vps.mjs init-instance` makes
`crewmunk` (team mode, 70 migrations) and compose starts `api` and `web`.
The rest runs inside the pod's network namespace through `nsenter`, as the
operator runs the updater.

1. **Refusals without change** (the link, slots, packages, plans, database
   history, admissions, and the release that `api` and `web` serve, all
   unchanged): a package signed for `darwin` (`host-mismatch`), a changed
   payload byte (`payload-digest`), another signing key (`host-signature`),
   the same release, a validly signed candidate whose compose file docker
   compose cannot load (`compose-file`), one whose `postgres` service differs
   from the active release's (`compose-services`), a run outside the pod's
   namespace (`pod-namespace`), `crewmunk` without the opt-in
   (`database-url`), the operator lock held (`operator-busy`), and B's plan
   against `crewmunk_test` (`plan-database`): 10 refusals.
2. **Update with a migration on `crewmunk`**, in one `apply`: drain, compose
   stop of `api` and `web`, dump through `crewmunk-postgres`, migration, link
   switch, recreate; the journal records `stopped` then `started`; `api` and
   `web` serve B on B's schema.
3. **Rollback by restore.** After a new session and a 250-cent Iris reply on
   a budget under B, and a file in the workflow state root, one `rollback`:
   `crewmunk` holds A's history, every session is revoked, each of the
   budget's three caps is lowered by 250 cents (D14, D25), the reply is
   kept in `crewmunk_after_<plan>` and listed in `postBackup`, while that copy
   keeps no session and opens read-only (COLLAB20 fence; the Mac lab's
   AUTHORITY-01 also tries a write through it, this lab checks the setting),
   the file is kept in `plans/<plan>/workflow-after`, the restored workflow
   files belong to uid 10001 again, `api` and `web` serve A, and admissions
   stay closed until `reopen` with the acknowledgement. Since D67
   (COLLAB19) the restored copy is quarantined: `reopen` is refused
   (`restore-quarantined`) until `restore-reconcile.js`, run in the `api`
   container, keeps the pending members, acknowledges `spend 0` and resumes
   (the interrupted rollback below too).
4. **Interruptions.** A second plan (A → B2) is killed after its stage, its
   drain, the compose stop, before and after the backup's renames, after the
   migration, before and after the link's rename and after the recreate (9
   kills); its rollback after its drain, the compose stop, the restore, the
   reconciliation, between and after the two renames, between and after the
   workflow files' swap, before and after the link's rename and after the
   recreate (11 kills). After the last kill of each, web is stopped while
   the API runs (a cut between the two starts): the rerun brings web back
   instead of reporting a finished run. At each stop the active link names a
   verified release, the database holds one release's history (or none
   between the renames), and whatever serves is the active release, the API
   only on its own schema: never a mix. Each rerun of the same command
   completes.

LOCAL, 2026-11-30, at `d4ab4299`, linux/arm64, Node 24.22.1, Docker Engine
29.5.2, Compose 5.1.4: PASS in about 140 s (VM already provisioned), 10
refusals without change, 24 stops all consistent. Rerun 2026-12-03 after
COLLAB19 (D67 quarantine) and COLLAB20 (rights carry, aside fence) from a
clean checkout with the VM's images and pnpm store already present (no
download): PASS (receipt `implementation/evidence/p5-local/P5_UPDATE_LINUX_RESULT.json`),
the D67 quarantine, reconcile and resume exercised on Linux. Not exercised
on Linux (covered by the Mac lab and `update-host-release.test.mjs`): the
in-place-change listing, carried or skipped rights and counter moves, an
`edge` service change, the backup-marker journal line, the fence of an
interrupted rollback's aside copy. Each fix was seen red
first: here, without the `compose-file` check the unloadable candidate is
planned, without giving the restored workflow files back to uid 10001 the
rollback stays at `awaiting-start` (the API refuses a state root it does not
own), and without the installer's umask `init` under umask 077 is refused
(`installed-release`); in `quality/e8/update-host-release.test.mjs` (review
of `8b8c96c1`), a linked or FIFO-holding workflow state root or backup copy
was followed or crashed, a web origin down while the API served was taken
as started, a changed `postgres` service was planned, and a
`crewmunk-postgres` outside the pod's namespace passed; then (re-review) a
renamed project, volume or network was planned, and a bad state root was
refused only after the drain and stop or after the database swap.
[Receipt](../../implementation/evidence/p5-local/P5_UPDATE_LINUX_RESULT.json).

Not covered: the owner's real signing key and a Linux package from a release
process; the VPS itself (its architecture, Cloudflare, R2);
kills inside the installer or the migration transaction and the workflow
witness through the API, which P5-UPDATE-LOCAL covers on the Mac. It needs
colima (and its provisioning on a fresh VM), so it is not part of the
integration retest (`implementation/integration-retest/specs.txt`); it runs
as a separate receipt.

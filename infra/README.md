# Foundation PostgreSQL — not run

`compose.postgres.yaml` describes a **disposable test** PostgreSQL 18.0 instance, bound to
`127.0.0.1:55432`, with no persistent volume. No existing service is used or stopped.
Docker/Compose are absent from the inventoried machine: this configuration has not been started or
qualified. The image tag is not an immutable delivery digest.

On an isolated environment with Docker Compose, set a test password locally
via `CREWMUNK_TEST_DB_PASSWORD` then run:

```sh
docker compose -f infra/compose.postgres.yaml up -d --wait
```

Then provide, **outside the logs and the repository**, `CREWMUNK_TEST_DATABASE_URL` for the
`crewmunk_test` database of this instance only, then run `pnpm smoke:postgres`. The script enforces
PostgreSQL 18, a time-limited connection and time-limited queries, and read-only mode; it checks
the server version then `SELECT 1` via Drizzle. It writes no table and no migration. Missing URL,
wrong database, unreachable server or different version: non-zero exit `BLOCKED`.

After the test, `docker compose -f infra/compose.postgres.yaml down` removes the disposable instance.
Do not run these commands against a user's PostgreSQL service. No `.env` file or real
credential is part of the foundation. No OpenCode runtime, broker, deployment or RUSH restore
is configured by this file.

## Install a signed host package for the E6 acceptance run

Reserve a parent directory owned by the operator and choose a new
physical destination. The package directory contains
`host.json`, `host.sig`, `release.json`, `release.sig` and `payload/`.
The Ed25519 attestation `crewmunk-host-release/v1` pins the Git SHA,
the Node version, the platform, the architecture and the exhaustive
list of files with their size and SHA-256. It binds the bytes of the
signed E8 V2 manifest. That manifest describes the version and lists
the migrations and the journal to verify.

Use the trusted public key and the expected commit, obtained
from the person authorised to prepare the release.

```sh
node infra/install-host-release.mjs PAQUET CLE_PUBLIQUE COMMIT_ATTENDU DESTINATION
```

The machine must have Node in the attested version and pnpm
10.33.0 with its cache populated. The installer verifies, then copies
the signed bytes. Dependencies are installed offline from the
lockfile, without running the install scripts. On a repeat run,
the same release keeps the copy and the state. A tampered copy, a
missing required entry point or another release at the same
destination leads to a refusal.

To verify an existing installation read-only, use the
same public key and the same expected commit.

```sh
node infra/install-host-release.mjs PAQUET CLE_PUBLIQUE COMMIT_ATTENDU DESTINATION --verify-only
```

The verification checks the signature, the installed bytes and the
dependency prerequisites. It returns `unchanged` for a valid copy
and fails if the destination is missing.

The check [E8-LAB-13](../quality/e8/README.md#e8-lab-13--install-and-restart-the-signed-build-on-the-mac)
exercises starting the copy on the Mac. The copy serves the local E6
acceptance run with the simulated E3 executor. OCI staging and its update
protocol use their own authorisations and evidence.

Members install the F52 desktop client on their computers. [Distribution to the computers](../10_DEPLOYMENT_UPDATES.md#distribution-du-client-desktop)

## Update a host release and roll it back (P5)

`infra/update-host-release.mjs` is the host form of the signed update sequence
(`10_DEPLOYMENT_UPDATES.md`, "Séquence de mise à jour sur VPS"). It needs a
release manifest `crewmunk-release/v3`, which also signs the desktop protocol
the API announces (`DESKTOP_PROTOCOL` in `packages/contracts/src/e1.ts`).

```sh
node infra/update-host-release.mjs init     ROOT PACKAGE TRUST_KEY COMMIT
node infra/update-host-release.mjs plan     ROOT PACKAGE COMMIT
node infra/update-host-release.mjs apply    ROOT PLAN
node infra/update-host-release.mjs rollback ROOT PLAN
node infra/update-host-release.mjs reopen   ROOT PLAN [ACK]
node infra/update-host-release.mjs status   ROOT
```

`ROOT` is an empty operator-owned directory (0700). `init` keeps the package
under `ROOT/packages/<commit>`, installs it under `ROOT/releases/<commit>` and
points the link `ROOT/release` at it; the services run from `ROOT/release`.
The environment gives `CREWMUNK_DATABASE_URL` (the migrator role, which also
opens the `postgres` database), `CREWMUNK_PG_BIN_DIR` (`pg_dump` and
`pg_restore` of the server's major), `CREWMUNK_WORKFLOW_STATE_ROOT` and
`CREWMUNK_API_HEALTH` (the API's `http://127.0.0.1:PORT`). The URL names
`crewmunk_test` on `127.0.0.1`, with a port and credentials. It may name the
instance database `crewmunk` only with `CREWMUNK_ALLOW_INSTANCE_DATABASE=1`
(any other value is refused, `database-url`): every step then works on
`crewmunk`, the rollback's copies are `crewmunk_restore_<plan>` and
`crewmunk_after_<plan>`, and the release migrator gets its own opt-in,
`node packages/db/dist/migrate-release.js --instance-database`. On the
VPS the updater runs in its VPS form (below).
`plan` records that database in
`plan.json`, so the plan's SHA-256 covers it: `apply`, `rollback` and
`reopen` refuse another one (`plan-database`) before any connection, and a
plan from an earlier updater counts as `crewmunk_test`. Every command that
reads a plan's journal first takes a PostgreSQL advisory lock on the
`postgres` database: one operator at a time per cluster (`operator-busy`).

- `plan` verifies the candidate's signatures and bytes, the active release and
  the database history, then refuses an incompatible candidate before any
  change: an edited or reordered migration history, a schema downgrade,
  another desktop protocol, or a payload whose `DESKTOP_PROTOCOL` differs from
  the signed one. Every release must raise its signed `versions.platform`
  (`major.minor.patch`; the repository's package builders take it from the
  root `package.json`, still `0.0.0`, so the release process bumps it first):
  an older one is `release-downgrade`, an equal one `same-version`, even with
  the same schema. It prints the plan's SHA-256, which `apply` takes as the
  approval of those exact bytes.
- `apply` stages the candidate, drains admissions, waits for the operator to
  stop the API (exit 3, `awaiting-stop`), takes a `pg_dump` and a copy of the
  workflow state root (after checking the database still holds N's history;
  the dump runs inside the backup marker of migration 0067, D67: a session of
  its own holds the backup lock and commits the backup id first, so a restore
  of the dump quarantines itself; `backup-busy` when another backup holds the
  lock, `restore-quarantined` when the database is a restored copy not
  reconciled yet),
  re-verifies the installed candidate, runs its own migrator
  (`packages/db/dist/migrate-release.js`), re-verifies it again and swaps the
  link with one rename, waits for the operator to start the API (exit 3,
  `awaiting-start`), checks readiness, the release commit the API names
  (`X-Crewmunk-Release` on `/readyz`, from its install marker;
  `health-release` otherwise), protocol and schema, then reopens admissions.
- `rollback` returns to the plan's first release. It first drains admissions
  again and waits for the stop. Without a migration (a code-only update) it
  only re-verifies the first release and swaps the link back: later writes
  stay. After a migration it restores the pre-update dump into a new
  database and reconciles it with the updated one, which stays the authority
  for access: every session is revoked, rights absent there are removed (a
  sensitive right revoked and granted again after the backup, whose grant id
  differs, included), rights granted there after the backup are carried (a
  sensitive one under a fresh grant id; skipped when their member, project,
  organisation or granting user was created after the backup, or when the
  restored schema refuses the capability or role, fail closed, each skipped
  key listed with its code in the output's `reconciled`), the role changes
  made after the backup are carried, each on its own, so a role's change
  count never goes back; a change the copy cannot take (its author or
  target created after the backup, or an action the restored schema
  refuses) is skipped and listed the same way, and any such change removes
  the role it counts, fail closed, even when the updated database still
  holds that role (each removed role listed by key under `removedRoles`),
  every
  authority counter that differs (the generations and capability version of
  `workflow_authority_versions`, `formal_approval_roles_revision`) moves past
  both copies, the formal roles switch takes its current value, the
  sign-in rows (`account`, `two_factor`, `second_factor_enrolments`,
  `verification`) become the updated ones, `two_factor_enabled`, the
  organisation flags and the budget caps and bindings take their current
  values, each cap is then lowered by the committed spend (runs and Iris
  replies) the restore drops, never below zero, so the remaining budget is
  not overstated (D14, D25), and invitations no longer pending are revoked.
  Personal memory (D32) follows the updated database too: a Chat memory note
  forgotten after the backup is deleted again, an edited one keeps its new
  text, and each person's memory row keeps its learning switch and the later
  of its two reading cursors and forget barriers.
  The updated database kept as `<db>_after_<plan>` is evidence for that
  reconciliation, never a second authority: the swap deletes its sessions
  and sets it `default_transaction_read_only`. That default is a guard
  against a misdirected start, not a security boundary: any session can
  `SET default_transaction_read_only = off`. Promoting the aside copy back
  takes `ALTER DATABASE <db>_after_<plan> RESET default_transaction_read_only`
  besides the rename.
  The sign-in mirror copies whole rows: a release that drops or renames a
  column of those four tables needs that mirror reviewed first, since the
  restored rows would lack it. The first rollback across migration 0059
  (better-auth instants become `timestamptz`), with an updater from
  `eff70931` on, reports every `account` and `verification` row, and each
  locked `two_factor` row, as removed and replaced: their text differs,
  their values do not, since the updater's sessions run in UTC. It then
  renames the
  updated database to `<name>_after_<plan>` and the restore to the original
  name, restores the workflow files and swaps the link back. Writes made
  after the backup are lost to the restored release and kept in that
  database and in `plans/<plan>/workflow-after` for reconciliation; the
  output's `postBackup` gives the backup time and lists, by primary key, the
  runs, effects, reservations, spend, Iris calls, publications, request pulls,
  PR advice and pilot operations the restore dropped (`rows`) or took back to
  their backup state (`changed`: a pull merged after the backup, for
  example), with their requests and an `acknowledgement` digest.
- `reopen` reopens admissions after a rollback. When `postBackup` lists any
  row it requires that digest as `ACK` (`post-backup-unacknowledged`
  otherwise), so the dropped work is looked at before its requests can be
  admitted again. A restored copy is in restore quarantine (D67): `reopen`
  answers `restore-quarantined` until the release's
  `apps/api/dist/restore-reconcile.js` (`status`, `member`, `effects`,
  `spend`, `resume`) has resumed it.
- Outside a plan, `apps/api/dist/execution-maintenance-cli.js` (`pnpm
  execution:maintenance`: `status`, `drain <actor email>`, `resume <actor
  email>`) closes, reads and reopens admissions, as after `restore-reconcile.js
  resume`. `resume` is refused while the database is in restore quarantine, a
  backup holds its marker or the updater holds its operator lock; it cannot see
  a plan left between two runs, so check `status ROOT` first and use `reopen`
  after a rollback.

Retention: `ROOT/plans/<plan>/backup.dump` and, after a rollback, the database
`<name>_after_<plan>` are whole copies of the database as it was then. They
keep whatever people deleted since, including the Chat memory notes they
forgot (D32), so they stay on the host only, readable by the operator only,
for the rollback window. Nothing deletes them automatically: once that window
is over, the operator deletes the plan's directory `ROOT/plans/<plan>` and
drops `<name>_after_<plan>`.

Every step is journaled before and after its effect. A run killed anywhere is
resumed by the same command; refusals print `update refused: <code>` and exit
1. The local proof is [P5-UPDATE-LOCAL](../quality/e8/README.md#p5-update-local--update-refuse-interrupt-and-roll-back-the-server-release),
on `crewmunk_test`. The `crewmunk` opt-in is proven by unit tests that read
the database named in PostgreSQL's startup message from a loopback stand-in
(`quality/e8/update-host-release.test.mjs`,
`packages/db/test/migrate-release.test.ts`) and, on a real PostgreSQL, by
P5-UPDATE-LOCAL's last phase and by P5-UPDATE-LINUX-LOCAL's whole update and
rollback on `crewmunk` (below).

### The VPS form: Linux packages and the compose project

On the VPS ([runbook, sections 4 and 16](../implementation/VPS_DEPLOY_RUNBOOK.md#16-update-and-rollback))
PostgreSQL, the API and the web origin share the network namespace of the
compose service `pod` and publish no port; only the `edge` Caddy publishes
80 and 443 (`infra/vps/compose.yaml`). The
updater runs there as root with `CREWMUNK_SERVICES=compose` (any other value
than unset or `compose` is refused, `services`):

- **Linux packages.** The installer accepts a `host.json` for `linux` on `x64`
  or `arm64` as it accepts `darwin`, only on that very platform, architecture
  and Node version, with the same signatures and checksums. On Linux the
  installed copy is `0755`/`0644`, written by root only: the containers read
  it as uids 10001 and 10002. A darwin copy stays `0700`/`0600`.
- **Inside the pod's namespace.** The operator starts the updater with
  `sudo nsenter --net=/proc/<pod pid>/ns/net`. There `127.0.0.1` is the pod's
  loopback, so the URL guards above hold unchanged (`127.0.0.1`, port,
  credentials, `crewmunk` on the opt-in only). Before any connection, the
  updater checks that its own network namespace is the one of the running
  `pod` and of `crewmunk-postgres` (`pod-namespace` otherwise): elsewhere
  `127.0.0.1` is another host's, or not PostgreSQL's.
  Publishing a port would bypass ufw; a one-shot container on the pod's
  network would need the Docker socket and the host's release tree, root
  over the host all the same.
- **pg_dump and pg_restore** are the database container's own
  (`docker exec -i crewmunk-postgres`, PostgreSQL 18 like the server): the
  dump streams to and from `ROOT/plans/<plan>`, the password through the
  environment (`--env PGPASSWORD`), never an argument, as
  `infra/backup-r2.mjs` does. `CREWMUNK_PG_BIN_DIR` is not used.
- **Services.** Where the darwin form exits 3 for the operator, the updater
  runs `docker compose -f ROOT/release/infra/vps/compose.yaml stop api web`
  itself (compose waits for each container, up to the API's 150 s grace),
  then checks that nothing answers and no session holds the database. After
  the link's rename it runs `up -d --wait --no-deps --force-recreate api web`
  (a new container mounts the link's new target; compose waits for both
  health checks), then requires `/readyz` and web's origin
  (`127.0.0.1:8080`, `CREWMUNK_WEB_HEALTH` to override) to answer, and checks
  the commit, protocol and schema as before. Each action is journaled
  (`services` entries). A rerun stops again (a no-op once stopped) and skips
  the recreate only while web answers and the API runs the plan's commit;
  otherwise it recreates both again, so a cut between the two starts, or a
  web origin that exited, never counts as started. Exit 3 remains for work in
  flight (`awaiting-drain`), another session on the database
  (`awaiting-stop`) or services that do not come up (`awaiting-start`: read
  `docker compose logs api web`, then rerun).
- `plan` refuses a candidate whose `infra/vps/compose.yaml` docker compose
  cannot load (`compose-file`): once active, it would leave neither the start
  nor a rollback's stop possible. As the updater recreates `api` and `web`
  only, `plan` also refuses a candidate whose `pod`, `postgres` or `edge`
  service, project name, volumes or networks differ from the active release's
  (`compose-services`): a renamed project would hide the running pod from
  the namespace check, a renamed volume would start PostgreSQL empty.
- A rollback gives the restored workflow files back to the owner of the
  state root (uid 10001 on the VPS): the API refuses a state root it does not
  own.
- The state root belongs to the API's uid while the updater runs as root, so
  it is only used as a real directory with no link on its path, and only
  plain trees (directories and regular files) are copied, the plan's own copy
  included (`workflow-state-root` otherwise, in both forms). `apply` checks
  it before its drain and stop, and again at the backup; `rollback` checks it
  and the plan's copy before its drain, stop and restore, and again at the
  files step. A rollback refused there changes nothing.

Limits:

- **The operator form cannot see the services.** Without
  `CREWMUNK_SERVICES=compose`, "stopped" means no other session on the
  database and nothing answering `/readyz`. An API process that is still
  alive but neither listening nor connected (between two restarts of a
  crash loop, say) passes, and could still write the state root while it is
  copied. The operator must have stopped the units (systemd) before
  answering `awaiting-stop`. The updater does not refuse a state root owned
  by another uid in this form: on a systemd host the service user is not
  the operator.
- **macOS paths.** The real-path check refuses a state root reached through
  a link, and on macOS `/tmp` and `/var` are links to `/private/tmp` and
  `/private/var`: give the `/private/...` path.
- **No `start_period` in the compose health checks.** `up --wait` waits at
  least one interval (15 s) and, with 4 retries, reports an API slower than
  about a minute to start as unhealthy: the run waits (`awaiting-start`) and
  a rerun recreates again. `infra/vps/compose.yaml` is unchanged here; a
  `start_period` on the `api` and `web` health checks is the fix if the
  start grows.

The local proof is
[P5-UPDATE-LINUX-LOCAL](../quality/e8/README.md#p5-update-linux-local--the-vps-form-on-crewmunk-in-a-linux-docker-engine):
a whole update with a migration and its rollback on `crewmunk`, in a real
Linux Docker Engine with this compose project.

## Relay the E1 API behind a single HTTPS origin

For an acceptance run on an authorised instance, the TLS proxy can serve
the files of `apps/web/dist` and forward `/api` to Fastify on the
same host or in the same network namespace. Declare the exact origin in
`CREWMUNK_WEB_ORIGIN`, for example `https://crewmunk.example.test`, and
enable `CREWMUNK_WEB_TRANSPORT=tls-proxy` for
`node apps/api/dist/main.js`. Keep
`CREWMUNK_API_ORIGIN=http://127.0.0.1:3001` with `PORT=3001`.
Provide the database and the authentication secret from the instance's
secret store. This command assumes an already prepared database.

The proxy must accept only the configured host name and present
a certificate trusted by the computers. The browser uses the HTTPS
origin for sign-in and API calls. The server bases its origin
decisions on its configuration and the CSRF check, independently of
the forwarding headers. The session cookie is host-only. In this
profile, the API also ignores the addresses forwarded in those headers.
Plan per-client rate limiting at the proxy. The API's sign-in
limiter uses one shared bucket of three attempts
in ten seconds. Saturation currently returns the same refusal
as an invalid credential.

Apply the migrations before starting. Schema 0032 installs
the per-project counter and its triggers. The API role reads the
`drizzle` journal and has the rights needed for E1 access and
counter updates. The migration role stays responsible
for the schema objects.

Also relay `/api/e6/projects/` without buffering the
`text/event-stream` stream. Each connection re-reads the durable revision after
re-authentication and authorisation. Presence is computed in the API
process, with six streams in total and two per account.

The E1 API and the stream go through an acceptance TLS front end.
The platform composition and the pilot's clients remain to be
qualified on staging.
[Local check](../quality/e8/README.md#e8-https-proxy-01--exercise-the-apis-https-entry-point).

To connect a computer, build the interface with `VITE_CREWMUNK_DEPLOYMENT=vps pnpm --filter @crewmunk/web build`. The [instance Caddyfile](Caddyfile.desktop) serves these files, relays `/api/*` over the local loopback and serves the update packages under `/desktop/updates/`. Set `CREWMUNK_VPS_HOST` to the DNS name and `CREWMUNK_WEB_DIST` to the absolute directory of the web files. The `tls-proxy` profile accepts a PostgreSQL 18 instance database named `crewmunk` on `127.0.0.1` with an explicit port, a migrated schema and provisioned accounts. The acceptance tools open only `crewmunk_test`. The client checks `GET /api/desktop` before authentication. The API answers HTTP 204 with `X-Crewmunk-Desktop-Protocol: 1`.

## Provision individual staging accounts

Public sign-up stays closed (`disableSignUp: true` in `apps/api/src/auth.ts`). An operator
creates, lists and revokes each account on the host with `pnpm staging:accounts`, after
`pnpm build`. The command reads the API environment: `CREWMUNK_DATABASE_URL`,
`CREWMUNK_AUTH_SECRET`, `CREWMUNK_API_ORIGIN`, `CREWMUNK_WEB_ORIGIN`, and
`CREWMUNK_WEB_TRANSPORT=tls-proxy` for the instance database `crewmunk`. It hashes passwords
with the runtime auth configuration, so sign-in verifies them unchanged. It uses no fixture.

```sh
pnpm staging:accounts create person@example.org "Display name"
pnpm staging:accounts create person@example.org "Display name" --password-stdin < password-file
pnpm staging:accounts list
pnpm staging:accounts revoke person@example.org
pnpm staging:accounts reset-2fa person@example.org
```

- D10: `create` and `reset-2fa` print a single-use enrolment code (7 days, D22, stored hashed)
  that the member needs with the password to enrol a TOTP factor. `reset-2fa` also deletes the
  member's factor and every session. Hand the code over through
  `<OWNER: enrolment-code hand-over channel, not the password channel>`, never with the password
  (`implementation/E9_STAGING_RUNBOOK.md`, H5b).

- Without `--password-stdin`, the command generates a password and writes it once to the
  controlling terminal (`/dev/tty`). Nothing goes to stdout, stderr or logs. Without a
  terminal, it refuses and creates nothing. With `--password-stdin`, it reads the password
  from standard input and strips a trailing newline. Feed it from a password manager or a
  `0600` file, never from a command-line argument.
  How the password reaches its holder: `<OWNER: password hand-over channel>`.
- Emails are compared in lower case. A second `create` for an existing email is refused,
  including for a revoked account.
- `revoke` deletes the account's credential, then all its sessions. The next API request
  with an old cookie gets HTTP 401. The user row stays, because memberships and access
  audit rows reference it. A revoked email cannot be reactivated; use a new email.
- `list` prints `status`, `email`, `name`, `id` and the active session count, tab-separated.
- A new account has no project access until a project manager invites it.

LOCAL/SYNTHETIC evidence: `pnpm test:e1:api` runs
`quality/e1/staging-accounts.integration.test.ts` against PostgreSQL 18 and the HTTP API. It
covers creation, sign-in, duplicate refusal, terminal-less refusal, listing, revocation and
session end. Running the command on the staging host is NOT_RUN.

## Open E3 requests on a staging instance

This configuration serves E3 requests behind the HTTPS origin
above. Use the instance database `crewmunk` on loopback, or
`crewmunk_test` for the synthetic acceptance run. Apply schema 0033
and prepare a new, canonical state directory.
Its owner is the account that runs the API and its mode is
`0700`. The administrator provides the path in
`CREWMUNK_WORKFLOW_STATE_ROOT`. With the migrator connection given
in `CREWMUNK_DATABASE_URL`, run the command under that same account.
It prepares the queue and binds the database to the volume.

```sh
node apps/api/dist/init-workflow-staging.js
```

The server then uses its runtime PostgreSQL connection. This
role must be able to read the migration journal and
`workflow_runtime_identity`, use the `crewmunk_e3_jobs` queue and
perform the E1 and E3 business writes. The volume identity stays
read-only for this role. Start the HTTPS server with
`CREWMUNK_WORKFLOW_MODE=staging-deterministic` and the same
`CREWMUNK_WORKFLOW_STATE_ROOT`.

To cap the simulated admissions of each project, set
`CREWMUNK_SIMULATION_ADMISSIONS_PER_PROJECT` to a decimal integer from 0
to 100 000. The value 0 closes new admissions. Without this setting,
the profile keeps its admission policy. If the setting is carried over
at restart, the runs and any E2 attempts already recorded
remain counted.
[Envelope and recovery](../implementation/E7_DATA_RUNBOOK.md#enveloppe-des-admissions-simulées).

The profile supports direct requests, the deterministic acceptance
queue and the revision stream. The workshop, the gallery, the
forges and the model calls stay closed. At startup, the API
checks the schema, the marker and the fingerprints of all referenced
snapshots before consuming the queue. Files present without
an SQL reference stay on the volume.

For recovery, keep the database and its artefact volume together.
The isolated target must find the same canonical path and the
associated marker again. Automatic reattachment refuses another path.
[Local acceptance run of the job and the requests](../quality/e8/README.md#e8-workflow-https-01--exercise-a-job-and-the-requests-over-https).

The macOS acceptance installer accepts `--staging`, alone or with
`--verify-only`. This check requires the engine's entry point and
initialiser, the worker files and the volume migration in the
signed inventory. It also reconciles the schema number with the journal.
[Local installation and switchover](../quality/e8/README.md#install-and-switch-signed-staging-releases).

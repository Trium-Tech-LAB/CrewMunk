# Foundation verification

Run under Node **26.14.0** (`nvm use`) and pnpm **10.33.0**. A single lockfile covers the workspace.

```sh
pnpm install --frozen-lockfile
pnpm verify
pnpm build
pnpm test:e2e:install
pnpm test:e2e
```

`verify` chains Biome lint, compilation/typecheck and Vitest, stopping at the first error.
The tests cover the technical health contract, Fastify through injection, rejection of invalid ports
by the API process, the Drizzle import without a connection and the guards of the DB smoke test. The
worker/broker packages remain skeletons with no business functions or tests.

Playwright starts its own local servers: the built Vite shell on `127.0.0.1:4173`, the Fastify
API on `127.0.0.1:3201`. An already-used port makes the test fail; it neither reuses nor stops an
external service. The Chromium test loads React and the Tailwind CSS, checks the French text, a
mobile width without overflow and a real HTTP `/healthz` request. These tests check no
RUSH collaborative function and use no server mock.

`pnpm smoke:postgres` is separate: it requires a disposable PostgreSQL 18 server and explicit test
access (see `infra/README.md`). Without this environment, its status is **BLOCKED**, never PASS on
the basis of the PostgreSQL 16 client or a Drizzle import.

No T01–T83 identifier is assigned to these technical tests. The product acceptance sources
`12_QUALITY_ACCEPTANCE.md` and `19_TRACEABILITY.md` are absent. No model call, runner,
VPS, auth/RBAC, business table or deployment is covered.

The browsers of this unit are isolated in `.cache/ms-playwright` (ignored by Git).
The scripts set `PLAYWRIGHT_SKIP_BROWSER_GC=1` to preserve the other caches.

## E4-FILE-01 acceptance test

After `pnpm build`, `pnpm test:e3:api` covers the handover of the `runId` admitted by the API to the
broker via PostgreSQL 18, pg-boss and the worker and broker processes. The disposable bench
uses a loopback HTTP server that drops the creation response. A second
worker process re-reads the same session with the same `runId`. The job is delivered only
once by pg-boss and the E3 receipt stays simulated. No OpenCode runtime or model
is required.

## Pi-on-Go qualification (outside E4): preparing the real run

Local, with no key, no container and no network. After `pnpm build`:

```sh
node --test quality/pi-go/pi-go-host.test.mjs quality/e4/pi-go-lot.test.mjs \
  quality/pi-go/pi-go-stack.test.mjs quality/pi-go/pi-go-launcher.test.mjs
```

These tests cover the Pi profile fingerprint, which hashes every module the acceptance test imports, the
`pi-go-qualification` server mode and the Pi option of the stack, with a project cap of at most
€2.50. They also cover the launcher `quality/pi-go/pi-go-launcher.mjs`: its imports and its single
call to `runPiGoQualification` are checked on the source. With PostgreSQL 18 (Apple Container,
one container suite at a time, ports 3203 and 4175 free):

```sh
CREWMUNK_GO_PILOT_LABS=pi node quality/e6/go-pilot-authority-local.mjs
node quality/pi-go/pi-go-stack-local.mjs
```

The first runs PI-GO-SERVER-01 to 04, including a single pilot server per database. The second runs
PI-GO-STACK-01 to 03: the real stack with the Pi option, a run admitted on the Pi project and the Go fixture
over loopback. The real run is left to the owner: see `implementation/E4_GO_RUNBOOK.md`,
« Qualification Pi-on-Go » [English: Pi-on-Go qualification], step 3.

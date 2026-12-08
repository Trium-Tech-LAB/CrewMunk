# Batched integrated retest

The runner used for every merge receipt in `implementation/evidence/integration/` since
`INTEGRATED_RETEST_386a5df4`. It runs 88 steps (86 in `specs.txt`, then 2 in
`specs-stopped.txt` with the container engine stopped), about 96 minutes on the build Mac (the two
VPS steps add about 10 s, D65's `vps-bridge-local` and its four fault controls a few minutes, not
yet measured; the E4 launcher lab's D32 memory variant, a few minutes more; COLLAB19's
`e8-restore-old-writer` about 50 s and its ten fault controls about 9 minutes,
`restore-cause-postgres` about 2 s; COLLAB20's eleven fault controls, in `e6-fault-controls-local`,
about 15 minutes; the host maintenance command's `execution-maintenance-cli-postgres` a few
seconds and its nine fault controls about 2 minutes; COLLAB08's route capability recipe, in
`e3-api`, about 3 s and its four fault controls about 65 s; COLLAB10's two-API-process recipe
`e6-two-api-process-local` about 80 s and its five fault controls (in `e6-fault-controls-local`)
about 5 minutes; COLLAB15's profile-saturation recipe `e6-profile-saturation-local` about
15 s and its six fault controls (in `e6-fault-controls-local`) about 2 minutes; COLLAB17's
harness-output corpus,
`harness-corpus-py` about 15 s and `harness-corpus-node` about 7 s after the build, and its ten
fault controls about 2 minutes; T1's two-harness lab `pi-go-two-harness-local` about 12 s and its
container fault control `two-harness-admit-pin` about 15 s; R2's `e4-pilot-path-real-task-local`
about 7 minutes and its 74 fault controls, in `e6-fault-controls-local`, about 28 minutes).
`e6-fault-controls-local` (374 controls) runs the 198 that start no container three at a time, then
the other 176 one at a time (`CREWMUNK_FAULT_CONCURRENCY`, default 3; `1` is the old fully serial
run): 113 minutes with its build (about 3 of them), measured alone, against 165 minutes serially for the
same 374 controls (`INTEGRATED_RETEST_b75fad15_RESULT.json`).
The per-control figures above are serial ones and the container-free controls now share them.
Until GO-RQ lists R2's Pi profile in T1's `QUALIFIED`, `pi-go-two-harness-local` runs in gate
mode, in about a second: it checks that the stack refuses that profile before it starts, with
nothing admitted, run, reserved or called. The full two-harness path is not covered until GO-RQ.
`p5-update-local` needs no container: it runs PostgreSQL 18 from the runtime `desktop-stage`
extracts (about 125 s) and evaluates the ten COLLAB20 checks (`--collab20`, which stops after
the first rollback, is for the fault controls).

## Run it

1. Create the integration worktree from `origin/main` and merge each reviewed lot head with
   `--no-ff` (no rebase of pushed lot branches):
   `git worktree add .claude/worktrees/integrate-<name> -b integrate/<name> origin/main`.
2. In that worktree: `pnpm install --offline --frozen-lockfile`, then link the Playwright cache
   (`mkdir -p .cache && ln -s ~/Library/Caches/ms-playwright .cache/ms-playwright`; Chromium 1255)
   and the prebuilt legacy client that `e8-mixed-client-local` reads
   (`ln -s <an earlier integration worktree>/.cache/e8-legacy-src .cache/e8-legacy-src`; a build of
   `9e2a131a` with `apps/web/dist` and `packages/contracts/dist`; the current copy is in the main
   checkout's `.cache/e8-legacy-src`, rebuilt there on 2026-12-02 after the worktree that held it
   was deleted). Without it that step fails at `read-legacy-build`. That build comes from a commit
   of the earlier private history: a clone of this public repository cannot rebuild it yet. Never
   remove another session's worktree, run `git worktree prune` or prune the pnpm store: offline
   installs and `pnpm deploy --offline` in the e8 steps need the store and its metadata cache.
3. Check `container ls` is empty, then run in the background from the worktree root:
   `zsh <repo>/implementation/integration-retest/full.sh`.
4. Results: `.cache/agent-logs/results.jsonl` (one JSON line per step), `seq.out`, one log per
   step, and the untracked evidence each step left in `.cache/agent-logs/evidence/<step>/`.
   Move `.cache/agent-logs` aside before a rerun.

## Receipt

Build `INTEGRATED_RETEST_<sha8>_RESULT.json` from `results.jsonl`
(`jq -s '{integratedSha, lots, note, runs: .}'`, as in the existing receipts) and copy the JSON
that `e6-fault-controls-local` prints at the end of its log into
`FAULT_CONTROLS_<sha8>_RESULT.json` (check `revision`, `results` count and no `detected:false`).
Merge the lots into `main` with `--no-ff`, check `git diff --name-only <integrated> HEAD` shows
no code difference outside `implementation/`, then commit the receipts.

## Known flakes

CLR-B10 e7 under load (passes alone); the forced-theme comparison in
`implementation/evidence/p4-light-theme/capture.mjs` (retry loop already in place). The step 18
`e1-browser` solo-server stop timeout (fixed at `d9648c4d`) and the D25 `OP-03` queued-run race
(fixed on `fix/d25-op03-flake`) did not recur in the m3a, m3b and m3c retests; their entries are
removed.

## Speed 1 on Linux (D77)

`speed1.sh <step>...` runs the named steps of `specs.txt` in order, with the same commands, and
stops at the first failure (one log per step and `summary.txt` under `.cache/speed1/`). The
`Speed 1` GitHub workflow (`.github/workflows/speed1.yml`) runs the container-free steps with it on
each lot branch, each pull request to `main` and each commit on `main`. The `Speed 1 labs`
workflow (`.github/workflows/linux-labs.yml`, check `Linux labs`) runs 42 more steps the same way,
one job each, with the E2 PostgreSQL resource on a native PostgreSQL 18
(`quality/e2/native-postgres.mjs`; the default off macOS, PostgreSQL found on `PATH` or through
`CREWMUNK_PG_BIN_DIR`). The Mac stays needed for the steps that drive Apple `container` itself (the
E8 OCI labs, `vps-deploy-local`, `e3-git-build`, `e10-pilot`, the `e1-*` steps), the fault bench
(APFS clones) and the DMG; this retest still runs every step at the D77 gates.

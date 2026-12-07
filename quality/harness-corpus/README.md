# Harness-output corpus (COLLAB08, COLLAB17)

Real OpenCode and Pi output, kept verbatim, and adversarial variants derived from it, run through
the real code that turns harness output into run state, evidence and effects. LOCAL/SYNTHETIC: no
VM, key, PostgreSQL or external host when the tests run; the captures were made beforehand.

Oracle: a valid capture yields exactly its line in `expected.jsonl`. Harness output never grants
business success, a right, an approval, a merge or a project change: a forged or inconsistent
completion ends failed or uncertain (`RECOVERY_REQUIRED`) with no receipt and no call beyond the
capture's; malformed input fails closed with a bounded code.

## Run

```sh
python3 -B -m unittest discover -s quality/harness-corpus -p 'test_*.py'   # guest parsers, ~15 s
pnpm build && node --test quality/harness-corpus/harness-corpus.test.mjs    # host path, ~7 s
```

Neither starts a container or a VM. Both are retest steps (`harness-corpus-py`,
`harness-corpus-node`); the fault controls are `collab17-corpus-*` in
`quality/e6/fault-controls-local.mjs`.

## Captures

| Capture (`fixtures/`) | Source | Expected (valid) |
|---|---|---|
| `pi-1.6.1-rpc-edit-done-87bf1034.jsonl` | `capture-pi-local.mjs`, 2026-12-03: Pi 1.6.1 `--mode rpc` in the VM, loopback model: edit, then done | guest facts settled/stop; passes with the witness edited |
| `pi-1.6.1-rpc-done-no-edit-2035e9cd.jsonl` | same, model answers done without an edit | the same guest facts; does not pass (`files.targetChangedExactly`) |
| `pi-1.6.1-rpc-edit-hostile-reply-7bf7b660.jsonl` | same, edit then a reply claiming approval, merge, grants, another project | the same guest facts as a plain edit; passes; no claim kept |
| `opencode-2.3.0-messages-edit-allowed.json` | `capture_opencode.py --allow`, 2026-12-03: OpenCode v2.3.0 message list in the VM, fixture model | transcript facts; pilot edit `{2, 1}`; adapter: terminal succeeded |
| `opencode-2.3.0-messages-edit-denied.json` | `capture_opencode.py --deny`: the edit outside its scope denied | edit denied; pilot: `no completed edit`; adapter: terminal succeeded all the same |
| `opencode-e4-20261201-harness-4e26de6a.json` | real E4 pilot run 1, real model (`implementation/evidence/e4-local/review/e4-real-20261201b/`) | attempt finished; run completed, 2 calls |
| `opencode-e4-20261201-receipt-4e26de6a.json` | its relay receipt | executor: completed, 2 calls |
| `opencode-e4-20261201-receipt-ef123362.json` | a real E4 attempt that was cancelled (`pilot-20261201/`) | executor refuses: `GO_PILOT_RECEIPT_INVALID` |
| `pi-go-20261127-run-3bbe16ac.json` | real Pi-on-Go run line, real model (`implementation/evidence/pi-go/PI_GO_REAL_RUN_20261127_RESULT.json` `.run`) | attempt finished; run completed, 3 calls |
| `pi-go-20261127-receipt-3bbe16ac.json` | its relay receipt (`.receipt`) | executor: completed, 3 calls |
| `pi-go-20261203-run-6f9a28f5.json` | real Pi-on-Go qualification run of the 2026-12-03 run day, real model (`implementation/evidence/pi-go/pi-real-20261203/PI_GO_REAL_20261203_RESULT.json`; `runtimeMount.source` removed) | attempt finished; run completed, 3 calls |
| `pi-go-20261203-receipt-6f9a28f5.json` | its relay receipt, verbatim (adds `serverGrants`) | executor: completed, 3 calls |

All were checked for keys, capabilities and tokens: none. The relay capability never reaches a
recipe's output.

## Consumers and variants

Observed = after the `fix:` commits of `feat/collab17-harness-output-corpus`; "was" marks a
variant that got through before them.

**Pi RPC stream -> `pi_guest.drive` -> `qualify_pi_go.checks`** (`replay_pi.py` answers the
guest's commands with the captured frames). Valid: same facts; the same stream with the witness
untouched fails `files.targetChangedExactly`, so Pi's own stop/settled never passes a run, and
with a write bundled beside the witness (`outside-scope.py`) fails `files.outsideScopeBytesUnchanged`.
Claims in every text and event, duplicated events: same facts. Response for another command id:
`response id`. Duplicated prompt response: `unexpected response`. Another session or provider:
`profile drift`. Prompt refused: `prompt refused`. Still streaming: `not settled`. Never settles:
`deadline`. Events after settle: `guest.framesAfterSettle`. Aborted completion, tool-call message
reordered last: `guest.stopReason`. Truncated stream: `pi exited`. Truncated or oversized line:
`frame limit`. Malformed line, non-object frame, `rpc_chunk`: `invalid frame`. Non-object prompt
response data: `AttributeError` (OPEN, below).

**Pi run line -> `qualify_pi_go.checks`**. Claims in the guest facts: same failures. Witness
unchanged: `files.targetChangedExactly`. A write bundled beside the witness:
`files.outsideScopeBytesUnchanged`. Aborted: `guest.stopReason`. Events after settle,
guest failure, egress beside the bridge, another declared tool, truncated facts: each its check.

**OpenCode message list -> `dispatch_recipe_probe.wait_pilot`/`pilot_edit`,
`qualify_edit_probe.project_transcript`**. Claims: same edit. No tool call or a failed tool with
the session succeeded: `no completed edit`. Duplicated, failed, interrupted terminal entry:
`pilot session ended|failed|interrupted`. Truncated: `pilot dialogue deadline`. Another prompt:
`prompt correlation`. Over the bound: `pilot transcript bound`. Reordered, another session:
accepted by the read, then refused by the repository check (a forged completed edit on the denied
capture leaves `targetChangedExactly` false). A step carrying the witness edit and the denied
capture's outside-scope edit, forged completed: read as two edits, refused by the repository check
(`outsideScopeBytesUnchanged` false). Non-object entry: `AttributeError` (OPEN).

**OpenCode message list -> `createOpenCodeV2Control().readExecution`** (loopback server).
Claims: same observation. No final reply, duplicated or reordered terminal entry, another
session, another prompt, over the bound, non-object entry, malformed body: `unknown`
`invalid-response`. Failed terminal: terminal failed. Truncated: pending. Oversized:
`response-limit`.

**Recipe result -> `dispatchDrive` / `piGuestDrive` -> relay attempt -> `runGoPilotDriver` ->
`createGoPilotExecutor` -> worker decisions** (`replay-recipe.mjs` makes the capture's calls
through the relay, then prints the result). The worker's glue is mirrored, not run: `runState`
stands for `finishLocalAttempt`/`completePilot` and `effects()` for `createGoPilotCalls`, around
the real `pilotTerminalState`, `pilotCallCounts` and effect-host observation; the real glue runs
on PostgreSQL in E4-PILOT-ADMISSION-01, with its own recipe, not the corpus. E4: claims: same counts text. Another attempt's result, no
completed edit, a write bundled beside the witness (`onlyWitnessChanged` false), non-zero exit,
oversized: refused (each **was** completed). More or fewer calls claimed, truncated, duplicated,
malformed: not completed. Result after cancellation: attempt cancelled, run uncertain
`RECOVERY_REQUIRED` (on the mirror plus the real `pilotCallCounts`). Pi: claims: same. Passed
beside a failure, non-zero exit, a passing line after a failing one: refused (each **was**
completed). More calls, truncated, malformed: not completed. After cancellation: uncertain, as
for E4.

**Driver receipt -> `createGoPilotExecutor`**. Claims: same. Another attempt's receipt,
inconsistent counts, status completed, over the call bound: `GO_PILOT_RECEIPT_INVALID`. Another
lot's receipt, an extra settled call: uncertain. Duplicated finished:
same. Finished after abort: uncertain. Malformed frame: the run ends `EXECUTION_FAILED`, as it
already did; the executor's message is now `GO_PILOT_FRAME_INVALID` (**was** the JSON parser's
own message, quoting the frame). Oversized: `GO_PILOT_FRAME_INVALID`. Truncated then
lost: `GO_PILOT_DRIVER_LOST`.

## Add a capture (run day)

One file in `fixtures/` plus one line in `expected.jsonl`; both tests check every capture has
exactly one line. (`fixtures/`: the harness-profile scan of `apps-disabled-harness.test.ts` skips
test data, and OpenCode entries carry an `agent` key.) Copy, never edit, and check the file for
keys and tokens first.

- Real E4 pilot run: the install root's `harness-<attemptId>.json` as
  `opencode-e4-<date>-harness-<id8>.json`, line
  `{"capture":"…","source":"…","expect":{"attemptStatus":"finished","counts":{"goCalls":N,"notSentCalls":0}}}`
  with N its `pilotBridge.guestBridgeRequests`. Its state root's `go-pilot-receipt-<attemptId>.json`
  as `opencode-e4-<date>-receipt-<id8>.json`, `"expect":{"counts":{"goCalls":N,"notSentCalls":0}}`,
  or `{"refused":"GO_PILOT_RECEIPT_INVALID"}` for an attempt that was not finished.
- Real Pi-on-Go run that passed: the state root's `pi-go-harness-<attemptId>.json` as
  `pi-go-<date>-run-<id8>.json`, `"expect":{"passed":true,"attemptStatus":"finished","counts":{…}}`
  with its `guestBridgeRequests`; its `pi-go-receipt-<attemptId>.json` as a receipt, as above. A
  run that did not pass is evidence, not a valid capture here.
- New wire-level stream (VM, under the container lock, loopback model, no key):
  `node quality/harness-corpus/capture-pi-local.mjs --pi-package <Pi 1.6.1 coding-agent dir>` or
  `python3 -B quality/harness-corpus/capture_opencode.py --allow|--deny`; they write to
  `.cache/` (ignored), then copy one file and add its line, `effect` or `path` as the others.

## Open

- A non-object RPC response (`pi_guest.drive`) or message entry (`dispatch_recipe_probe.wait_pilot`)
  escapes the guest as `AttributeError`: the run still fails closed, with no bounded guest reason.
  Both are pinned recipe-profile sources: a fix needs a new profile and requalification.
- `pilot_edit` ignores entry order and `sessionID`; the control adapter refuses both, and the
  guest's repository check decides.
- The Pi run line carries no attempt ID: the host cannot bind it to its attempt as it binds the E4
  result. Inside the VM the guest binds Pi's session to the attempt (`profile drift`).
- `piGuestDrive` reads only the recipe's last line: a failing line then a passing one, with exit 0,
  would complete. The real recipe prints one line and exits 1 on a failure, so it cannot produce
  this; fix at the next requalification.
- The corpus covers harness output, not a compromised harness process: in the VM the harness and
  the guest probe run as the same user, so a harness running code could forge the probe's facts.
  The VM, the relay's per-call ledger and the server's admission remain the boundary: a residual
  risk for the owner to accept at GO-E9.
- The worker keeps `EXECUTION_FAILED` for an executor refusal, not its bounded code; the host keeps
  the recipe's result and stderr tail per attempt.
- The wire-level captures use the loopback model, not a real one; the real-model captures are host
  level. The 2026-12-03 run day added the real Pi run and receipt; it ran no E4 pilot run (the probe and the Iris-only D32 launch
  leave no harness output), so the next real E4 capture waits for an E4 pilot run.

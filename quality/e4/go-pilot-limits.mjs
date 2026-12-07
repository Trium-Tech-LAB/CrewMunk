// The E4 pilot's numbers for both sides of the worker socket: the stack writes the server's pilot
// config from them (go-pilot-stack.mjs) and the trusted-host launcher drives with them
// (go-pilot-launcher.mjs). Installed with the launcher.
import { KEYCHAIN_TIMEOUT_MS } from "./host-guards.mjs";

// The server's attempt (pilot config attemptTimeoutMs; the E4 lot allows 600 s at most). Its
// deadline is the claim plus this.
export const SERVER_ATTEMPT_TIMEOUT_MS = 600000;
// The host's attempt. Between the claim and beginAttempt it reads the key once, which can take a
// Keychain dialog's 20 s, and keeps 1 s for the ledger's clock: 30 s below the server's.
export const HOST_ATTEMPT_TIMEOUT_MS = 570000;
// The Console review stays fresh 15 minutes (go-transport.mjs) and must outlast, from the end of
// the run-start key read, the host's attempt and its 5 s margin (go-pilot-host.mjs): a run starts
// at most this long after the review.
export const REVIEW_WINDOW_MS = 900000 - HOST_ATTEMPT_TIMEOUT_MS - 5000 - KEYCHAIN_TIMEOUT_MS;
// D14, D25: the one Go account's cap, as the server's GO_PILOT_ACCOUNT_CAP_MICROS; the stack
// refuses to start if the two differ.
export const GO_ACCOUNT_CAP_MICROS = 4500000;
// GO-RQ review B1 (E9_PATH_PLAN.md §2.6, Q-R2): the Go calls one Pi run may send, held by the host
// (pi-go-host.mjs through runGoRelayAttempt). Under the e9 lot nothing else bounds one Pi attempt:
// the ledger counts the whole root (100 calls), and a call settled at Go 0 commits 0 against the
// Pi project cap, which so bounds only calls in flight. OpenCode's 18 is its recipe's CallBound.
export const PI_RUN_MAX_CALLS = 10;

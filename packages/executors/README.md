# OpenCode v2 control client

`createOpenCodeV2Control` uses the OpenCode 2.3.0 API on
`127.0.0.1`. It creates and re-reads a session in the sandbox
directory, then can request an interruption with
`resume=false`. The broker keeps the authentication in memory.

The caller picks an ID with `newOpenCodeSessionId` and
stores it durably before creation. After an ambiguous response,
it can re-read this ID. A missing read after a lost response
gives no permission to re-issue the creation. Runtime events,
an active interruption and inference require their
own checks.
[Native acceptance test](../../implementation/evidence/e4-local/review/OPENCODE_CONTROL_ADAPTER_RESULT.json).

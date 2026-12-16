# A3b evidence: opt-in agy ACP remote chat

Status on 2026-12-15: implemented and covered by fixture-process tests; **live acceptance not run, and the gate is pending**.
ACP stays unavailable on any host until a fresh schema 2 qualification receipt exists.

## Live acceptance (blocked on Q2 inputs)

Both live scripts need owner-provisioned, already signed-in, isolated agy homes, and none exist on this host:
`REMI_A3_AGY_STRICT_HOME` and `REMI_A3_AGY_PERMISSIVE_HOME` for the policy script, and the strict home plus the receipt it writes (`REMI_A3_AGY_RECEIPT`) for the daemon script.

A home passes `validateOwnerAgyHome` only when it holds agy's settings and agy's sign-in token (`.gemini/antigravity-cli/antigravity-oauth-token`).
The token is checked by metadata only and never opened or read:
a regular file (not a link, no linked ancestor) owned by this user, with no group or other permission bits, and not empty.
A home with settings but no token is refused as `home is not signed in (no agy sign-in token)`.
A present token does not prove the sign-in is still valid; that shows only when agy runs.

The policy script validates both homes before any agy process starts, `agy --version` included, and runs every agy process with `buildAcpEnv` (an allowlist, `HOME` set to a validated home, `TMPDIR` in scratch).
A local check with a stand-in `agy` that logs its calls confirmed this:
with no homes the stand-in was never called;
with two valid fake homes and `REMI_PASSPHRASE` set in the caller's environment, `--version` and the ACP launch both received only `HOME`, `LANG`, `PATH` and `TMPDIR` (plus the variables `/bin/sh` sets itself), with `HOME` the strict home.

Without inputs, both scripts stop before any agy process starts (verified on 2026-12-15):

- `bun run packages/daemon/tests/harness/agy/acp-policy-live.ts --evidence <dir>` exits 3 (`P/X/W/H/R live checks: not_run`) after the offline G1 to G10 and E1 checks pass (13 pass, 0 fail, 3 not run).
  With `REMI_A3_AGY_AUTH_FILE` set it exits 2.
  With the everyday home as the strict home, it is rejected before any process (`home is the everyday home`).
- `bun run packages/daemon/tests/harness/agy/acp-remi-live.ts --evidence <dir>` exits 3 (`inputs: not_run`).
  With `REMI_A3_AGY_AUTH_FILE` set it exits 2.

The `policy/` and `remi/` subfolders named on the card are to be written by those runs once the owner provides the homes:
the policy run with `--write-receipt <remi state dir>/agy-acp/receipt.json`, then the daemon run with that receipt.

## The receipt (schema 2)

The receipt no longer holds the settings object.
It records the settings' sha256 and an allowlisted policy summary (`summarizeAcpSettingsPolicy`):
the fixed `strict` value when `toolPermission` is exactly that (else null) and the `permissions.allow`, `ask` and `deny` rule counts, never a settings key name or value.
A settings key naming a skip is refused with a fixed reason that names no key or path (ADV-A3b).
It also records the Q2 provenance, which the reader requires with exact keys and values:
`ruling: "Q2"`, `homes: "owner-provisioned"`, `signInImported: false`, `script: "packages/daemon/tests/harness/agy/acp-policy-live.ts"`.
`readAcpReceipt` and `verifyAcpReceipt` accept only schema 2;
a schema 1 receipt (the #1923 shape) is refused as `receipt predates Q2 qualification (schema 1); qualify again`.
The policy script's `qualification.json` copies the receipt field by field (hashes, policy summary, provenance, redacted paths), so no settings value reaches the evidence.

## What the daemon script covers, and what it does not

`acp-remi-live.ts` speaks the existing Web and Native wire through its own protocol test client, signed in with a scratch device key.
Its results are protocol evidence only.
Stop (L8, and M1f for the parent and the worker) goes through `kill_session_request`, the request the web client's Stop sends;
a signal is sent only as cleanup after the verdicts are recorded.
After the parent's model starts the worker (M1b), the parent's single shim is handed off to the real stdio MCP test client (`tests/mcp/stdio-mcp-client.ts`, shared with the M1 script): the script stops the one shim agy started on this hub's socket and starts the same invocation itself (M1h).
The two sends then go through that client with distinct `request_id`s, and each check reads its own tool reply, not the parent model's account of it (ADV-A3b).
M1c requires `accepted` with `method: "session/prompt"` and a completed worker turn matching the nonce, read from the worker's own history through the protocol (the input and a reply holding the nonce); a `busy` or `unavailable` refusal while the worker finishes its initial task is retried with the same `request_id`.
M1d requires, after `remi subagents takeover`, `refused` with `code: "human_active"` and no new input in the worker's history.
Signed Web client acceptance (S1) and signed Native client acceptance (S2) are not performed by the script and are always recorded `not_run`, so the script exits 3 (incomplete) even when every other check passes.
The gate stays pending until that evidence comes from the signed apps.

## Mechanics dry run (not acceptance evidence)

`acp-remi-live.ts` was run against the real daemon with the ACP protocol fixture (`tests/harness/agy/fixtures/fake-agy-acp.ts`) standing in for agy, a disposable strict home, and a receipt pinning the fixture.
That run predates the schema 2 receipt, the sign-in token check, the protocol Stop and the M1c confirmed send.
L1 (PTY session `acceptsTypedChat: false`), L2 (ACP session `acceptsTypedChat: true`, `chat_acceptance` listed) and L3 (two turns, each `user_input_result: accepted` for its own message id) passed through `cli.ts`, the signed WebSocket admission, the ingress and the writer.
The fixture does not follow natural-language prompts, so L4 onward cannot pass against it; those steps need the real agy.
A first dry run showed that chat sent while the ACP session is still starting is refused (`INPUT_NOT_DELIVERED`), so the script waits for the session's `idle` status before its first turn.

## History

`evidence/A3/` is the blocked #1923 run (deprecated `REMI_A3_AGY_AUTH_FILE` setup); its H2b result documents agy 1.5.31's per-prompt hook reload, accepted under Q1.
The A3b policy script removes the sign-in copy and every home edit: R4 now checks drift with altered receipts, and H2b and H3 are recorded as information about the accepted window.

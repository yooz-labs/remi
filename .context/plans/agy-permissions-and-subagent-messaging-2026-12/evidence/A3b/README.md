# A3b evidence: opt-in agy ACP remote chat

Status on 2026-12-15: implemented and covered by fixture-process tests; **live acceptance not run**.
ACP stays unavailable on any host until a fresh qualification receipt exists.

## Live acceptance (blocked on Q2 inputs)

Both live scripts need owner-provisioned, already signed-in, isolated agy homes, and none exist on this host:
`REMI_A3_AGY_STRICT_HOME` and `REMI_A3_AGY_PERMISSIVE_HOME` for the policy script, and the strict home plus the receipt it writes (`REMI_A3_AGY_RECEIPT`) for the daemon script.
Without them, both scripts stop before any agy process starts (verified):

- `bun run packages/daemon/tests/harness/agy/acp-policy-live.ts --evidence <dir>` exits 3 (`P/X/W/H/R live checks: not_run`) after the offline G1 to G10 and E1 checks pass (13 pass, 0 fail, 3 not run).
  With `REMI_A3_AGY_AUTH_FILE` set it exits 2.
  With the everyday home as the strict home, it is rejected before any process (`home is the everyday home`).
- `bun run packages/daemon/tests/harness/agy/acp-remi-live.ts --evidence <dir>` exits 3 (`inputs: not_run`).

The `policy/` and `remi/` subfolders named on the card are to be written by those runs once the owner provides the homes:
the policy run with `--write-receipt <remi state dir>/agy-acp/receipt.json`, then the daemon run with that receipt.

## Mechanics dry run (not acceptance evidence)

`acp-remi-live.ts` was run against the real daemon with the ACP protocol fixture (`tests/harness/agy/fixtures/fake-agy-acp.ts`) standing in for agy, a disposable strict home, and a receipt pinning the fixture.
L1 (PTY session `acceptsTypedChat: false`), L2 (ACP session `acceptsTypedChat: true`, `chat_acceptance` listed) and L3 (two turns, each `user_input_result: accepted` for its own message id) passed through `cli.ts`, the signed WebSocket admission, the ingress and the writer.
The fixture does not follow natural-language prompts, so L4 onward cannot pass against it; those steps need the real agy.
A first dry run showed that chat sent while the ACP session is still starting is refused (`INPUT_NOT_DELIVERED`), so the script waits for the session's `idle` status before its first turn.

## History

`evidence/A3/` is the blocked #1923 run (deprecated `REMI_A3_AGY_AUTH_FILE` setup); its H2b result documents agy 1.5.31's per-prompt hook reload, accepted under Q1.
The A3b policy script removes the sign-in copy and every home edit: R4 now checks drift with altered receipts, and H2b and H3 are recorded as information about the accepted window.

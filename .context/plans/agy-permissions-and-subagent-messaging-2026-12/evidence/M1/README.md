# M1 evidence: interactive subagents (hub, SessionInbox, remi MCP)

Redacted evidence for card M1.
Paths under the scratch root read `<scratch>`, the home directory reads `~`, and no credential value appears anywhere.

## Files

- `live-run.json`: the live acceptance run (`bun run packages/daemon/tests/mcp/interactive-subagents-live.ts`) with the real `claude` and `codex` binaries: versions, every check with its outcome and a short detail, and notes.
- `revert-checks.md`: each guard disabled, the test that fails, and the regressions the live runs found.

## What the live run shows

- A real Claude parent enrolled by the owner starts the remi MCP shim from its host-injected `--mcp-config` and holds its credential exclusively.
- The five tools, and none that answers a permission.
- A real Claude worker in a fresh worktree at `--permission-mode default`, with no parent descriptor: the first task waits for Claude's input view, then two turns through the inbox, each reply read from the mailbox.
- A human client attaches to the worker throughout.
  The write in turn 2 raises a held permission card on the human client; while it is up the parent's send is refused `prompt_up`; the file is written only after the human answers.
- A real Codex worker at `--ask-for-approval on-request --sandbox read-only` with no MCP override; its first task is delivered on its bound thread through the structured writer and its reply reaches the mailbox.
- Owner revocation deletes the credential and the parent's tools are refused; the workers stay live as ordinary sessions.

## Not run, and why

- The Codex-parent checks (a sibling session on the ordinary shared app-server, native Codex fork and resume in the dedicated home, revocation on thread rotation) need an owner-provisioned dedicated `CODEX_HOME` signed in to Codex.
  None was available, and copying the owner's sign-in was out of bounds.
  Codex parents therefore stay disabled: the hub enables them only for one verified dedicated home it is given, and this build gives it none (round 1 removed the `REMI_SUBAGENTS_CODEX_PARENT` switch, which admitted any home).
  The live run checks that enrollment is refused.
  Codex workers are supported and were run live.

## Round 1 review fixes (not yet rerun live)

The live run above is from `ab8d5b64`, before the round-1 fixes.
The fixes are covered by the unit and integration tests and by the revert checks in `revert-checks.md`; the live script was updated for them (stable request ids) but not rerun.
Behavior a live rerun would see differently:

- A worker's whole launch policy is resolved from what it reads (host arguments, Claude settings files at the worktree's commit and in the user directory, the Codex home's execution-policy rules and MCP servers) and must be within the parent's; delegated launches run only on the built-in default profile.
- A Codex worker is refused when its home has an execution-policy rule that can allow a command; every MCP server in that home is switched off for its launch (`-c mcp_servers.<name>.enabled=false`, checked with `codex mcp list` on codex-cli 0.177.4).
- `send_message` needs a stable `request_id`; `close_agent` and the owner's `revoke` answer once each worker confirmed its fence; an agent send to an active Codex turn is refused `busy` instead of steering it.

## Findings for the lead

- Both Claude 2.1.347 and Codex 0.177.4 ask a person to trust every fresh worktree (trust is per repository root, not inherited from a trusted parent directory).
  A worker therefore waits at that prompt until a human accepts it.
  When the human answers with keystrokes, the worker's `human_active` latch is set (as the card requires for raw human input), and the owner hands back with `remi subagents handback <session-id>`.
  The live run does exactly that.
  Pre-trusting worktrees would change the shared Claude or Codex configuration and is not done.
- Claude fires no idle hook at startup, so the first turn's readiness is read from the screen (`ClaudeInputView`: Claude's input-view footer after 1.5 s of quiet, after any dialog); later turns use the hook-reported idle.

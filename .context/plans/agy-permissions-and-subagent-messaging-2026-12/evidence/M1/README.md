# M1 evidence: interactive subagents (hub, SessionInbox, remi MCP)

Redacted evidence for card M1.
Paths under the scratch root read `<scratch>`, the home directory reads `~`, and no credential value appears anywhere.

## Files

- `live-run.json`: the live acceptance run on the final head (`c067f06b`, round 2) with the real `claude` 2.1.347 and `codex` 0.177.4 binaries: versions, the homes used, every check with its outcome and a short detail, what was not run, and notes.
- `live-run-before-fixes.json`: the earlier live run (`3f24e696`, before the round-1 and round-2 fixes), kept for the worker turns it shows.
- `revert-checks.md`: each guard disabled, the test that fails, and the regressions the live runs found.

## The live run on the final head (round 2)

`bun run packages/daemon/tests/mcp/interactive-subagents-live.ts` at `c067f06b` exits 3, "acceptance incomplete": 10 checks pass, and the worker turns did not run.

- A real Claude parent enrolled by the owner starts the remi MCP shim from its host-injected `--mcp-config` and holds its credential exclusively; it offers exactly the five tools, none of which answers a permission.
- A Claude worker on the owner's everyday `~/.claude` is refused `posture` before any worktree or process (its user settings carry keys this build has not verified, and allow rules and hooks besides); a Codex worker on the owner's Codex home is refused the same way.
- Codex-parent enrollment is refused: Codex parents stay disabled pending dedicated-home isolation acceptance.
- Owner revocation reports `workers`, `fenced` and `unconfirmed`, and the parent's tools are refused afterwards.

Not run, and why: the ruling requires the worker turns (a two-turn Claude worker that keeps `remi attach` and a held question, a Codex worker's bound-thread delivery, a human answering during delegation) in isolated homes.
A worker now runs only when everything its harness reads is verified, which the owner's everyday homes are not, and no owner-provisioned isolated signed-in `CLAUDE_CONFIG_DIR` or `CODEX_HOME` was available (copying the owner's sign-in is out of bounds).
The script takes them as `REMI_M1_WORKER_CLAUDE_DIR` and `REMI_M1_WORKER_CODEX_HOME`; with both given it runs the worker turns and exits 0 when they pass.
The Codex-parent checks (a sibling on the ordinary shared app-server, native fork and resume, thread rotation) also need an owner-provisioned dedicated `CODEX_HOME` and were not run.

## The earlier live run (before the fixes)

`live-run-before-fixes.json` (`3f24e696`), on the owner's everyday homes, which the round-2 policy now refuses:

- A real Claude worker in a fresh worktree at `--permission-mode default`, with no parent descriptor: the first task waits for Claude's input view, then two turns through the inbox, each reply read from the mailbox.
- A human client attaches to the worker throughout.
  The write in turn 2 raises a held permission card on the human client; while it is up the parent's send is refused `prompt_up`; the file is written only after the human answers.
- A real Codex worker at `--ask-for-approval on-request --sandbox read-only` with no MCP override; its first task is delivered on its bound thread through the structured writer and its reply reaches the mailbox.
- Owner revocation deletes the credential and the parent's tools are refused; the workers stay live as ordinary sessions.

## Round 1 review fixes

The earlier live run is from before these fixes; round 2 reran the script on the final head (above).

- A worker's whole launch policy is resolved from what it reads (host arguments, Claude settings files at the worktree's commit and in the user directory, the Codex home's execution-policy rules and MCP servers) and must be within the parent's; delegated launches run only on the built-in default profile.
- A Codex worker is refused when its home has an execution-policy rule that can allow a command; every MCP server in that home is switched off for its launch (`-c mcp_servers.<name>.enabled=false`, checked with `codex mcp list` on codex-cli 0.177.4).
- `send_message` needs a stable `request_id`; `close_agent` and the owner's `revoke` answer once each worker confirmed its fence; an agent send to a Codex turn the writer observes active is refused `busy` instead of steering it.

## Round 2 (ADV-M1) fixes

- Worker policy: a Claude worker has no grant of its own.
  Any `allow` rule (even one its parent has), `additionalDirectories` entry or `sandbox` block refuses it, as does a parent `sandbox` block; every `ask` or `deny` rule on either side must not depend on the directory it is read in (path rules other than `//absolute` or `~/`, command rules naming `./` or `../`, unknown tool specifiers).
  Anything unverified a worker would read refuses it: hooks, `env`, MCP servers or plugins, helper commands, unknown settings keys, a project `.mcp.json`, MCP servers in Claude's global config, project `.claude/` entries other than the settings files and `CLAUDE.md`, user `skills`/`commands`/`agents`, managed settings; for Codex, `notify` and `hooks`, `shell_environment_policy`, plugins, unknown keys and managed configuration.
  The only injections allowed are remi's own: its HTTP hooks to the worker daemon's hook server in `.claude/settings.local.json`, its status-line script in the user settings, and the host arguments.
  This is checked at the pinned commit before anything is allocated, again on the made worktree before a port is chosen, and by the worker daemon on the actual files right before its harness starts (against the policy digest and arguments the hub sent); a refusal there reaches the parent as `posture` with its reason.
- Revocation joins every tracked worker's fence (a concurrent `close_agent` included) and reports `workers`, `fenced` and `unconfirmed`.
- Launch authority: `child-checkout.ts` makes the pinned worktree itself with the workspace resolver, `worktreePath` and `runGit`, rechecking the parent after the read-only steps and immediately before the directory claim and `git worktree add`; the spawn recheck runs inside `spawnRemiDaemon` after its asynchronous preparation, immediately before `spawn()`.
- Claude Enter guard: the claimed status generation is checked before the text and before the Enter; readiness before the text only; a failed Enter guard returns `partial`, which fences agent input until hand-back.
- Attachment identity: human chat captures the connection's attachment token before queueing and requires the same token at both PTY writes; a change after the text reports partial input.
- Initial task: a send on its way settles on its own; `accepted` and `uncertain` survive closure, and `closed` means closure kept it from being delivered.

### Known limit: the Codex idle race (not closed)

An agent send to a Codex worker is refused `busy` only when the writer's `thread/read` observes a turn running.
Codex 0.177.4's `turn/start` has no idle-only precondition, and the app-server appends input to a turn that started after remi's read (for example, a person typing at the TUI); such a message lands in that turn and is reported `accepted` with its id.
Closing the race needs an atomic idle-only start upstream ([Codex app-server `turn/start`](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/app-server/src/request_processors/turn_processor.rs#L765-L807)).

## Findings for the lead

- Both Claude 2.1.347 and Codex 0.177.4 ask a person to trust every fresh worktree (trust is per repository root, not inherited from a trusted parent directory).
  A worker therefore waits at that prompt until a human accepts it.
  When the human answers with keystrokes, the worker's `human_active` latch is set (as the card requires for raw human input), and the owner hands back with `remi subagents handback <session-id>`.
  The live run does exactly that.
  Pre-trusting worktrees would change the shared Claude or Codex configuration and is not done.
- Claude fires no idle hook at startup, so the first turn's readiness is read from the screen (`ClaudeInputView`: Claude's input-view footer after 1.5 s of quiet, after any dialog); later turns use the hook-reported idle.

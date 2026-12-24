# Remi Roadmap

Updated 2026-12-23 for repository state `0.9.9-dev.1` (following `v0.9.8`).

This page tracks where remi stands, where active work lives, and where
standing decisions and historical plans are archived. It states only what ships
in source or is tracked as open work (see [ADR 0011](decisions/0011-verify-before-you-describe.md)).

## Quick Navigation

- **Standing architecture decisions (ADRs):** [decisions/README.md](decisions/README.md) (`0001`–`0053`)
- **Historical plans & validation diaries:** [archive/](archive/README.md), including [archive/2026-q4/](archive/2026-q4/) (completed 2026-10 to 2026-12 issue plans, R5/R6/R7 diaries, and qualification notes)
- **Active cleanup & CI work:** tracked on the `epic/repo-cleanup-and-ci` branch
- **Deleted qualification JSON receipts:** preserved in git history at commit `c57aa1cd` (see `docs/terminal-*.md` for human-readable summaries)
- **Agent reference docs:** `docs/agent-reference/` (`hub-mode.md`, `transport-auth-pairing.md`, `questions-and-notifications.md`, `harnesses-and-codex.md`)

## Where Things Stand (`0.9.9-dev.1`)

- **Supported hosts ([ADR 0040](decisions/0040-supported-host-platforms.md)):**
  Apple Silicon macOS (M1+), Linux ARM64, and Linux x86_64.
- **Permission model ([ADR 0030](decisions/0030-defer-permission-judgment-to-the-harness.md), [ADR 0031](decisions/0031-held-hook-answers-with-native-dialog-visible.md)):**
  No local permission judge; the harness decides permissions and remi relays
  held prompts to authorized devices (for Claude Code and Codex, first answer
  wins and nothing is typed into a PTY for a hook-backed binary prompt).
- **Harnesses ([ADR 0032](decisions/0032-harness-seam-and-identity-shim.md), [ADR 0033](decisions/0033-codex-adapter-app-server.md)):**
  Claude Code is the default harness; Codex runs via its shared app-server; and
  Antigravity (`agy`, interactive PTY only) is implemented under
  `packages/daemon/src/harness/agy/`.
  Launch, resume and create read one table, `HARNESS_LAUNCH`.
- **One message box ([ADR 0053](decisions/0053-unified-composer.md)):**
  Web, Mac and iPhone send text to every harness, and images to Claude and Codex,
  through `composer_submit_request`, on signed Direct and on the relay.
  Older clients, daemons and hubs keep the older paths.
- **Transport, auth & push defaults ([ADR 0009](decisions/0009-transport-encryption-scope.md), [ADR 0024](decisions/0024-loopback-bind-default.md), [ADR 0034](decisions/0034-relay-v2-protocol.md), [ADR 0037](decisions/0037-pairing-by-qr-with-terminal-approval.md)):**
  Loopback bind (`127.0.0.1`) and authentication (`auth.enabled = "auto"`) are
  on by default. Unknown keys require explicit terminal approval via
  `remi authorize` / `remi pair`. Relay v2 is implemented and **off by default**
  (`remi serve --relay` or `network.relay = true`), while **legacy plaintext
  push is on by default** until R7 cutover or relay enrollment latches it off
  for the machine. No WebRTC exists.
- **Protocol & capabilities ([ADR 0035](decisions/0035-protocol-version-and-capabilities.md), [ADR 0036](decisions/0036-workspaces.md), [ADR 0038](decisions/0038-the-decision-object.md), [ADR 0039](decisions/0039-machine-object-on-the-wire.md)):**
  `hello_ack` carries `protocolVersion` (1) and `capabilities`. Clients check
  capabilities via `hubSupport`, never by comparing `daemonVersion`.
- **Media, chat, links & downloads ([ADR 0041](decisions/0041-direct-image-staging.md)–[ADR 0045](decisions/0045-direct-file-download.md)):**
  Direct PNG/JPEG staging, explicit Claude image insertion, and structured
  Codex chat submission (`#1507`) are in source. Browser-link forwarding and
  file downloads also exist in source behind capability gates (for example, web
  handling in `packages/web/src/hooks/useConnectionManager.ts` checks
  `browser_links`); deployed Worker, native client, and signed-device
  acceptance remain separate gates per their ADRs.
- **Read-only terminal view ([ADR 0046](decisions/0046-bounded-read-only-terminal-screen.md)–[ADR 0048](decisions/0048-terminal-stack-budget-and-policy.md)):**
  Bounded read-only terminal screen primitive and strict wire protocol with
  4 MiB/model and 32 MiB/home caps. Direct public signed-WSS `terminal_view`
  advertisement is gated behind startup `[daemon.panes].terminal_view`
  (default `false`). Relay terminal, PTY input, and remote resize stay off.
- **Profiles, awake & hub settings ([ADR 0049](decisions/0049-account-switching.md)–[ADR 0052](decisions/0052-mac-hub-settings.md)):**
  Account profile isolation, Level 1 idle-sleep prevention (`caffeinate -i`;
  Level 2 lid-closed mode has no runtime caller yet, pending), and scoped
  Mac hub settings (`settings` scope via `remi keys grant`) follow their
  accepted ADRs.
- **Clients:**
  Web client (`packages/web`) and native SwiftUI Mac/iPhone apps (`packages/native`).

## Active Workstreams

1. **Repository cleanup & CI hygiene:** removing stale artifacts, dead tool
   memories, and bulky qualification JSON dumps; tightening CI workflows on the
   `epic/repo-cleanup-and-ci` branch.
2. **Relay R7 & deployed acceptance:** Worker deployment, signed-device checks,
   and retiring legacy plaintext push once R7 gates pass (see
   `docs/relay-r7-gates.md` and `docs/relay-worker-deploy-runbook.md`).
3. **Native app parity & physical-device acceptance:** ongoing validation of
   structured chat, media staging, profiles, and terminal view on signed Mac
   and iPhone builds.
4. **Release hygiene:** keep `AGENTS.md`, ADRs, and this roadmap aligned with
   what ships in code before cutting the next release from `0.9.9-dev.1`.
5. **OpenCode adapter:** starts after the one-message-box work is in `develop`
   and OpenCode is installed on the test Mac. It must need no change in the web,
   Mac or iPhone client.

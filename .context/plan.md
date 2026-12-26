# Remi Roadmap

Updated 2026-12-25. `v0.9.9` shipped from `main`, and `develop` is at `0.9.10-dev.2`.

This page tracks where remi stands, where active work lives, and where
standing decisions and historical plans are archived. It states only what ships
in source or is tracked as open work (see [ADR 0011](decisions/0011-verify-before-you-describe.md)).

## Quick Navigation

- **Standing architecture decisions (ADRs):** [decisions/README.md](decisions/README.md) (`0001`–`0056`)
- **Historical plans & validation diaries:** [archive/](archive/README.md), including [archive/2026-q4/](archive/2026-q4/) (completed 2026-10 to 2026-12 issue plans, R5/R6/R7 diaries, and qualification notes)
- **Active cleanup & CI work:** tracked on the `epic/repo-cleanup-and-ci` branch
- **Deleted qualification JSON receipts:** preserved in git history at commit `c57aa1cd` (see `docs/terminal-*.md` for human-readable summaries)
- **Agent reference docs:** `docs/agent-reference/` (`hub-mode.md`, `transport-auth-pairing.md`, `questions-and-notifications.md`, `harnesses-and-codex.md`)

## Where Things Stand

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
- **Unified composer (v0.9.9, [ADR 0053](decisions/0053-unified-composer.md)):**
  Web, Mac, iPhone and iPad use `composer_submit_request` for text on supporting
  Direct and Relay connections. Claude Code and Codex also accept staged images.
  Older clients, daemons and hubs keep the older paths.
- **Session controls S1–S6 (v0.9.9, [ADR 0049](decisions/0049-account-switching.md), [ADR 0051](decisions/0051-account-profiles-in-the-apps.md), [ADR 0056](decisions/0056-session-controls.md)):**
  Supporting hubs offer model and effort choices by profile and harness at
  session creation. An eligible composer can offer a next-message model choice.
  The release also includes profile usage, Compact now and Handoff brief for
  eligible Claude Code and Codex sessions, and Codex context usage.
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
- **Chat images (v0.9.9, [ADR 0054](decisions/0054-images-of-the-chat-history.md)):**
  Web, Mac, iPhone and iPad show their own outgoing images and fetch images from
  Claude Code history on supporting connections. Native uploads require
  `[daemon.panes].native_images` and signed Direct WSS or Relay.
  Browser links and downloads are tracked separately in
  [ADR 0044](decisions/0044-explicit-browser-link-forwarding.md) and
  [ADR 0045](decisions/0045-direct-file-download.md).
- **Read-only terminal view T2 (v0.9.9, [ADR 0046](decisions/0046-bounded-read-only-terminal-screen.md)–[ADR 0048](decisions/0048-terminal-stack-budget-and-policy.md)):**
  Bounded read-only terminal screen primitive and strict wire protocol with
  4 MiB/model and 32 MiB/home caps. Signed Direct WSS and Relay terminal views
  require startup `[daemon.panes].terminal_view` (default `false`) and a live
  capture. Supporting native sessions show ANSI styles, wide and combining
  characters, and bounded recent scrollback.
- **Profiles, awake & hub settings ([ADR 0049](decisions/0049-account-switching.md)–[ADR 0052](decisions/0052-mac-hub-settings.md)):**
  Account profile isolation, Level 1 idle-sleep prevention (`caffeinate -i`;
  Level 2 lid-closed mode has no runtime caller yet, pending), and scoped
  Mac hub settings (`settings` scope via `remi keys grant`) follow their
  accepted ADRs.
- **Clients:**
  Web client (`packages/web`) and native SwiftUI apps for Mac, iPhone and iPad
  (`packages/native`).
- **Incremental transcript presentation (post-v0.9.9, #1820 / #2042):**
  Mac, iPhone and iPad session views cache grouped transcript rows and update them
  from a bounded mutation journal on `develop`.

## Active Workstreams

1. **Repository cleanup & CI hygiene:** removing stale artifacts, dead tool
   memories, and bulky qualification JSON dumps; tightening CI workflows on the
   `epic/repo-cleanup-and-ci` branch.
2. **Relay R7 & deployed acceptance:** the v2 Worker was deployed on 2026-10-20.
   Signed-device checks and retirement of legacy plaintext push remain R7 gates (see
   `docs/relay-r7-gates.md` and `docs/relay-worker-deploy-runbook.md`).
3. **Native app parity & physical-device acceptance:** ongoing validation of
   structured chat, media staging, profiles, and terminal view on signed Mac
   and iPhone builds.
4. **Release hygiene:** keep `AGENTS.md`, ADRs, and this roadmap aligned with
   what ships in code on `develop` and in the release.
5. **OpenCode adapter:** U4 and S7 were deferred until after v0.9.9
   ([#2039](https://github.com/yooz-labs/remi/pull/2039)).

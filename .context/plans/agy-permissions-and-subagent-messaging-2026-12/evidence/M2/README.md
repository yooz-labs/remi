# M2 evidence: Board hierarchy, sender attribution and human takeover

Receipts for card M2 on the epic tip `fb1d1143`.

## What ships

- **Wire (shared).**
  `subagent_board` in `PROTOCOL_CAPABILITIES` and `DAEMON_CAPABILITIES`; `PROTOCOL_VERSION` stays 1.
  Optional `parentSessionId` and `humanActive` on `DiscoverableSession` and on a session-bearing `hello_ack`.
  New messages `subagent_session_state`, `subagent_control_request`, `subagent_control_result` and `subagent_attention`, each with a strict validator.
  Optional `transcript_content.sender` (`agent` or `human`).
  There are golden fixtures for every new shape, a cleared state, a refused result and an agent row.
- **Daemon.**
  The hub names a worker's parent at bind, on the acknowledgment of the worker's own launch channel.
  - **Board state.** A bound worker reports `humanActive` on its list entry and its ack. It reports `parentSessionId` too, but only when the parent's owner is visible to devices.
    It pushes `subagent_session_state` to `subagent_board` connections on bind, on every latch change (any human path), and when the delegation ends; the push sent at the end has both fields absent.
  - **Remote takeover** (`cli/handlers/subagent-control-events.ts`).
    It accepts only an owner-authorized device on a signed direct connection, attached to the live worker, with no relay proxy context and not in query mode.
    It uses `SessionInbox.takeOver` and `handBack`, which now take an effect-time commit. The device grant, connection, attachment, session runtime, delegation and runtime incarnation are checked again, under the grant lock, at the synchronous latch change. Nothing is held while the request waits in the inbox queue.
  - **Agent rows.** An accepted parent message becomes one agent row with a stable `remi-agent-` id, kept (at most 64) and sent again on attach replay and history loads.
    A Claude PTY write is only typed into the terminal and is not confirmed, so its row is `message.state: sent`; a Codex or agy write is `delivered`.
    No writer names the transcript entry its input became, so the harness echo stays unlabelled.
  - **Parent attention.** A worker's completed turn, or its first sighting of each question, is forwarded by the hub to the current parent only.
    The parent's connections receive it as `subagent_attention`, once per event id. A permission adds one `attention` record to the worker's mailbox, so `wait_agent` wakes on it.
- **Web.** The client opts in on every hello.
  A worker's delegation is kept apart from Claude's local subagent views.
  - **Badge.** A worker tile shows its same-machine parent's name, or `Delegated worker`.
  - **Controls.** Take over and Hand back appear on the tile and in the chat header. They are read-only on relay, offline, unsigned or older-daemon routes.
  - **Results.** A refusal shows a notice. An uncertain result, a timeout or a lost socket triggers a fresh list read, never a retry, and a late result never overrides a newer state.
  - **Attention and labels.** Parent attention shows once per event. The `agent` label is shared by the transcript and the tile feed.
- **Native.** The same behavior in RemiKit and RemiUI: a shared `RemiSubagentBar` on the Board tiles (iPhone, iPad, Mac) and on both session details, attention marks, and a `.delegated` transcript entry built by one constructor for the tile feed and the conversation.
- **A3a fixture.** `packages/web/tests/integration/structured-chat-direct.test.ts` registers `normalizeHarnessSession(session)` and returns it from `harnessFor`.

## Gates

| Command | Result |
| --- | --- |
| `bun run typecheck && bun run typecheck:web && bun run typecheck:web-tests && bun run lint && typos` | exit 0; Biome `Found 52 warnings.` (no errors; the warnings are pre-existing) |
| `bun test packages/shared packages/daemon/tests/cli/handlers/ packages/daemon/tests/mcp/ packages/daemon/tests/session/session-inbox.test.ts packages/daemon/tests/cli/capabilities.test.ts packages/daemon/tests/harness/harness-boundary.test.ts` | `3977 pass`, `0 fail` (before the Web and Native commits; they touch none of these files) |
| `bun test packages/web/tests/components/ packages/web/tests/lib/` | `959 pass`, `0 fail` (`Ran 961 tests across 69 files.`) |
| `swift test --package-path packages/native/RemiKit --skip PairingAttemptTests` | `1483 tests`, 6 issues in 3 suites, none in M2 code (below) |
| `xcodebuild` RemiMac Debug, RemiMac Release, RemiPhone Debug and Release (`generic/platform=iOS Simulator`) | `** BUILD SUCCEEDED **` each |
| `xcodebuild` RemiPhone Release `generic/platform=iOS` (the `packages/native/AGENTS.md` checkpoint) | `** BUILD SUCCEEDED **` |
| `git diff --check epic/agy-permissions-and-subagent-messaging-2026-12...HEAD` | clean |

The Daemon and Web runs used `TMPDIR=/Volumes/S1/tmp/remi-m2`.

The six Swift issues:
- **`RemiBoardCardPresentationTests`** looks for `liveOrder:` in `iPhone/PhoneBoardScreen.swift`. That string is absent on the epic base as well.
- **`MachineRecoveryIntegrationTests`** and **`StartupPoolIsolationTests`** failed on timing expectations in the full run. Each passes alone: `15 tests` and `29 tests (with SubagentBoardTests)` passed.
- `SubagentBoardTests` alone: `26 tests` passed.
- The untouched epic base `fb1d1143`, in a scratch worktree, fails the same three suites: `Test run with 1457 tests in 164 suites failed ... with 8 issues`, adding `SessionAddressingTests` and `RelayChatAcceptanceSourceTests`.
- The `PairingAttemptTests` skip is the known baseline in `packages/native/AGENTS.md`.

## Revert checks

Each revert below was applied alone and then restored.

| Reverted | Failing test |
| --- | --- |
| The takeover commit no longer checks authority (`effect(); return true`) | the 3 `a control queued behind a write whose grant / attachment / runtime is replaced before its effect changes nothing` tests |
| The worker no longer remembers reported question ids | `a permission card and a completed turn wake the parent once each; a failure does not` |
| A hidden parent is no longer omitted | `a bound worker names its visible parent and latch; a hidden parent is omitted` |
| The epic's version of `structured-chat-direct.test.ts` | `typecheck:web-tests`: `structured-chat-direct.test.ts(302,29): error TS2322 ... 'HarnessSession | undefined' is not assignable to type 'RegisteredHarnessSession | undefined'` |

## Tests added

- `packages/shared/tests/subagent-board.test.ts`: validators, ack fields, and fixture decoding.
- `packages/daemon/tests/session/session-inbox.test.ts`: the effect-time commit for both controls.
- `packages/daemon/tests/cli/handlers/subagent-board.test.ts` uses a real signed `WebSocketAdapter`, `IdentityStore`, `SessionRegistry` with a PTY launch, `DelegatedSession` and `SessionInbox`; only the harness writer is the test's.
  It covers:
  - list and ack fields with a visible, hidden or missing parent, and orphaned workers;
  - takeover and hand-back, and human input setting the latch;
  - refusals for query connections, sibling sessions and ended delegations;
  - duplicate request ids, on the wire and in the service;
  - a control whose grant, attachment or runtime is replaced before its effect;
  - agent rows: legacy clients, replay, and refused, uncertain or partial writes;
  - parent attention negatives: legacy client, foreign launch nonce, hidden worker, ended delegation, and a worker that receives a notice.
- `packages/daemon/tests/cli/handlers/transcript-events-chat.test.ts`: kept rows follow the history and are counted, only for their requester.
- `packages/daemon/tests/mcp/subagent-hub.test.ts`, against the real hub and IPC fixture daemons: the parent id arrives at bind, owner takeover changes the Board state, a permission and a completed turn each wake the parent once (a failed turn does not, and the mailbox holds one identity-and-kind record), and a closed delegation wakes nobody.
- `packages/web/tests/{lib,components}/subagent-board*`, `transcript-attribution.test.ts`.
- `packages/native/RemiKit/Tests/RemiKitTests/SubagentBoardTests.swift` (26 tests), including decoding of the shared fixtures and both roots feeding the shared display model.

## Pending

- Rendered evidence for compact iPhone, resizable iPad and Mac is pending: the views are compile-verified only, and nothing was rendered or run on a signed device.
- No live end-to-end run with a real hub, a real parent harness and a client; the hub path is covered with IPC fixture daemons.
- The A3b live ACP gate (Q2) is unchanged by this card.

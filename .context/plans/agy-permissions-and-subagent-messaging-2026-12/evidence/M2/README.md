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

## Review round RV-M2-r1 (five Important findings)

Fixed on top of `edf6fe1e`, one push.

| Finding | Fix | Test | Revert check |
| --- | --- | --- | --- |
| 1. Board pushes reached a revoked device | Each Board recipient runs the connection's own grant check (`Connection.routeStillAuthorized`) before every push; a revoked socket is closed, not sent to | `an idle device whose grant is removed gets no Board push when another client changes the latch` (real sockets, two devices) | Without the check: that test and the `grant` replacement test fail |
| 2. A readiness refresh was treated as a reconnect | Web: a pending control records `ConnectionState.socket` (one object per WebSocket) and is lost only when that socket closes or is replaced; the per-hello loss is gone. Native: `RemiConnection` keeps one Board id per admitted socket (`signedBoardOrigin`), and the store loses a request only on a non-connected state or a new generation | Web: `a readiness refresh ... keeps the request in flight`, `a genuine reconnect ... loses the request`. Native: `aReadinessRefreshKeepsTheRequestInFlight`, `aGenuineReconnectLosesTheRequest` | Each refresh test fails with the old rule |
| 3. Wire deduplication bypassed the control contract | `subagent_control_request` skips the connection's generic duplicate guard; `SubagentControlService` owns repeats | `a repeated request id on the wire reaches the service: joined once, a reused id refused` (replaces the receipt-only test) | Fails with the guard restored |
| 4. Controls offered without an attachment | Web: `workerConnection` needs `attachState: attached` and a live `boardAttachment` (set by an attached ack, kept across a refresh, cleared on detach, session end, stop and socket drop). Native: availability needs the route's `attachedSessionID`, cleared by `session_update.endedAt`, `SESSION_ENDED` and a successful stop | Web: query, queued, detached and route-replaced cases in `read-only when the daemon would refuse`, plus `nextBoardAttachment`. Native: `onlyACurrentAttachmentOffersTheControl` | Each fails when only the named session is checked |
| 5. History reload moved agent rows to the end | Kept agent rows are merged into a history load by `message.createdAt`, each before the first entry created at or after it, with their stable ids; untimed rows go last | Chat path: instruction, reply, newer entry, newer row in order; an untimed entry; the Claude transcript-file path | All three fail with the merge disabled |

Notes:

- Finding 1 changes the `grant` case of the queued-control test: the accepted write's agent row now closes the revoked socket, so no result reaches it (the latch is unchanged, as before).
- Native's per-socket Board id is checked in the store through `ownedSubagentSocket`; no real-socket Native test drives two `hello_ack` frames on one socket.
- Native adopts the daemon's replay order, so finding 5 is fixed at the daemon; no Native change.

Gates on the final head:

| Command | Result |
| --- | --- |
| `bun run typecheck && bun run typecheck:web && bun run typecheck:web-tests && bun run lint && typos` | exit 0; Biome `Found 52 warnings.` (pre-existing) |
| The daemon and shared gate list above, plus `packages/daemon/tests/server/` | `4115 pass`, `0 fail` |
| `bun test packages/web/tests/components/ packages/web/tests/lib/` | `964 pass`, `0 fail` |
| `bun test packages/daemon/tests` (whole suite, one process) | `7864 pass`, `45 fail`; the failing files fail identically, file by file, on `edf6fe1e` (push-event-boundaries 19, claude-session 12, run-bun-test-batches 4, claude-wire-identity 3, hub-create-session 2, model 1, run-bun-test-with-diagnostics 1); capability-token, profile-launch and direct-tls-local-routing pass alone |
| `swift test --package-path packages/native/RemiKit --skip PairingAttemptTests` | `1485 tests in 165 suites`, 7 issues in the same three baseline suites; `MachineRecoveryIntegrationTests`, `StartupPoolIsolationTests` and `SubagentBoardTests` alone: `46 tests in 3 suites passed` |
| `xcodebuild` RemiMac Debug and Release, RemiPhone Debug and Release (`generic/platform=iOS Simulator`), RemiPhone Release (`generic/platform=iOS`) | `** BUILD SUCCEEDED **` each |

All runs used `TMPDIR=/Volumes/S1/tmp/remi-m2`.

## Review round RV-M2-r2 (four Important findings)

Fixed on top of `77051d22`, one push.
Review finding 2 (the pending request across a readiness hello) was confirmed fixed by the reviewer and is unchanged.

| Finding | Fix | Test | Revert check |
| --- | --- | --- | --- |
| 1. Kept rows could reach a revoked device during a history read | The history merger asks `extraRows` again at each release; the Board returns no rows for a requester whose grant, opt-in or visibility went (its grant check closes the revoked socket), and the load's remaining rows are dropped unsent | `transcript-events-chat.test.ts`: `a requester whose grant goes while the history read is pending gets no kept row`; `subagent-board.test.ts`: the real grant check returns no rows after revocation | The pending-read test fails with the recheck removed |
| 3. A refused control freed its request id | `SubagentControlService` keeps every id-to-action entry for the attachment, a refusal included; a repeat gets the same refusal, the opposite action is refused, a new attempt takes a new id | `an id refused once stays bound to its action on the wire` (real socket; an inbox-full refusal, then the same id for `hand_back` and `take_over`) | Fails with the deletion restored (the reused id applied) |
| 4. Stale controls after a third-party detach | The daemon sends a successful `detach_session_ack` to every other attached connection before untracking it; sockets stay open. Web already ends its Board attachment on that ack (`useConnectionManager.ts`, the lifecycle branch), so Web is unchanged. Native now decodes `detach_session_ack` and ends the socket's attachment on a successful one | `session-events.test.ts`: third-party and multi-client detach; Native `onlyACurrentAttachmentOffersTheControl` (a failed ack keeps the control, a successful one withdraws it) | Both daemon tests fail without the notice; the Native test fails without the store case |
| 5. Codex untimed history entries reordered agent rows | `HarnessChat.readHistory` emits an optional `HistoryEntryOrigin`; Codex marks an item without a usable time `timed: false`, and the merger releases no row on such an entry | `codex-chat.test.ts`: the real Codex chat over the fake app-server through the real transcript handler keeps `u1, remi-agent-1, a1`; `transcript-events-chat.test.ts`: `timed: false` | Both fail with the merger check removed; the Codex test fails with the flag removed |

Notes:

- `packages/daemon/src/harness/types.ts` changed (the optional `origin` argument); every other `HarnessChat` implementation still emits one argument and is read as timed.
- `DetachSessionAckMessage`'s doc comment said the server closes the connection; it does not, and the comment now says so.
- No Web hook-level test drives an unsolicited `detach_session_ack`; the Web behavior rests on the existing hook branch.

Gates on the final head:

| Command | Result |
| --- | --- |
| `bun run typecheck`, `typecheck:web`, `typecheck:web-tests`, `typecheck:signaling`, `bunx biome check .` | exit 0; Biome `Found 52 warnings.` (pre-existing) |
| The daemon and shared gate list above, plus `packages/daemon/tests/server/` and `packages/daemon/tests/harness/codex/` | `5201 pass`, `0 fail` (`Ran 5202 tests across 149 files.`) |
| `bun test tests/lib tests/components tests/integration` in `packages/web` | `0 fail` (`Ran 967 tests across 70 files.`) |
| `bun test` in `packages/daemon` (whole suite, one process) | Not measured: stopped at the 20-minute background limit |
| `swift test --package-path packages/native/RemiKit --skip PairingAttemptTests` | `1485 tests in 165 suites`, 6 issues in `RemiBoardCardPresentationTests` (1, fails alone and on the epic base: its expected `singleColumnStack(... liveOrder ...)` call is absent from the base's `PhoneBoardScreen.swift`), `MachineRecoveryIntegrationTests` and `StartupPoolIsolationTests` (pass alone with `SubagentBoardTests`) |
| `xcodebuild` RemiMac Debug and Release, RemiPhone Debug and Release (`generic/platform=iOS Simulator`), RemiPhone Release (`generic/platform=iOS`) | `** BUILD SUCCEEDED **` each |

All runs used `TMPDIR=/Volumes/S1/tmp/remi-m2`.

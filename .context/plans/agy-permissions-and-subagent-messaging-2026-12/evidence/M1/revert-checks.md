# M1 revert checks

Each guard was disabled in the source, its test file was run, and the source was restored.
Run on 2026-12-15 with Bun 1.4.5 on macOS (darwin 27.2.0).
The first table is from `ab8d5b64`; round 1 replaced the Claude writer's epoch counters, so its "turn claimed" row now reads: the claim clears the idle observation.
"Fails" is the number of failing tests with the guard removed; every file passes with it in place.

| Guard | Disabled by | Test file | Fails | Failing test |
| --- | --- | --- | --- | --- |
| `human_active` latch refuses agent input | removing the latch check in `SessionInbox.write` | `tests/session/session-inbox.test.ts` | 5 | raw keystroke at the effect boundary; parent and human serialized; takeover and hand-back |
| Claude Enter-phase prompt guard | removing `promptOpen()` from the Claude writer's guard | same | 1 | a prompt that opens between the text and its Enter fences agent input |
| Turn claimed at the write boundary | removing `claimedEpoch = idleEpoch` | same | 1 | the turn is claimed at the write |
| Request-id deduplication | removing the known-result lookup | same | 2 | a repeated request id never writes twice; a lost Codex response is never sent again |
| Partial-write fence | removing `fenced = true` | same | 1 | a prompt between text and Enter fences agent input |
| Input view excludes a later dialog | `ready()` ignores dialog markers | same | 1 | first turn: a dialog is never readiness |
| Codex commit-time recheck | removing the guard inside the commit callback | same | 0 | not independently reachable: `CodexTextWriter` runs the same guard synchronously just before calling commit, so no state change can land between them; kept as defense in depth |
| IPC bound to the spawned pid | dropping the pid comparison in `ChildChannel` | `tests/mcp/subagent-hub.test.ts` | 1 | a launch is bound to the spawned pid and its nonce |
| IPC bound to the launch nonce | dropping the nonce comparison | same | 1 | same |
| Lease expiry (check and timer) | both paths removed | same | 1 | the credential dies with the lease |
| Runtime-change revocation (event and daemon channel close) | both paths removed | same | 1 | a runtime change in the parent revokes its credential |
| Codex parents disabled by default | gate removed | same | 1 | enrollment refuses Codex parents unless enabled |
| Turn-complete push suppressed for workers | suppression check removed | `tests/notifications/turn-events.test.ts` | 1 | a delegated worker sends no turn_complete on the legacy or sealed path |
| Shim credential HMAC proof | MAC comparison removed | `tests/mcp/interactive-subagents.test.ts` | 1 | a foreign credential is refused |
| One live shim per credential | claim check removed | same | 1 | a second live shim on one credential is refused |
| Posture before allocation | posture refusal removed | same | 1 | posture is checked before any allocation |
| Four workers per parent | cap check removed | same | 1 | the cap counts reservations |

Single reverts of the lease timer alone, the lease check alone, the incarnation event alone, or the daemon's own channel close alone did not fail a test: each is backed by the other path, which is why both halves were reverted together.

Live regressions found and fixed (each reproduced by the live script before the fix):

- The shim connected to the hub on its first tool call, so a second process holding the credential file could connect first beside a running parent (`live2`: a contender was not refused).
  Fixed by claiming at `initialize`.
- Real Claude 2.1.347 fires no idle hook at startup, so a worker's first task never arrived (`live3`).
  Fixed by `ClaudeInputView`, the first turn's screen readiness.
- Both real Claude and real Codex stop at a folder-trust prompt in a fresh worktree; the first task was dropped when the human's trust keystrokes set the latch (`live3`) or while the Codex thread did not exist yet (`live4`).
  Fixed by keeping the first task pending through `busy`, `prompt_up`, `human_active` and `unavailable` for its five-minute window.

## Round 1 review fixes

Each fix's guard was disabled alone (one source edit), the named test was run with `-t`, and the source was restored; every row failed exactly that test.

| Finding | Disabled by | Failing test |
| --- | --- | --- |
| Critical: worker rule sets within the parent's | dropping the `allow` subset check in `policyRefusal` | `delegation-posture.test.ts`: a worker needs its allow rules and directories within the parent |
| Critical: delegated launches on the built-in default profile only | dropping the profile refusal in `startSession` | `create-session-delegated.test.ts`: a configured profile is refused before a port |
| Codex short and long flag aliases | no canonical flag name | `delegation-posture.test.ts`: a short and a long spelling of one flag |
| Close answered only once fenced | `SessionInbox.close` resolving at once | `session-inbox.test.ts`: close refuses queued agent sends and owner controls, and resolves after the running write |
| Hub deadline checked at the effect | dropping the deadline in the inbox guard | `session-inbox.test.ts`: a send past the hub's deadline writes nothing |
| Parent confirmed right before spawn effects | hub `confirmParent` and `beforeEffect` both replaced by the pid check (either alone is backed by the other) | `subagent-hub.test.ts`: the parent daemon itself confirms its runtime |
| Recheck before the worktree | dropping the start path's `worktree` recheck | `create-session-delegated.test.ts`: the authority recheck runs before the worktree and before the spawn |
| A busy status makes an idle stale | `noteStatus` not clearing the idle | `session-inbox.test.ts`: a busy status after an idle one |
| Human input makes an idle stale | `noteHuman` not clearing the idle | `session-inbox.test.ts`: human input makes an idle stale |
| Readiness rechecked at the text | dropping the text-phase readiness check | `session-inbox.test.ts`: the startup screen read is rechecked at the text |
| A cleared screen drops an old footer | not resetting the tail on a clear | `session-inbox.test.ts`: a cleared screen or a running turn is not the input view |
| Agent runtime captured at admission | capturing at the turn | `session-inbox.test.ts`: a rotation while it waits refuses it |
| Human runtime captured before the queue | reading the binding inside the queued callback | `input-events.test.ts`: the binding is captured before the message waits |
| Codex parent home bound to the verified one | dropping the verified-home comparison | `subagent-hub.test.ts`: a Codex parent needs the verified home |
| Agent sends never steer Codex | the start-only client passing `thread/turns/list` through | `session-inbox.test.ts`: an active one is busy and never steered |
| Replay fence | evicting the oldest id instead of refusing new ones | `session-inbox.test.ts`: accepted ids are never forgotten |
| Stable request id | accepting a send without `request_id` | `subagent-hub.test.ts`: send_message needs a stable request id |
| Page by encoded bytes | dropping the page byte bound | `session-mailbox.test.ts`: a page is bounded by its size encoded twice |
| Oversized result keeps the connection | destroying the socket on an oversized result | `hub-socket.test.ts`: a result too large for one frame fails that request alone |
| Initial task outcome | never marking it `expired` | `subagent-hub.test.ts`: an initial task ... ends as expired |
| Wait cancellation | the session daemon ignoring `cancel` | `delegated-session.test.ts`: a cancelled wait ends now |
| Closed records dropped | never dropping a closed worker's record | `subagent-hub.test.ts`: closed records are dropped |

The fixture's atomic `hostArgs` write (round 1, tests review) fixes a read of a half-written file; that race was not reproduced on demand, so it has no revert check.

## Round 2 (ADV-M1) fixes

Run on 2026-12-15 at `9a3b5881` with Bun 1.4.5, `TMPDIR=/Volumes/S1/tmp/remi-m1/t`.
Each guard was disabled alone (one source edit), the named test was run with `-t` (the integration row ran its whole file), and the source was restored; every row failed exactly the named test.

| ADV-M1 item | Guard | Disabled by | Failing test |
| --- | --- | --- | --- |
| 1 | Every Claude worker `allow` rule refuses, even one the parent shares | dropping `c.allow.size > 0` in `policyRefusal` | `delegation-posture.test.ts`: a Claude worker has no grant |
| 1 | Extra directories refuse a worker | dropping `c.directories.size > 0` | same |
| 1 | A parent sandbox block refuses | dropping `p.sandbox !== ''` | same |
| 1 | Directory-dependent `ask`/`deny` rules refuse | `scopedRule` never matching | `delegation-posture.test.ts`: none depends on its directory |
| 1 | Unverified Claude sources refuse a worker | ignoring `claudeWorkerSourcesRefusal` | `delegation-posture.test.ts`: hooks, environment overrides, MCP ... refuse a worker |
| 1 | Unverified Codex sources refuse a worker | ignoring `codexWorkerSourcesRefusal` | `delegation-posture.test.ts`: a Codex worker refuses hooks ... |
| 1 | The made worktree is rechecked before a port | ignoring the hub's drift check | `interactive-subagents.test.ts`: a made worktree that differs from its commit is refused before a port |
| 1 | The worker daemon checks its actual sources against the hub's digest | ignoring the digest comparison in `verifyWorkerLaunch` | `delegated-session.test.ts`: remi's own hooks pass; anything added since the hub's check refuses the harness |
| 1 | A worker daemon's refusal reaches the parent as `posture` | `ChildChannel` ignoring the `refused` frame | `subagent-hub.test.ts`: a worker daemon's refusal of its own launch reaches the parent as posture |
| 2 | Revocation joins every tracked worker's fence and counts `unconfirmed` | joining only workers not yet closed (the round-1 code) | `subagent-hub.test.ts`: a revocation joins a concurrent close_agent's fence and counts the unconfirmed |
| 3 | Authority rechecked right before the worktree claim | `makeChildWorktree` skipping `recheck` | `child-checkout.test.ts`: the recheck runs after the read-only steps, right before the claim |
| 3 | Authority rechecked inside the spawn, before `spawn()` | `spawnRemiDaemon` skipping `beforeSpawn` | `delegated-spawn-boundary.test.ts`: a refused last check spawns nothing |
| 4 | Claimed status generation checked at the Enter | checking it at the text only (the round-1 code) | `session-inbox.test.ts`: a status between the text and its Enter refuses the Enter and fences agent input |
| 5 | Same attachment token at both chat writes | dropping the token comparison | `input-events.test.ts`: the attachment is captured before the message waits; an attachment that changes after the text (2 tests) |
| 7 | An in-flight initial task settles on its own | closure marking it `closed` and the loop returning on it (the round-1 code, both halves) | `subagent-hub.test.ts`: an initial task on its way when the worker closes keeps its accepted outcome |

Item 7 has two halves: the fence no longer marks an in-flight task `closed`, and the delivery loop records the send's own outcome. Either alone is backed by the other in this test (reverting only the fence half passed), so both were reverted together.
Item 6 is documentation of a known limit (the Codex idle race), with no guard to revert.

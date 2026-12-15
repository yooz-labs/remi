# M1 revert checks

Each guard was disabled in the source, its test file was run, and the source was restored.
Run on 2026-12-15 with Bun 1.4.5 on macOS (darwin 27.2.0).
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

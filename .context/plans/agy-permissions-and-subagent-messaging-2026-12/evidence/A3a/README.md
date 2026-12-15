# A3a evidence: session runtime split from terminal access

Receipts for card A3a on the epic tip `11c4e05f`.
Paths under the scratch root read `<scratch>`.

## What changed

- `harness/types.ts` declares `SessionRuntime` (live `isRunning` and `childPid`, `close()`), `TerminalHandle` (the session's PTY), `SessionLaunch` (a runtime and an optional terminal) and `RegisteredHarnessSession` (a producer's session without `pty`, plus its launch).
- `session/session-registry.ts`: `ManagedSession` carries `runtime` and an optional `terminal` in place of `pty`.
  `registerSession` takes a `SessionLaunch`; `closeSession` and `shutdown` close the runtime.
  `ptySessionLaunch(pty)` builds a PTY's launch, and `normalizeHarnessSession(produced)` turns a producer's session into the registered one.
- `cli.ts` normalizes each launch once, right after `harness.createSession`, and hands the same object to the per-session map, the browser and file hosts and the registry, so all of them hold one runtime and one terminal.
- Lifecycle and authority read the runtime: the child pid published to live-sessions, keep-awake and usage liveness, the delegated incarnation, the transcript binder's main-session liveness, and the Codex structured-send authority, which now also requires the harness session's runtime to be the registry's.
- Terminal operations narrow to the terminal and refuse or do nothing before any PTY call when it is absent: raw input (`INPUT_NOT_DELIVERED`, before the M1 latch), typed chat (`INPUT_NOT_DELIVERED`, before its inbox turn), a typed answer (`stale`, card kept), a cancel's Esc (card cleared, nothing typed), resize (logged, ignored), Stop's exit input (force-close through the runtime), compaction (`unavailable`), the terminal view, image staging and insertion, and the browser and file tunnels.
  Each captured authority now compares the runtime and the terminal by reference where it compared the PTY.

No producer changed: Claude, Codex and agy still return their PTY, so every production session has a terminal and the narrowed paths behave as before.

## Acceptance

| Command | Result |
| --- | --- |
| Set 1: `session-registry`, `claude-session`, `codex-session`, `agy-launch`, `cli/handlers/`, `tunnel/` | 916 tests, 904 pass, 12 fail (pre-existing, below) |
| Set 2: `cmd-attach`, `attach-client`, `terminal/`, `transcript-binder`, `mcp/delegated-session` | 213 tests, exit 0 |
| Gate test list (`harness/`, `cli/`, `session/`, registry, `terminal/`, `transcript/`, `tunnel/`, `mcp/`, child-env, license) | 4050 tests, 4037 pass, 12 fail (the same pre-existing 12), 1 skip |

The 12 failures are `ClaudeHarness.createSession > secure-only ... through the real Worker and owned APNs`, each a 15-second timeout in the owned Worker listener (`packages/signaling/tests/e2e/worker-listener.ts`).
The first of them fails the same way on the untouched base `11c4e05f` in a scratch worktree; they do not touch the runtime split.

New tests:

- `tests/session-registry.test.ts`, "SessionRegistry runtime and terminal (A3a)": normalization makes one runtime shared with the registry over the same PTY; pre-start registration, then the pid published once the PTY starts; a start failure leaves the runtime stopped and a later close safe; repeated and overlapping close of a real PTY runtime; the exit path closes the session without closing the runtime; a launch without a terminal registers and closes through the real registry once; shutdown closes it; a bare PTY gets a runtime that reads it.
- `tests/harness/claude-session.test.ts`, `tests/harness/codex/codex-session.test.ts`, `tests/harness/agy/agy-launch.test.ts`: the real harness launch normalized and registered before `start()`; the registry holds that runtime; `childPid` is null before start and equals the PTY's after it; exit or forced close; two overlapping closes.
- `tests/cli/handlers/`: a launch with no terminal through the real registry and handlers (`input-events`: raw input, typed chat, typed answer, cancel; `trivial-events`: resize; `session-events-harness`: Stop; `compact-events`: compaction), a stale runtime at compaction, and a stale runtime at the structured send's commit (`structured-question-authority`).
- `tests/helpers/headless-launch.ts`: the no-terminal launch, a runtime with no process that counts its `close()` calls.

## Revert checks

Each guard removed in a scratch worktree at `2b0b1404` (R3 with the reworked test from `b60d52dc`); the named test fails, and passes again with the guard back.

| Removed | Test | Result |
| --- | --- | --- |
| R1: structured send's `harnessSession?.runtime !== session.runtime` | `structured-question-authority.test.ts` | 1 fail (a stale runtime's commit is no longer refused) |
| R2: compaction's runtime and terminal identity | `compact-events.test.ts` "stale runtime" | 1 fail |
| R3: compaction's `harnessSession.terminal === undefined` | `compact-events.test.ts` "without a terminal" | 1 fail |
| R4: raw input's no-terminal refusal moved after the M1 latch | `input-events.test.ts` "before the latch" | 1 fail |
| R5: Stop's `terminal === undefined` force-close | `session-events-harness.test.ts` "without a terminal" | 1 fail |
| R6: the registry building its own runtime instead of the launch's | `session-registry.test.ts` "A3a" | 2 fail |

## Deviations

- `registerSession` also accepts a bare `PTYSession` and builds that PTY's launch itself.
  `scripts/terminal-view-held-proof.ts` (outside Scope) and about 70 test files register a bare PTY; production passes the normalized launch.
  A caller that keeps the launch elsewhere must pass the launch, or the two would hold different runtimes (documented on the method).
- `createNewSession` still returns the terminal, because the wrapper and the resume path use the PTY; every production launch has one.
- The structured send's authority also requires the harness session's runtime to be the registry's, which is always true in production.

## Open seams for A3b

- `HarnessSession.pty` stays required on the producer type; a headless producer needs a producer shape with a runtime and no PTY, and `normalizeHarnessSession` a branch for it.
- `createNewSession` returns `TerminalHandle`, and the wrapper requires it; a headless launch needs that return to become optional and the wrapper to refuse it.
- `cmd-attach` and `attach-client` have no explicit refusal for a session without a terminal; raw input and resize already refuse or do nothing in the daemon.

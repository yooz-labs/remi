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

## Review round 1 (RV-A3a-r1)

Six findings (5 Important, 1 Minor) on `871aba11`, each fixed in its own commit with a regression test.

| Finding | Fix | Commit |
| --- | --- | --- |
| Registry cleanup can affect the wrong launch | `closeSession` captures the session, fences a runtime that reports exit synchronously from inside `close()` (the nested exit does nothing; the outer call closes once under its reason), and rechecks ownership before clearing; `shutdown` captures the session and clears state and attachments only while it is still registered | `dedb7110` |
| Overlapping runtime closes repeat PTY teardown | `ptySessionLaunch`'s runtime shares the close in flight; once settled, a later close reaches `PTYSession.close()`, which returns at once for an exited child | `dedb7110` |
| Delegation identifies a launch by pid and binding | `bindDelegation` pins the harness runtime; the incarnation and the Claude and Codex writer reads resolve through `pinnedLaunch`, which requires both the per-session map and the registry to hold that runtime. Wire format and first-binding adoption unchanged | `e80966c1` |
| Browser-link readiness can carry an old producer | The host captures the registered runtime when the producer goes ready (checked against the harness session's from `bindSession`); `contextFor` returns readiness only while the registry holds that runtime and the leased terminal, and a binding commit does not re-adopt a replacement | `4150f884` |
| Headless guards run after terminal-dependent work | A typed answer is refused right after the held-answer path, before gate retirement and the screen checks (card kept); Stop reads the terminal before asking `promptUp`; the terminal view narrows before `runtimeFor` and the capture context | `fe50f1d2` |
| Structured-send revert check exercises only `decisionCommit()` | A send through `StructuredChatService.handle()` and the real Codex writer, with the harness runtime replaced at the writer's final send boundary | `4dd5177f` |

Tests added: `session-registry.test.ts` (reentrant exit, shutdown overlapping a new registration, one teardown counted on the real PTY, `pinnedLaunch` with a same-pid replacement in the map, the registry and both), `integration/browser-link-composition.test.ts` (same id, same running PTY, another runtime the host was never told of), `input-events.test.ts` and `session-events-harness.test.ts` (headless fixtures whose screen, prompt and retirement callbacks record every call; none runs), `terminal/view-service.test.ts` (signed WSS peer on a headless launch; neither `runtimeFor` nor `contextFor` is read), `structured-question-authority.test.ts` (no `turn/start` reaches the app-server; the result is refused).
`tests/helpers/headless-launch.ts` gained `onClose` and `settle` hooks for the first two registry cases.

Revert checks, each in a scratch worktree at `4dd5177f`: the named test fails with the fix removed and passes with it restored.

| Removed | Test | Reverted | Restored |
| --- | --- | --- | --- |
| R7: `closeSession`'s reentrancy fence and ownership recheck | `session-registry` "reports its exit from inside close" | 1 fail | 1 pass |
| R8: `shutdown`'s ownership check before clearing | `session-registry` "a shutdown still closing" | 1 fail | 1 pass |
| R9: the shared in-flight close | `session-registry` "share one teardown" | 1 fail | 1 pass |
| R10: `pinnedLaunch`'s runtime checks | `session-registry` "a pinned launch" | 1 fail | 1 pass |
| R11: `contextFor`'s launch check | `browser-link-composition` "another runtime over the leased PTY" | 1 fail | 1 pass |
| R12: the typed answer's early no-terminal refusal (back after the screen checks) | `input-events` "reads no screen" | 1 fail | 1 pass |
| R13: Stop's terminal read before `promptUp` | `session-events-harness` "never asks the screen-backed" | 1 fail | 1 pass |
| R14: the view's narrowing before `runtimeFor` and `contextFor` | `view-service` "before its capture context" | 1 fail | 1 pass |
| R15: structured send's `harnessSession?.runtime !== session.runtime` | `structured-question-authority` (send path) | 1 fail | 1 pass |

Gates on `4dd5177f`:

| Command | Result |
| --- | --- |
| `bun run typecheck && bun run lint && typos` | exit 0; lint 0 errors, 52 warnings (pre-existing) |
| `git diff --check` against the epic | exit 0 |
| `git diff --name-only` against the epic | Scope files, tests, fixtures and this evidence only |
| Gate test list | 4056 tests, 4043 pass, 1 skip, 12 fail (the same pre-existing Worker and APNs timeouts) |
| Set 1 | 921 tests, 909 pass, 12 fail (the same 12) |
| Set 2 | 214 tests, 214 pass, exit 0 |
| `integration/browser-link-composition.test.ts` | 31 pass |

The delegation fix is tested at `pinnedLaunch`; the `cli.ts` wiring around it (`bindDelegation`, `delegatedIncarnation`) is module-internal and covered by typecheck and the unchanged `mcp/delegated-session` tests, not by a test that constructs it.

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

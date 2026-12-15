# R4 audit: the `SessionRuntime` / optional terminal split

Card A3 asks for a count of the distinct files the runtime split itself requires on the merged M1/P2 base, and a stop above 10.

## Method

On the epic tip `11c4e05f` (P1, S1, P2 and M1 merged), the smallest step of the split was applied by hand and type-checked:
`HarnessSession.pty` (`harness/types.ts`) and the registry session's `pty` (`session/session-registry.ts`) were made optional, as an ACP session has no terminal.
`bun run typecheck` then reported every reader that has to move to the runtime or narrow to a live terminal.
The change was reverted afterwards; nothing of it is committed.

## Result: 14 production files, over the limit of 10

Files outside `tests/` that stop compiling (error count in parentheses):

1. `cli.ts` (9)
2. `cli/handlers/compact-events.ts` (2)
3. `cli/handlers/input-events.ts` (4)
4. `cli/handlers/session-events.ts` (1)
5. `cli/handlers/structured-chat-events.ts` (2)
6. `cli/handlers/trivial-events.ts` (1)
7. `session/session-registry.ts` (2)
8. `terminal/view-service.ts` (1)
9. `transcript/transcript-binder.ts` (1)
10. `tunnel/browser-link-service.ts` (2)
11. `tunnel/file-download-service.ts` (1)
12. `tunnel/file-download-session-host.ts` (1)
13. `tunnel/image-staging-service.ts` (4)

plus `harness/types.ts` itself, where the split is declared: 14 files under `packages/daemon/src/`.
Twelve test files stop compiling as well (among them `tests/harness/agy/agy-launch.test.ts`, `tests/harness/codex/codex-session.test.ts` and `tests/tunnel/file-download-session-host.test.ts`).

This is a lower bound.
It does not count the explicit terminal refusals the card also asks for (`cli/cmd-attach.ts`, `cli/attach-client.ts`, `cli/handlers/connection-events.ts`), the `SessionRuntime` type and its normalizer at the composition root, or `tunnel/browser-link-session-host.ts`, `tunnel/image-insertion-coordinator.ts` and `mcp/delegated-session.ts`, which reach the PTY through a lease or a dependency getter instead of the session field.

## Disposition

Per the card and `risks.md` R4: the lifecycle migration stops here and goes to the lead as a separate prerequisite card.
M1 stays independent of it.

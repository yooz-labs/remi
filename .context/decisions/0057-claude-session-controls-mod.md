# ADR 0057: Audited session-scoped Claude Code Mod for mid-session model and effort controls

Status: Accepted (owner decision Q1=A, 2026-12-31). Implemented in `packages/daemon/src/harness/claude-controls-mod.ts` and `claude-session.ts`.

## Context

Empirical S0 characterization against installed Claude Code `2.1.358` proved that typing `/model <id>` or `/effort <level>` into Claude's PTY is unsafe:

1. `/model <id>` opens a warm-cache "Switch model?" modal dialog with no OSC 7501 `blocked` signal, so the next pasted prompt's Enter confirms the dialog and drops the user's message.
2. `/model <id>` and `/effort low|medium|high` mutate `~/.claude/settings.json` globally, even under `--setting-sources project` and a `PreModelSwitch` allow hook.

Claude Code supports session-scoped plugin mods loaded via repeatable `--plugin-dir <dir>` flags. S0 and P2 pre-implementation probes confirmed that a small, fixed mod hooking `session.start`, `turn.start`, and `turn.step` can switch both model and effort per turn without PTY injection, without modal dialogs, without mutating `~/.claude/settings.json`, and without affecting running turns or subagents.

## Decision

Remi ships a fixed, audited, session-scoped Claude Code Mod generated per launched Claude session under `<REMI_DIR>/hooks/claude-mod-<sessionId>/` and loaded via `--plugin-dir`.

### Security boundary

1. **Fixed, minimal mod surface:**
   - Manifest layout (verified via `claude plugin validate --json` on `claude 2.1.358`): `.claude-plugin/plugin.json`, `hooks/hooks.json` (`{"modules":["./mod.js"]}`), and `hooks/mod.js`.
   - Registers strictly three hooks: `session.start`, `turn.start`, and `turn.step`.
   - Calls strictly `$.session.model`, `$.config.list`, `$.fs.read`, `$.fs.write`, `$.fs.rename`, and best-effort `$.ui.status`.
   - Zero network hosts, zero environment reads or writes, zero registered commands/tools/agents, zero secrets in `childEnv` (enforced by `pty-child-env-secrets.test.ts`).
   - All `$` invocations are spelled `$.noun.method(...)` directly at the call site to satisfy Claude's static mod validator.
   - Subagents are untouched: both `turn.start` and `turn.step` skip events where `e.agentId !== undefined`.
   - `turn.start` snapshots `control.json` into a bounded `Map` (cap 64 entries) per `turnId`, so an active turn keeps its model and effort until completion.
   - `turn.step` is an `async function*` generator yielding `yield* next(nextEvent)`. When `control.json` sets `clearEffort: true` (for effort-less models), `mod.js` deletes `nextEvent.effort` rather than passing `effort: null` (which Claude `2.1.358` rejects by throwing and skipping the hook).

2. **Private filesystem IPC (`0700`/`0600`) and nonce validation:**
   - The parent hooks directory is checked for ownership and non-symlink directory type, hardened to `0700`, and verified via `(mode & 0o077) === 0`. The session directory `<REMI_DIR>/hooks/claude-mod-<sessionId>/` is likewise created with mode `0700` and verified private; manifest, `mod.js`, `pid`, and `control.json` are written atomically (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`, mode `0600`, `fsync`, `rename`).
   - A 32-byte random nonce (encoded as 64 lowercase hex characters) is generated per session and written into that session's `0600` `mod.js` and `control.json`, and echoed back by the mod in `ready.json` and `observed.json`.
   - Because Claude's `$.fs` exposes `$.fs.rename` but not `$.fs.chmod`, `ready.json` and `observed.json` rely on the enclosing `0700` session directory for permission isolation. The mod writes a temp file via `$.fs.write` and atomically publishes it with `$.fs.rename` (with no non-atomic overwrite fallback). The daemon reads `ready.json` and `observed.json` strictly with `O_RDONLY | O_NOFOLLOW`, `fstat` checks (`isFile()`, `size <= 64 KiB`, `uid === process.getuid()`), and `crypto.timingSafeEqual` nonce comparison.
   - Before any `rmSync` (startup cleanup, stale-PID sweep, or `dispose()`), the daemon verifies via `lstatSync` that the target is a non-symlink directory owned by the current UID, refusing to follow symlinks or remove foreign directories. Stale `claude-mod-*` directories whose recorded PID is dead are swept on creation; `dispose()` stops watchers/timers and removes the verified session directory.

3. **Fail-closed readiness and flag handling:**
   - Any `--bare` or `--safe-mode` flag strictly before `--` (or `CLAUDE_CODE_SAFE_MODE=1`) skips mod creation and omits `--plugin-dir`. User `--plugin-dir` flags are preserved untouched.
   - `canUpdateSessionControls()` remains `false` (and `session_controls_update` / `composerModelSelection: 'thread'` stay omitted from `hello_ack`) until `ready.json` passes nonce and `fstat` validation. Once valid, the daemon pushes a scoped `hello_ack` refresh and `session_list_response` broadcast to attached eligible connections.
   - During an active turn (`appliedOn: 'next_turn'`), `updateSessionControls` writes `control.json` and returns the accepted target in `session_controls_update_result` without optimistically overwriting `session.controls`; Turn 2's `observed.json` and transcript `claudeAnswerControls` publish the confirmed model and effort.

4. **Built-in vs explicit catalog filtering:**
   - `ready.json` `availableModels` contains alias names returned by `$.config.list()`. It filters only the built-in alias fallback catalog (`sonnet`, `opus`, `haiku`), never explicit `[[claude.models]]` full model IDs configured in `config.toml`.

## Known caveats and failure modes

- **Local terminal header/status line display (S0 caveat):** While `turn.step` overrides the model sent to the API (confirmed in `r?.usage?.model`, `observed.json`, and assistant transcript entries), Claude Code's own `$.session.model()`, terminal header, status line, and `Stop` hook continue to report the launch model. Best-effort `$.ui.status(...)` updates the mod status indicator when available.
- **Organization or runtime mod disablement:** If enterprise policy or `disableAllHooks` blocks mods without `--bare`/`--safe-mode`, `ready.json` is never written, so Remi fails closed and keeps the model chip read-only.
- **Harness boundary enforcement:** `harness/claude-controls-mod` is listed in `FORBIDDEN_FILES` and `HARNESS_RUNTIME` in `packages/daemon/tests/harness/harness-boundary.test.ts` so neutral daemon modules cannot import it.

## Evidence

- S0 characterization receipts (`.context/plans/session-controls-2026-12/evidence/S0/model-control-characterization.md`) and pre-implementation empirical probes recorded for PR #2089 against installed `claude 2.1.358` in isolated temp homes with a loopback fake Anthropic Messages API server: verified manifest layout via `claude plugin validate --json` (`success: true`, `breaksPromptCache: false`, zero hosts/env), `$.fs.rename` present, `$.fs.chmod` absent, `$.ui.status` non-throwing, alias (`sonnet`/`opus`/`haiku`) and full-ID resolution in `turn.step`, all 5 effort levels (`low`, `medium`, `high`, `xhigh`, `max`) across `claude-sonnet-5-6`/`claude-opus-5-6`/`claude-haiku-5-5`, and `delete nextEvent.effort` avoiding `effort: null` hook rejection while letting Claude omit `output_config.effort` for effort-less models (`claude-haiku-4-5-20251001`).
- Unit and integration tests in `packages/daemon/tests/harness/claude-controls-mod.test.ts`, `packages/daemon/tests/cli/session-controls-update-events.test.ts`, and `packages/daemon/tests/remote/relay-session-controls-update.test.ts`.

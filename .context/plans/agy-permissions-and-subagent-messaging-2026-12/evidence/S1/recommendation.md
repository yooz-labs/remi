# Card S1 Recommendation: Interactive Messaging Characterization (`CP-MSG`)

Live binaries verified on 2026-12-14 in isolated `/WORK_TMP/s1-probe-*` directories (zero mutation of global configs):
- `agy` `1.5.31` (`Antigravity ACP Server 1.5.31`, plus `--input-format stream-json --output-format stream-json`)
- `claude` `2.1.347` (`-p --input-format stream-json --output-format stream-json --verbose`)

## 1. Verified Probe Findings

### Probe A: `agy 1.5.31` (`agy acp --stdio`)
- **Lifecycle and runtime config:** `initialize` (`protocolVersion: 1`) advertises `loadSession`, `sessionCapabilities` (`resume`, `close`, `load`, `list`, `additionalDirectories`, `fork`), `promptCapabilities`, and `_meta.antigravity.turnUsage: true`. `session/new` succeeds in untrusted folders without a trust prompt. `session/set_mode` (`accept-edits`, `default`) and `session/set_config_option` (`model`, `thought_level`, `mode`) work live and emit `current_mode_update` / `config_option_update`. `session/cancel` aborts in-flight `run_command` cleanly (`stopReason: "cancelled"`) and leaves the session healthy for subsequent turns. `session/load` restores history in a fresh ACP process (15 replayed frames). `--process-per-session` spawns an isolated `agy acp --worker` on `session/new` and reaps it on `session/close`.
- **Mid-turn steering (1.5.28 bug still present):** `session/steer` returns `-32601 Method not found`. Sending a second `session/prompt` while `sleep 4 && echo CMD_A2_DONE` is `in_progress` immediately settles Turn 1 (`stopReason: "end_turn"`, 4ms later) while the command keeps running and merges into Turn 2's output (`CMD_A2_DONE` + `MIDTURN_STEER_A2`).
- **`ask_question` (1.5.28 quirk still present):** No JSON-RPC callback. ACP emits `tool_call`/`tool_call_update` (`status: "pending"`) plus formatted text, immediately returns `stopReason: "end_turn"`, and consumes the next `session/prompt` to resolve `ask_question` (`status: "completed"`).
- **Permissions and hooks:** `.agents/hooks.json` still executes under ACP in untrusted workspaces (2x per event across symlink `/tmp` and realpath `/private/tmp`), and forwards `REMI_AGY_INSTANCE_ID` to every hook subprocess. Under user `settings.json` (`toolPermission: "always-proceed"` + `permissions.ask: ["command(git clean)"]`), `uname -s` and `write_file` auto-ran in `default` mode, while `git clean -n` emitted `session/request_permission` (`allow_once`/`reject_once`) in both `default` and `--dangerously-skip-permissions`. Still no PTY (`remi attach` impossible) and no CLI `--model`/`--mode`/`--effort`/`--settings` flags.

### Probe B: `agy 1.5.31` (`--input-format stream-json --output-format stream-json`)
- **Framing and persistence:** Bare `-p` consumes `--input-format` as its prompt (`exit 2`); omit `-p`. Input NDJSON requires `{"event":"user","message":{"role":"user","content":"..."}}` (not Claude's `type: "user"`). Process stays alive across 4 turns, exits 0 on EOF, supports `--resume <conversation_id>`, runs `.agents/hooks.json` (1x per event) with `REMI_AGY_INSTANCE_ID`, and accepts `--model`/`--mode`/`--effort`/`--settings`.
- **Mid-turn input (clean FIFO):** Writing Turn 2 on stdin while Turn 1's `sleep 4` is `ACTIVE` queues cleanly without premature settlement; Turn 1 finishes `B2B_CMD_DONE` (`num_turns: 1`), then Turn 2 runs (`B2B_SECOND_TURN_QUEUED`, `num_turns: 2`).
- **Permissions and `ask_question` blockers:** No interactive permission or question callback on stdio. `ask_question` is auto-skipped with empty `A1: `. Under `toolPermission: "strict"`, `write_file` is auto-denied (`result.denied_actions`), even when a `PreToolUse` hook returns `{"decision":"allow"}` (`file_created: false`), because `PreToolUse` runs before `agy`'s policy and cannot override `strict`. No `session/cancel` RPC and no PTY.

### Probe C: `claude 2.1.347` (`-p --input-format stream-json --output-format stream-json --verbose`)
- **Persistence and hooks:** Stays alive across multiple turns (`{"type":"user","message":{"role":"user","content":"..."}}`). `PermissionRequest`, `PreToolUse`, and `Stop` hooks fire; a `PermissionRequest` `allow` decision allows `Write` under `--permission-mode manual`.
- **`AskUserQuestion` and `--permission-prompt-tool stdio`:** Without `--permission-prompt-tool stdio`, `AskUserQuestion` is omitted from Claude's tool list (`has_AskUserQuestion_tool: false`). With `--permission-prompt-tool stdio` (live on `2.1.347`), both hooks and `control_request` (`subtype: "can_use_tool"`) work for `Write` and `AskUserQuestion`, accepting `control_response` (`behavior: "allow"`, `updatedInput: {..., answers}`).
- **Mid-turn input:** A second stdin message during Bash `sleep 4` steers directly into the active turn (`C3_MIDTURN_MSG` + `C3_CMD_DONE` in Turn 0's single `result`). Headless only (no PTY, no `remi attach`).

### Probe D: `agy 1.5.31` `settings.json` Modes
- **`toolPermission` valid values (4):** `"always-proceed"`, `"request-review"`, `"strict"`, `"proceed-in-sandbox"`. Rejected (`exit 1`): `"ask"`, `"auto"`, `"default"`, `"accept-edits"`, `"plan"`, `"bypass"`, `"turbo"`.
- **Other accepted keys:** `agentMode` (`"auto"`, `"accept-edits"`, `"plan"`; rejects `"default"`), `allowNonWorkspaceAccess`, `model`, `permissions` (`allow`/`ask`/`deny`). Rejected: `mode`, `defaultMode`, `permissionMode`, `sandbox`, `autoReview`, `effort`, `thoughtLevel`, `reasoningEffort`, `hooks`.
- **Precedence:** `--dangerously-skip-permissions` overrides `toolPermission: "strict"` to `init.permission_mode = "always-proceed"` in `stream-json`. `--mode` sets cycle mode (`SetCycleMode`) orthogonally without altering `toolPermission`.

## 2. Comparison Matrix

| Criterion | `agy acp --stdio` (idle-gated) | `agy stream-json` | `claude` PTY + hooks | `claude stream-json` + stdio |
| --- | --- | --- | --- | --- |
| Multi-turn messaging | Clean (`session/prompt`, `session/load`) | Clean (`event: user`, `--resume`) | Clean (idle-gated `user_input`) | Clean (`type: user`) |
| Mid-turn input | Broken (premature `end_turn`); must idle-gate | Clean FIFO queue | Idle-gated (`refused(busy)`) | True mid-turn steer |
| Interactive permissions | Native `session/request_permission` | Broken in `strict` (auto-denies) | Existing `PermissionRequest` hold | `control_request` (`can_use_tool`) |
| `ask_question` / `AskUserQuestion` | Track `pending` tool call + next prompt | Auto-skipped (`A1: `) | Existing `updatedInput` hold | `control_request` (`updatedInput`) |
| Cancel / interrupt | Native `session/cancel` | Signal only | Existing PTY / Escape | Signal / control protocol |
| Local TUI / `remi attach` | None (`SessionRuntime` split) | None (`SessionRuntime` split) | Full native PTY preserved | None (`SessionRuntime` split) |

## 3. `CP-MSG` Go / No-Go Recommendations

1. **`A3` (`agy` remote chat backend): GO with idle-gated `agy acp --stdio` (`--backend acp`); NO-GO on `agy stream-json` as primary.**
   - `agy stream-json` cannot satisfy Remi's human-approval or `ask_question` invariants (auto-denies under `strict` even with `PreToolUse` `allow`, skips `ask_question`, lacks `session/cancel`).
   - `agy acp --stdio` gives native `session/request_permission`, `session/cancel`, `session/load`, live `session/set_mode` / `session/set_config_option`, and `--process-per-session` isolation.
   - **Mandatory `A3` guardrails:** (a) strictly idle-gate `session/prompt` in `SessionInbox` (`refused(busy)` while a prompt RPC is in flight to avoid the 1.5.31 premature `end_turn` bug); (b) track pending `ask_question` (`tool_call` `status: "pending"` -> `completed`) so Remi renders a question card, blocks autonomous agent messages (`refused(prompt_up)`), and routes only the human answer as the resolving `session/prompt`; (c) do not install held `.agents/hooks.json` entries for ACP sessions (keep `REMI_AGY_INSTANCE_ID` isolation for sibling PTY sessions); (d) keep `remi agy` PTY + hooks as the local default and split `SessionRuntime` from optional `terminal?` for headless ACP sessions.
   - `agy stream-json` remains viable only as a narrow fallback for fully autonomous (`always-proceed` / skip-permissions) fire-and-forget workers.

2. **`M1` (Claude subagent workers): GO with idle-gated guarded PTY (`idle && !hasOpenHookPrompt()`); NO-GO on `claude stream-json` for v1.**
   - Although `claude 2.1.347` `stream-json` + `--permission-prompt-tool stdio` works technically (including mid-turn steering and `AskUserQuestion`), it drops the PTY (`remi attach` impossible) and requires building a parallel `SessionRuntime` + stdio `control_request` driver.
   - Existing Claude PTY + `HookEventBridge` already provides guarded `user_input`, held `PermissionRequest`/`AskUserQuestion`, and `remi attach` with zero transport churn in `M1`. Revisit `claude stream-json` only if headless mid-turn steering becomes a hard requirement.

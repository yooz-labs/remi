# Installed agent terminals: what the unified composer can rely on

This is a record of what the installed command-line interfaces (CLIs) did on one Mac on one evening.
It describes the CLIs, not Remi: nothing here is a shipped Remi behavior.

| Item | Value |
| --- | --- |
| Date | 2026-12-22, 23:00 to 23:21 Pacific time |
| macOS | 27.3 (26C62), Apple Silicon |
| Antigravity (`agy`) | 1.6.3, model Gemini Neon at low effort |
| Claude Code | 2.1.357, model Haiku 5.5, `--permission-mode default`; Claude itself switched to Sonnet 5.6 while in plan mode |
| Codex | CLI 0.179.0; the shared app-server it started reported 0.177.4 |
| OpenCode | not installed |
| `agy` turns | 20 of 20 |
| Claude Code turns | 11 of 12, one of them `/compact` |
| Codex turns | 4 of 4, one of them sent to the wrong thread by the probe (see E9) |
| Not tested | the full-screen renderer of `agy`; a permission prompt in Claude's fullscreen renderer; a server submit to `agy` with no `PreToolUse` hook installed; subagents; other models; Linux |

The versions and the SHA-256 of all three executables were the same before and after the probes.

**How it was run.**
Each CLI ran as its real interactive program under the repository's `PTYSession`, at 120 by 40, with `TERM=xterm-256color`, in new empty Git repositories.
No print mode was used.
Probe hooks and session-only settings were confined to those folders and processes.
Every permission, question and plan dialog was dismissed with Escape.
Enter confirmed only the folder-trust dialogs, and it opened `/model` from the message box.

**Receipts** are under `/tmp/remi-u0/receipts/`, which is private scratch kept until checkpoint CP0-PROBE is done.
A folder name below means that folder's `pty.raw`, `chunks.txt` and `events.jsonl`.
Times are milliseconds.

## A signal the rows share: OSC 7501

All three CLIs report their own state in the terminal stream with operating system command (OSC) 7501.
The report is structured text, not screen text:

```text
ESC ] 7501 ; state=blocked:kind=permission:app=antigravity:title=...:msg=...
ESC ] 7501 ; state=blocked:app=claude-code:kind=question:msg=...
```

- Observed states: `idle`, `working`, `done`, `blocked` with kind `permission`, `question` or `auth`, and `clear`. `title` and `msg` are base64 and can hold conversation text.
- Claude Code and `agy` first ask the terminal with `OSC 7501 ; ?`. With no answer, `agy` sent no report (`agy-13-osc-unanswered`), and neither did Claude Code (`claude-01-inline`).
- The probe answered with the reply string found in the owner's Ghostty 1.4.0 executable. `agy` can also be forced with `AGY_CLI_OSC7501=on`, which most `agy` runs used; `agy-12-osc-negotiated` shows that the answer alone is enough.
- Remi's daemon does not read OSC 7501 today: a search of `packages/daemon/src` found no use of it.

## Rows

### E1

**Does `agy` have a local server that can submit a turn?**

Verdict: refuted

Receipts: `agy-01-default`, `e1-readback.txt`.

There is a server, and it can submit a turn, but part (e) fails.
`agy server` (start, status, stop, restart, run) manages an optional shared server, and its help names no submit command.
`agy server status` reported `inactive`.
Separately, every interactive `agy` process opens its own HTTP listener, and that is what was tested.
Its calls are internal and undocumented; the request fields were read from the executable's embedded schema.

| Part | Result | Observation |
| --- | --- | --- |
| (a) this machine only | yes | one listener, on `127.0.0.1` |
| (b) needs a secret | yes | 401 `missing CSRF token` without it and 401 `invalid CSRF token` with a wrong one; the secret is per process, in a file only the owner can read |
| (c) joins the live conversation | yes | `SendUserCascadeMessage` returned in 5 ms; `PreInvocation` followed in the same conversation, and the terminal drew the message and the answer |
| (d) does not decide an open prompt | yes | the permission prompt was unchanged 3 seconds after a submit, and the command did not run |
| (e) returns an id for the accepted turn | **no** | the reply was `{}` every time, whether the turn started or was held |
| (f) never starts a held turn on its own, or it can be canceled by id | only with extra calls | see below |

For part (f), a submit during an open prompt was **held**, not refused and not started.
The reply was the same `{}` as for a submit that starts at once, so the caller cannot tell the two apart.

- One held message survived the Escape that ended the turn. It did not start a turn while the session was idle; about 14 seconds later it was delivered **together with the next message typed in the terminal**.
- A held message can be canceled: `StreamAgentStateUpdates` lists it with an id in `pendingAgentMessages`, and `DeleteAgentMessage` with that id removed it. The other held message of that run stayed until it was deleted the same way. Neither ever ran.
- The caller may send its own `clientMessageId`. It appears on the conversation step afterwards, so a caller can find its turn, but only by asking again.

The status call is `GetAllCascadeTrajectories`, per conversation:

| State | `status` | `waitingSteps` |
| --- | --- | --- |
| idle | `CASCADE_RUN_STATUS_IDLE` | empty |
| running | `CASCADE_RUN_STATUS_RUNNING` | empty |
| waiting | `CASCADE_RUN_STATUS_RUNNING` | the step, with `requestedInteraction` `permission` or `askQuestion` |

**A risk for any later use.**
A message typed in the terminal carries the session's permission settings; a minimal server submit does not (`permissionConfig` is `true` against `false` in `e1-readback.txt`).
The one command requested through a minimal submit still prompted, but the probe's hook had answered `ask`.
Whether it would prompt with no hook was not tested.

### E2

**When does `agy` change `?2004` and `?1049`?**

Verdict: confirmed

Receipts: `agy-01-default` (trust to turns), `agy-04-accept` and `agy-06-default` (dialogs), `agy-10-exit` (exit).

| Moment | Time | `?2004` | `?1049` | `?25` (cursor) |
| --- | --- | --- | --- | --- |
| startup | 336 | on | on | hidden |
| trust dialog | 369 | stays on | stays on | stays hidden |
| trust confirmed, idle message box | 13,219 | stays on | off | shown |
| turn running | 57,945 | no change | no change | no change |
| permission or question dialog | 184,487 | no change | no change | hidden |
| dialog dismissed | 209,349 | no change | no change | shown |
| `/exit` (`agy-10-exit`) | 4,917 | off | no change | no change |

`?2004h` is on at the idle message box, and also during every dialog.
In a folder that is already trusted, the alternate screen lasted 42 ms to 1.3 seconds at startup.

### E3

**What does each `PreToolUse` answer do in the interactive terminal?**

Verdict: confirmed

Receipts: `agy-01-default` to `agy-07-default-nohook`, `agy-hook-latency.txt`.

For `run_command`, `write_file` and `edit_file`, `ask` and exit 1 never added a prompt.
"Prompt" means that `agy`'s own dialog appeared.

| Mode | `ask` | exit 1 | no hook |
| --- | --- | --- | --- |
| default ("request review") | command: prompt; write: prompt | command: prompt | command: prompt; write: prompt |
| `accept-edits` | write and edit: none; command: prompt | write and edit: none | write and edit: none; command: prompt |
| `auto` | none in 12 calls | none in 12 calls | not run, because nothing prompted with the hook |
| permissions skipped | none in 12 calls | none in 12 calls | not run, for the same reason |

`PostToolUse`:

| Call | `PostToolUse` follows |
| --- | --- |
| allowed | yes |
| denied by the hook | no |
| permission prompt dismissed with Escape | no, and `Stop` does not follow either |
| question dismissed with Escape | yes, and the turn continues |

**Time added.**
Over 20 calls that `agy` ran in parallel, the median from the start of the step to the hook's answer was 75 ms in one session and 44 ms in another (range 18 to 114).
Outside `agy`, 20 runs in sequence took a median of 49 ms for the probe's `curl` hook and 63 ms for Remi's own bridge script under Bun.

Four facts that go beyond the question:

- **`ask` is not neutral for other tools.** In `auto` mode, `ask` for `ask_question` produced an extra prompt, "Grant requested permission? tool:ask_question". With permissions skipped, `ask` for `ask_question` left the question waiting with no dialog drawn for 37 seconds. `allow` showed the question normally in the two sessions that used it. A matcher must stay limited to the three tools.
- **`allow` does not approve a command in default mode.** The hook answered `allow` for `sleep 14` and `agy` still prompted (one observation). `AgyDecisions` returns `{"decision":"allow"}` for a phone Yes, so that path needs its own check on 1.6.3.
- **`auto` is now the default mode.** A session with no mode starts in `auto`.
- **`--mode default` did not select the default mode.** The flag was accepted and the session reported `auto` (`agy-00-mode-default-flag`). The setting `"agentMode": ""` does select it.

### E4

**Does a bracketed paste arrive whole in `agy`, and does only the carriage return submit it?**

Verdict: confirmed

Receipt: `agy-01-default`.

- Three lines were pasted and left for 3 seconds: no hook fired. The carriage return then started one turn.
- Three other lines with quotes and non-ASCII characters were followed by a carriage return after 50 ms: one turn. `PreInvocation` arrived 64 ms after the carriage return.
- `lastUserInput` in `PreInvocation` was exact, except that a tab became four spaces.
- When an older held message was delivered with the paste (see E1), the first `PreInvocation` of that turn still carried the **previous** turn's text. Matching on text alone can therefore miss.

First characters, pasted and not submitted:

| Pasted | Effect in `agy` |
| --- | --- |
| `/` | opens the command list, with the first command selected |
| `/` followed by words | plain text, no list |
| `@` | opens the file list |
| `@"/path with spaces/x.png" text` | plain text, no list |
| `!` | stays in the box; `agy`'s own tip says a leading `!` runs a shell command |
| `#` | plain text |

### E5

**Which `SessionStart` hook type does Claude Code run?**

Verdict: confirmed

Receipts: `claude-01-inline` to `claude-06-resume-full`.

A `command` hook ran every time.
An `http` hook registered next to it never ran, while `http` hooks for other events did.
Observed `source` values: `startup`, `resume`, `clear` and `compact`.

| Start | Renderer | `SessionStart` relative to `?2004h` |
| --- | --- | --- |
| new, folder trusted earlier | inline | 114 ms after |
| new, just after the trust dialog | inline | 139 ms after |
| resume | inline | 329 ms after |
| new, folder trusted earlier | fullscreen | 833 ms **before** |
| new, just after the trust dialog | fullscreen | 1,009 ms **before** |
| resume | fullscreen | 185 ms **before** |

The order depends on the renderer, so neither signal implies the other.
The trust dialog also turns `?2004h` on, and `SessionStart` runs only after trust is confirmed.

### E6

**Does Claude Code receive a paste whole in both renderers?**

Verdict: confirmed

Receipts: `claude-03-inline`, `claude-04-full`.

| Moment | Inline | Fullscreen |
| --- | --- | --- |
| startup | `?2004h`; no `?1049` | `?2004h`, then `?1049h` 30 ms later |
| trust dialog | `?2004h` on; off and on again after it | the same, without `?1049` |
| running, any dialog | `?2004` never turned off | the same |
| each paste, and some keys | `?2004h` sent again | `?2004h` and the mouse modes sent again |
| `/exit` | `?2004l` | `?1049l` and `?2004l` |

- Three lines, then a carriage return after 50 ms: one turn in each renderer. `UserPromptSubmit` carried the full text, except that a tab became four spaces.
- 31 lines (735 characters), which the screen collapsed: `prompt` carried every line in both renderers. **Claude Code wrapped the text** in `<pasted_content id="...">` and `</pasted_content id="...">`, 58 characters in all. The three-line paste was not wrapped. The size at which wrapping starts was not measured.

The wrapper means that a long message from a phone would reach the model marked as pasted material, not as the person's own words.
It also means that an exact text comparison fails for long messages.

First characters, pasted and not submitted, the same in both renderers:

| Pasted | Effect in Claude Code |
| --- | --- |
| `/` | opens the command list |
| `/` followed by words | plain text, no list |
| `@` | opens the file and agent list |
| `@"/path with spaces/x.png" text` | plain text, no list |
| `!` | **switches the box to shell mode**, also when text follows, so Enter would run it as a command |
| `#` | plain text |

### E7

**What is the first positive signal that a turn ended after Escape?**

Verdict: confirmed, OSC 7501 `state=idle` after 57 ms, no hook in 111 seconds (claude)
Verdict: confirmed, OSC 7501 `state=idle` after 60 ms, no hook in 132 seconds (agy)

Receipts: `claude-03-inline`, `agy-05-accept-nohook`.

- In both CLIs the answer was streaming when Escape was sent. No registered hook fired afterwards: no `Stop`, no `PostInvocation` and no `Notification`.
- Claude Code, Escape 5 seconds after submitting and before any answer text appeared: also no hook, OSC 7501 `idle` after 63 ms, and Claude **put the message back into the message box** as a draft.
- Escape on a Claude Code permission, question or plan dialog closed the held `PermissionRequest` connection after 52 to 54 ms, and OSC 7501 `idle` followed. There was no `Stop`.
- Escape on an `agy` permission prompt ends the whole turn, with no hook. The server's status changes to idle with the reason `USER_CANCELED`.

### E8

**Who owns the keyboard while a dialog is open?**

Verdict: confirmed, by the paste into a command prompt, a trust dialog and a question (claude, paste)
Verdict: confirmed, with the trust dialog resting on the hidden cursor alone (claude, enter)
Verdict: confirmed, by the paste into a command prompt, a trust dialog and a question (agy, paste)
Verdict: confirmed, if the tool matcher is always installed and OSC 7501 is on (agy, enter)

Receipts: `e8-leads.txt`, `cursor-hidden.txt`, and the folder in each line below.

Lead time is measured to the terminal read that holds the dialog's first text.
"Same read" means that the signal and the dialog arrived together, with the signal's bytes first.

| CLI and dialog | Folder | Signals Remi could read, with lead time |
| --- | --- | --- |
| `agy`, trust | `agy-01-default` | cursor hidden 33 ms; OSC 7501 `blocked:auth` 33 ms, then `blocked:permission` in the same read |
| `agy`, permission for a command | `agy-01-default`, `agy-04-accept` | `PreToolUse` 21 and 16 ms; OSC 7501 and hidden cursor in the same read |
| `agy`, permission for a file write | `agy-06-default` | `PreToolUse` 20 ms; OSC 7501 and hidden cursor in the same read |
| `agy`, permission to use a tool | `agy-03-auto` | `PreToolUse` 16 ms; OSC 7501 and hidden cursor in the same read |
| `agy`, permission, **no** `PreToolUse` hook | `agy-05-accept-nohook` | none earlier; OSC 7501 and hidden cursor in the same read |
| `agy`, question | `agy-04-accept`, `agy-09-skip-allow` | `PreToolUse` 18 and 13 ms; OSC 7501 `blocked:question` and hidden cursor in the same read |
| `agy`, plan | `agy-08-plan` | no dialog opened: the turn ended, the message box stayed active and asked for a reply; OSC 7501 `blocked:permission` marked it |
| `agy`, `/model` picker | `agy-06-default` | local typing 11,444 ms and local Enter 20 ms; hidden cursor in the same read; OSC 7501 stayed `idle` |
| Claude, trust | `claude-07-trust`, `claude-01-inline` | cursor hidden 3 and 52 ms; `SessionStart` had not run; OSC 7501 `blocked` came 12 ms **after** the dialog |
| Claude, permission for a command | `claude-03-inline` | `PreToolUse` 47 ms; held `PermissionRequest` 4 ms; OSC 7501 2 ms |
| Claude, question | `claude-04-full` | `PreToolUse` 19 ms; held `PermissionRequest` 12 ms; OSC 7501 6 ms |
| Claude, plan | `claude-04-full` | `PreToolUse` 18 ms; held `PermissionRequest` 14 ms; OSC 7501 10 ms |
| Claude, `/model` picker | `claude-04-full`, `claude-08-picker-inline` | local typing 1,332 and 1,181 ms; hidden cursor in the same burst; OSC 7501 stayed `idle` |

Which dialogs a local keystroke opened: only the two pickers.
Neither CLI showed a separate mode prompt.

**Private modes.**
Opening a dialog never changed 2004, 1049 or 1004 in either CLI, apart from startup.
Only 25, the cursor, changed.
`agy` hid the cursor only at startup and while a dialog was drawn.
Claude Code hides and shows the cursor on every redraw, so a single `?25l` means nothing.
The cursor *staying* hidden does: across 868 other hide and show pairs the longest was 20 ms, and every longer period was startup, a trust dialog, a dialog or a picker (`cursor-hidden.txt`).

**The `(claude, enter)` verdict depends on one reading.**
For the trust dialog, the only positive signal that came first is the cursor staying hidden.
If the lead does not accept that as "a mode change that happens for no other reason", this verdict is refuted, by the trust dialog only.
A rule that waits for `SessionStart` before the first Enter would also cover it.

**What the paste did.**

| Dialog | Effect of pasting one harmless line and waiting |
| --- | --- |
| `agy`, permission | nothing was drawn and the text was lost |
| `agy`, trust and question | the same |
| Claude, trust | nothing changed |
| Claude, permission | the text went into a message box under the dialog ("Send or clear your message to answer"), the cursor came back, and the text stayed there as a draft after Escape |
| Claude, question | the selection moved to the free-text answer and the text filled it, so **an Enter would have sent it as the answer** |

After the paste into Claude's permission prompt the cursor was visible while the prompt was still open.
The held `PermissionRequest` was then the signal that remained.

**One state with no dialog on screen.**
In `agy-02-skip`, after `ask` for `ask_question`, `agy`'s server reported a waiting question for 37 seconds while nothing was drawn, the cursor was visible and OSC 7501 said `working`.
`PreToolUse` with no `PostToolUse` was the only signal among the hooks and modes.

### E9

**Which input item carries a local image in the Codex app-server?**

Verdict: confirmed

Receipts: `codex-frames.jsonl`, `codex-01`.

From `codex app-server generate-json-schema` (0.179.0), `UserInput` has this member:

```json
{ "type": "localImage", "path": "/absolute/path.png", "detail": "auto | low | high | original | null" }
```

`type` and `path` are required, and `detail` is optional.
`turn/start` and `turn/steer` take the same `input` list.

- `turn/start` with one text item and one `localImage` was accepted. The live terminal drew `[Image #1]` and the prompt, and the answer was "Magenta", which was right. The path contained a space.
- `turn/steer` with `expectedTurnId` and a second image was **accepted** during a running command, and returned the turn's id. The final answer was "Green", which was right.
- The live calls went to app-server 0.177.4, because that is the version the 0.179.0 CLI started. The schema came from 0.179.0.
- The app-server had two loaded threads for the same folder: the terminal's own, and an empty one marked `ephemeral`. The probe's first image turn went to the wrong one and never appeared in the terminal. The folder alone does not identify the terminal's thread.

### E10

**Does a quoted image path inside a paste reach the model?**

Verdict: confirmed (claude)
Verdict: confirmed (agy)

Receipts: `claude-04-full`, `agy-04-accept`.

A generated solid magenta PNG was referenced as `@"/tmp/.../img dir/image one.png"` inside a bracketed paste, followed by a carriage return after 50 ms.
Both CLIs submitted on that one carriage return, no file list opened, and both answered "Magenta".

- Claude Code read the file while submitting. No tool hook fired. This ran in the fullscreen renderer.
- `agy` read the file with its `read_file` tool, seen as a `PostToolUse`. The image was outside the workspace, and the owner's settings allow such reads (`allowNonWorkspaceAccess`), so another configuration may prompt.
- Only one PNG per CLI was tested, so other formats, several images and a deleted file are open.

### E11

**Is OpenCode installed?**

Verdict: confirmed, not installed

`command -v opencode` found nothing, so there is no version or help text to record.
It was not installed for this card.

## What this does not show

- **A paste and an Enter cannot be atomic with a dialog.** Remi can check a signal and then write Enter, but the CLI can open a dialog between the two. The lead times above are 2 to 47 ms for hooks and OSC 7501, and zero where both came in the same read. No check closes that gap.
- **A dialog kind that nobody opened is not covered.** Examples are sign-in, rate limits, updates, Model Context Protocol (MCP) requests, surveys, agent views and pickers opened by a shortcut key instead of typed text.
- **Most dialogs were opened once or twice.** The lead times are single observations on a machine that was also running other work, not guarantees.
- **OSC 7501 says nothing about pickers.** Both CLIs kept reporting `idle` with `/model` open. It is also missing when the terminal does not answer the query and nothing forces it.
- **A working paste is not permission to press Enter.** `?2004h` was on during every dialog.
- **Signals from hooks need hooks.** With no matcher for a tool, `agy` gives no earlier warning of its prompt.
- **Versions move.** `agy` 1.6.3, Claude Code 2.1.357 and Codex 0.179.0 were tested. `agy`'s server calls are internal and can change without notice.
- **No Remi path was tested.** These are writes by a probe, not by the daemon, a relay or an app.

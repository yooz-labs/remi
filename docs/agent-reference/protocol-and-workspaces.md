# Remi reference: protocol, decision object and workspaces

Moved verbatim out of `AGENTS.md` to keep it under the instruction-size limit; `AGENTS.md` keeps the summary and the standing invariants. Section headings use level two under this title.

## Protocol version and capabilities (#1237, ADR 0035)

Every `hello_ack` carries `protocolVersion` (`PROTOCOL_VERSION` in `@remi/shared`, now 1; `createHelloAck` stamps it, so no path omits it) and `capabilities`, the daemon's `DAEMON_CAPABILITIES` (`cli/capabilities.ts`) on the connection ack and both resume acks, with `HUB_CAPABILITIES` (`session_actions_relay`, `session_controls`, `profile_status`, `terminal_view_relay`, `terminal_view_styled`, `terminal_view_history`, `composer_clear`, and `chat_media`) added when running as the hub (`serveMode`) (`hello-ack-sources.test.ts` fails a new ack path that omits them; the bare `Connection`'s ack, which production never sends, lists none).
The version changes only on a breaking change; an additive change never changes it. `protocol-fixtures-additive.test.ts` holds five messages to that; for the rest it is a review rule, and a breaking change raises `PROTOCOL_VERSION` by hand.
A capability names an additive feature a client cannot see in the messages themselves (a request field an older daemon would ignore); it is added by the change that ships the feature, documented in `PROTOCOL_CAPABILITIES`, and a test refuses an undocumented one.
It lists `workspaces` (#1236), `session_profiles` (#1749), `profile_usage` (#1750), `subagent_board`, and `unified_composer` (ADR 0053) on every process, `profile_status` (#1749 phase 2b) on the hub only (session daemons answer `profile_status_request`, `profile_check_request`, `profile_settings_request`, and `profile_guide_request` with `UNKNOWN_MESSAGE`), `chat_acceptance` (#1818: `user_input_result`, see "A sent chat message is confirmed" in [questions-and-notifications.md](questions-and-notifications.md)) while a Claude session with a hook server is attached, `terminal_view` conditionally on an attached signed Direct WSS, signed Direct WS from Tailscale or loopback, or verified Relay child when `[daemon.panes].terminal_view = true` and the session owns a live capture, `chat_media` (ADR 0054) on the hub and, on a Claude session, for a signed device on public TLS or loopback, a verified Relay child, and any loopback peer while authentication is off, and `session_compaction` and `handoff_brief` on eligible attached sessions (see below). If no completion is confirmed within 60 seconds, its outcome is unknown (`not_confirmed`). A client asks to receive chat acceptance results with the optional `hello.clientCapabilities` list (additive; absent means none; a hub's `ChildProxy` forwards its end client's list to the child). Everything before #1237 is the baseline of version 1, and an ack without the fields is from an older daemon (golden `hello_ack_legacy`).
Without `terminal_view`, a session-bearing ack may carry `terminalUnavailable` (`off`, `not_captured`, `no_terminal`, `no_place`): why nobody can see that session's terminal. It is additive; a client reads an unknown name as absent (golden `hello_ack_terminal_unavailable`).
Clients decide with `hubSupport(ack, needs)`, never by comparing `daemonVersion`; an ack without a version counts as version 1, and the versions must match exactly. The remote CLI checks `session_profiles` before sending an explicit profile; native clients also use capability checks.
`serverVersion` is a constant (`'1.0.0'` on the daemon's acks, `'0.1.0'` from a bare `Connection`), kept because the WebView Mac app's decoder requires it.

### Read-only terminal views (ADR 0047)

On Relay the enrolled device checks its machine ack for `terminal_view_relay`
and its session-bearing ack for `terminal_view`.
The first signals hub routing and the second signals that session's readiness.
The startup setting defaults to off. The session must own a live PTY capture
and have a resolved conversation binding on the current attachment.
The view carries normalized snapshots and has no terminal input or resize.

### The images of a chat history (ADR 0054)

`chat_media_*` announces the images of the attached session's history and serves their bytes.
`packages/shared/src/chat-media.ts` decodes it strictly, with `packages/shared/tests/fixtures/chat-media/vectors.json` for both languages.
`ChatMediaService` (`packages/daemon/src/media/service.ts`) serves it, and `createRelayLanes` (`packages/daemon/src/remote/relay-lanes.ts`) carries it on the relay.

- The family is outside `ProtocolMessageMap`: `deserialize` answers null for it, and who speaks it calls `isChatMediaCandidate` and `decodeChatMediaFrame` first.
- A client puts `chat_media` into the `clientCapabilities` of every hello. On the relay the first one, to the machine, counts: the hub opens the session's socket with the list that it has then.
- On the relay both the hub's ack and the session's must list the capability before a client sends one of these messages.
- A batch ends with `final` or with `chat_media_refused` for its `requestId`. For a history load that refusal has the operation `chat_media_list_request`, and the client loads again.
- On the relay a client must answer each `ping` at once: the next announcement waits for the pong.
- `chat_media_items` comes after `transcript_load_complete`, and later with `requestId: null` for live images. A client shows an item once for each `ref`, because a live one can also be in the batch of a load.
- `busy` is a normal answer. Send the same request again after a short wait.
- One transfer at a time on a relay channel, and one read in flight.

### The composer contract (ADR 0053)

`composer_submit_request` sends a message to a session of any harness, and to Claude and Codex also up to four staged images; `composer_submit_result` says what became of it.
`packages/shared/src/composer.ts` and `ComposerProtocol.swift` decode both strictly and run the same `packages/shared/tests/fixtures/composer/vectors.json`.
`SessionComposerService` (`cli/handlers/composer-events.ts`) serves it.
For next-message model selection (ADR 0056), an attached Unified Composer ack can offer `composerModelSelection`.
Direct takes its mode from that ack, while Relay also requires `"relay"` on the current hub ack.
The verified hub serves the fixed profile's catalog under `session_controls`.
A selected `composer_submit_request` adds `modelSelection: {model, effort?}` to the content counted by the existing sequence.
An `accepted` result with `delivery: "started"` can carry `observedModelSelection` only when the bound agent reports the chosen model for that send.
Antigravity offers `"message"` with the effort embedded in the model ID.


- `unified_composer` means that the daemon speaks the contract. It is listed also by a hub and for a session that takes no message.
- `composer: {input, attachments}` says what a session takes, on each session row and each session-bearing `hello_ack`. On the ack it is also about that connection.
- A client chooses the path with `composerPath(route, hub, session)`. On the relay both the hub's own ack and the session's must list the capability, because an older hub ends the channel at a message type that it does not know.
- `queued` is provisional. One later result with the same request id and sequence settles it. Interactive Claude Code and Antigravity sessions queue text during a turn.
- A code that is not in the lists needs a new capability.

#### Clear the terminal draft (#2008)

`composer_clear_request` carries the standard message id and timestamp, `sessionId`, a clear-specific `seq` starting at one, and the exact `binding`.
`composer_clear_result` echoes the session, sequence and `requestId`.
Its outcome is `cleared`, `refused` with a code, or `uncertain`.
The refusal codes are `busy`, `prompt_up`, `too_soon`, `not_needed`, `unsupported`, and `unavailable`.
The shared vectors are in `packages/shared/tests/fixtures/composer-clear/vectors.json`.
Use this pair only when the attached session ack lists `composer_clear` and, on Relay, the hub ack lists it.
An uncertain result can mean that Ctrl-C reached the terminal.
The next clear or Send is a new action by the person.
The web client and the Mac, iPhone and iPad apps offer it.

`session_profiles_request` accepts an optional `directory`. The response has `requestId`, `profiles` (id, label and harnesses), optional `default` (id and source), and optional `refused` (`directory_invalid` or `profiles_invalid`). `create_session_request.profile` chooses a profile. A visible configured session can carry `{id, label, state?}` as `profile` on `hello_ack`, `create_session_response`, and session list entries; those additive fields are sent without a capability check. An absent profile denotes the built-in default or an older daemon; clients check the capability to distinguish them. The `removed` state remains reserved but this build does not emit it.

### Session controls (ADR 0056)

The hub advertises `session_controls` in its session-less `hello_ack`. Session-bearing acknowledgments and session rows can carry the current report.
The web advertises `session_controls` in its hello, requests choices for the selected profile and agent in the new-session form, and shows the latest report in the session header. It uses the hub acknowledgment to show "Model unreported" when the current session has no report.
The iPhone, iPad and Mac apps advertise `session_controls` in their hello and offer per-pair model and effort choices with a supporting hub. An older hub or a `not_offered` result uses the optional legacy model text field.
Native shows the report or "Model unreported" in session details only, including on older hubs.
Claude Code offers the machine's configured model list, and Antigravity offers atomic IDs from its built-in sign-in's catalog.
The latest main Claude answer, root Antigravity invocation, or configured Codex thread settings supply the report. It is absent until the agent has reported a value.


## The decision object (#1235, ADR 0038)

A "the agent needs you" moment is the `question` message's `Question` (`Decision` in `@remi/shared` is an alias), frozen for the native apps.
- **`Question.answerPath`** (optional) says how a phone answer reaches the harness:
  - `structured`: a held hook, or Codex's JSON-RPC response;
  - `keystroke`: typed behind the screen guards; a rendered prompt, a multi-choice permission, an elicitation;
  - `none`: every `terminalOnly` card.

  The gate tells the tracker which path a pushed card takes (`onHeldEscalate(id, path)`), and one stamp in `message-api-setup.ts` writes it, forcing `none` for a terminal-only card. Absent is unknown.
- **`question_resolved.resolvedBy`** (optional) says what resolved a card, sent only where the daemon knows:
  - `phone` or `lockscreen` (the `/answer` endpoint): a phone answer that reached the agent;
  - `terminal`: a run paired by `tool_use_id`;
  - `harness`: a paired `PermissionDenied`, `SessionEnd`, a rotation, a subagent that ended with its hold open, Claude's process exiting (what ended the prompt, not who caused it: a person's /exit ends a session too);
  - `timeout`: remi's hold deadline.

  Nothing is named for a terminal No or Esc (no hook fires), Claude's hook timeout, a name-only match (a `PermissionDenied` included), an elicitation's result (a user's hook or a typed chat message can answer it), a Stop or new prompt sweep, Codex's `serverRequest/resolved` or exit, unstick, or a close remi made. A refused or late phone answer is now `cancelled`, not `answered`; `reason` is coarse and a client labels from `resolvedBy` when present. `phone` means remi delivered that answer first, not that it decided (ADR 0038), and a `none` card still takes a Cancel.
- **The resolver.** Every dismissal goes through `createQuestionResolver` (`cli/question-resolution.ts`), which sends each card's resolution and its lock-screen dismissal once, so the first that names a cause wins; one that named none can be followed by one that does, never the reverse. It forgets a card the registry holds again.
- **`kind` is open.** A client renders an unknown kind as a generic card, never as Allow/Deny. Sandbox and trust prompts have no kind (`source: 'pty'`). `localRender` stays off the wire.

## Workspaces: a session in a new worktree (#1236 phase A, ADR 0036)

`create_session_request.workspace` names a repository on the daemon's machine (absolute or under `~`; any directory in it, or a linked worktree) and optionally `worktree: {branch, base?}`; the daemon lists the `workspaces` capability, and a client checks it first because an older daemon ignores the field.
`parseWorkspaceRequest` (`workspace/worktree.ts`) checks the values as text before a port is probed (no control character, no leading hyphen, at most 200 characters, no `@{` in a branch); a `directory` that is set and resolves elsewhere is refused.
Once a port is held, `prepareWorkspace` finds the main worktree (`git worktree list --porcelain -z`, first entry, git 2.36 or later; bare refused), checks the branch (`check-ref-format --branch`, then one `for-each-ref`: it must not exist or be a folder of an existing branch, or the reverse; new branches only), resolves the base to a commit (default `HEAD`), claims `<parent>/remi-worktrees/<name>-<branch>` (every `/` a `-`) with an exclusive `mkdir` so two requests that map to one directory cannot both reach git, and runs `git worktree add -b <branch> <path> <commit>` in it.
Git runs with no shell, no standard input, no prompt, `core.fsmonitor` off, no inherited `GIT_*` or remi secret, in its own process group; one 60-second deadline covers the preparation, and at it the group (hooks included) is ended.
The repository's own hooks and filters run, as for the person at the machine.
The child starts in the worktree, and `create_session_response.workspace` says `{repository, directory, worktree?: {branch, base}}` (the base as the commit); a resume with a new worktree is refused.
A failed `git worktree add` that left a complete worktree on the branch (a hook failed) is used, with `notice` saying so; any other failure is refused, saying whether the branch stays, and the log lists what is left. The hub removes only its own empty claim.
A refusal tells the client nothing it did not send; the log has git's reason, escaped.
Nothing deletes a worktree (owner decision, #1233), including one whose session failed to start: the failure's log line names it.
Phase B: a daemon's own session-list entry carries `workspace: {repository, directory, branch}` (branch null when HEAD is detached), read from git for the session's directory (`describeWorkspace`, `workspace/describe.ts`) so a worktree a person made and a branch checked out later both show. `WorkspaceCache` answers the list from its last read and refreshes an entry older than 10 seconds in the background (that first list still shows the previous read), keeps the last answer when git cannot answer (logged once per reason), and the registry primes it when the session registers; until the first read finishes the entry has no `workspace`. Both phases resolve the repository with `resolveRepository` (`workspace/git.ts`): a submodule or a separate-git-dir checkout is its own repository; only a linked worktree reads the worktree list.
Phase C: `recent_repositories_request {limit?}` lists main worktrees from recent session records and retained successful hub starts (#1284; `RecentRepositoryStore`, `workspace/recent-store.ts`), most recently used first, each once, with `lastUsedAt`. The hub remembers at most 20 repositories in `recent-repositories.json` under its remi home, with no age expiry, after successful creates (with or without `workspace`) and resumes through the shared starter; wrappers still contribute through their session records. This retains a main repository after its linked worktree is removed or its session ages out. History holds only repository and time, uses restricted atomic writes and an interprocess transaction that yields while waiting, and a failed write is logged without reporting the child start as failed. The walk (`recentRepositoriesReport`, `workspace/recent.ts`) still excludes gone directories, files, paths git cannot resolve, non-repositories, bare repositories and unsafe paths. The limit is 1 to 20 as asked, above 20 is 20, otherwise 10; one 5-second deadline covers every directory check and git call (the source reads come before it); concurrent requests share one walk. An unreadable source contributes nothing while the other still answers; damaged history gets a content-free log line. The wire and `workspaces` capability are unchanged.


### Session actions and context usage (#1791)

Direct uses the session's current attached acknowledgment.
Relay requires both `session_actions_relay` on the verified hub and the relevant capability on the attached child.
`compact_request` keeps its original wire format. Apps send the session ID without instructions.
A receipt or an app-server RPC acknowledgment leaves compaction pending.
Only the requester receives the result and any summary.

`handoff_brief_request` names the attached session.
Its strictly decoded result carries `ready` with escaped plain text and a closed omission list, or `refused` with `not_attached`, `unavailable`, `busy`, or `stale_binding`.
The brief fits in 16 KiB of UTF-8 and stays in presentation memory.
Neither action opens a child or allocates a composer sequence.

Clients opt into `contextUsage` using `session_context_usage` in their hello.
The field can appear on an attached acknowledgment or a session-list row, independently of profile usage and reported model.
Codex provides the bound thread's `last.totalTokens` and `modelContextWindow` from one `thread/tokenUsage/updated` notification.
The daemon timestamps the observation and clears it on link or binding loss.

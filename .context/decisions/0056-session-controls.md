# ADR 0056: Model and effort for a new session

Status: Accepted for the S3a contract and S4 Claude Code and Antigravity support, 2026-12-25.

## Decision

A hub advertises `session_controls` in its session-less `hello_ack` under protocol version 1.
Session-bearing acknowledgments can carry reported controls.
A client with a supporting hub can ask for the choices of one remotely selectable profile and harness.
It can include an optional model and effort when creating a session.
An account change in the creation sheet returns to that account's default, and the account is fixed once the session starts.

The hub asks the harness for the list in that profile's environment.
A harness without a listing method returns `not_offered`.
Other outcomes are `listed`, `signed_out`, and `unavailable`.
The response includes the observation time.
The list carries the reported ids, labels, effort order, default effort, and default model indication.
One response carries up to 64 visible models and 16 efforts per model, with single-line text of up to 128 characters.

Codex reads up to 20 pages of `model/list` through the app-server of a running session on the same profile when available.
An incomplete catalog is unavailable. At the wire limits, the reported default model and supported default effort replace the last entry if needed.
A default effort outside the model's supported efforts is reported as null.
When the socket is absent, Codex runs a stdio app-server in its own process group.
A missing profile directory reports `signed_out` before spawn.
A listing has ten seconds, and concurrent requests share the same work for a profile.
At most two listings run at once. Each connection can submit eight choice requests or choice-bearing launches per 15 seconds.
The hub ends the temporary process group and waits up to one second for exit.
It caches listed observations for ten minutes and other outcomes for 15 seconds on a monotonic clock.
A changed profile check after the first result clears the affected harness's observations and cancels its listing.
The interrupted request receives `unavailable`.
The catalog's default can differ from the configured model, as observed in S0.

Before reserving a port or creating a worktree, the hub validates a requested choice against the profile's list.
It refuses an unavailable choice with `CHOICE_UNAVAILABLE`.
The daemon checks the caller's authority again after the wait, before reserving a port, creating a worktree, or spawning.
It also checks before returning a waited reply. A connection that has lost authority receives no reply.
The Codex harness supplies the validated model through `--model` and sets effort through `thread/settings/update` on the bound thread.
Approval policy and sandbox come from the ordinary launch.
The first admitted remote message waits up to two seconds for the bound thread's effort operation.
An effort choice belongs to that thread. Rotation releases the old wait and suppresses its result.
If binding occurs offline, the daemon waits for the thread to attach again and confirms that it has no prior turn before applying the effort.
A person who submits a message at the terminal before the update goes first. The daemon never delays terminal input.
A rejection leaves the default effort in use and produces one session notice.
If a reply is lost, the notice says the update could not be confirmed. A later report is authoritative.
An effort selection names a model because the catalog's default can differ from the configured one.

The session row carries the live `controls` value for new and resumed sessions.
Every session `hello_ack` carries the controls reported at the time it is sent. A report change triggers a row update.
For Codex the source is `thread/read` and subsequent `thread/settings/updated` reports, including changes made in the terminal.
These fields describe the thread's configured values. A provider can use different values for an individual turn.
An absent field means the agent did not report that value.
A lost app-server connection clears the row's report.
A malformed controls field is omitted without discarding the row or limiting the rest of the list.
The relay carries the same contract for supporting clients.

Claude Code lists the machine's bounded `[[claude.models]]` catalog, loaded at hub startup.
Antigravity lists the ordered rows returned by `agy models` in the selected sign-in's launch environment. An effort variant remains part of its model ID.
Default omits both fields. Explicit choices replace model and effort options before the literal prompt tail, using an optional `--effort` for Claude and only `--model` for Antigravity.

Claude reports the latest main-conversation assistant answer in the bound transcript, including on resume.
The model comes from `message.model` and the effort from `perTurnEffort` or `effort` on that entry.
Antigravity reports the model from its latest root `PreInvocation` hook without a separate effort.
A binding change or session disposal clears the old report.
The web header uses the hub's capability to show “Model unreported” while a live session has no report.
Native session details show “Model unreported” whenever the report is absent, including on a legacy hub.
Native creation offers the optional legacy model text field on a hub without `session_controls` or when the agent returns `not_offered`.
A later control for a running session takes effect with its next message.

## Evidence

S4 exercises the Claude catalog and Antigravity listing, launch arguments, observed controls, and updates through Direct WebSocket and the Relay child proxy.
Web header tests use a session-less hub acknowledgment for the capability and a session-bearing acknowledgment for the report.
S4 native render evidence covers the Mac picker and session details offscreen. iPhone and iPad simulator captures for S4 are pending.

S0 D1 observed a paginated catalog and thread reports.
S0 D2 observed a session-only settings update, a first request with the selected values, and identical approval and sandbox values across the update.
S3a repeated the listing with Codex 0.179.0 in a throwaway home and a loopback fake provider.
It returned 12 visible models across six pages and left the existing settings unchanged.
Two simultaneous Remi clients shared one listing, and the same hub read it again after a restart.
The probe connected the TUI to an isolated app-server over loopback, with Remi following it over a private Unix socket.
Through the Remi hub on Bun 1.4.2, the first request for the selected thread used GPT-6-Luna at high effort.
A comparison session had the same `on-request` approval policy and workspace-write sandbox.
Choosing GPT-6-Sol at medium effort for the session in the terminal updated the Remi row without polling.
A fresh attachment's `hello_ack` reported the same controls.
The comparison initialized Codex's TUI onboarding settings before launch.
An earlier baseline launch wrote its own onboarding fields.
The complete comparison left the initialized throwaway `config.toml` byte-for-byte identical.

The review probe also listed 12 models through the private socket with a session running.
It issued two socket requests and started no stdio process.
After restarting Codex 0.179.0, Remi attached to a named, empty thread and changed its effort from low to high.
The thread still had no turns, the fake provider received no requests, and the configuration was unchanged.

## Next-message selection in a running session

The composer chip shows the reported model and effort, or “Model unreported”.
On an admitted Antigravity route, the chip opens the catalog for the running session's fixed profile.
A choice stays staged for later sends until the user chooses “Use session model” or loses that route, conversation, or profile revision.
“Next:” marks a staged choice or a send awaiting the agent's report.
A confirmed choice appears under its model label once the exact first root invocation for the prompt reports that model.
“Unconfirmed:” marks an uncertain send, and “Reselect:” marks a choice that must be replaced or cleared before sending.
The session header continues to show the last model reported by the agent.

The attached session advertises `composerModelSelection: "message"` in its Unified Composer hello.
A relay route also needs `"relay"` on the current machine hello.
The machine hub supplies the fixed profile's catalog through `session_choices_request`.
The submit request carries optional `modelSelection` containing a required `model` and optional `effort`. The running session owns the profile.
Antigravity accepts a listed id with any effort already embedded and writes `/model <id> <prompt>` as one guarded paste followed by Enter.
A profile revision change, an unavailable id, or a busy runtime prevents the selected write.
An interrupted paste uses the existing composer uncertainty path.

The Codex `"thread"` mode stays unadvertised because the S0 and S5 isolated app-server traces returned the competing turn's ID and changed the configured pair when a selected `turn/start` reached a newly active thread.
The production writer reads idle status in a separate RPC from `turn/start`, so it cannot close that race.
Claude Code exposes its reported model as text.

## Amendment for cross-harness mid-session controls (`session_controls_update`, 2026-12-31)

Owner answers Q1=A, Q2=A, and Q3=A add standalone mid-session model and effort switching under protocol version 1 via `session_controls_update_request` and `session_controls_update_result`, gated by capability `session_controls_update`.

- **Wire contract and capability placement:**
  - `session_controls_update_request` (`c2d`) carries `sessionId`, optional `model`, and optional `effort` (`string | null`, where `null` explicitly clears effort for an effort-less model). At least one of `model` or `effort` must be present. Duplicate keys and unknown fields are rejected by strict JSON decoding.
  - `session_controls_update_result` (`d2c`) carries `requestId`, `sessionId`, `outcome` (`accepted`, `refused`, `unavailable`, `uncertain`, `failed`), optional `code` (`not_attached`, `unsupported`, `invalid_selection`, `busy`, `binding_changed`, `rejected`, `failed`), optional `reason`, optional `appliedOn` (`immediate`, `next_turn`), and optional `controls`. It is delivered only to the requesting connection and suppressed by `forSessionControlsClient` for connections that did not opt into `session_controls`.
  - Route eligibility matches `modelSelectionFor`: signed direct connections that opted into `session_controls`, or enrolled Relay connections. Loopback connections under `--no-auth` (`route === 'local'`) are excluded.
  - Eligible session `hello_ack` frames advertise `session_controls_update` and `composerModelSelection: 'thread'` only when the harness session reports `canUpdateSessionControls() === true` and profile catalog ownership resolves. The hub lists `session_controls_update` in `HUB_CAPABILITIES`.
  - Per-connection rate limiting caps `session_controls_update_request` at 8 requests per 15 seconds (`refused` with `busy`). All effects and replies run inside ADR 0055 `authority.commit(...)`, and per-session updates are serialized (`busy`).
  - `HubRelay` forwards `session_controls_update_request` only for `scope === 'full'`, non-query peers whose client capabilities include `session_controls` and whose hub ack lists both `session_actions_relay` and `session_controls_update`. `ChildProxy` checks the child's `session_controls_update` capability, correlates results strictly 1:1 by request/result type, and strips `session_controls_update` and `composerModelSelection` on `detach_session_ack`, `session_rotated`, and binding-changing `session_list_response`.
- **Codex (`thread/settings/update`):**
  - `composer_submit_request` continues refusing `modelSelection` for `'thread'` sessions so the S5 `turn/start` active-turn join race remains closed.
  - Standalone updates call `thread/settings/update { threadId, model, effort }` serialized inside `codexSessionControls`, omitting `serviceTier`, `approvalPolicy`, and `sandboxPolicy`.
  - Empirical verification on installed `codex 0.179.0` confirmed that omitting `serviceTier` preserves both `priority` and `null` service tiers (even when switching to models whose catalog `defaultServiceTier` is `priority`), preserves approval and sandbox policies, leaves `config.toml` byte-for-byte identical, and accepts both `effort: null` and omitted `effort`.
  - Post-write disconnects or timeouts return `uncertain` and never replay; `thread/settings/updated` notifications propagate live `session.controls` via `publishSessionControls`.
- **Claude Code (audited session-scoped Mod and built-in catalog):**
  - Mid-session switching uses the audited session-scoped Remi Mod described in [ADR 0057](0057-claude-session-controls-mod.md). PTY `/model` and `/effort` injection remains forbidden.
  - When `[[claude.models]]` is absent from `config.toml` (including fresh installs without `config.toml`), Remi serves a built-in config-overridable fallback catalog (`sonnet`, `opus`, `haiku`, each supporting `low`, `medium`, `high`, `xhigh`, `max` with default `medium`, verified on `claude 2.1.358`). An explicit `[claude] models = []` overrides it to empty; explicit `[[claude.models]]` rows replace it completely and are never intersected against the mod's alias list in `ready.json`.
- **Antigravity (`agy`):**
  - Unchanged: keeps `composerModelSelection: 'message'` via `composer_submit_request` (`/model <id> <prompt>` at idle).

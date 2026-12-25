# ADR 0056: Model and effort for a new session

Status: Accepted for the S3a contract, 2026-12-24.

## Decision

A hub advertises `session_controls` under protocol version 1.
A client with a supporting hub can ask for the choices of one remotely selectable profile and harness.
It can include an optional model and effort when creating a session.
An account change in the creation sheet returns to that account's default, and the account is fixed once the session starts.

The hub asks the harness for the list in that profile's environment.
A harness without a listing method returns `not_offered`.
Other outcomes are `listed`, `signed_out`, and `unavailable`.
The response includes the observation time.
The list carries the reported ids, labels, effort order, default effort, and default model indication.
One response carries up to 64 visible models and 16 efforts per model, with single-line text of up to 128 characters.

Codex reads all pages of `model/list` through the app-server of a running session on the same profile when available.
Otherwise it starts a stdio app-server for the query and shuts it down when the query finishes.
A listing has ten seconds, and concurrent requests share the same in-flight work for a profile.
The hub keeps observations in memory for ten minutes.
The catalog's default can differ from the configured model, as observed in S0.

Before reserving a port or creating a worktree, the hub validates a requested choice against the profile's list.
It refuses an unavailable choice with `CHOICE_UNAVAILABLE`.
The Codex harness supplies the validated model through `--model` and sets effort through `thread/settings/update` on the bound thread.
Approval policy and sandbox come from the ordinary launch.
The first admitted message waits up to two seconds for the effort operation.
A rejection leaves the default effort in use and produces one session notice.
If a reply is lost, the notice says the update could not be confirmed. A later report is authoritative.
An effort selection names a model because the catalog's default can differ from the configured one.

The session row and the session's `hello_ack` carry `controls` only when the harness reports a model.
For Codex the source is `thread/read` and subsequent `thread/settings/updated` reports, including changes made in the terminal.
These fields describe the thread's configured values. A provider can use different values for an individual turn.
An absent field means the agent did not report that value.
The relay carries the same contract for supporting clients.

A later control for a running session takes effect with its next message.
Claude's creation list will contain its default plus the machine's configured list.
S3a implements the Codex creation and reporting paths.

## Evidence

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

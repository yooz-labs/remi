# Account profiles

Profiles are configured in `config.toml` under `[profiles.<id>]`, with a label and at least one `claude` or `codex` table. Each harness table declares `expects` and may adopt an absolute or `~/` directory. Without a directory, remi uses `<remi home>/p/<id>/<harness>`. A profile may also specify a default harness, arguments, folder matches and noncredential environment values. The optional `[profiles]` `default` names a configured profile. Invalid profile configuration disables profiles without disabling other configuration.

The Claude Code model picker reads the machine's optional `[[claude.models]]` array in Remi's `config.toml`.
Each row has a unique `id` and a `label`. Optional `efforts` list the supported values in order, and optional `default_effort` must be one of those values.

```toml
[[claude.models]]
id = "sonnet"
label = "Claude Sonnet"
efforts = ["low", "medium", "high"]
default_effort = "medium"
```

The list allows up to 64 models and 16 distinct efforts per model.
IDs and efforts must be single argument values with no whitespace or leading hyphens. Labels, IDs and efforts are limited to 128 characters and must pass the protocol text guards.
Restart the hub after editing the list.
An empty or missing list offers only Default. Invalid rows make the list unavailable and produce a local diagnostic.
Default uses the selected profile's ordinary launch arguments.
Antigravity's built-in sign-in uses the catalog from its own `agy models` command.

A configured harness directory, including an implicit one, is refused if it equals, contains, or is inside either built-in directory (`~/.claude` or `~/.codex`). The error names the `profiles.<id>.<harness>.dir` config field and disables `[profiles]` only; choose a separate directory.

Local session launches select `--remi-profile <id>`, then `REMI_PROFILE`, then the longest matching folder, then the machine default, then the built-in `default`. Resolution uses the session directory. A hub checks the profile before spawning a child and, when profiles are configured, pins the choice for a create or a record-less transcript resume; its inherited `REMI_PROFILE` supplies its default for new children. An omitted remote harness still selects Claude. The built-in profile leaves the existing environment and login path unchanged. The `session_profiles` capability lets a device list and choose profiles for a new session.

`remi profile ls` reports effective sign-in states, and `remi profile show <id>` also shows local configuration and warnings. Checks use the harness status commands and discard identity fields. A configured profile must pass its effective-login check before the agent starts. The Claude subscription values `claude.ai` and `firstParty` are unconfirmed until owner gate OG-P1. Codex status uses its configured home with the default, file, or keyring store; the characterization is in [the P1C note](../../.context/archive/2026-q4/profiles-codex-credentials.md).

`remi profile add <id> --claude` creates configuration with the id as its label; `--label <name>` overrides it, and `--codex` selects Codex. At least one harness is required. Generated directories share existing regular files `CLAUDE.md`, `settings.json` and `history.jsonl` and directories `skills`, `plugins`, `hooks`, `plans` and `projects` from `~/.claude`; Codex shares only the regular file `AGENTS.md` and directory `prompts` from `~/.codex`. Missing, wrong-type and symlinked source entries are skipped. A built-in root that cannot be listed, such as a search-only directory, shares nothing and add reports it as unavailable. These are live links: changes to writable settings and Claude history under `projects` affect the shared setup. A shared `settings.json` carries its `env` and `apiKeyHelper` into each sharing profile; `remi profile show` warns about credential-related environment selectors and, unless the profile expects an API key, `apiKeyHelper`. Dedicated sign-in files such as `.claude.json`, `.credentials.json` and `auth.json`, keyring entries, and other unlisted entries are not linked. `--fresh` creates empty generated directories and refuses an occupied destination; `--claude-dir` and `--codex-dir` adopt existing directories without adding links, even in mixed mode. `--fresh` requires at least one generated directory. `remi profile show <id>` lists matching shared entries and reports whether a recorded link is missing, replaced, retargeted or dangling; it does not repair links. `--expects api_key` selects an API-key expectation. `remi profile login <id>` runs the harness's own interactive login in the person's terminal; use `--harness` when both are configured. The Console login warning is shown before an API-key Claude login.

Configured-profile launches remove inherited credential and provider selectors before the status probe and the agent start. Every inherited variable whose name starts with `AWS_`, `AZURE_`, `CLOUDSDK_`, `GCLOUD_` or `GOOGLE_` is removed, identity or not (region, endpoint and project settings included). Codex provider `env_key` and `env_http_headers` names from its `config.toml` are also removed; a profile cannot set them in `env`. The Codex configuration is read for every launch of a profile that configures Codex, including a Claude launch; an unreadable configuration refuses the launch. A Claude-only profile leaves `CODEX_HOME` inherited. Cloud tools can still use file-based defaults, such as AWS configuration and application-default credentials, which remi neither reads nor changes. Whether profile `env` can later carry cloud identity pointers is owner call J20.

Profile arguments precede the session's own arguments for both harnesses; `--` is not allowed in profile arguments. Profile commands use the same credential scrub as launches. A profile session withholds transcript paths from client hello, session list and rotation messages; transcript loading continues to use the real path locally. The built-in default retains the existing path behavior.

The session record stores the selected profile and its revision. A separate mode-0600 `session-profiles.json` preserves profile ownership evidence if an older writer removes fields from the record. It narrows, but does not close, the older-remi hazard: an older binary that resumes by itself never reads the sidecar. A damaged sidecar leaves profile-free writes usable, but a configured-profile launch refuses until it is repaired or moved aside. Resume uses the stored profile rather than folder mapping or a hub's inherited default; a missing or changed profile, conflicting selection, or disagreement with the sidecar is refused before launch. Hub resumes keep their harness arguments after `--` and the child reads the record. A process resuming in place refuses a session belonging to a different profile, and a configured-profile process refuses one with no remi record. Session-record read failures are logged on the host and reported without paths.

Local refusals name the missing sign-in, unsupported expectation or harness, conflicting profile, changed profile, or invalid configuration. A child refusal is logged locally and a remote requester sees `The session's profile could not start. Run remi profile ls on the machine.` Explicit `--remi-profile` with `--host` requires the hub's `session_profiles` capability; local `REMI_PROFILE` does not select a remote profile and produces a notice instead.

Refusal messages include:

- `Profile <id> does not configure <harness>.` and `Profile <id> expects <value>, which this build does not support.`
- `Profile <id> is not signed in to <harness>. Run: remi profile login <id> --harness <harness>`, `This profile's login is not what will be used (<source>).`, and `Could not confirm the sign-in of profile <id> (<reason>). Run: remi profile ls`.
- `Profile <id> sets <name>, which its Codex configuration reads as a credential; remi does not store credentials.` and `Could not read the Codex configuration of profile <id> (config.toml).`
- `This session's profile information was changed by another remi process. Start a new session.`, `This session was started in profile <id>, which no longer exists. Start a new session.`, and `Profile <id> changed after this session started. Start a new session.`
- `This session belongs to profile <id>. Resume it without --remi-profile, or with --remi-profile <id>.` A different-profile in-process resume directs the person to the hub or `remi --resume` on the machine.

The hub discovers external Claude transcripts in the built-in root and visible configured Claude profile roots, scanning a shared projects real path only once. When a profile shares the built-in projects directory, a transcript without a remi record is listed and resumed as the built-in default; a session remi started retains its profile through its record. A hidden profile sharing projects with a visible root can have recordless transcripts visible remotely under the first visible profile that owns that real path, including the built-in default; `profile show` names that profile in a warning. The remote session list omits an external transcript if any stored Claude record with that session ID resolves to a hidden owner. Other profile transcript entries withhold `transcriptPath`; a duplicate id belongs to the primary root first, otherwise to the first configured profile root. Multiple files with the same id within the winning root remain listed in newest-first order. A resume of a recordless external transcript found in a profile root starts in that profile, while an existing remi record remains authoritative. The durable transcript index searches those roots before rebuilding the primary path.

A session's working directory is listed as its project path, as for any session, also when it is a profile's own directory; remi withholds only the paths it derives from a profile.

A configured session's launch-time profile label appears at the end of the wrapper terminal's Remi status bar and, when the Remi mirror is active, Claude's generated status line. It does not appear in `remi attach`, whose bar uses the broadcast status. The built-in default has no profile suffix. Label changes appear after the next successful process launch; control characters, bidi controls, and Unicode line and paragraph separators are removed, and the display is limited to 64 Unicode code points. The label in the per-port local status file is not included in the status broadcast.

A Claude profile session registers the status line in its own `settings.json` only when it is not a symlink and the existing `statusLine` is falsy or absent; a scratch `REMI_HOME` permits registration only inside that home. A sharing profile with a symlinked `settings.json` records Claude usage windows only if the built-in settings already have remi's `statusLine`, as installed by a default launch. The built-in default keeps its existing override behavior. Downloads protect configured profiles' Claude and Codex directories, including inactive profiles; inactive roots are non-required and may be absent until first seen, after which their presence is sticky for that host. Selected roots remain required. A profile directory that contains a project remains protected, so downloads from that project are refused.

## Usage per profile

On iPhone, iPad and Mac, open a machine's Profiles screen to see usage in each profile and open **Profile Usage** for all visible profiles on that machine.
The hub must advertise `profile_usage`.
Each reading shows the window length, reported percentage, source, age, and reset time in the viewer's time zone when available.
When all windows share a source, the screen shows it once under **Details**.
When sources differ, each window names its source.
Once the reset passes, the row shows when it reset and that there has been no reading since.
A blocked window shows **Blocked by Codex**.
Usage stays separate by machine, even when two profiles use the same account.
The app keeps readings in memory for offline display and clears them when the machine is forgotten.

Use **Refresh** to ask for an update.
Codex reads through a running session on that profile, and Claude Code rereads the latest status-line report.
API-key profiles are billed per request.
Refresh is available when the hub reports a refresh source, including while a profile is waiting for its first reading.
The last readings stay visible while the request runs and if it fails.

### Usage on sessions, and the warning

The iPhone, iPad and Mac apps say something about usage outside the Profiles screen only when there is something to notice.
- **Near a limit.** A Board tile and a session row show a gauge and, for example, "Weekly 91%" while the largest current window that the session's profile has with the session's own agent is at or above the warning threshold and its reset is still ahead.
  Both must be of now: the latest list over the current connection names the session, and the usage came over this connection too.
  The app compares the window's `source` with the session's `harness`, and knows no names; a session without a harness has no marker.
  The wire does not mark a session that runs in a profile hidden from devices, so its row reads like the default sign-in and can show the marker of the default sign-in.
  A window without a reset time and the "Other limits reported by Codex" never count.
  On a tile the marker stands after the subtitle when both fit whole, and otherwise on its own line below it.
  It is left out only when the tile is narrower than the marker; VoiceOver still reads it.
- **Waiting.** While the machine lists a session with `limitWait`, its row, tile and header say "Waiting for the usage reset" in place of the marker.
  They add "Claude Code continues at 7:00 PM" only for a known time: `continuesAt`, which the host does not send yet, or else the reset of the session's own current window that is used up.
  When two windows are used up, the later reset counts, and there is no time while the reset of one is unknown.
  When the time has passed, the sentence stays without it until the next list.
  Only a session list carries `limitWait`, so the session daemon broadcasts its list once when a wait begins, changes or ends, and the relay hub then refreshes its own.
  The apps ask for nothing.
  With a hub or session daemon from before this change, a wait can stay on the screen until the next list.
- **The profile badge** in a session's header opens the usage of that profile, as a sheet at compact width and a popover elsewhere.
  Rows and tiles have "Show Usage" in their menu, and no button inside.
- **The Inbox** has one quiet row for each profile near its limit.
  It never counts as waiting; dismissing it hides it on that device until the window has a later reset.

A session list, a session or the Inbox on the screen asks each machine for usage once for each connection, and only a machine that lists `profile_usage` and proved its key.
A hello that repeats on the same connection asks for nothing.
Nothing asks by a timer.

The **Usage warning** switch in the iPhone's Preferences and the Mac's Settings is on by default and is sent with the device's push registration.
The host applies the switch, so a warning that is already on its way when it is turned off still shows.
The notification has the host's own title and body, no category and no actions.
It names its machine and not its profile, so a tap opens the usage of all profiles of that machine, or says that the machine is offline.
Like every sealed notice it can be opened for five minutes; after that the app says that it is no longer available.

The local usage observer keeps a separate Claude and Codex partition per profile under `<remi home>/profile-usage`, with individual observation times. Claude's installed status line records only the reported five-hour and seven-day numeric windows; it does not fetch usage. An unchanged status-line replay retains its original capture time, and a missing or malformed window stays absent. A configured API-key Claude profile is billed per request and does not ingest these windows. The built-in profile has no configured billing expectation. A Claude authentication change clears that profile's Claude observation; Claude account equality remains unknown. The writer token is visible to same-user processes, which could use it to write false readings (#1252). A symlinked ancestor of the remi home disables recording and produces a specific local diagnostic.

An existing custom `statusLine` is left unchanged. To opt in, the owner may change their own `settings.json` command to run the generated script with `--wrap`, for example `<remi home>/statusline.sh --wrap /bin/sh -c 'user-owned command'`. Quote the script path for the shell when the home path contains spaces or shell characters. The wrapper passes the original input bytes to that command and preserves its output, error output and exit status; it does not save the input or command. If the recorder is unavailable, the custom command still runs. The recorder is bounded to two seconds, so a slow recording can be dropped. A concurrent fresh writer drops the contending reading; a stale writer lock is reclaimed without allowing that older writer to replace the new reading. Recording requires a session launched by remi with its session-specific destination. A rotation in the same process retains that writer and any pending authentication fence; replacing or retiring the runtime invalidates it.

Codex observations come from the running session's app-server client at attach, reattach and accepted main-thread turn completion, and from sparse rate-limit notifications. The local snapshot keeps validated fields, observation times, and a keyed account fingerprint when an identifier is available; the identifier itself is discarded. An account update invalidates the Codex partition without clearing Claude. Account comparison is machine-local and unknown if either identity is unavailable. A paired direct client or full enrolled relay peer can subscribe to `profile_usage` for the built-in default and currently visible profiles, including machine-only profiles.
Replies and updates are full replacements, and configured profile details are filtered against current strict policy on each send.
Session lists include a verified Claude wait while the session's binding and visibility still match.

An explicit Refresh chooses the most recently active attached Codex subscription runtime, or rereads the reports through the owning Claude sessions when Claude windows exist.
Refresh starts no session, provider command, or additional app-server connection.
All requesters share one 30-second start-to-start claim per profile, including failure, with a ten-second deadline.
Failed refreshes preserve the prior values and their ages.
A Codex update that brings only a later reset starts a new period, so the store drops the older percentage until the next reading.

`warn_percent` and `offer_percent` default to 90 and 95, and each accepts integers from 50 through 99.
At a main turn end, a warning can alert once per profile, window and reset period.
Without a reset time, a new below-threshold observation rearms the warning.
Older registrations receive their existing kinds. The warning requires explicit `pushPrefs.usageWarning: true`.
The web client sends this preference on plaintext legacy registrations to daemons advertising `profile_usage`; its sealed registration omits it, because only the native receiver (A3) opens the sealed warning.
The native apps send it on their sealed registration, the only push registration they have.
Continuation actions ship in a separate slice.

Q7 in ADR 0051 permits the same warning text on the plaintext legacy path until legacy push retires.
The profile label, harness, window, percentage, and reset time are visible to the Worker and Apple on that path.
The sealed path exposes delivery metadata such as token, room, class, timing, size, and the keyed collapse value.
Neither payload contains a session route or action controls.
See ADR 0019 for the APNS collapse metadata and compatibility details.

The Claude limit-wait observer uses the documented adjacent footer lines in the bottom six rows of a bounded live screen when `[daemon.panes].terminal_view = true`. A `rate_limit` failure alone is not a wait. The three `quota_auto_resume_*` notifications clear an observed wait, and remi does not infer an absolute continuation time from the displayed clock. The footer signature is covered with synthetic screen tests; behavior on a real limited account remains owner gate G16 and OG-5A.

## Visibility and remote sessions

Profiles accept `remote_visible` (default true) and `remote_selectable` (default false), set by hand or via `remi profile remote <id> hidden|visible|selectable`; `remi profile rename <id> --label <name>` updates the display label and `remi profile remove <id>` deletes the profile tables without touching its directories (refusing `default`, the machine default, or a profile with a running session or unreadable store). All three commands refuse profiles not written as standard `[profiles.ID]` / `[profiles.ID.SUBTABLE]` bare-key tables and verify with `parseConfigText` that only the intended change occurred. The built-in default is always visible and selectable. A visible profile must be selectable to start or resume from a device. A removed or renamed profile, including when the file is absent, is hidden from remote listings and resumes; local listings are unchanged. The `removed` wire state remains reserved but this build does not emit it. Visibility is a listing control: hidden sessions still send push notifications and question cards, the WebSocket `hub_status.questions` census filters hidden-profile sessions fail-closed for all WebSocket clients, including direct, loopback and relay clients (#1833); the local file-based `remi status` remains unfiltered, and a client that already knows a hidden session's id or port can still reach it directly. Remote policy parses TOML and validates only `[profiles]`: syntax errors and invalid profiles fail closed, while validation errors in other sections do not affect it. Each request reads that configuration and the ownership sidecar once. Remote policy reads the sidecar for every session record, also with no `[profiles]` table: an entry naming a profile that is not configured hides the session, a missing `session-profiles.json` means no entries, and an existing but unreadable one hides every recorded session from devices, so on a machine with no `[profiles]` table a damaged sidecar hides even built-in default sessions until it is repaired or moved aside; local listings are unchanged. While at least one profile is configured, or the configuration is in error, a live session that has not written its record yet is left out of the published ports and the relay's list until it does; with no `[profiles]` table such a session is listed as before. A fresh session in another profile carries no work over; continuation is deferred to P4B or phase 5.

A hidden profile's folders and harness directories hide directories within them from recent repositories and session history. A remembered repository outside those directories can remain listed if no hidden record names a path in it after the profile is hidden; phase 2 does not record provenance. A configured harness directory cannot contain either built-in directory, though a configured folder may do so.

The hub advertises `profile_status` (`HUB_CAPABILITIES`) to list visible profiles (`profile_status_request`), re-run effective-login checks (`profile_check_request`) through a per-profile-and-revision scheduler (`check_interval_seconds`, default 15, range 1 to 3600; `check_timeout_seconds`, default 10, range 1 to 120), view read-only settings (`profile_settings_request`, replacing local paths with `<path>` and reading only allowlisted permission/hook/Codex keys within 65536 serialized bytes), and generate quoted `remi profile` guides (`profile_guide_request`).

In the native iPhone, iPad and Mac apps (`RemiProfileManagerModel.swift`, `RemiProfileManagerViews.swift`, `RemiProfileDetailView.swift`, `RemiProfileFilterChip.swift`, `RemiProfileGuideViews.swift`), `RemiProfileManagerView` consumes `MachineStore+ProfileStatus` over `profile_status` (falling back to the read-only selectable list on older `session_profiles`-only hubs). Both apps call `store.restoreProfileStatus(from: .shared)` at start (`FileProtectionType.complete`, backup excluded, email-shaped labels replaced by profile id before persistence or display) so offline machines show an explicit Offline header with readable contrast and "when last checked" status until checked on the current connection. A list omitting a profile voids open check and settings requests for it, and Forget or removal clears both store and open manager state. `Check` sits beside `Sign-in`, stays non-blocking across checks up to 130 seconds, follows the hub's interval without a fixed client lockout, and uses `ProfileCheckResult.isEarlierResult` to report check age. Every command shown comes verbatim from `profile_guide_request`, places Copy inside the command box (plus Share on iPhone and iPad), and suppresses Copy if the command contains default-ignorable, format or control scalars; the apps never execute commands or write configuration. In `NewSessionDraft`, opening the sheet requests a fresh status list even when a cache exists, only a current `signed_out` or `not_own_login` for the selected agent disables Create (stale, failed or unknown states leave Create enabled), failed guide requests can be retried, and login steps filter to the selected agent. Session lists (iPhone/iPad drawer, Mac session list, and Board) share `RemiProfileFilterState` and `RemiProfileFilterChip`, reconciling on eligible option keys without filtering Inbox or notifications.

Session daemons advertise `session_compaction` when `captureSessionAction` verifies the current attachment and the harness supplies `compact` with `compactAvailable?.() !== false` to compact the attached session on its current account (`compact_request` -> `compact_result`, #1751 phase 4A). Pre-text refusals (`not_attached`, `unavailable`, `already_running`, `prompt_up`, `limit_wait`, `turn_running`, `stale_binding`, `rejected`) type zero bytes and send no RPC; if a Claude refusal trips during the `'enter'` phase of `submitInput`, remi withholds Enter and warns that `/compact` text may remain in the terminal. Optional `instructions` are Claude-only and ignored by Codex. Claude types `/compact` through guarded `submitInput` and completes on a non-blocking `PostCompact` hook (`timeout: 1`, with `PreCompact` and `SessionStart` kept unregistered); Codex calls `thread/compact/start` on the main thread and completes on main-thread `contextCompaction` or `thread/compacted`; if no completion is confirmed within 60 seconds, the outcome is unknown (`not_confirmed`); `compact_result` goes only to the requesting authenticated connection.

Warnings name potentially relevant Anthropic profiles and managed, user or project settings without displaying values. macOS managed preferences are not inspected. Unknown expectation kinds load but their sign-in is not checked in this build.

A profile id is a lowercase letter or digit followed by up to 31 lowercase letters, digits or hyphens and must contain a letter; at most 32 profiles can be configured. `[profiles] check_interval_seconds` and `check_timeout_seconds` clamp out-of-range numbers or fall back to defaults for non-finite values with notices printed at boot, while `continuation_target` remains a reserved per-profile key accepted with a notice. A bad profile table makes `remi profile` commands print the error and exit; `remi config` shows `check_interval_seconds`, `check_timeout_seconds`, and profile ids and labels or the error. Unknown expectation kinds report `unknown (not_checked)`.


## Compact and handoff

Open **More options** on the web or **Session actions** in the native apps while attached to a live session.
**Compact now** asks the agent to compact the current conversation on its current profile.
While compaction runs, the action reads **Compacting…**.
Wait for a running turn to finish, resolve any prompt or approval, or wait for a usage limit to reset before compacting.
If another compaction is running, wait for it to finish.
If the app reports a changed conversation or missing attachment, open the current session again.
If the terminal still contains text from an interrupted command, check it before continuing.
**Compaction could not be confirmed** means that the app did not receive completion.
The command may still take effect.
A Claude Code summary appears in a read-only sheet when the agent provides one.

**Handoff brief** works during a usage-limit wait.
The brief includes the session directory, branch, changed-entry count, up to three recent user messages, and the latest final answer the app can identify.
The sheet lists omissions and marks truncated excerpts.
The daemon reads the bound history and Git status without asking the agent to generate a response.
The sheet closes when you leave the conversation.
Use **Copy** to put its text on the clipboard.

Session details show **Context used** when the agent reports it.
The value shows the active context tokens, the context window, and when the daemon observed the report.
A profile's usage describes its separate quota and reset window.

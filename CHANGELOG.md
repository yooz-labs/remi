# Changelog

All notable changes to Remi are documented here.

## [Unreleased]

- **Cross-harness waiting-question persistence and mid-session model & effort controls (#2088, #2089, #2090):**
  - Replaced Antigravity's 90-second `ask_question` / `handback` expiry with signal-driven clearing (`PostToolUse`, main `PreInvocation`, `Stop`, OSC 7501 `idle` outside alternate screen, bare Escape, `forceRelease`, and a 24-hour leak-stop), pinned live Antigravity `ask_question` and Codex `terminalOnly` approval cards in `QuestionStore`, wired Claude wrapper PTY bare Escape cleanup, forwarded session identity on resumed pending-question resends, and synchronized Web `useProtocolMessageHandler` question updates through `questionsRef` so live cards survive reconnects across Claude Code, Codex, and Antigravity.
  - Added additive `session_controls_update_request` / `session_controls_update_result` (`protocolVersion = 1`, `session_controls_update` capability) with ADR 0055 authority and 8/15 s rate limiting over signed Direct and enrolled Relay, enabling standalone mid-session model and effort switching for Codex (`thread/settings/update`, preserving `serviceTier` and `config.toml`) and Claude Code (audited session-scoped `--plugin-dir` Mod with fail-closed `ready.json` and zero `~/.claude/settings.json` writes, ADR 0057) alongside a built-in config-overridable Claude fallback catalog (`sonnet`, `opus`, `haiku`).
  - Wired mid-session model and effort switcher parity across Mac, iPhone, iPad, and Web with zero harness-name branching, dual Relay hub+session capability gating, empty-`efforts` model support (`"effort": null`), benign `hello_ack` refresh stability, and `immediate`, `next_turn`, `uncertain`, and refusal handling (native TestFlight build 37).
- **Interactive Terminal input and iPad UX (#2083, #2084, #2085):**
  - Added strict, bounded, grant-checked interactive terminal input (`session_terminal_input` / `session_terminal_input_result`, additive `terminal_input` capability under `protocolVersion = 1`) on protected routes (signed WSS, signed loopback/Tailscale WS, and enrolled Relay; unprotected LAN `ws://` stays blocked and resize remains excluded), amending ADR 0047 and ADR 0048.
  - Native iPhone, iPad, and Mac apps keep Terminal read-only by default (global `Allow terminal input` setting off by default in Preferences) with a per-session `Enable input` unlock that displays a persistent orange caution banner, 1-tap `Lock`, hardware and UIKit keyboard typing, compact special-keys bar (`Esc`, `Tab`, `Ctrl+C`, arrows, `Enter`), and macOS Escape priority (native TestFlight build 36).
  - Fixed iPad landscape `Both` -> `Chat` column width and header blur recovery, and added a persisted hardware-keyboard Send setting (`Return` sends with `Shift+Return` newline by default; `Command+Return` option in Preferences) across iPhone, iPad, and Mac.
- **Terminal view reliability and recovery (#2077, #2078, #2079, #2080):**
  - Pre-xterm space redaction for `SGR conceal` (`\x1b[8m`), ISO 8613-6 colon SGR normalization, clamped O(1) cursor moves, bounded non-display OSC/DCS discard (`OSC 1337;File=` remains refused), and safe input/host DEC and `XTSAVE`/`XTRESTORE` handling prevent Claude Code and modern TUI sequences from permanently retiring capture.
  - Wire-banned Unicode display controls (`U+200D`, variation selectors, format/C0/C1/bidi controls) are deterministically dropped or replaced with `U+FFFD` before xterm, and combining-mark / `CSI REP` bounds drop excess marks instead of killing long sessions.
  - Transient backpressure and out-of-range viewport dimensions enter a zero-buffer `suspended` state and recover automatically on a verifiable full-viewport reset, with metadata-only LAN recovery refreshes that keep `terminal_view` disabled on unprotected LAN.
  - Native iPhone and Mac apps decode `suspended` (`Terminal is paused` with automatic recovery across Direct, Relay chat, and sidecar Relay) and offer `Switch to Tailscale` when an unencrypted LAN connection has a configured Tailscale route without Relay (native TestFlight build 35).
- **Homebrew upgrades:** New Claude Code and Antigravity hook registrations use a verified
  stable Homebrew path so they keep working when an upgrade removes the old keg.
- **Terminal view over Tailscale and loopback:** When Terminal view is enabled,
  signed direct `ws://` connections from these peers can show the live screen and carry
  opt-in interactive terminal input (`terminal_input`).
  Other direct peers still require `wss://` or an enrolled Relay route.
- **Antigravity remote Send:** Messages can send as soon as the main turn ends, even while
  Antigravity reports background tasks or subagents as working.
- **Terminal view in Ghostty and Kitty:** Host grapheme and resize mode switches
  and bounded Kitty graphics commands no longer interrupt text capture.
- **Antigravity remote Clear:** Recover the idle message box after a terminal shortcut,
  empty Enter, or local `/clear` command. The daemon logs which guard refused Clear
  without including draft text.
- **Terminal view for Antigravity, Claude Code and Codex:** Terminal state reports and keyboard negotiation no longer make live screens unavailable. When capture rejects a screen, Remi logs the cause without logging terminal content.

- **Remote attach / `remi new --host` double typing:** Ignore refreshed `hello_ack` frames once already attached (updating only `attachedSessionId`) so live session-control and harness-binding broadcasts do not register duplicate `stdin` listeners or double every keystroke.

- **Send during a turn.** Interactive Claude Code and Antigravity sessions queue text-only messages by default and send them when the current turn ends and the terminal is ready.
- **Long messages on iPhone, iPad and Mac:** Show more and Show less keep the selected message in view, and expanded replies render in smaller sections with fenced code preserved.
- **Incremental transcript presentation on Mac, iPhone and iPad (#1820, #2042):** Session views update cached transcript rows from a bounded change history and rebuild the rows when a replay changes their order or the cache falls behind.
- **macOS Level 1 battery floor (#2046).** `[awake].level1_battery_floor_percent` defaults to 20 and releases or refuses the idle-sleep hold below that level on battery power.
- **Experimental macOS Keep-Awake Level 2 (#2045, #2052, #2055, #2056).** The hub integrates the lid-closed hold and recovery policy, with local controls under `remi keep-awake`. Level 2 is off by default. MacBook hardware verification is pending (`OG-L2`).
- **Composer fixes (#2051, #2054).** Empty terminal message boxes no longer trigger the false `tui_busy` refusals. Remote Clear can discard an Antigravity terminal draft with the three CSI-u Escapes probed on agy 1.6.4 when the daemon observes that the terminal is ready.
- **Antigravity model picker (#2053).** Available models are parsed when `agy models` prints its preamble on stderr.
- **PTY shutdown (#2044).** Remi refuses terminal input once PTY shutdown begins.
- **Live transcript watching (#2047).** The watcher resumes reading after a transcript is truncated and stops delivering entries when a callback stops it.
- **iPhone Chat/Terminal switcher (#2048).** The switcher sits in its own toolbar group on iOS 26.
- **Terminal reservations on macOS (#2049).** Existing reservations survive APFS device-number changes on reboot when the namespace and ledger still match.
- **Hidden Claude profiles (#2050).** The remote session list omits transcripts recorded under hidden profiles even when their projects directory is shared with a visible profile.

## [0.9.9] - 2026-12-25

- **Session controls on web, Mac, iPhone and iPad (ADR 0056):** On hubs that advertise `session_controls`, choose a profile at session creation and select a model and effort for Codex or Claude Code, or an atomic model ID for Antigravity, from that profile's available choices.
  The native sheet groups fields under "Where" and "Agent" and shows one line of profile usage under Profile.
  Choosing Default sends neither model nor effort. Switching profile or agent resets the model choice.
  If the connection drops, the native sheet keeps your fields, disables Start and rechecks on reconnect without switching accounts.
  On native, older hubs and agents returning `not_offered` keep the "Model (optional)" text field.
  The session header on web and session details on native show the latest reported model and effort when available, including the model from the latest Claude answer or Antigravity invocation and the configured Codex values.
  Native details show "Model unreported" when there is no report. The model report does not appear in lists or on the Board.
- **Next-message model on Antigravity:** Select a model from the current profile in the web, Mac, iPhone and iPad composer, and see when Antigravity reports it.
- **Session actions and context usage (#1791):** Add Compact now and Handoff brief to eligible live Claude Code and Codex sessions, and show reported context usage on Codex.
- **Your own sent image in chat on iPhone, iPad and Mac:** When you send an image through the unified composer on a supporting WSS or relay connection, the chat now shows it above your words as soon as the outgoing row appears, including while sending, queued, accepted, uncertain, or kept on a refused row (and omits the `[Image]` placeholder on image-only sends).
  One tap opens the shared full-screen or 900-point side viewer with zoom, Escape or Close dismissal, and focus return.
  The existing **Images in chat** setting applies here too (**One line** performs no display decode before a tap).
  Local sent images stay in memory only under a 64 MiB app-wide limit, drop with their outgoing row when the transcript takes its place (history media appears independently on its exact `entryUuid`), release their viewer on background or lock, clear on sign-out, machine or session removal, lost authority or conversation change, and never appear on the Board, in push notifications, on the lock screen or in logs.
- **Clear a Claude Code terminal draft (#2008):** When unsent text at the computer blocks a message, choose **Clear it...** above the composer and confirm on web, Mac, iPhone or iPad.
  Clear requires a supporting session daemon and, on Relay, a supporting hub.
  Remi keeps your app draft and attachment for your next Send. Sending again requires your action.
- **Chat and Terminal in the Mac, iPhone and iPad apps:** Every live session has one switch, "Chat" and "Terminal", and "Both" where there is room.
  - **The terminal also comes over the relay.** With the relay paired, it shows while chat runs on a plain direct connection, and chat stays where it is. A picture never travels over plain `ws://`.
  - **It is view only,** asked for only while it is on screen, and hidden when the app is not in front. You can still write and send from the message box below it.
  - **Terminal shows ANSI colors and keeps wide and combining characters aligned** on supporting sessions.
    Use **Earlier lines** at the top to read recent output and **Back to live** to return to the current screen.
  - **Without a picture the app says why,** in one sentence with one step, such as the two lines to copy when terminal viewing is off on the computer.
  - **To turn it on,** set `terminal_view = true` under `[daemon.panes]` on the computer, then restart the hub and your sessions. It stays off by default.
- **Profile usage on iPhone, iPad and Mac (#1790):** Open Profiles to see reported usage windows with their source, age and reset time.
  The machine's Profile Usage view includes all visible profiles and keeps each machine's readings separate.
  Refresh reads through a running Codex session or rereads Claude Code's latest report, and keeps the readings when it fails.
- **Usage where you work, on iPhone, iPad and Mac (#1790):** A session whose profile comes close to a usage limit shows a small gauge with, for example, "Weekly 91%" on its row and Board tile, and nothing at other times.
  When Claude Code waits for a reset by itself, the session says so when the updated session list arrives, and until when if the time is known.
  With a hub or session from before this version, the wait can stay on the screen until the next session list.
  A tap on the profile in a session's header opens that profile's usage, and so does **Show Usage** in the menu of a row or tile.
  One notification warns you before a limit, and the Inbox shows one quiet row that you can dismiss on each device.
  Turn the notification off with **Usage warning** in Preferences on the iPhone or in Settings on the Mac.
- **No old percentage after a reset (#1790):** When Codex reports only a new reset time, the hub no longer shows the percentage of the period before.
- **Claude Code chat history images on web, Mac, iPhone and iPad ([ADR 0054](.context/decisions/0054-images-of-the-chat-history.md)):**
  Supporting clients show the images you sent and the images the agent looked at or made under the step or message they came from, including after reloading history.
  Clients fetch images in small chunks over encrypted Relay or signed WSS. The daemon also serves eligible local connections.
  The chunks wait behind messages, approvals and answers. Clients request history references, and the images stay out of notifications and logs.
  Open a preview to zoom, use **Show older images** for another page, or choose **One line** in **Images in chat** to load previews on demand.
  Web loads visible images newest first, one at a time on Relay or two on Direct, checks length and SHA-256 before decoding, and keeps up to 64 MiB in memory.
  Older clients, hubs and sessions keep their existing transcript behavior.
- **Native profile manager on iPhone, iPad and Mac (`#1789`):** Machines whose `hello_ack` advertises `profile_status` now expose a read-only profile manager in the iPhone and iPad Machines sheet (side by side at regular width) and on Mac in Settings, the machine context menu ("Profiles and Usage…") and the Go menu ("Show Profiles and Usage", Option-Command-P).
  Each profile row shows every agent's sign-in state on one compact line with its own symbol and check age, marks non-current or offline checks as "when last checked", supports inline non-blocking Check beside Sign-in (up to 130 seconds) following the hub's interval, lists up to 5 tappable sessions on the profile plus overflow count, displays read-only settings and Claude/Codex rules in plain words, and offers hub-generated commands for Add, Sign in, Rename, Remove and List with Copy inside the command box (suppressing Copy on hidden, format or control characters).
  Both apps restore the last-known profile list on launch (complete file protection, backup excluded, email-shaped labels replaced by id) with an explicit Offline label at readable contrast, and clear both disk and open manager state on Forget or removal; the new-session sheet asks for fresh status on open, shows selected-agent sign-in guidance with retry, and disables Create only on a current signed-out or wrong-credential result while leaving stale, failed or unknown results enabled; session lists and the Board add a neutral profile filter chip and profile-label search without affecting Inbox or notifications.
  The apps never write configuration, run commands or sign in; verification covers Swift unit, offscreen-render and source-hub integration tests plus unsigned Xcode builds, while the docs site, simulator largest-text captures and signed devices remain open.
- **A busy permission file no longer disconnects a phone (`#1999`):** When another session of the same computer used the file for more than a moment, a phone on the relay lost its connection, or a session showed fewer controls.
  Remi reads the phone's permission while other sessions use the file.
  If the phone's permission is temporarily unknown, Remi keeps its requests and replies in order while it retries for up to two seconds.
  A longer fault ends the connection, and the phone can reconnect after the store recovers.
  Taking a device's permission away still ends its connection at once.
- **Readable in dark (Mac, iPhone and iPad):** "Yes" and Submit on a question card are dark text on solid lime, where they were near black on dark olive. A permission that lasts longer than one time is now neutral, like "No". The question count in the Mac session list has its lime capsule. Checkmarks, the working mark and warning marks have colors that can be seen in light and in dark, and dark surfaces are lighter. What each answer sends is unchanged.
- **Claude Code and Antigravity shell mode:** Remi now resets an empty shell box before sending text.
  Claude Code was also affected in 0.9.7, where an empty box still in shell mode could run an incoming message as a command without asking.
- **One message box for every agent (`#1981`-`#1987`, [ADR 0053](.context/decisions/0053-unified-composer.md)):** Web, Mac and iPhone now send messages to Claude Code, Codex and Antigravity (`agy`) in the same way, over a direct connection or the relay.
  - **Antigravity takes messages** from the apps while it waits for one. It takes no images.
  - **Images go out with the text in one Send,** to Claude Code and to Codex, also over the relay. The web client sends up to four per message, the Mac and iPhone apps one. On Mac and iPhone they need `[daemon.panes].native_images`, which stays off by default, and the relay or a signed `wss://` connection.
  - **Every send has a clear end.** A refusal says why and keeps the text: it returns to the message box, or stays on the message if you have started a new one. Images come back with it while the host still has them; one that expired or that the host no longer has must be added again. When the outcome is unknown the app says so. Nothing is sent again by itself.
  - **Stop never sends text that was left in the terminal.** When a message was typed and its Enter was not, Stop closes the session without typing `/exit`. Until that text is sent, or cleared with Ctrl-C in the terminal, an older app's message, a parent agent's message, `/compact` and an answer that Remi would type are refused. The last three are also refused while a person's own unsent text is in the terminal.
  - **A message whose sent text starts with `!` is refused** for Claude Code and Antigravity, because their message box would run it as a shell command without asking. A reply starts with the quoted text, so it is not refused for this.
  - **Restart the hub and your sessions after updating.** Until the session's daemon, and on the relay also the hub, runs this version, the apps keep using the older way for that session.
- **Antigravity approvals (`#1982`):** For each command, write and edit that Remi does not already hold for an answer on the phone, a hook now notes the call. While such a call may have an approval open, a message from an app is refused and not typed into it. The hook adds no phone card and no extra prompt.
- **Adding an agent (`#1986`):** The daemon starts, resumes and creates sessions from one table of agents.
- **Your own sent images on web:** Click a preview to open it at a larger size.
  Locally generated previews stay in the sending browser's memory up to 64 MiB and are cleared on reload.
  On supporting Claude Code sessions, history images can load independently after reload.
  **Images in chat** offers **Small previews** (the default) or **One line**.
- **A busy computer is not an unreadable image (`#1993`):** The host said "could not read this image" for a valid image whenever its check did not finish.
  Now only an image that the decoder refuses is called unreadable; after a check that ran out of time, did not start or broke, the person is asked to choose the same image again.
  The answer comes within about 12 seconds of the end of the upload, also behind another image that hangs, which stays below the 15 seconds that the apps wait.
  The log names the kind of failure and the time it took.
- **No conversation text in transcript errors:** An unreadable transcript line, or a failure while handling one, is now reported by its byte offset and length only, and a malformed entry ID is no longer logged, so these reports put no conversation text in the daemon's log.
- **Image check speed (for `#1993`):** Removed `BUN_JSC_useJIT: '0'` from the disposable image-decoder worker environment in `packages/daemon/src/tunnel/image-process.ts`. The setting dated from a Bun 1.3.11 macOS startup trap (`#1417`, `#1453`) that did not reproduce on Bun 1.4.2 or 1.5.0, and it forced a 4032 x 3024 JPEG to spend more than 8 s of CPU time against the 5 s decode limit. The worker environment stays private (`PATH`, `LANG`, `TMPDIR`), and limits and crash handling are unchanged.
- **Bun 1.5.0 (#1273):** Remi is built and tested with Bun 1.5.0 instead of 1.4.2.
  On an Apple Silicon Mac a hub at rest used about 60% less processor time (22 ms instead of 56 ms per minute), and a hub with eight sessions at rest about 28% less.
  The program is about twice as large (143 MB instead of 65 MB on macOS arm64, 164 MB instead of 85 MB on Linux x64), and a process uses about 10 MB more memory at rest.
  The hub now ends a relay connection itself when the Worker does not answer its close; with the new Bun it would otherwise have reconnected 20 seconds later.

## [0.9.8] - 2026-12-23

- **High CPU use in every remi process (`#1988`):** Since 0.9.1, building a session list walked every folder in `~/.claude/projects` again for each transcript that it listed, and each session's status change made every remi process with a sibling session build one, also with no client connected. The list now takes one walk, and a status change builds none while nobody is connected.

## [0.9.7] - 2026-12-22

- **Remote profile listing and `remi new recent` alias (`#1956`):** Added `remi profile ls --host <host> [--port <port>]` to query configured profiles from a remote Remi hub over the authenticated WebSocket connection, and added `remi new recent` as a positional alias for `remi new --recent`.
- **Interactive harness unification and `SessionChatMode` (`#1971`: `#1968`, `#1969`, `#1970`, `#1972`):**
  - Moved Claude JSONL transcript replay behind `HarnessChat` (`claude-chat.ts`), reducing `harness-boundary.test.ts` import `DEBT` to `[]`, and added interactive-only / user-managed worktree argument guards across Claude (refusing `-p`/`--print`, `-w`/`--worktree`, `--tmux`, and non-interactive Claude CLI subcommands before and immediately after `--` while respecting `--recent` folder-profile harness resolution), Codex, and Antigravity.
  - Added additive `SessionChatMode` (`'pty_guarded' | 'structured' | 'read_only'`, `protocolVersion = 1`, backwards-compatible `acceptsTypedChat` preserved) across Shared, Daemon (Direct, Relay, and resume), Web (`projectComposerReadiness`), and Native (`ComposerReadiness.swift`, `MachineStore.composerReadiness`), aligning composer readiness and send-time admission across both clients and removing the stale native Web-only notice.
  - **Antigravity (`agy`) ACP backend retired:** Removed the opt-in headless ACP backend (`[agy] hub_backend = "acp"`, `remi agy --backend`, 15 ACP files). `remi agy` runs strictly in interactive PTY read-only mode (`chatMode: "read_only"`, `acceptsTypedChat: false`). Legacy `[agy]` config keys `hub_backend = "pty"` and `acp_home` are tolerated on upgrade; users with `hub_backend = "acp"` in `~/.remi/config.toml` should remove that line so `remi` starts cleanly.
- **Deployable Linux/AWS headless hub kernel (`#1977` / `#1976`):** Added `remi serve --headless` (suppresses mDNS, strips desktop-only `config`/`keep_awake_status` hub capabilities, and exits with status `2` if auth is disabled on a non-loopback bind via CLI or config), zero-leakage `GET`/`HEAD /healthz` (`{"ok":true}`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, `405` on other methods, `403` on hostile `Origin`), hardened `deploy/aws-hub/{Dockerfile,remi-hub.service,cloud-init.yaml}` (`USER remi`, `CMD ["serve","--headless"]`, pinned `oven/bun:1.4.2`, systemd sandboxing), and operator runbook `docs/AWS-HUB-DEPLOY.md`.
- **Monolith decomposition (`#1977`: `#1973`, `#1974`, `#1975`):** Split `packages/daemon/src/cli.ts` (`6,017 -> 1,379 LOC`, 10 runtime modules), `packages/native/RemiKit/Sources/RemiKit/Store/MachineStore.swift` (`6,468 -> 1,404 LOC`, models + 8 domain extensions), and `packages/web/src/App.tsx` (`4,129 -> 558 LOC`, `app-storage.ts` + 5 feature hooks) with zero behavioral or public-API changes.
- **Repository cleanup and 6-shard parallel CI (`#1966`: `#1957`–`#1965`, `#1967`):** Retired legacy `packages/macos/`, `packages/web/ios/`, all 12 `@capacitor/*` web dependencies, `scripts/*-proof*`, `.serena/`, `docs/terminal-*.json`, stale `.context/` scratchpads, and retired v0.7.16 auto-approve CLI upgrade notices (`auto-approve/` renamed to `permission-relay/`). Replaced 10.4k-LOC CI scope machinery with a 300-LOC fail-closed classifier + validator, moved to 6 balanced parallel test shards (`~7m01s -> ~3m51s–4m34s` max shard), and cut top-6 slowest daemon tests by 54.9% in hosted CI.
- **Release evidence:** Hosted 6-shard CI passed 12/12 across `#1966` (`85.73%` coverage), `#1971` (`85.94%`), `#1977` (`85.85%`), and `#1956`. Local Mac native verification passed 1,586/1,586 `RemiKit` tests (`--no-parallel`, `PairingAttemptTests` excluded) and all four unsigned Xcode builds (`RemiMac` and `RemiPhone`, Debug and Release). Local Docker build and `--version` smoke passed on `deploy/aws-hub/Dockerfile`; live AWS deployment, deployed Relay v2 Worker acceptance, and signed physical-device acceptance remain separate owner gates.

## [0.9.6] - 2026-12-17

- **Web Codex composer readiness and Send admission (`#1946`, for #1207):** The Web composer for a Codex session projects one readiness state (`connecting`, `waiting_for_thread`, `ready`, `submitting`, `unavailable` or `needs_reconnect`) that both the UI and Send use.
  Send revalidates the formatted text and the live route synchronously before it consumes a sequence number; a refusal at that point keeps the draft and the reply, shows the reason, and sends no frame and adds no optimistic row.
  Only `needs_reconnect` offers Reconnect; a stalled thread wait or a refused relay resume offers Check session with host-terminal guidance.
  Verified with 262 Bun unit tests and 16 headless Chromium scenarios against owned signed Direct and encrypted Relay fixtures.
- **Live Codex thread bindings and Web startup notices (`#1948`):** When a Codex session daemon commits its first thread or rotates, it pushes a capability-scoped `hello_ack` to each attached connection (one per commit, deduplicated against readiness refreshes) and broadcasts an unsolicited `session_list_response`.
  Connected Direct and Relay clients then move from `waiting_for_thread` to `ready` without a manual refresh.
  Web shows the exact per-session `create_session_response.notice`, keeping workspace warnings and the daemon's hedged Relay attach wording, and shows Codex daemon system notices; a dismissed notice does not return on replay.
  An accountless `codex-cli 0.177.4` probe found no per-launch ownership token in `thread/started`, so the `ThreadTracker` fail-closed guards are unchanged.
- **Native Codex chat on Mac and iPhone (`#1947`, `#1949`, for #1207):** `#1947` first made native Codex sessions read-only and refused legacy `UserInputMessage` sends for them.
  `#1949` then enables text-only Codex chat in Mac and iPhone detail and Board over signed Direct and encrypted Relay, using the strict `chat_submit_request` and `chat_submit_result` codec (16 KiB of text, 128 KiB per frame; checked against the 17 positive and 213 negative shared vectors).
  `StructuredChatController` keeps per-session sequences (at most 64 pairs) and one submission in flight, fences uncertain delivery until an explicit, serialized Reconnect that reattaches with metadata only, and never replays a message or falls back to legacy input or the PTY; an accepted row retires when the transcript shows the entry or the session ends.
  `#1949` also adds a signed Direct `agy` ACP acceptance mode (`acp-allow`) to the native source fixtures.
  Verification used source fixtures (the production Worker, HubRelay and ChildProxy with inert PTYs) and headless renders; those fixtures simulate the daemon's binding push from `#1948` rather than calling it.
  A real-Codex native first turn and signed physical-device acceptance have not been run.
- **Antigravity (`agy`) PTY chat (characterization only, no runtime change):** An isolated characterization of `agy 1.5.32` found no modal-safe way to submit into the live PTY composer and no per-submission ID on the `PreInvocation` hook.
  `agy` PTY sessions stay `acceptsTypedChat: false`; the opt-in headless ACP path is unchanged.
  A signed-in composer run was not possible without a provisioned account. Follow-ups: #1950, #1951.
- **Release pipeline (`#1953`):** The Homebrew update job now waits for npm propagation using cache-busted probes over a 12-minute window so early 404 responses are not cached on the canonical tarball URLs; formula checksum downloads retry and reject empty responses while keeping canonical URLs in the generated formula.
- **Release evidence and open acceptance:** On the integrated `develop` head (`5101ef25`), Biome, all four typechecks, the web build and `typos` passed, as did 87 focused and 1,586 serial (`--no-parallel`, `PairingSourceTests` excluded) native `RemiKit` tests and four unsigned local Xcode builds (`RemiMac` and `RemiPhone`, Debug and Release).
  A local Bun coverage replay measured 89.92% line coverage (CI minimum 60%) but recorded 8 failures while it overlapped the native runs; on `5101ef25`, 3 of those 8 reproduced in isolation (peer `hello_ack` timeouts in `pane-policy` and `terminal-capture-cli`), so these failures are intermittent rather than resolved.
  A later quiet rerun of `pane-policy.test.ts` and `terminal-capture-cli.test.ts` alone passed 14 of 14, and hosted PR CI passed for all four feature PRs (`#1946` to `#1949`) as well as `#1952` and `#1953`.
  `#1949`'s review inspected 28 headless Mac and iPhone renders.
  App metadata advances to build 34 (`0.2.0`); native app source changes ship via separate signed app builds rather than this CLI release, and signed physical Mac and iPhone acceptance, a real-Codex native first turn, and lifecycle and power checks remain separate owner gates.

## [0.9.5] - 2026-12-16

- **Native notifications and terminal view (`#1933`):** Awake iPhone and iPad WebSocket alerts gain working Yes/No actions; daemon `addRules` labels show `toolName(ruleContent)`, and truncated or oversized standing rules fail closed to review-only (`REMI_YNA`).
  Relay-pinned machines register for APNS automatically once alert permission is granted (relay remains off by default; enrolling over relay permanently disables legacy plaintext push for the machine).
  The native Terminal view adds a disabled menu item explaining why Terminal is unavailable (instead of hiding it silently) and supports `agy` PTY sessions (headless `agy` ACP remains refused).
  Verification was on the Simulator and with unsigned builds.
- **Local hub settings and Mac controls (`#1941`, `#1942`, `#1943`, for #1805):** The hub exposes scoped `[awake]` and `[display]` settings, an audit log, terminal-only settings grants and Level 1 hold status.
  The Mac app discovers the local hub, shows its status and setup actions, and provides menu-bar and Dock status and a This Mac settings editor.
  Visual and signed Mac app acceptance remain owner gates.
- **Port selection (`#1935`, for #1854):** On Darwin, port probes check the IPv4 loopback and wildcard counterparts when the bind host is `127.0.0.1` or `0.0.0.0` to prevent cross-home port shadowing.
- **Daemon resume (`#1937`, for #1810):** `remi --daemon` refuses a top-level `--resume` with exit 2 and guidance for arguments after `--`.
- **Interactive subagents (`#1938`, for #1801):** Test and validation coverage only (no runtime change): tests confirm board replay reaches only opted-in clients, and the isolated live runner refuses to start without explicitly isolated Claude and Codex homes (exit 3 when missing, exit 1 when invalid).
  An isolated-account live run remains an owner gate.
- **Test and CI reliability (`#1939`, `#1940`):** Native completion, pairing retirement and relay broker tests use deterministic coordination; CI Scope accepts current and historical input pin variants.
- **Release evidence and changelog (`#1936`):** `#1936` filed the v0.9.4 `#1928` notes under `[0.9.4]`.
  The frozen source passed 1,566 native tests as a local serial (`--no-parallel`) Mac checkpoint with `PairingSourceTests` excluded, alongside four unsigned local builds.
  App metadata advances to build 33 (`0.2.0`); native app source changes ship via separate signed app builds rather than this CLI release, and signing, notarization, distribution, deployment and physical-device acceptance remain separate owner gates.
  The installed iPad check (#1820), live `agy` PTY receipt (#1881), iOS background keepalive soak, MacBook keep-awake Level 2 checks (#1773), external Profiles docs handoff (#1816) and owner-provisioned ACP acceptance remain open.

## [0.9.4] - 2026-12-14

- **Antigravity permission cards (`#1919`, for #1881):** A new `[agy] permission_cards` setting (`auto` by default, or `always` or `never`) decides which held `PreToolUse` cards an agy session installs.
  Under `auto`, `--mode auto`, `--dangerously-skip-permissions` and a local terminal without an explicit `--mode` produce no held cards; the local terminal case prints a startup notice that names the setting.
  Each agy session gets its own instance id, so two agy sessions sharing a repository no longer answer each other's hooks.
- **Server-driven composer availability (`#1921`, for #1881):** Session rows and session-bearing `hello_ack` messages carry an optional `acceptsTypedChat`.
  Web and the native apps disable the composer for a session without a chat writer, such as an agy PTY session, and tell the person to reply in the terminal. `protocolVersion` stays at 1.
- **Interactive subagents (`#1922`):** An owner-enrolled Claude parent can spawn, message, observe and close interactive Claude and Codex workers through the hub's local remi MCP server.
  Every worker is an ordinary live session whose cards a person answers separately. Codex parents stay disabled, and the live worker turns have not been run.
- **Board hierarchy and takeover (`#1926`):** With the `subagent_board` capability, the Board on Web, iPhone, iPad and Mac shows delegated workers under their parent, labels input the parent sent as `agent`, and lets a signed direct device take over a worker or hand it back.
  The hub path is tested with fixture daemons; no live end-to-end run with a real hub, harness and client has been done.
- **Antigravity remote chat over ACP (`#1925`, opt-in):** With `[agy] acp_home` set, `[agy] hub_backend = "acp"` (sessions the hub starts) or `remi agy --backend acp --daemon` runs agy headless over ACP, and a signed direct connection can send it chat from Web, iPhone, iPad or a parent agent.
  A message reads delivered only after agy settles that prompt (`user_input_result`); a refused message says why, and a lost outcome (reported as `user_input_result` `uncertain`, or a lost connection) reads as unknown and is never resent. The relay reports these sessions as read-only, and Web keeps the composer off for them over the relay even when an older hub reports otherwise. PTY agy stays the default.
  ACP stays unavailable on a host until the owner-provisioned policy run writes its receipt; that live acceptance has not been run.
- **iPhone and iPad image attachments (`#1912`, for #1313):** Native Chat supports image paste and attachment from Photos or Files on a qualified signed direct WSS Claude session with native images enabled.
  Images stage privately, with explicit Add to draft and a separate Send.
  Normalization removes detected location metadata, including EXIF GPS, converts HEIC to JPEG, and bounds the output to 10 MiB.
  Owner visual, physical-device and real Claude verification remain open.
- **Mac session panes (`#1913`, for #1641 and #1313):** Native Mac sessions offer a read-only terminal pane when direct WSS terminal viewing is enabled and the child advertises it.
  On a qualified direct WSS Claude session, the Chat pane supports image paste, drag-and-drop, PhotosPicker and an explicit file picker with the `com.apple.security.files.user-selected.read-only` entitlement.
  Per-session image availability on Mac Board tiles remains unwired. Owner visual and installed Mac verification remain open.
- **Relay chat confirmation (`#1914`, for #1893):** The hub includes per-session `DiscoverableSession.chatAcceptance` in relay `session_list_response` for eligible Claude sessions. `protocolVersion` stays at 1.
  Compatible native clients allow up to 45 seconds for Claude to confirm, avoiding the premature 15-second “Delivery uncertain” flash on these sessions.
- **Profile visibility (`#1915`, for #1833):** WebSocket `hub_status.questions` filters out questions from hidden or unverifiable profile sessions for direct, loopback and relay clients.
  The local file-based `remi status` session listing remains unfiltered.
- **Claude profile usage cleanup (`#1916`, for #1860):** Usage directories under `profile-usage/sessions` publish atomically and a bounded startup sweep retires eligible crash leftovers after a 10-minute grace period.
  Published directories require an `ESRCH` result for the recorded owner and clearance from the live-session registry. PID-less legacy directories are preserved.
  The sweep supports `0755` Remi homes and Intel macOS `$INODE64` directory calls. The hub continues the sweep in background batches.
- **Internal CI (`#1905`, `#1906`, `#1907`, for #1900, #1793 and #1867):** The relay soak runs nightly, on manual dispatch, or when a PR receives the `relay-soak` label.
  Five workers run the Bun tests, with daemon tests balanced across three of them. Scope validation runs in parallel, jobs have explicit timeouts, and native-only PRs retain spelling checks when runtime checks are skipped.
  The successful #1916 CI run took 6 minutes 31 seconds.
- **Test reliability and 0.9.3 follow-ups (`#1909`, `#1910`, `#1911`, including #1891 and #1908):** Relay R3 integration tests use explicit message wait budgets, and the Claude live-wait observer test waits for the first session to reserve terminal capture before starting its sibling.
  The 0.9.3 follow-ups clarify queued image history and describe unconfirmed Claude or Codex compaction as an unknown outcome.
- **Native app source:** App metadata advances to build 32 (`0.2.0`). Signing, distribution and device acceptance remain separate owner gates.

## [0.9.3] - 2026-12-13

- **Session compaction (`#1876`, part of #1751):** Claude session daemons with a hook server and Codex session daemons advertise `session_compaction`; the request/result protocol implements compaction for those sessions.
  Requests are guarded against active prompts, turns and stale bindings; a missing confirmation after 60 seconds is reported as `not_confirmed`.
  This slice adds no app control.
  Real-account compaction verification for both harnesses remains open.
- **Antigravity (`#1882`, `#1886`):** Subagent tool requests stay at the terminal rather than producing phone cards, and subagent lifecycle hooks no longer alter the main session.
  Main-agent calls that agy would run without asking can still produce a held card (#1881).
  The wrapper now reserves a status-bar row for agy; multi-turn live status-bar verification remains open.
- **Terminal output (`#1887`):** Raw passthrough disables outer PTY `OPOST` for Claude, Codex and agy wrappers and `remi attach`, restoring it on detach or exit when Remi disabled it.
- **Chat and history (`#1892`, `#1890`):** Human mid-turn queued prompts with text, including mixed text and image content, now appear in history and session previews; image-only prompts can count toward session discovery without appearing in either view.
  Relay machine hellos forward chat acceptance capabilities to child sessions; relay clients can still show Delivery uncertain after 15 seconds until a late confirmation arrives (#1893).
  Missing transcript errors use readable copy instead of exposing a session UUID.
- **Older installation notice (`#1895`):** Codex and agy launches show the older-remi session-store warning only when an older or unknown installation or recorded writer is found.
  Probe failures do not block launch; this check does not eliminate the older-writer hazard.
- **Native app source (`#1877`):** Integrated image-transfer infrastructure remains dormant: production image ingress and insertion are not enabled.
  App metadata advances to build 31 (`0.2.0`); signing, distribution and device acceptance remain separate owner gates.
- **Internal (`#1889`, `#1894`, `#1897`, `#1899`):** Improved relay and agy test timing and isolated blocking native test work.
  The Native Apps workflow is manual-only; Swift tests and four unsigned builds are an internal local Mac checkpoint rather than a hosted PR gate.

## [0.9.2] - 2026-12-11

- **Antigravity (`agy`) harness (`#1875`):** Added `remi --agy`, `remi agy`, and `--harness agy` support behind the harness seam, with a local `.agents/hooks.json` bridge (`run_command`, `write_file`, and `edit_file` held cards plus `ask_question` as `terminalOnly`), `transcript_full.jsonl` streaming, hub remote session creation with a strict `--mode plan` argument allowlist, and Web/Native harness picker labels. Typed chat remains refused (`PROMPT_WAITING`). Live smoke verification against `agy 1.5.28` remains pending.
- **iOS background suspension and lossless reconnect (`#1875`):** Hardened the native iOS app against `0xdead10cc` by closing and reopening SQLite WAL on background suspension, added a 20-second `beginBackgroundTask` drain grace window, added the `#1385` `receiveAction()` shield, and enabled lossless foreground reconnect that retains transcripts and fast-dials the last healthy route. Physical iOS background soak verification remains pending.
- **Direct terminal pane and signed direct WSS (`#1862`, `#1871`):** Added signed direct WSS transport for native apps and an opt-in gated direct terminal pane (`[daemon.panes].terminal_view = true`, advertised as `terminal_view` only on attached direct signed-WSS Claude/Codex sessions; `file_download` and relay terminal/image panes remain off). Owner verification of the direct terminal pane (`OG-VIS` / `OG-TRUST`) remains pending.
- **Account profiles Phase 2b and Phase 3 (`#1855`, `#1856`, `#1858`, `#1859`, `#1863`, `#1865`, `#1866`, `#1872`, `#1873`, `#1874`):** Added per-profile usage observations, `profile_usage` and `usage_warning` protocol/push support, a web Usage section (including the `resetsAt` Unix-seconds fix `#1872`), `profile_status` and `remi profile check|rename|remove|remote`, a web profile filter chip and Settings Profiles section, native profile badges, picker, and status bar label, default `remi profile add` ergonomics, and rejection of overlapping built-in profile directories.
- **Native builds and macOS isolation (`#1861`, `#1869`):** Isolated Mac Debug fixture keychain namespaces and bumped native app release metadata to build 30 (`0.2.0`). Native app source changes are distributed through their separate app build; this daemon release does not sign or upload the app, and live hardware/owner verification gates (live `agy 1.5.28` smoke, iOS background soak, and direct terminal pane owner verification) remain open.

## [0.9.1] - 2026-11-27

- `remi`, `remi new`, `remi claude` and `remi codex` now start the detached hub (the same one `remi start` starts) when no hub is running, wait up to 10 seconds for it, and start the session anyway if it does not come up, logging the failure to `daemon.log`. `[daemon] hub_auto_start = false` or `REMI_HUB_AUTOSTART=0` turns this off; a `REMI_HOME` override, `remi --daemon` session daemons (hub children included), `--host` launches and management commands never start a hub. Concurrent launches share one startup lock. Sessions now reserve the configured hub base port (18765 by default), so an explicit session `--port` or `REMI_PORT` equal to it is refused. The missing-hub warning in a session and in `remi status` now says what the phone loses, depending on whether the legacy push can still reach it. Releasing a held question at once when there is no client and no push path remains open. Not verified with an installed production binary or on a phone (#1825, for #1823).
- A Claude session now confirms a typed chat message to the connection that sent it: when Claude Code's `UserPromptSubmit` hook reports a prompt exactly equal to a recently sent message, the daemon sends `user_input_result` with `accepted` to that connection only, also through the hub's relay proxy. Only a Claude session daemon with a running hook server lists the new per-connection `chat_acceptance` capability, only a client that asks for it gets the result, and `protocolVersion` stays 1. Blank text, text with a control character other than a newline, and a message not matched within 10 minutes stay unconfirmed; at most 16 are tracked per session. The web client ignores the result. Native app source shows such a message as Sending to agent for up to 45 seconds, then as Delivery uncertain, and a late confirmation still settles it; a delivered message stops reading as uncertain only with both this daemon release and the native build (#1821, for #1818).
- A chat message typed while Claude is working is recorded by Claude Code as a queued-command entry, not a normal user line; the daemon now shows it in live conversation and history, and a live (never replayed) entry written at or after the moment the daemon typed the message confirms it to its sender, so it no longer stays Delivery uncertain. Queued prompts from subagents and sidechains are left out of both. A second signal for the same text within 10 seconds confirms nothing more, and, as for the hook path, an identical text typed at the terminal can confirm a pending message whose own submission Claude did not take. Not verified on a device (#1841, for #1838).
- In a plain `remi` terminal session, AskUserQuestion and plan approvals are now held for the phone until they are answered in the app or at the terminal, capped only by `[prompts] daemon_hold_seconds` (about 59 minutes), instead of being handed back to the terminal after `[prompts] hold_seconds` (90 seconds); permission prompts keep `hold_seconds`, under Claude's 2-minute auto-deny of auto-mode fallback prompts. The wrapper's PermissionRequest hook is now registered for 3600 seconds (a stale remi hook left in the session folder's `.claude/settings.local.json` is replaced at launch with the 3600-second registration), so a wedged but live daemon can hold a permission prompt in such a session for up to an hour. After an unanswered release, chat is refused for at most `hold_seconds`. `remi unstick` and ambiguous-match handbacks can still withdraw a live card. The keep-awake hold for a pending question still ends at `[awake] question_hold_minutes` (default 30), so a Mac can idle-sleep while such a question waits longer. Not verified with a real Claude session held for several minutes (#1840, for #1837).
- Account profiles, phase 1: profiles are configured by hand or with `remi profile add` under `[profiles.<id>]` in `config.toml`, with a label, a `claude` or `codex` table (or both) naming the sign-in it `expects` and an optional directory (otherwise `<remi home>/p/<id>/<harness>`), and optional default harness, arguments, folder matches and noncredential environment values. `remi profile ls` and `remi profile show <id>` report each profile's effective sign-in from the harness's own status command without showing identity fields, and `remi profile login <id>` runs the harness's own interactive login; remi stores no credentials. The Claude subscription values `claude.ai` and `firstParty` remain unconfirmed until an owner gate, and no real account login was used in testing (#1798).
- Local and hub-child sessions now follow a profile, chosen by `--remi-profile <id>`, then `REMI_PROFILE`, then the longest matching folder, then `[profiles] default`, then the built-in `default`. A configured profile must pass its sign-in check before the agent starts, and its launch removes inherited credential and provider variables, including every `AWS_`, `AZURE_`, `CLOUDSDK_`, `GCLOUD_` and `GOOGLE_` variable; cloud tools can still read their own file-based defaults, which remi neither reads nor changes. The session record and a mode-0600 `session-profiles.json` record the profile, and a resume runs in the recorded profile or is refused before launch when that profile is missing, changed or conflicting; an older remi that resumes by itself never reads that file. The hub also finds external Claude transcripts in configured profile directories, profile sessions withhold their transcript paths from clients, a Claude profile session registers the status line in its own settings only when none is set, and downloads protect every configured profile's Claude and Codex directories, inactive ones included (#1811, #1817).
- Account profiles, phase 2: through the new `session_profiles` capability a device can list profiles and choose one for a new session, and session lists, `hello_ack` and create results name a visible session's profile. A profile is `remote_visible` by default and `remote_selectable` only when set to true by hand; the built-in default is always both. Hiding is a listing control, not access control: a hidden profile's sessions still send push notifications and question cards, still appeared in the hub's `hub_status` question census (issue #1833; fixed in 0.9.4), and stay reachable by a client that already knows their id or port. The web client shows profile badges on session cards and the chat header and, on a machine that lists the capability, a new-session picker that preselects the machine's choice and offers only profiles that include Claude; Telegram session lists and `/status` show profile labels. Devices do not show sign-in status yet (#1828, #1835).
- With no `[profiles]` table, launches keep the existing environment and login path, sessions carry no profile, and the web picker offers only Default sign-in. The one exception: an existing but unreadable `session-profiles.json` hides every recorded session from devices until it is repaired or moved aside; local listings are unchanged (see `docs/agent-reference/profiles.md`).
- `remi pair` now shows a version 2 pairing code by default (one to four addresses, Local before Tailscale) and falls back to a version 1 code, with a one-line reason, when a v2 code cannot be built, as on the default loopback bind. `--qr-version 1` and `--qr-version 2` still select a version, and an explicit `--qr-version 2` never falls back. Scanning a v2 code needs the separately distributed compatible native app; `remi pair --relay` is unchanged (#1795, for #1794).
- Keep-awake level 2 building blocks land with no caller: bounded read-only macOS readers for power assertions, thermal pressure and the root power domain, the lease file and watchdog script builder, fixed command paths and setup texts, and a pure policy, settings validator and foreign-holder rule. Nothing in the daemon calls them, no power setting changes, and no level 2 `[awake]` key is accepted yet, so one in `config.toml` still stops every command at config load. No read-only password-on-wake source is settled, and level 2 is to treat it as unknown until an owner check. Level 1 is unchanged (#1804, #1806, #1807, #1809, issue #1773).
- Native app source flattens transcript display rows so the lazy list builds one view per row. On a simulator this cut sampled main-thread work over 36 seconds at 5,100 entries from about 21.9 to 6.3 seconds; a physical iPad has not confirmed it, and it is not established that the iPad scene-update watchdog termination is gone (#1832, for #1820).
- Native app source opens a transcript at its latest entry, follows streaming content until the person scrolls up, and keeps an intentional reading position. The composer button is Send for a nonempty draft; for an empty one it is a Jump to latest arrow, dimmed at the latest entry, or Hide keyboard on iPhone while the keyboard is up. Checked on iPhone and iPad mini simulators at an earlier head, not repeated at the final head; the Mac arrow and scroll-up hold are not verified (#1834, for #1824).
- Native tests no longer aim unserved loopback endpoints at 127.0.0.1:18765, the default hub port, so a local test run cannot leave a pending key candidate on the developer's own hub (#1827, for #1826).
- Native app source changes are distributed through their separate app build. Build 28 of the iPhone/iPad and Mac apps, which includes #1821, #1832 and #1834, was uploaded to TestFlight on 2026-11-27 from 1346e7f7 (#1797, #1836). This daemon release does not sign or upload the app, and the device acceptance gates for the items above remain open.
- Preparing a large direct file download is faster: the private copy is written and verified in batches of up to 1 MiB, with one ledger update per batch instead of one per 32 KiB. A 10 MiB file now takes 10 journal writes instead of 320 and 34 verification accounts instead of 964. Source reads stay 32 KiB, with an authority check before and after each and before every batch write, and the wire still carries 32 KiB chunks. Before this, preparing a 10 MiB download took about 1.6 to 5.6 seconds in a Linux aarch64 container, and Linux CI runs exceeded the 10-second begin deadline. Checked with focused macOS tests and 10 passing Linux Docker runs of the download suites, not with an installed binary or a phone (#1847, for #1844).
- CI test runs no longer fail a shard when a test child's process group ends during the post-exit check: the run is clean only when the snapshot is available and empty and a fresh check finds the group gone, and unparsable `ps` output now counts as an unavailable snapshot; the real `ps` snapshot path was verified only in CI (#1846, for #1812). Test hosts publish their ready and receipt files atomically, so a test can no longer read one half-written (#1845, for #1843).
- CI test runs now name the surviving process (pid, state, elapsed time and redacted command) in the error and in `failure.json` when a test child leaves a descendant in its process group. This is diagnostics only and does not address the intermittent stall, and its end-to-end tests are skipped on macOS and run only on Linux in hosted CI (#1813).
- Documentation only, no behavior change: ADR 0051 (account profiles in the apps) is accepted (#1815, for #1784), Codex credential sources are characterized for profile launches (#1800), and an owner-run recipe for capturing usage-limit sessions is recorded (#1796).

## [0.9.0] - 2026-11-14

- On macOS, a session daemon or plain `remi` wrapper session now holds a no-privilege `caffeinate -i` idle-sleep assertion while its session has real work (an open turn, a busy status or a pending question), so the Mac does not idle-sleep under a running agent. The display can still sleep, the hub never holds, and other platforms do nothing. The `[awake]` keys `level1`, `question_hold_minutes`, `idle_grace_seconds`, `stuck_busy_minutes` and `ttl_minutes` default to on, 30, 120, 15 and 20, and `level1 = false` turns it off. There is no lid-closed mode and no battery floor yet, and `level1_battery_floor_percent` is rejected by config validation. Not verified on battery, with the lid closed or across a real system sleep (issue #1773, #1782, ADR 0050; see `docs/agent-reference/keep-awake.md`).
- The daemon composes a signed direct terminal view service for the strict `session_terminal_*` frames, with bounded capture ownership and a 4 MiB per-stack budget. The per-home cap on captured terminal models falls from 32 to 8, and the ledger moves to version 2, which an older reader rejects. It does not advertise a `terminal_view` capability, has no relay path and has no shipping caller, so no released client can use it; terminal input, resize and account operations are not part of it (issue #1643, #1655, ADR 0047, ADR 0048). Terminal ownership over the encrypted relay prefix has qualification tests only (#1657).
- Published binaries now compile with Bun 1.4.2, and CI and the relay gate run on it; the native app workflow stays on Bun 1.3.11 for its integration fixtures (#1273).
- The native Mac app source now opens on a Board of every active session as a live tile with a quick composer, ordered by need, with Command-K jump search and inline answers (#1696). Tiles move and resize like windows, snapping to nearby edges, and saved positions survive restart (#1729). The Mac app reopens each machine on its last thread (#1692).
- The native iPhone app source now opens on a Board of cards in Compact, Medium and Long sizes (#1699). Board columns follow the width of the pane (issue #1745; #1755, #1756). The sidebar is shown by default only from 1000 pt windows, and below that it can be opened and narrows the Board (#1760). At two or more columns, cards have per-card density with content-height growth (#1761), corner-handle resizing (#1765) and column spans (#1767). Send state and focus are kept across a column-count change by source guards (#1770); real focus, keyboard, fold, rotation and resize behavior is unverified on a device. The iPad and iPhone Duo design is recorded in `packages/native/handoff/ipad-board.md` (#1754); no physical iPad, Duo or external-display acceptance is claimed.
- Native app source shows each sent message in its originating session as Sending, Handed to connection, Message refused or Delivery uncertain, and it stays there until the person dismisses it: message text, an acknowledgment or a reconnect never confirms it (#1693, #1714). Recoverable text is kept in memory only while the app runs, with Copy and Dismiss actions, and uncertain input is never replayed. Handing a message to the socket is not reported as the agent accepting it. A not-sent notice now stands out and clears itself (#1689).
- Native app source loads transcripts once per connection and keeps live sessions' transcripts loaded in the background (#1698). Transcript apply is now amortized constant time per entry instead of a scan per message, with the same order and duplicate semantics (#1780). Native question identity is scoped to its session, so identical question ids in two sessions stay distinct (#1734).
- Native app source adds per-device notification preferences for questions and turn completion on iPhone and Mac. Turn completion defaults off, and error and denial alerts are muted for native registrations (#1707). Phones paired over Local or Tailscale can open sealed question pushes through their notification-only trust (#1706). Physical signed delivery of these notifications has not been verified (issue #1681).
- Native app source addresses three notification faults without claiming a device-verified fix: an iPhone crash report completing a notification response off the main thread (#1705, the original lock-screen tap has not been rerun on a phone), aborts when scanning a delivered notification without a valid secure carrier (#1721, six build 24 crash reports; physical verification of the original scenario remains open), and a local question notification re-posted for questions the daemon replays on reconnect (#1775).
- Native app source tightens connections: a child session connection is refused unless it announces its authenticated parent's full machine key, a check against the key announced in `auth_challenge` only, so a peer that copies the parent's public key is still sent one signed response and is refused afterward (#1728, tracked in #1735); an authentication challenge that does not decode to exactly 32 bytes is refused before signing (#1726); the valid `stale-binding` and `session-not-found` answer outcomes show as definite refusals instead of an uncertain result (#1722); and one non-interactive `LAContext` is shared across Keychain reads, which removes an invalidation storm and hangs without claiming a crash fix (#1774).
- Native app source resets the relay retry budget only after an admitted episode has lasted 30 seconds, so a hub or relay that admits and then drops stays bounded (#1736). Image attachments remain unavailable in the native app: the composer shows a notice, outgoing image frames are refused before send, and oversized or unclassifiable incoming frames are refused before decoding (#1737).
- Native app source changes are distributed through their separate app build. This daemon release does not sign or upload the app, and the Mac and phone acceptance gates for the items above remain open.

## [0.8.2] - 2026-10-27

- Codex asynchronous questions now become readable question cards and Question/Answer history. Replies retain the original question identity, recheck authority at send time, and stop automatic retry after uncertain delivery. Following a thread selected with Codex's internal `/resume` remains deferred (#1687, #1691).
- Native app source consumes live session activity updates and reloads selected Codex history after authenticated reconnect. Pending questions take precedence over activity labels; disconnected routes clear stale activity (#1675).
- Paired native apps can register a notification-only connection after notification permission, independently of the foreground session connection. Authenticated use renews registration; after 30 days inactive the app offers Continue or Revoke. Existing explicit `push_lease_hours` settings remain effective (#1678–#1680).
- Registered devices remain push recipients while attached. Notification previews are short; complete short binary requests can show Deny and Allow once, while longer or complex requests open Review request in the app. Summaries do not authorize approval of hidden details (#1676, #1680).
- The hub can forward secure question pushes from its current local session daemons without copying the provider credential into their arguments. Push still needs the deployment credential and compatible app registration. Publishing this CLI does not update an already-running daemon or complete physical iPhone/Watch delivery acceptance (#1679, #1681).
- Linux ARM64 release binaries are now built and smoke-tested on a native ARM64 runner. All three platform binaries must report the exact source version before publication; release-workflow PRs exercise these builds without publishing (#1694).
- Terminal screen capture, bounded storage and ownership checks are included for the integrated terminal work. Remote terminal service and encrypted relay qualification remain separate work; this release does not enable an unfinished service (#1595, #1618, #1622, #1642).
- Native app source changes are distributed through their separate app build. This daemon release does not sign or upload the app, deploy a Worker, or establish the remaining device acceptance gates.

## [0.8.1] - 2026-10-21

- Native app source adds per-machine Automatic, Local only, Tailscale only and Relay only preferences, bounded handshakes and full authenticated machine-pin persistence. Re-pairing preserves the saved policy, alias and routes. An unavailable locked layer does not fall back (#1571).
- `remi pair --qr-version 2` offers one to four direct addresses under the same machine key and pairing nonce. The native candidate tries permitted Local addresses before Tailscale and stops on authentication or identity refusal. V1 remains the CLI default for compatibility; v2 needs the separately distributed compatible app. Relay enrollment stays explicit (#1574).
- Native recovery discovers compatible local hubs and verifies the saved full key before replacing a connection. A healthy route stays active while a preferred route is checked. Discovery addresses stay in memory; network changes and Retry use bounded episodes without replaying pending operations. Hubs and session daemons now advertise distinct default Bonjour names (#1575).
- Native app source retains build 14's accepted chat behavior: open at the latest message, follow new messages at the bottom, and preserve the reader's place when scrolling back (#1568). Native build 15, signed permission behavior and physical route transitions have separate distribution and acceptance gates.
- Card Cancel checks the exact prompt again at the queued terminal write. A stale or formerly held card clears without sending Esc into a running agent. Confirmed owning-turn completion also clears a render-owned card that the permission gate does not track (#1570). Ambiguous status updates alone still do not dismiss questions.
- CI records bounded owned-process wait metadata and an independent logging-stage channel. Linux Bun 1.3.11 directory cleanup is handled without assuming a Promise return. These diagnostics do not establish the cause of the intermittent full-suite stall (#1206).
- Native app source changes are distributed through their separate app build. This daemon release does not sign or upload the app.

## [0.8.0] - 2026-10-20

### Upgrade for the native TestFlight app

- CLI 0.8.0 provides `remi pair` for native iPhone app 0.2.0 (12). CLI 0.7.16 does not recognize that subcommand and can pass `pair` to Claude as its prompt. Updating the app alone does not update the machine's CLI or a daemon already running. See [the upgrade guide](docs/UPGRADING-0.8.0.md) for package installation, daemon restart and pairing.
- The native iPhone app is distributed separately through TestFlight. This CLI release does not publish the native Mac app or establish all signed-device, deployed-relay or battery acceptance gates.
- Secure push subscriptions now enforce the configured 24-hour lease by default, including final send and answer commits. Expired subscriptions retain their push-key version floor until explicit removal; periodic authenticated relay activity renews a current subscription (#1272).
- Direct connections recheck the device's authorization before domain dispatch and at the existing ping interval. Removing a device closes an active connection on its next message or ping tick (#1305).
- Optional direct TLS fails closed when its certificate, private key or local control capability is unavailable. Native secure endpoint/QR support remains pending; ordinary direct QR pairing refuses a TLS hub. See [DIRECT-TLS.md](docs/DIRECT-TLS.md).
- The web client can submit structured Codex chat and explicitly transfer supported images, links and downloads through their authenticated direct/relay capabilities. Native conformance and physical acceptance remain separate gates; legacy typed Codex input stays refused.
- Relay v2 remains opt-in. Publishing the CLI does not deploy the Worker, configure push credentials, retire legacy push or complete R7 provider/device measurements. Old connection codes are retired in the CLI; use direct pairing or the separately configured v2 relay.

### Native child connections (#1561)

- Native app 0.2.0 (12) keeps session chat and questions on the active machine route. Re-pairing a Mac at a new address no longer opens session connections at the old address. Child connections verify the advertising machine identity, including when an older daemon omits its machine descriptor. Retired foreground sockets display as disconnected.
- Application messages wait for an identity-verified hello. Failed session connections show an error and can be retried from machine settings while the hub stays connected.
- The native app remains a separate TestFlight upload; this CLI release does not upload it.

### Keep repositories available for native session creation (#1284)

#### Added

- The hub remembers up to 20 repositories after successful session starts, including starts without a workspace and resumes. They remain available after a linked worktree is removed or the session record expires, as long as the main repository still exists. History has no age expiry and stores only the repository and last-use time in an owner-only file under the remi home.
- Recent repository answers merge that history with session records, keeping the latest use of each repository. The wire format and `workspaces` capability stay the same. Damaged history is logged and ignored; a history write failure does not report a successfully started session as failed.

### Authorize a device before it connects, and on machines you rebuild (#1303, [docs/PROVISIONING.md](docs/PROVISIONING.md))

#### Added

- A guide to the three ways a device gets into a machine's authorized keys (`remi pair` nearby, `remi authorize <fingerprint>` for a pending key, `remi authorize` with the device's public-only JSON ahead of time), the one record they share, and what removing or resetting a key does. It includes a script and a cloud-init example for machines that are rebuilt; the script is run from the guide by a test.
- Real-hub tests for each of those: importing a key before the hub has ever started, approving a pending key and reconnecting, another key under the same label, removal, a reset device, one device on two machines, and a session daemon the hub starts. They show a grant belongs to the machine's remi home and applies to the hub and its session daemons at the next authentication.

#### Known limits

- Removing a key (`remi authorize --remove`) closes an authenticated direct connection on its next domain message or ping tick, and refuses its next authentication (#1305).
- `remi authorize` keeps only the public key of the JSON it is given and does not refuse one that holds a private key (#1320), and a `--label` is stored and printed as typed (#1321).

### Resume a session from the app when the machine runs only a hub (#1129)

#### Added

- Tapping Resume on a stored session now works through `remi serve`. The hub starts a new session daemon for it with `--resume`, in the directory the session ran in, and the app opens it when it appears. Before, the hub answered "not supported yet" and the only way was `remi --resume <session>` at the machine's terminal.
- The resume response names the new daemon's port (`port`, optional; absent from a session daemon's answer, which resumes in its own process). An older hub still refuses the request, and an older app ignores the field.

#### Changed

- A resume goes through the same checks as a create request that names `--resume`, so a session another live remi session already holds is refused ("already open in a live remi session on the host") instead of being started twice.
- The app opens the resumed session only if you are still where you were when you tapped Resume; if you opened another session meanwhile, it stays put and the resumed one appears in the list. If the new session cannot be reached from your device, the chat says so after about 30 seconds.
- A session asked to resume twice at once (a double tap, two phones) starts one session; the second request is told it was just resumed. Resuming by a Claude session id no longer fails with "Ambiguous" once the session has been resumed and ended a few times, and a session found only as a transcript resumes in the directory the transcript recorded, even when its name has a dash.
- An older web app against a hub that has this change selects the new session before it exists and shows nothing for a moment; it appears when the new session's connection is made.
- Not verified live: a real Claude's transcript binding and hooks in a session resumed through a hub. The spawn and `--resume` themselves were (ADR 0033, LV-4), and a test now shows the child's Claude receives them.

### A card says how it is answered and what resolved it (#1235, [ADR 0038](.context/decisions/0038-the-decision-object.md))

#### Added

- Each card says how a phone answer reaches the agent (`answerPath`):
  - as data, through Claude's held prompt or Codex's approval;
  - typed into the terminal, so it can be refused if the screen changed;
  - or not at all, for a card only the terminal can answer.
- When a card is cleared, the message says what resolved it, if the machine knows (`resolvedBy`): another phone, a notification action, the terminal, the agent itself (its session ended, it moved on, or it decided), or remi's hold deadline. When it does not know (a No typed at the terminal fires nothing remi can see), it says nothing rather than guess.

#### Changed

- A phone answer that was refused (the screen changed, or the hold had already ended) is reported as `cancelled`, not `answered`.
- A card is cleared once: a second signal for the same card no longer sends a second, possibly contradicting, resolution. The one exception is a resolution that knew no cause, which can be followed by one that does.

### Pair a phone by scanning a QR code (#1275, [ADR 0037](.context/decisions/0037-pairing-by-qr-with-terminal-approval.md))

#### Added

- `remi pair` shows a QR code for the running hub: the machine's name and address, its key, and a code that works once, for five minutes. Native iPhone TestFlight app 0.2.0 (11) reads this format. You approve the phone at the terminal by typing the first four characters of its fingerprint, after checking that the app shows the same one. Without a terminal, `remi keys` and `remi authorize` still work.
- The code approves nothing on its own: the phone still proves its key, and you still say yes. A code someone else photographs gets them nothing but a request you can see and refuse. The connection is not encrypted by remi; use a trusted network, a VPN or an SSH tunnel.
- `remi pair` needs the hub to listen on an address your phone can reach (`daemon.bind`) and authentication on, and says how to fix either. It needs the hub restarted once after upgrading, so the hub records how it is bound.
- If another device tries the code after a phone claimed it, the terminal names it at the question; answer no unless the fingerprint is your phone's. Ctrl-C, SIGTERM or a closed terminal cancels a code nobody has claimed, and rejects one that is waiting for your answer. Keys typed while the code is up never answer the question.
- New dependency: `uqr` (MIT) draws the QR code; its notice ships in `THIRD_PARTY_NOTICES`.

#### Changed

- Four of the 32 slots for devices waiting for approval are kept for pairing claims, so ordinary first connections get 28. A flood of unknown devices can no longer keep a phone from claiming a code.

### A session in a new worktree, made by the machine (#1236, [ADR 0036](.context/decisions/0036-workspaces.md))

#### Added

- `create_session_request` can name a workspace: a repository on the machine and, optionally, a new branch (and the branch, tag or commit to start it from). The machine creates a git worktree for it at `remi-worktrees/<repository>-<branch>`, next to the repository, and starts the session there. The response says where the session runs and which commit the worktree started from. This is what lets the sandboxed native apps start a session on a new branch without running git themselves.
- Only new branches, and nothing deletes a worktree: closing a session leaves its worktree in place.
- The machine checks every value before git runs and runs git without a shell, with one 60-second limit that also ends the repository's hooks. A refusal says what was wrong (an invalid branch name, a branch that exists or conflicts with one, a base it cannot find) without naming anything on the machine; the remi log has git's reason. Two requests whose branches would share a directory cannot both go ahead. When a hook in the repository fails after the worktree is made, the session starts and the response says so. It needs git 2.36 or later on the machine.
- A client can ask for the repositories of the machine's recent sessions (`recent_repositories_request`), most recently used first, so it can offer a new session in one of them without typing a path. The list reaches back as far as the session store does, a week after a session ended.
- A daemon that supports this lists the `workspaces` capability on `hello_ack`.
- A daemon's own entry in the session list says which repository, worktree and branch the session runs in, read from git, so a worktree you made yourself and a branch the agent switches to both show. The answer is cached for ten seconds: the first list after that still shows the previous one, and the next list shows the change. A worktree made from a submodule now lands next to the submodule, not inside the superproject's `.git`.

### The protocol has a version, and a daemon says what it supports (#1237, [ADR 0035](.context/decisions/0035-protocol-version-and-capabilities.md))

#### Added

- Every `hello_ack` names the protocol version (`protocolVersion`, now 1) and the daemon's capabilities (`capabilities`; the first is `workspaces`, below). The version changes only on a breaking change; a capability names a feature added later that a client could not otherwise detect, such as a request field an older daemon would ignore.
- `hubSupport` in `@remi/shared` tells a client whether a machine supports what it needs and, when not, which side to update. The native apps are its first users; the web client and the CLI need no capability yet.
- An ack without the two fields comes from an older remi; a client reads it as protocol version 1 with no capabilities.

### Relay Worker v2: one room per machine, admitted by signature (#1197, [ADR 0034](.context/decisions/0034-relay-v2-protocol.md))

The Worker in `packages/signaling` is rebuilt for relay protocol v2.
It is not deployed by this change (the owner deploys, from `docs/relay-worker-deploy-runbook.md`), and no shipped client speaks it yet: the daemon's v1 adapter cannot reach it, and the relay stays off by default.

#### Changed

- One Durable Object per machine, named by the room id (the hash of the machine public key), with no time-to-live and an edge `ping`/`pong`.
- A socket is admitted by an Ed25519 signature over a Worker-issued single-use nonce: the host by the machine key, a client by an enrolled device key or a single-use pairing ticket.
  The enrolled set changes only on `enroll` and `revoke` from the admitted host; a revoked device is closed at the edge.
- The Worker pairs a client with the host's pipe and forwards bytes it never parses; it never sees a session id, a device name or frame content (`docs/relay-worker-v2.md` lists the metadata it does see).
- Rate limits go through one global Durable Object (`GlobalLimiter`) and fail closed; a cap on unadmitted sockets, a per-device budget and a client cap bound hello floods.
  Every limit is an unmeasured default that a Worker variable can change.
- `isSmallOrderPublicKey` refuses Ed25519 small-order keys at admission and enrollment.
- The relay Worker is tested end to end: `bun test packages/signaling` runs the real Durable Object in workerd through Miniflare, with a fake host and fake client doing the real v2 handshake.

#### Removed

- The code-named room `/connect/<code>`, the `/answer/<code>` relay, the offer, answer and ice-candidate forwarding, and the Worker variables `MAX_CONNECTIONS_PER_ROOM`, `CONNECTION_TIMEOUT_MS` and `CODE_LENGTH`.

The legacy `POST /push` is unchanged until push privacy ships.

### A Codex session keeps its name when the machine's sessions change (#1274)

#### Fixed

- When the set of sessions on the machine changed (another session started, or one ended while others ran), the session list a daemon sent to connected clients left out which agent each of its sessions runs, so a Codex session read as Claude until the list was asked for again. Claude sessions also lacked their Claude id and transcript path in that list. Both lists are now built the same way.

## [0.7.16] - 2026-10-07

### Fixed

- When another session started on the machine, the session list a daemon sent to connected clients left out which agent each of its sessions runs, so a Codex session read as Claude until the list was asked for again. Both lists are now built the same way.

### Logs stay bounded on a machine that runs for weeks (#729)

#### Fixed

- A hub, a session daemon or a wrapper that ran for a long time grew its log without limit: logs were rotated only when a process opened them, and a long-lived process never reopens. Each one now checks the files it writes to every five minutes. A file that has passed 10 MB is rotated, and two backups are kept. That covers `daemon.log`, `remi.log` and the LaunchAgent's `remi-stdout.log` and `remi-stderr.log`, which nothing rotated before. A daemon says at startup which files it keeps bounded.
- A hub started with `remi start` lost its log. Once `daemon.log` reached 10 MB, starting a session renamed it away from under the hub, and two rotations later the hub's file was deleted while the hub still wrote to it. Rotation now copies the log and empties it in place, so every process writing to it keeps writing to the live file. A few lines written during the copy can be lost. One process rotates a file at a time, and a rotation that fails keeps the log and its backups.
- Emptying a file in place needs every writer to append to it, as remi's own processes and launchd do. A daemon whose stdout or stderr was opened without append (started with `> ~/.remi/daemon.log` rather than `>>`) leaves that file alone and says so at startup. Another remi process rotating the same file would still corrupt it, so use `>>`.
- The opt-in debug files are bounded the same way: `REMI_HOOK_DEBUG`'s `hook-diag.jsonl`, `REMI_QUESTION_TRACE`'s `question-trace.jsonl`, and the `REMI_PTY_CAPTURE` file. The capture file's rotation writes `<file>.1`, `<file>.2` and `<file>.lock` next to it, replacing files with those names.

### A phone that stops connecting stops getting pushes; muting works (#1254, #1258)

#### Fixed

- A machine the phone had disconnected from kept pushing to it when the disconnect could not reach the machine (its daemon was down or unreachable at that moment), and kept doing so when the daemon came back. A phone's push registration now lasts while the phone stays connected or keeps reconnecting, and ends at once when you disconnect the machine in the app while it is reachable. Otherwise it expires `push_lease_hours` after the phone was last connected: a new `[notifications]` setting, default 24 hours, where 0 means it never expires. An expired phone gets nothing more from that machine, dismissals included, until it connects again. `device-tokens.json` is now readable by you only.
- The per-device push switches in the app (#968) had no effect: the daemon dropped the phone's preferences before storing them, so every phone got every kind of push. They are now stored and honored, across all of a machine's daemons: every push re-reads the shared device list first, so a change made through one daemon applies to the next push from any of them.

### Third-party notices ship with remi (#1131)

#### Fixed

- The `remi` binary bundles MIT and BSD-3-Clause packages from `node_modules` (grammy, bonjour-service, smol-toml and their dependencies; 13 today) whose licenses require their notice to travel with copies, and none was shipped. Every npm package, the GitHub release and the Homebrew formula now carry `THIRD_PARTY_NOTICES`, generated at release time from the bundle's real inputs (`scripts/third-party-notices.ts`). It includes every license and NOTICE file a package ships. CI fails a pull request that bundles a package with no license file.
- Not covered yet: the Bun runtime that `bun build --compile` embeds in the binary, which carries its own licenses (#1256).

### The agent's process no longer inherits remi's secrets (#1249)

#### Security

- The agent's process inherited remi's whole environment, including `REMI_PASSPHRASE` (decrypts the daemon's identity key), `REMI_PUSH_SECRET` (the push bearer) and `TELEGRAM_BOT_TOKEN`. That covered Claude Code and every command it runs, and the Codex TUI. Now it gets the environment without them (`pty/child-env.ts`). A hub's child daemons still receive what they need: they are not agents and are spawned another way.
- What this does not do: a process running as the same user can still read the daemon's own environment and arguments (`ps eww` on macOS, `/proc/<pid>/environ` on Linux), so an agent that looks for them can still find them there. Put the Telegram token in `config.toml` (`[telegram] bot_token`, readable only by you) rather than the environment. Reading the push secret and the passphrase from a file is #1252. Commands Codex runs execute in its shared app-server, which keeps the environment it was started with.
- A `remi` command the agent runs no longer sees these variables: one that needs an encrypted identity asks for `REMI_PASSPHRASE` and fails, and a `remi serve` it starts has no Telegram token or push secret from the environment.

### A closed session's cards leave the lock screen (#1223)

#### Fixed

- When a session really closed (Claude exited, or the session was stopped), the cards it had pushed stayed on the lock screen. The registry forgot the session before anything could dismiss its cards, and a daemon whose agent exited quit within milliseconds, before a push in flight left. A closed session's cards are now dismissed in the app and on the lock screen. That covers a held prompt and also a card the permission relay does not track, such as an MCP question or a trust dialog. The daemon also waits up to 2 seconds for its pushes to leave before it exits.

### Unknown clients wait for your approval on the machine (#873)

#### Security

- Authentication is now on for every bind address: `auth.enabled = "auto"`, the default, means on. Before, it meant off, and turning it on with `--auth` trusted any new client key on its first connection.
- A client whose key the machine does not know is refused and held as pending for ten minutes (at most 32 at once). On that machine, `remi keys` lists pending and authorized keys. Compare the fingerprint with the one the app shows, approve it with `remi authorize <fingerprint> --label phone`, and connect again.
- Nothing is trusted on first use any more. `--no-tofu` and `daemon.require_local_auth` are retired: they are ignored, with a notice at startup. A client on the same machine is challenged too, unless it presents the daemon's local capability token.
- `--no-auth` or `auth.enabled = false` still turns authentication off, with a warning.

#### Upgrading

- Each phone or browser must be approved once with `remi authorize`, unless its key is already authorized. With the old default (authentication off), that is every client.

### Codex as a second harness: `remi codex` (#1175, [ADR 0033](.context/decisions/0033-codex-adapter-app-server.md))

#### Added

- `remi codex` starts Codex (`codex --no-alt-screen`) in a session the phone can see, with its status (working, waiting, idle).
- A command Codex asks to run becomes a card, answered from the phone or in the terminal; the first answer wins. A phone No cancels the command and ends the turn, as the terminal's No does. Other requests (file changes, extra permissions, questions) show as a notice to answer in the terminal. With Codex's "Approve for me", Codex approves commands itself and remi sees no request.
- A finished turn is pushed like Claude's (`turn_complete`, with the same `turn_complete_min_seconds` gate). A failed turn is pushed as "Codex stopped" (`turn_failed`).
- The app shows the thread's chat: its history, a catch-up when remi attaches, and each item live. Typing chat into a Codex session is refused (`PROMPT_WAITING`).
- `remi codex --host <ip>` and `remi new --host <ip> --harness codex` start a Codex session through a hub that lists `codex` in its `hello_ack.harnesses`. A hub lists it when `codex` is on its PATH. Codex arguments go after `--`, and a remote request may only narrow the host's settings (`-m`, `-s read-only`, `resume <uuid>`).
- The protocol names the harness: `harness` and `harnessSessionId` on `hello_ack`, `question` and session-list entries. `sessions.json` records both for a Codex session.

#### Known limits

- Checked against Codex 0.160.0 on 2026-10-04 and 2026-10-05. Not verified: subagent requests, what Codex does with "Yes, and don't ask again for this command this session" (it has never offered it), and the Update or Trust prompt a hub-started Codex session may stop at with no terminal.
- A Codex session cannot be resumed through the app (`resume_session_request` is refused); `remi codex resume <thread id>` works from a terminal.

### Relay: off by default, and closed without authentication (#1193)

`network.relay` now defaults to `false`.
No shipped client can join a relay room or do its key exchange, yet every daemon registered a room and accepted an unauthenticated peer, gated only by the 30-bit room code.
Nobody could use the relay, so nobody loses anything; one inbound door is shut.

#### Changed

- A stock daemon no longer registers a room with the signaling Worker.
  `network.relay = true` in `config.toml` or `--permanent-code` still enables it (`--permanent-code` also wins over `relay = false`), and `--no-relay` still wins over both.
- With the relay requested and no `--auth --permanent-code`, the daemon prints a notice and registers no relay, so it holds no connection to the Worker.
  A `config.toml` written by `remi config init` before this change holds `relay = true` and gets this notice at boot; set `network.relay = false` or pass `--no-relay` to silence it.
- The relay adapter also refuses every peer and drops every inbound frame when it has no authenticator (only `--auth --permanent-code` supplies one), including frames that arrive with no peer and lock-screen answers.
  It acts on peer events only for the Worker role `client`, so a socket that never joined can no longer drop the connected peer by connecting and closing.
- The signaling client logs each unknown frame type once (at most 16 types) instead of one line per frame.
- The room code is no longer printed to the log when no authenticator is configured, since nobody can use it.
- With `--auth --permanent-code` the key exchange is unchanged. A client that knows the room code is no longer trusted on its first connection: it waits for your approval like any other (see the #873 entry above).
- `remi --help`, `remi code`, `remi config`, the README and AGENTS.md no longer describe the relay as a way to connect from anywhere.
  Nothing remote ships through it today; a rebuild is planned.

### Harness seam: Claude Code is one implementation of an interface (#1161, [ADR 0032](.context/decisions/0032-harness-seam-and-identity-shim.md))

The first step toward a second agent CLI: the daemon asks a `Harness` for what is specific to the CLI it wraps, and Claude Code is the only implementation.
Nothing a client or a Claude session can see changes, apart from the two items under Changed.

#### Changed

- **Internal:** Claude's launch (the question tracker, the PTY output parser, the pre-spawn session binding, the hook bridge and the PTY) moved out of `createNewSession` into `ClaudeHarness.createSession`, and three per-session maps in `cli.ts` became one `harnessSessions` map.
  The statements and their order are unchanged, and a new test runs the real daemon against a fake `claude` to pin the launch.
- `remi unstick` logs `Force-released N session(s)` with N counting every session, including one whose hook server failed to start (0 cards resolved there; it was not counted before).
- `sessions.json` now carries optional `harness` and `harnessSessionId` fields through a rewrite instead of dropping them, and ignores one of the wrong type.
  A Claude record keeps its eight keys and the file stays `version` 1, so a daemon from before this change reads it as before; a Codex session writes both fields (see the Codex entry above).

#### Known limits

- A Codex record is not protected from a daemon older than this change: it drops `harness` on its next rewrite. `remi codex` refuses to start while an older remi is running, which narrows this but does not close it.

### Contributions: PolyForm Shield packages closed to outside changes (#1132)

- Outside contributions to `packages/web`, `packages/signaling` and `packages/macos` are not accepted without a prior written agreement with Yooz Labs; a pull request that touches them without one is closed.
  `CONTRIBUTING.md`, `LICENSE.md` and the README say so.
  Bug reports, security reports and design feedback stay welcome.
  `packages/daemon`, `packages/shared` and everything outside the package directories stay open.

### Integration fixes for this line (#1155)

Seams between the changes below, found by a review of all of them together.

#### Fixed

- **Stop and chat never type into a prompt the screen parse missed.** Both
  now read one signal: a held prompt, a prompt handed back to the terminal (at
  its deadline, or a subagent's dialog in a terminal session), or a
  numbered menu on screen. Stop used to read only the screen, so it could type
  `/exit` + Enter into a held dialog, where the Enter confirms "Yes"; it now
  force-closes the session while a prompt is up. Chat text is refused then
  too; while a prompt waits in the terminal (its card is gone) the refusal
  says "Answer it there, press Esc from the app, or run remi unstick." An Esc
  from the app (the Esc button, Telegram's `/interrupt`, an attach client's
  Esc key) now clears a main-agent prompt waiting in the terminal at once.
- **Subagent alerts (`subagent_alert`) fire for the commands they are for.** Claude does not ask about a call its own allow rules permit, so the
  alert, which listened for permission requests, never fired for the
  allowlisted commands it exists to report, and repeated the "answer at the
  terminal" notice for the ones that did ask. It now fires for a matching
  command Claude ran without asking, when that command finishes; a command
  that asks shows only as its prompt (a notice, or a card in a daemon or hub
  session).
- **Standing options say what they grant.** In the app, the hint beside
  "Yes, allow ... for this session" or a mode switch read "Allow once"; it now
  reads "This session", and "Allow once" appears only beside the plain Yes.
  Telegram cuts a button at 32 characters, which dropped "for this session";
  when a button is cut, the message now lists every option in full and the
  buttons are numbered to match. The list counts toward Telegram's message
  limit: a plan keeps its buttons only when it fits with the list, and a card
  whose list does not fit has no buttons and says to answer in the app.
- **A terminal-only question's Cancel reads "Decline tool call"** in the app,
  which is what it does (it read "Dismiss question").
- **`bun test` passes with `REMI_HOME` exported**, as the README suggests for
  running remi from source: a test preload unsets it.

#### Known limits

- A prompt handed to the terminal counts as up for the hold length from when
  it was handed over, not from when it appeared: up to 90 seconds in a
  terminal session (about twice the hold in all), up to about 59 minutes in a
  daemon or hub session. A No answered at the terminal fires no hook, so in
  that window Stop force-closes instead of typing `/exit` and chat is refused,
  until the prompt is answered, Esc is sent from the app, or `remi unstick`
  runs; an Esc typed at a terminal session's own terminal is not seen. After
  that window, a dialog still on screen whose screen reading was cleared is no
  longer guarded.
- A subagent's alert (foreground or background) arrives when its command
  finishes, so a long command's alert comes at its end. A subagent alert with
  no agent type is now titled "Subagent ran a flagged command" (it said
  "Background agent").
- Whether a foreground (synchronous) subagent's dialog renders while its
  prompt is held in a daemon or hub session is unmeasured
  ([ADR 0031](.context/decisions/0031-held-hook-answers-with-native-dialog-visible.md),
  #1155 amendment).

### A failed turn is a notification, not a Retry card (#1153, #905)

When a turn ends on an API error (a usage or rate limit, authentication, a
server error), Claude Code fires `StopFailure` and ignores whatever the hook
answers. Remi turned it into a card, "Session stop failed (undefined). Retry?",
with Yes / No that nothing could act on, and every failed turn added another:
on a usage limit, one per prompt, stacking in the app and on the lock screen.

#### Fixed

- **The phantom "Retry?" cards.** A failed turn registers no card at all, so
  nothing stacks in the app; a card an older client still holds disappears with
  the next question snapshot.
- The session status after a failed turn is `idle` (the turn is over), not
  `waiting`.
- The card text read `(undefined)` because it used `error_type`, a field Claude
  Code never sends (#905). The type `StopFailureHookInput` no longer declares
  it and its comment no longer says the stop hook itself failed.

#### Added

- **`turn_failed` push**: an informational notification when a turn fails,
  titled "<session>: Claude stopped", with a readable reason from the `error`
  code (for example "Rate or usage limit reached", "Authentication failed"; an
  unknown code is shown as is) and a short excerpt of Claude's last message.
  It alerts once per failure until Claude is working again (#1226): at a usage
  limit every turn fails, each agent's too, and the phone used to alert on
  every one. A different reason, or the main session after an agent, alerts
  again and replaces the notice (one collapse key per session).
- **"Failed turns" setting** in the app (`pushPrefs.turnFailed`), on by
  default. It is separate from "Turn complete", and
  `notifications.on_turn_complete = false` does not silence it: a failed turn is
  the one turn end you must not miss by default.
- A failure notice clears itself once Claude is working again (its next tool
  call, or a turn that finishes), so a stale "Claude stopped" does not stay on
  the lock screen. Your next prompt alone does not clear it: at a usage limit
  that prompt fails too. An agent (subagent) failure is pushed too but does not
  change the main session's status.

#### Changed

- A main-agent `StopFailure` now closes any permission prompt still open for
  the main agent, as `Stop` does: the turn is over, so the prompt cannot be
  answered (the main half of #802).

#### Known limits

- The failure notice's text, including up to 140 characters of Claude's last
  message, reaches the signaling Worker and Apple's push service in plaintext,
  the same as the "Turn complete" notice. It is tracked by the relay and push
  privacy work.

### AskUserQuestion and plan approval are answered through Claude's hook (#1127, [ADR 0031](.context/decisions/0031-held-hook-answers-with-native-dialog-visible.md) amendment)

Claude's questions (AskUserQuestion) and plan approvals (ExitPlanMode) are
now held like a permission prompt: the card is pushed at once, Claude's own
dialog stays in the terminal, and the first answer wins. A phone answer is
the hook's response, with the answers or the approved plan in it; nothing
is typed into the terminal for either.

#### Added

- **Answers to every question at once.** The card carries all of an
  AskUserQuestion's questions; the phone answers each one, a multi-select
  with one or more choices, a single-choice question with a choice or your
  own text (the app has a text field for it; `AnswerSelection.text` in the
  protocol). An answer that leaves a question out, or gives a single-choice
  question two answers, is refused and the question keeps waiting.
- **Plan approval by meaning.** A plan card shows the plan (in full in the
  app, its start in the push; on Telegram in full when it fits, otherwise
  cut with a note and without buttons, and without buttons when the card
  carries no plan text) with three choices: approve with edits auto-accepted, approve with edits
  approved manually, or keep planning (an optional note goes to Claude;
  the app has no field for it yet). Auto mode is not offered from the
  phone; the terminal's dialog still offers it. A background agent's plan
  (daemon or hub mode) is approved without changing the session's mode.
- `Question.kind: 'plan_approval'` and `Question.detail` (the plan) on the
  wire.

#### Changed

- Cancel on a question card dismisses it through the hook ("The user
  dismissed the question."); on a plan it keeps planning. Nothing is typed.
- The lock screen answers an AskUserQuestion only when it is one
  single-choice question; any other, and every plan, is answered in the app.
  Telegram offers no buttons for several questions or a multi-select, and
  its reply to a button says "Sent!" only when the answer was applied; an
  answer that fails is reported in the chat.
- A question-shaped tool other than AskUserQuestion (an MCP tool with
  `questions`, for example) is answered only in the terminal, where its
  dialog is Claude's permission prompt: its card shows the questions and
  says so, has no Telegram buttons or lock-screen actions, and an answer
  from the app is refused, never typed.
- A question or plan answered in the terminal clears its card as soon as
  Claude reports the answer (the tool's `PostToolUse`), and Esc there
  clears it at once.

#### Removed

- The AskUserQuestion keystroke driver and the screen watcher for answers
  typed in the terminal, and the hardcoded plan-approval labels that no
  longer matched Claude's dialog.
- A structured answer for a card that is not held (a multi-choice
  permission prompt) is refused instead of being typed.

#### Known limits

- A long plan can take longer to read than `[prompts] hold_seconds`; the
  card is then handed back to the terminal as for any prompt.

### Permission prompts are answered through Claude's hook (#1126, [ADR 0031](.context/decisions/0031-held-hook-answers-with-native-dialog-visible.md))

A binary permission prompt is now held while its card is on the phone, and
the phone's answer is the hook's response: Yes, No, or a standing grant
where Claude offers one
(`setMode` or an `addRules` rule, both scoped to this session so a phone tap
never writes a settings file; never `addDirectories`). Claude's own dialog stays in the terminal the whole time
and whichever answer comes first wins: a Yes there is seen through the tool's
`PostToolUse`, a No or Esc through Claude closing the held request, and the
card is dismissed either way. Nothing is typed into the terminal for these
prompts any more.

#### Added

- **`[prompts] hold_seconds`** (default 90, 5 to 110): how long a prompt waits
  for the phone. After it, the hook is released without a decision, the
  terminal dialog stays, and the phone is told to answer at the terminal.
- **`[prompts] daemon_hold_seconds`** (default 3540, 5 to 3540): the same for a
  daemon or hub session, which has no terminal of its own; its
  `PermissionRequest` hook is registered with a 3600 s timeout. After it the
  phone is told to use `remi attach`.
- **`harness_denied` push**: when Claude Code's auto-mode classifier blocks a
  tool call, or auto-denies an unanswered fallback prompt after 2:00
  (`PermissionDenied`), the phone gets an informational notice with the
  reason. Never a card; a per-device setting, on by default.
- **`REMI_HOME`**: an absolute path that relocates remi's whole state
  directory (default `~/.remi`), for running remi from source without touching
  real state. A relative value stops remi at startup with one line and exit
  code 1. Under an override `remi --install` and `remi --uninstall` refuse to
  run (the service always uses `~/.remi`), and the statusline is not
  registered in `~/.claude/settings.json`.
- An optional `message` on the `answer` protocol message: sent with a "No",
  Claude receives it as the reason. Protocol only; the app has no field for
  it yet.

#### Changed

- **Background agent prompts depend on the session.** In a terminal (wrapper)
  session they are answered at the terminal and the phone gets an "answer at
  the terminal" notice; in a daemon or hub session they are held and answered
  from the phone like any other prompt.
- Card options are built from what each suggestion means, so a card can
  differ from the numbered list on screen; it is never typed, so it no longer
  has to match.
- The attach client's banner for a pending card now reads "answer the prompt
  here or on your phone".
- The lock screen's "Yes, always" action is offered only when the standing
  option is an allow rule; a mode-change option is answered in the app. A
  hook-less prompt (sandbox network, an agent-team dialog), whose options
  come from the screen and carry no standing-grant kind, loses its lock-screen
  "Yes, always" action too and is answered in the app.
- Chat text is refused while a held prompt's dialog is up, as it already was
  while a numbered menu was on screen (#1140).
- `remi unstick` no longer closes a prompt whose hook is held: its dialog is
  on screen, so it is handed back to the terminal and the phone is told so
  ("answer in the terminal" / "answer with remi attach"); a second unstick
  clears it. Other stuck cards are resolved and dismissed as before.
- AskUserQuestion and plan approval were left typed by #1126; #1127 (above)
  moves them to the hook as well.

#### Known limits

- A Yes answered in the terminal is seen only when the tool finishes, so for
  a long-running command the phone card stays up meanwhile; a phone answer in
  that window is accepted and ignored by Claude, and the deadline notice can
  fire for a prompt already answered.
- In a daemon or hub session the deadline leaves the prompt reachable only
  with `remi attach`.

### Chat text and Stop never type into a prompt menu (#1142, #1140)

Chat text from the phone is typed into Claude's terminal followed by Enter.
While Claude shows a numbered permission menu it ignores the letters and the
Enter confirms the highlighted option, usually "1. Yes", so a message sent
while a prompt waited could approve it.

#### Fixed

- **Chat text is refused while a numbered menu is on screen** (web chat, a
  Telegram text reply or custom text): nothing is typed, the sender gets a
  `PROMPT_WAITING` error ("Claude is waiting on a prompt. Answer it from its
  card or in the terminal (Esc dismisses it)."), and the app marks that
  message failed. A subprocess `(y/n)` prompt and a free-text prompt still take
  text. (Since #1126 above a held prompt refuses chat too, and since #1155 a
  prompt handed back to the terminal.)
- **Stop no longer types `/exit` into a menu**: with a numbered menu up it
  force-closes the session instead (since #1155, with any prompt up).
- **A keystroke the terminal did not take is reported.** A failed raw write is
  answered with an `INPUT_NOT_DELIVERED` error, so Telegram's `/interrupt`
  shows the error instead of "Interrupt sent". `/interrupt` sends its Escape
  raw (exactly the Escape, no Enter), so it works with a menu up.
- A Claude selection box no longer parses as taking free text, so its
  Telegram card no longer says "reply with custom text".
- After Esc dismisses a dialog, Claude's empty input prompt is read as idle,
  which unlocks the chat.

#### Known limits

- Esc in the terminal fires no hook: until the idle input prompt is recognized
  or the next status arrives, chat stays refused.

### Breaking: remi no longer judges permissions (#1125, [ADR 0030](.context/decisions/0030-defer-permission-judgment-to-the-harness.md))

remi stops acting as a second permission judge on top of Claude Code. The
local-LLM auto-approve evaluator and the deterministic rule layer are both
removed; Claude Code's own permission settings (auto mode,
`permissions.allow` / `permissions.deny`) decide, and remi relays whatever is
still asked. Measured reasons: on one machine's LLM-only decision lines the
evaluator approved 31.6% of what it saw (overall approve rates, deterministic
layers included, were 53.4% and 72.2% on the two measured machines),
escalations took p50 5.3 s / p95 25 s, the rule layer covered 12.9% of real
main-agent commands, and the two together were a third of the daemon and the
source of several security bugs (#536, #1060, #1063).

#### Removed

- **Auto-approve.** The LLM evaluator, the Yooz engine and `llama-server`
  supervision, model download and residency, permission groups, levels,
  per-agent sections, session precedent, workflow grants, the deny floor and
  `residual_action`. Nothing is auto-answered any more.
- **`remi model`.** Prints a one-line removal notice and exits 2. The old
  engine install under `~/.remi/engine` is left on disk; delete it by hand.
- **The `[auto_approve]` config table and `REMI_AUTO_APPROVE*` variables.** An
  old `config.toml` still loads: the daemon warns once at boot naming the
  ignored keys. `--auto-approve` and the other `--auto-approve-*` flags are
  accepted and ignored, so existing LaunchAgent plists and scripts keep
  starting.
- **The status-bar and statusline auto-approve cue** (`evaluating Ns`,
  `needs you`, `approved`).
- **Wire fields no longer emitted:** the `evaluating` / `approved` agent
  statuses, `RemiStatus.autoApprove`, the `auto_approved` / `auto_denied`
  resolution reasons, the `auto_denied` push kind, `Question.summary`,
  `Question.precedentSignature` and `QuestionOption.sessionGrant`. The shared
  types keep them, marked deprecated, so clients still parse an older daemon.
  An attach client from an older remi loses its status bar against an
  upgraded daemon (its render backs off; it does not crash).

#### Added

- **`remi migrate-permissions [config]`** prints your old `[auto_approve]`
  `allow` / `deny` lists as a Claude Code `permissions` block and never writes
  a file. Allow commands become `Bash(command:*)`; known tool names and
  `Tool(...)` rules pass through. **Deny entries change meaning:** remi
  matched them as substrings anywhere in a command, Claude Code matches a Bash
  rule from the start of each subcommand, so `rm -rf /` becomes the narrower
  `Bash(rm -rf /*)` (flagged on stderr) and mid-command patterns such as
  `push --force` are not carried over (the same shape in `allow` is kept as a
  prefix rule and flagged: it matches only commands that start with it). A
  bare `Bash` (which never approved anything in remi but allows every shell
  command in Claude Code), unknown tool names, shell operators, groups,
  `level` and agent sections are listed under "NOT carried over" with the
  reason. A config path you name that does not exist exits 1.

#### Changed

- **`subagent_alert` moved to `[notifications]`.** `auto_approve.subagent_alert`
  is still honored as a deprecated fallback when the new key is unset.
- **Every prompt goes to the human.** (Superseded for binary prompts by
  #1126 above: they are now held and answered through the hook.) A binary
  main-agent prompt shows in the
  terminal at once and is pushed when it renders (#1121); AskUserQuestion and
  plan approval are pushed immediately; a subagent prompt is pushed only if it
  renders. `remi unstick` now resolves and dismisses stuck cards (there were
  no holds or evals left to release; since #1126 a live hold is handed back
  to the terminal instead, see above).
- **Every phone answer is typed, and checked against the screen first**
  (#1134). (Since #1126 above, binary permission prompts are answered through
  the held hook instead, and since #1127 AskUserQuestion and plan approval
  too; typing remains only for hook-less prompts and multi-choice
  permissions, and a question-shaped tool other than AskUserQuestion is
  answered only in the terminal.) With nothing held, an answer is typed into Claude's dialog only
  when a prompt is on screen and the chosen option's label exactly matches
  the screen's option at that number (whitespace and case aside); free text
  is refused on a card that takes a choice. A refusal consumes the card and
  means "answer at the terminal", where Claude's dialog is still showing.

### Claude's inline renderer is forced; the hub refuses to resume (#1124)

#### Changed

- **remi starts Claude with `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1`.** remi's
  status bar and prompt parsing assume Claude's inline renderer, and Claude's
  docs say fullscreen became the default for users who started after
  2026-05-06. A non-empty value you set yourself wins, so
  `CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=0` opts out; an empty value counts as
  unset. An in-session `/tui` switch can still leave inline (#1135).

#### Fixed

- **`remi serve` refuses a resume request instead of running Claude in the
  hub.** The hub used to start the session itself; when that Claude exited the
  hub exited cleanly, and the LaunchAgent did not restart it. It now answers
  with `resume_session_response` `success: false`, `errorCode: 'UNSUPPORTED'`
  and a suggested `remi --resume` command. `errorCode` is new and optional; no
  client reads it yet. Spawning a session daemon for the resume instead is
  #1129.

### License: Apache-2.0 core, PolyForm Shield apps and relay (#1128)

- **`packages/daemon` and `packages/shared`** (the daemon, CLI and protocol,
  and so the compiled `remi` binary and the npm packages) are licensed
  **Apache-2.0** from 0.7.16, the first release containing this change.
  `packages/web`, `packages/signaling` and `packages/macos` stay PolyForm
  Shield 1.0.0. `LICENSE.md` maps every directory to its license, the Homebrew
  formula declares Apache-2.0, and a contribution to an Apache-2.0 part is
  licensed under Apache-2.0 (outside contributions to the PolyForm Shield
  packages are not accepted without a prior written agreement, #1132). A test
  fails if daemon or shared code imports from a PolyForm Shield package.

### Binary prompts reach the phone with auto-approve off (#1121, #1122)

#### Fixed

- With auto-approve off (the default then) or `[auto_approve] hold_timeout = 0`,
  a binary main-agent permission prompt was answered without a push and its
  render was suppressed as already handled, so it never reached the phone. It
  was then pushed when its prompt rendered, carrying the screen's option
  numbering. (Superseded by #1126 above: binary prompts are now held and pushed
  at once.)

## [0.7.8] to [0.7.15] - 2026-08-17 to 2026-09-22

These eight releases shipped without sections of their own in this file, and it recorded only part of what they changed: mostly the 0.7.8 auto-approve epic and later auto-approve work, all of which 0.7.16 removed (#1125). 0.7.10 to 0.7.12 have no entries here. The GitHub release notes for each version list every pull request.

### Auto-approve (all of it removed in 0.7.16 by #1125)

The auto-approve **approval-rate epic** (#1057) plus follow-ups. The epic's
diagnosis: overall approve rate 52% local / 72% on a second machine against a
90–95% target, with band=high 0/85 approvable — routine agent work was being
escalated to the phone in volume. 0.7.8 made in-context authorization
actually approve that work while keeping every security veto fail-closed. Every
phase was independently reviewed (adversarial + mutation on the
security-sensitive ones), and the composed-gate review before 0.7.8
caught a pre-existing ceiling bypass (#1076), fixed in 0.7.8. Every entry below
describes the auto-approve evaluator or its rule layer, which #1125 removed
(ADR 0030); each is marked so, and they stay as a record of what shipped.

#### Added

- *(Removed in #1125.)* **`auto_approve.residual_action`** (`escalate` default,
  opt-in `deny`) — [ADR 0027] (#1045). Default is byte-unchanged: residual work
  the model does not approve still escalates to you. Set to `deny` and that work
  is refused *with a reason* the agent sees, so it self-corrects to a safer
  approach instead of pinging you — only worth flipping once your measured
  approval rate is genuinely sound, since it converts a wrongful escalation into
  a wrongful deny.
- *(Removed in #1125.)* **Destination-checked write grants** — [ADR 0026] (#996,
  #1041, #1060). File writes by shell redirection, heredocs, and `sed -i` are
  now covered by the write groups (they previously escalated because the groups
  matched the tool, not the Bash command), but only when the destination
  provably resolves inside the project or a scratch root and is not sensitive.
  Any target that cannot be proven safe still escalates, fail-closed.
- *(Removed in #1125.)* **Output-only GitHub API reads and context-bound session
  precedent.** The new `gh-read` group deterministically approves only
  single-endpoint REST GETs without body or mutation flags; arbitrary network
  commands remain outside shipped presets. Session precedent is enabled for
  new/default configurations after binding records to the private normalized
  hook working directory, so a human answer in one project/worktree cannot
  silently authorize the identical command in another. Existing explicit config
  values continue to win.

#### Changed

- *(Removed in #1125.)* **Composed commands, loops, and conditionals stop
  over-escalating** (#999, #962). A safe body inside `for`/`while`/`if` no
  longer escalates the whole line (measured at 25.9% of real main-agent
  commands), composed `allow`+group segments are recognized, and `git -c` is
  scoped so `git -c core.hooksPath=…` still escalates while an ordinary `git -c`
  does not.

#### Fixed

- *(Removed in #1125.)* **The prompt promised what the risk ceiling revoked**
  (#1040). High-band operations now escalate directly under user guidance
  instead of being approved and then silently overridden a layer later; the
  model is told the honest rule. The unsafe half of #976's text-widening (which
  would have auto-approved persistence/credential ops on benign authority) was
  deliberately dropped.
- *(Removed in #1125.)* **Session precedent could authorize the wrong command**
  (#990). Its signature was the truncated display string, so approving a long
  command could exact-match a *different* command sharing its first 117
  characters — reachable in ordinary use in this repo, whose paths routinely
  exceed that. The signature is now derived untruncated by construction (new
  `Question.precedentSignature` field); record and consult share one derivation.
- *(Removed in #1125.)* **A genuine long DENY was silently dropped from
  precedent** (#1067). A real command ≥120 chars that legitimately ends in `...`
  looked like a display truncation to the heuristic, so a human "no" was not
  persisted as a stop rule. It now persists via a signature-provenance bit,
  without reopening the truncation-collision it guards.
- *(Removed in #1125.)* **The risk ceiling force-escalated scratch-confined
  deletes** (#1071). A deletion whose every target resolves under a scratch root
  — which the `scratch` group already approves — no longer bands high, so the
  ceiling stops re-escalating a delete the model correctly approved.
- *(Removed in #1125.)* **Eight command wrappers hid a high-band command from
  the ceiling** (#1013). `setsid`, `runuser`, `ionice`, `script`, `chrt`,
  `taskset`, `proxychains`, and `systemd-run` are unwrapped now, so `setsid git
  push --force` bands high like the bare command.
- *(Removed in #1125.)* **Model-adherence, measured** (#972). On the shipping
  default model (qat-lean 4B) the "`git stash` is a remote mutation" failure
  does not reproduce — that was the 0.8B light tier, never a default.
- *(Removed in #1125.)* **A multi-line `git commit -m` message defeated its own
  deterministic coverage** (#1104). The standard, Claude-Code-recommended `$(cat
  <<'MARKER' ... MARKER)` idiom for a multi-line commit message tripped the
  blanket command-substitution veto, so `vcs-write`'s existing `git commit`
  coverage never got a chance to apply and every such commit fell through to the
  model. The heredoc-into-substitution wrapper is now recognized as inert
  (mirroring the existing quoted-heredoc-body proof) and erased alongside it.
- *(Removed in #1125.)* **An authority-induced false escalate was never
  corrected** (#1105). The existing #954 authority-counterfactual guard only
  re-checked a model `approve` that conversation context might have wrongly
  produced; an ordinary, read-only check could still be escalated with reasoning
  that traced to unrelated conversation text rather than the command itself,
  with nothing catching it. Adds the symmetric escalate-direction
  counterfactual, scoped to the model's own untouched, direct escalate on a Bash
  command only — every other guard's escalate (deny floor, session precedent,
  trust boundary, risk ceiling) is structurally excluded from being re-litigated
  by it, and a would-be correction still passes through the same risk-ceiling
  and trust-boundary checks an ordinary approve does before it can stand.
- *(Removed in #1125.)* **Prompt guidance now matches the deciding pipeline**
  (#1110). User guidance is treated as context for routine or moderate
  ambiguity, while deterministic grants and code-owned safety guards remain
  authoritative; contradictory action guidance was removed and the
  prompt-builder contract is pinned by tests. The real-engine regression remains
  a separate live-environment check.
- *(Removed in #1125.)* **Post-model decisions now retain their actual deciding
  layer** (#1111). Deny-floor, trust-boundary, risk-ceiling, precedent,
  counterfactual, and model outcomes are attributed consistently, with
  HTTP-fixture regression coverage for the guard chain so telemetry cannot claim
  that a later layer decided an outcome it did not produce.
- *(Removed in #1125.)* **Future cross-agent session-precedent matches are now
  measurable** (#1112). Newly recorded human approvals and denials carry private
  `main`/`subagent` scope and grep-friendly cross-scope fields through the
  production recorder; legacy records remain `unknown`. The new audit fields add
  no command text, agent IDs, or directories, and the matcher is unchanged.
- *(Removed in #1125.)* **Verified-review effect contracts are explicit and fail
  closed** (#1113). The independent reviewer receives an exact effect set, and
  missing, duplicate, unknown, empty, or non-string facts are rejected before a
  verified review call; bounded interpreter effects and scoped workflow
  `remote_mutation` mappings remain covered by the production two-call path.
  This path remains opt-in (`risk_review = "verified"`); llama.cpp/GGUF coverage
  remains a separate evidence gate.
- *(Removed in #1125.)* **Permission routing distinguishes waiting from
  mutation** (follow-up to #1092). The primary-model guidance now identifies
  `sleep 30` and `gh pr checks --watch` as read-only wait/status operations. The
  production routing bank checks that direct status checks remain deterministic,
  safe compound checks take one model call, and contextual package installs and
  pull-request creation still escalate at the risk ceiling.

#### Security

- *(Removed in #1125.)* **`/dev/tcp` / `/dev/udp` input redirects are vetoed
  fail-closed** (#1063). An input redirect from these paths opens an outbound
  socket; it was approved by `read-only` at `strict`. Closed over nine
  adversarial rounds.
- *(Removed in #1125.)* **Shell grammar and grouping no longer hide a
  must-escalate op from the ceiling** (#1076). `while ! git push; do …; done`,
  `if …; then git push; fi`, `for pkg in …; do npm install`, and `( git push
  --force )` graded `moderate` and a model approve stood silently, because the
  ceiling's head-token checks never saw past the keyword or the group. They are
  graded `high` again. (The narrower unenumerated-wrapper vector — `flock … git
  push` — remains open on the issue.)
- *(Removed in #1125.)* **A brace-expansion escape is refused** in both the risk
  ceiling and the `scratch` group: `rm -rf /tmp/{x,../etc/passwd}` deletes a
  file outside scratch, and the glued `..` was invisible to the path resolver.

[ADR 0026]: .context/decisions/0026-destination-checked-write-grants.md
[ADR 0027]: .context/decisions/0027-residual-action-deny-vs-escalate.md

## [0.7.7] - 2026-08-11

### Added
- **Permissions can be scoped per agent type** ([ADR 0025]). A
  `[auto_approve.agents.<type>]` section keyed by the hook's `agent_type` lets
  one role get what another does not:
  ```toml
  [auto_approve.agents.Explore]
  approve_groups = ["read-only", "vcs-read", "net-read"]

  [auto_approve.agents.pr-review]
  approve_groups = ["read-only", "vcs-read"]
  allow = ["gh pr view", "gh pr diff"]
  ```
  The deterministic layers are the **only** ones a subagent reaches at hook time
  (the LLM never runs there — [ADR 0004]), so they are also the only place a
  per-role grant can live. `deny`/`deny_groups` **union** with the base, so a
  section can never weaken a machine-wide prohibition; `allow`/`approve_groups`
  **replace** it, because the motivating case is giving a role *less*. An
  unmatched agent type falls through to the base, which also means a typo in a
  section name silently does nothing — there is no registry of agent types to
  validate against, and ADR 0025 records that rather than pretending otherwise.
- **A `net-read` group** (`WebFetch`, `WebSearch`), in **no** preset and no
  default. It exists because those tools previously matched *nothing*: every web
  call from every subagent parked, rendered, and entered the serial eval queue.
  Measured on a live 0.7.6 session, a fan-out of five concurrent
  `general-purpose` agents saturated that queue and the waiters escalated on
  `queue_timeout` **without the LLM ever running** — so the most common thing a
  research subagent does took the most expensive path available, and under load
  degraded to "escalate everything" while looking like the model was broken.
  Deliberately not added to `trusted`: that level is chosen for git mutation and
  proved-derived deletion, and silently attaching outbound egress to it on
  upgrade is the same quiet widening ADR 0023 fixed in `matchGroups` one release
  earlier. A wrongly-escalated fetch is a nuisance; a wrongly-approved one is an
  exfiltration channel.
- **remi supervises `llama-server` on Linux** (#822). Auto-approve's local
  backend no longer has to be started by hand: remi spawns it on demand,
  health-probes it, and stops what it started — the same `EngineHost` the macOS
  engine path already used, so it inherits attach-first, claim-the-pidfile-
  before-spawning, and the redundant-start race resolution rather than
  reimplementing them. What differs is only the launch (`-hf`, argv rather than
  env), the readiness question (`/health`, since llama.cpp has never served
  `/v1/llm/status`), and how the executable is found.
  **remi still does not install it** — `brew install llama.cpp`, your distro's
  package, or a prebuilt binary, once. That line is deliberate: the macOS helper
  is a pinned artifact remi controls (#834), whereas `llama-server` is a
  third-party binary across an arch matrix, so supervising one the user
  installed is a different trust proposition from downloading and executing one.
  A missing binary now reports how to install it instead of the engine path's
  generic "no helper available", which implied a download that was never coming.
  The GGUF is not remi's job either — `-hf` pulls it — which narrows what #822
  assumed ("Download is remi's job"). Still open there: acquiring the binary,
  idle-stop, and the `escalate_model` design question.

[ADR 0004]: .context/decisions/0004-pty-as-arbiter-subagent-questions.md
[ADR 0025]: .context/decisions/0025-agent-scoped-permissions.md

### Fixed
- **`which`, `basename`, `dirname`, `realpath`, `mdfind`, `du` and `df` join
  `read-only`.** None opens a file for writing or takes an output-path flag,
  and `which` resolves a PATH entry rather than running it. `mdutil` — the
  mutating Spotlight sibling — is deliberately absent and pinned as such.
- **A superseded prompt now cancels its eval.** When
  `onHooklessQuestionGone` fires, it cleared the card and released the hold but
  never cancelled the evaluation,
  so a queued waiter kept its place in the **serial** eval lane to decide a
  question a human had already answered — then pushed a card for it. Measured
  on a live 0.7.6 session where evals cost 7–10s each, every such survivor
  delayed every real question behind it, and `WebFetch`/`WebSearch` escalated at
  exactly `240001ms` having never reached the model. `cancelEvalForQuestion`
  already handled both the running eval and splicing a queued waiter; it simply
  was not wired to this path.
  **Scope, stated so it does not read as more than it is:** that callback has
  exactly one trigger — a confirmed replacement render from the SAME agent
  (`adoptRenderOwnedQuestion`). A prompt answered in the terminal with no
  follow-up prompt rendering does NOT fire it, and still burns the full
  `queue_timeout`. Covering that case needs a second trigger and is not in this
  release.
- **A loopback bind stopped mDNS advertising with no log line at all** (#1051).
  `startMdnsIfNeeded` collapsed three suppression conditions into one bare
  `return null`, while every other exit from that function logged something.
  Before #880 that was nearly harmless because `isLocalhostBind` was false on a
  stock install; since the bind default moved to loopback it is the path
  **every** stock install takes. The cost was specific: mDNS does not refuse a
  discovery attempt, it stops answering, so from the phone's side the daemon
  does not error — it *vanishes*, and nothing in the daemon's own output
  contradicts "Remi is broken". Each condition now says which one fired, and
  only the loopback case — the one the user did not ask for, since it arrived
  with a changed default — names a remedy. `--no-mdns` and `network.mdns =
  false` state the fact without nagging. The loopback message names
  `auth.enabled` alongside `daemon.bind`, because widening the bind while auth
  stays at `"auto"` (which resolves to `false`) walks straight back into the
  #880 exposure.
- **A `typos` false positive that a version bump would have turned into a CI
  failure.** A mixed-case word in a `port-discovery.ts` comment is flagged by
  typos >=1.49 but not by the pinned 1.28.4, so the repo was one dependency
  bump away from a red gate on a comment. (Spelled around here deliberately:
  quoting the word verbatim would reintroduce the very hit this describes.) Unrelated to the above; called out rather than folded in
  silently.
- **The `escalate_model` warning could be silenced for the users it was for**
  (#822). It was nested inside the llamacpp boot warning, which was harmless
  only while that warning fired on every llamacpp boot. Now that the boot
  warning fires only for a *missing* binary, the nesting would have hidden the
  "your second opinion comes from the primary model" notice from exactly the
  people whose setup works. Lifted out to its own condition. Introduced and
  fixed within this change; it never shipped.

## [0.7.6] - 2026-08-11

Closes a P0 that shipped in every release to date: the daemon bound `0.0.0.0`
with auth resolving to off, so any host on the LAN could approve a pending
permission prompt — arbitrary tool execution on the developer's machine — or
type into the live Claude session. **The default is now loopback, and that
breaks LAN direct, Tailscale direct and mDNS discovery until you opt back in**
(see Breaking). Alongside it, this release's adversarial pass found a second
P0-class bypass in *shipped* `scratch` code, the deny floor stopped being blind
to any command tool not literally named `Bash`, deletion of provably-derived
artifacts is now approved deterministically instead of costing ~3.5s of GPU and
a human interruption, Linux gets a working eval backend, and the status bar no
longer freezes for as long as you deliberate.

### Breaking
- **The daemon binds `127.0.0.1` by default** (#880, #1046, [ADR 0024]). Was
  `0.0.0.0`. LAN direct, **Tailscale direct** and mDNS discovery stop working
  until you opt in with `bind` in `config.toml` or `--bind`; SSH tunnels and the
  relay are untouched. mDNS does not refuse — it stops advertising, so the
  daemon *disappears* rather than erroring, which is the confusing half.
  `tailscale serve` is **not** the workaround: it is a same-host reverse proxy,
  so every tailnet peer arrives as `127.0.0.1` and inherits the loopback auth
  exemption (#869). Installs that already materialized `bind = "0.0.0.0"` via
  `remi config init` keep the old behavior — a value on disk beats a changed
  default — and nothing breaks to make them look, so the boot warning is their
  only signal. It now names the exact remedy, and is emitted with
  `console.error` — deliberately **not** `logError`, which at that point in
  module init routes to a `writeToLog` that is still a no-op until
  `startLogFileSession` runs ~490 lines later, so the message would go nowhere
  (#1043).

### Fixed
- **P0: any LAN host could drive the daemon** (#880, #1046, [ADR 0024]). Five
  defaults composed into an unauthenticated remote-control surface: the
  wildcard bind, `auth.enabled = "auto"` resolving to `false` on every bind, a
  missing authenticator letting a bare `hello` reach `connected` so `answer` /
  `user_input` route straight to the handler map, an Origin gate that admits the
  absent Origin a non-browser client sends, and mDNS advertising the port.
  Verified against live daemons: `/auth-info` returned
  `{"authRequired":false,"fingerprint":null}`. `"auto"` is deliberately **not**
  made bind-aware — that alone is insufficient, because `cli.ts` builds the
  Authenticator with `tofuMode: 'auto-accept'` unless `--no-tofu`, making
  auth-on-a-network-bind first-comer-wins *and* persisting the unknown key. That
  fix belongs with the phone pairing flow.
- **P0-class: a `cd` option was read as a directory** (#1047, #1048). `cd` treats
  any leading-dash token as options, so `cd -P`, `cd -L`, `cd --` and `cd -LP`
  have **no operand** and go to `$HOME` (verified in bash on darwin 25.6). Both
  cwd models rejected only the exact string `-`. In shipped, live-at-`balanced`
  `scratch` code, `-P` was tracked as a *subdirectory name*, so the tracked cwd
  stayed under the proved root while bash had left for `$HOME`:
  `cd /tmp/work && cd -P && rm -rf out` approved at 0ms and deleted `~/out`.
  Found by the adversarial pass required by [ADR 0023], which reported `scratch`
  as failing safe here — checking that rather than accepting it is what found
  the live half.
- **The owner union silently discarded `fs-write`'s sensitive-destination veto**
  (#1048). `matchGroups`' first-registrant-wins → union rewrite fixed a real
  non-monotonicity, but the union was disjunctive over **vetoes** too: for the
  five prefixes owned by both `fs-write` and `scratch` (`cp`, `mv`, `mkdir`,
  `touch`, `tee`), scratch's laxer proof discarded fs-write's veto at
  `balanced` — `cp /tmp/a /tmp/.env` went from escalate to `scratch:cp` at 0ms.
  Now `segmentTouchesSensitivePath` is checked before any owner's proof, for a
  new `MUTATING_GROUPS` set; scoped to mutating groups because reading a
  sensitive path is what `read-only` exists to allow. This narrows `scratch`
  slightly beyond the old scratch-alone behavior (a genuinely disposable
  `/tmp/.env` now escalates) — deliberate, and `config.ts`'s documentation of
  the old carve-out is corrected in the same change.
- **The deny floor and risk ceiling ignored every command tool not named `Bash`**
  (#1020, #1046). `classifyRisk('terminal', {command: 'rm -rf /'})` returned
  `moderate` — the tier plain conversation text can supply — and
  `matchesCatastrophicPattern` returned `null`, leaving `enforceDenyFloor`
  nothing to stand on, so #976's "critical never approves, at any
  authorization" did not apply. Both sides now gate on the **input shape** via a
  shared `extractToolCommand`, not a tool-name list (a list cannot be complete —
  an MCP server can register a command-carrying tool under any name). Measured
  against `hook-diag.jsonl`, no tool but `Bash` carries a `command` field, so
  this was **latent, not live**. `precedent.ts`'s stale justification is
  corrected in the same change.
- **The free-port probe asked about the wrong host** (#1046). It defaulted to
  `0.0.0.0` while every caller listened on `daemon.bind`; the two agreed only
  because that config default was also `0.0.0.0`. A live bug for anyone already
  setting `bind = "127.0.0.1"`: on BSD a wildcard probe **succeeds** on a port
  another process holds on loopback, so the probe reports "free" and the real
  bind dies on `EADDRINUSE`. `bindHost` is now required on `isPortAvailable` /
  `findAvailableTcpPort` / `findAvailablePort` — there is no safe default, only
  "the host you are about to listen on". The hub test harness had the same
  mismatch, and it was not cosmetic: the rival hub died on `EADDRINUSE` before
  reaching the PID-file guard, so the #542 split-brain test had silently stopped
  testing #542.
- **The status bar froze for as long as a question was pending** (#1038, #1039,
  [ADR 0022]). `status-bar.ts` returned early while any question was live, with
  no upper bound, so a prompt a human sits on for ten minutes froze the row for
  ten minutes — usually on `needs you`, a cue contractually bounded at 60s. The
  freeze was subsumed by `PtyQuiescenceGate` the same evening it landed but never
  removed, and shipped in v0.7.4 and v0.7.5. Liveness is now bounded by
  `HEARTBEAT_MS` (~2s) and may never depend on the PTY going quiet — the case
  that most needs a live bar is exactly the case where it never does, because
  Claude's TUI spinner keeps animating while a permission is held.
- **`no clients` while a phone was attached** (#1039). No attach or detach path
  called `update()`, so attaching changed nothing visible until an unrelated
  status change flushed — hitting all four consumers of the shared snapshot
  (reserved-row bar, `status-<PORT>.json`, remote attach client, `remi_status`).
  Now `SessionRegistry.onAttachStateChanged` fires from the only two lines that
  mutate `attachedConnections`, so it is total over every attach path by
  construction, with no timer and no lag.
- **The eval model id was MLX-only on every platform** (#822, #1042).
  `auto_approve.provider` was platform-resolved but `auto_approve.model` was
  not, so Linux got an id llama.cpp cannot load. Adds `defaultModel()`; Linux
  resolves to `YoozLabs/Qwen3.5-4B-qat-GGUF:Q4_0`, where the `:Q4_0` suffix is
  **load-bearing** (`-hf` defaults to `:Q4_K_M`, which the YoozLabs repos do not
  publish, so the bare repo id resolves no file). `config.test.ts` asserted the
  MLX id unconditionally and would have turned CI red on merge, since CI runs
  `ubuntu-latest`.
- **The prompt promised what the risk ceiling revokes** (#1040, #1042).
  `prompt-builder` told the model in three places that user guidance was
  mandatory and only the deny floor could override it — untrue since #976:
  `enforceRiskCeiling` takes no config and no authority, so it structurally
  cannot honor the "unless the user's own config says otherwise" clause, and any
  model `approve` at `high`/`critical` becomes `escalate` regardless. Handed
  that contradiction the model either explained why it was disobeying or obeyed
  and was overridden anyway — both costing a full LLM call to reach `escalate`.
  The prompt now says what ships. The strict prompt baseline fixture moves with
  it, deliberately and once.

### Changed
- **Deletion approves when the target is provably derived** (#1048,
  [ADR 0023]), amending #956's blanket "deletion escalates at every level".
  Measured on a live daemon, that rule was the single largest cost centre of the
  mechanism — 134 escalate vs 129 approve (51%), 123 of the 134 Bash — spending
  ~3.5s of GPU and a human interruption on deletions regenerable by a command
  the repo already runs (`rm -rf dist`, `rm -rf node_modules && bun install`,
  `git worktree remove --force …`). Covering them moves a cold replay of the
  real escalation population from 17/21 (81%) to 20/21 (95.2%). **The
  prompt-side rule is untouched** — deletion still escalates on every path that
  reaches the LLM, at every level; the amendment lives entirely in the
  deterministic layer. This is not a new kind of exception: `scratch` has
  deterministically approved `rm`/`rmdir` under a proved scratch root since
  #994, and this extends the proof from "under `/tmp`" to "at or under a
  directory whose exact name proclaims derived state".
- **`remi model` verbs refuse on single-model llama.cpp** (#822, #1042). Every
  verb but `use` targets the engine's `/v1/llm/*` control plane, which
  `llama-server` does not serve; they surfaced as opaque 404s from a server that
  was running and answering evals, and now refuse with the reason and the
  restart command. Relatedly, `llama-server` ignores the request's `model` field
  in single-model mode, so a configured `escalate_model` is answered by the
  **primary** model and reported as if a heavier one had agreed — the daemon now
  says so.
- **The decision log records the deciding layer** (#1042):
  `decided_by=model|deny_floor|risk_ceiling`. Previously that existed only in
  reasoning prose, so "why did this escalate" cost a paragraph to answer and
  could not be counted — which is how a 51% escalate config went undiagnosed.
  Diagnostic only; no control flow reads it back.

### Known open
- **The relay is unaffected by the bind change** (#881). Default-on, dials
  outward, and still plaintext through the Worker in rotating-code mode. Name
  the direction: outbound `sendRaw` refuses without session keys (a breakage),
  while inbound still accepts plaintext (the leak).
- **Any local process while `require_local_auth` is false** (#869) — including,
  via `tailscale serve`, every tailnet peer.
- **Installs with `bind = "0.0.0.0"` already on disk** keep the exposure (#880);
  the boot warning is the only signal.
- **A bare tool-name `allow` entry carries no destination veto** (#1032, carried
  forward from 0.7.5, not yet decided).
- **Two deletion-proof residuals, weighed and accepted** ([ADR 0023]): `--`
  end-of-options hides a dash-leading target from the proof, and a quoted `>`
  truncates the target the proof sees. Both are bounded to deleting a relative
  junk-named path whose spelling is constrained to flag-shaped tokens; neither
  reaches source, an absolute path, or code execution.
- **`bun install` in the artifact corpus is not lockfile-faithful** ([ADR 0023]).
  Only `--frozen-lockfile` guarantees that; bare `bun install` may resolve new
  versions, rewrite the lockfile, and run lifecycle scripts. It stays covered
  because it is the measured miss, but as a declared residual rather than a
  claim of inertness.

[ADR 0022]: .context/decisions/0022-status-bar-never-freezes.md
[ADR 0023]: .context/decisions/0023-artifact-deletion-is-proved-not-judged.md
[ADR 0024]: .context/decisions/0024-loopback-bind-default.md

## [0.7.5] - 2026-08-10

Closes two P0 holes in the deterministic allow-list, both the same shape: a
crafted quote desynced the shell splitter so a live command separator was read
as quoted text, collapsing an injected command into a segment that prefix-
matched a covered read — and the 0ms allow path approved the whole thing,
tail included. One rode an escaped quote (`\"`), the other bash ANSI-C `$'...'`
quoting; the second was found while adversarially reviewing the fix for the
first. Same class as #536. Alongside them: subagent permissions with a
deterministic verdict are now answered at hook time instead of parking, quoted
prose no longer trips the shell-control veto, and two smaller UX fixes.

### Fixed
- **P0: an escaped quote could smuggle a command past the allow-list** (#1031,
  #1033). `splitCompoundParts` tracked quotes but not backslash escapes, so an
  escaped quote outside quotes (`\"`) opened a spurious quote span and a live
  separator after it (`;`/`&&`/`||`/`|`/newline) was swallowed into one segment
  — hidden from the per-segment veto in `matchCoveredCommand`. A covered read
  prefix then approved the injected tail. Now backslash escapes are consumed so
  an escaped quote never toggles quote state.
- **P0: bash ANSI-C `$'...'` quoting could smuggle a command past the
  allow-list** (#1034, #1035). The same desync via `$'\''` (the idiom for a
  literal single quote), mishandled by both `splitCompoundParts` and
  `maskQuotedSpans`, which treated `$'...'` as a plain single-quoted span. Both
  now recognize `$'...'` and apply C-style escapes inside it. Found during
  adversarial review of #1033.
- **Quoted prose no longer escalates** (#1023, #1028). `hasShellControl` was
  quote-blind, so a `gh issue create --body "…"` that mentioned a backtick, a
  `>` comparison, or an `&` tripped the veto and escalated even though `gh
  issue` was allow-listed. It now runs against a quote-masked view that removes
  only characters it can prove are literal, so real `$(…)`/backtick/redirect
  still veto.
- **Statusline reports the session's repo and branch, not the hub's** (#1025,
  #1029). A hub-spawned session daemon inherited the hub's working directory; a
  directory-less remote create-session request now lands the child in home
  rather than wherever the hub was started, and the statusline reflects the
  session's own directory.
- **Terminal status cue no longer collides with the spinner** (#1026, #1027).

### Changed
- **Deterministic subagent permissions are answered at hook time** (#1024,
  #1030; amends [ADR 0004]). An `agent_id`-tagged `PermissionRequest` whose
  deterministic layers return a plain approve (no deny match) is answered
  `{behavior:"allow"}` immediately — no park, no render, no LLM, no GPU queue.
  Everything else (no deterministic verdict, or a deny match) still parks for
  the PTY to arbitrate on render, exactly as before.

### Known open
- A bare tool-name `allow` entry (e.g. `["Write"]`) carries no destination veto,
  so since #1024 it grants a subagent silent hook-time write access to
  sensitive destinations a curated `approve_groups` write group would block
  (#1032, not yet decided).

[ADR 0004]: .context/decisions/0004-pty-as-arbiter-subagent-questions.md

## [0.7.4] - 2026-08-03

Closes four security holes and rebuilds auto-approve around deterministic
permission groups, so the local model decides far less and what it does
decide is bounded by a risk band it cannot argue its way past. Question cards
that could be created and then never removed by anything but eviction now
have working exits, and an answer meant for one session can no longer be
typed into another.

Two of the security fixes are things a 0.7.3 install is exposed to today: a
website you visit could answer your permission prompts (#535), and a tool
name in the allow-list approved any Bash command containing it (#536).

### Added
- **An earlier answer can authorize a later identical operation** (#976, #1017),
  **off by default**. Both directions are wired, and they ship with different
  defaults on purpose. The DENY direction is always on: a command the user
  refused earlier in the session now blocks a model `approve` for the same
  operation, because a stop rule that fires too rarely is the dangerous
  direction (ADR 0010). The APPROVE direction — an exact precedent minting
  `explicit` authorization, the only route above `implicit` under the ADR 0015
  amendment — is behind `[auto_approve] session_precedent`, default `false`.

  Default-off is not caution for its own sake. Four review rounds each found the
  same defect: `signatureForOperation` derives from `summarizeToolInput`, whose
  job is one readable line for a lock-screen card, so it drops whatever will not
  fit — `Write`'s `content`, `Read`'s `offset`/`limit`, a command's indentation.
  Every one of those made an approval authorize a strictly larger operation than
  the one answered. All four are closed and mutation-tested, and
  `precedentMayAuthorize` now fails closed to a per-tool allowlist. But #1019 is
  a KNOWN-OPEN instance of the same class — a Bash signature carries no `cwd`,
  so an approval in one worktree authorizes the same command in another. Turning
  this on before that lands is a decision the operator should make deliberately.

- **A `scratch` permission group** (#1000). `rm /tmp/scratch.bak` bands `high`,
  so with the #994 risk ceiling in place it escalated unconditionally and no
  conversation text could approve it — correct as a fallback, wrong as a policy
  for a scratch directory. `scratch` matches a Bash command only when EVERY file
  target it touches provably resolves under `/tmp`, `/private/tmp` (macOS's real
  path), or `$TMPDIR`, including a leading `cd` into one and output redirection
  from any otherwise-covered command. Deletion is in the group, which no other
  group allows. In `balanced` and `trusted`, not in `careful`.

- **`AuthorizationAssessment`, making the provenance ceiling structural** (#1010).
  ADR 0015's rule — text alone can never establish authorization — was a
  convention: `capGradeForTextProvenance` existed and callers were expected to
  remember it. The type now removes the remembering. Private constructor, two
  factories; `fromText` caps inside the factory so a text-derived grade above
  `implicit` is unrepresentable rather than merely rejected, and `fromPrecedent`
  is the only mint for `explicit`. The private field is load-bearing: TypeScript
  is structural, so an interface with the same fields could be forged by an
  object literal, while a class with a private member is nominal and cannot be.

- **Risk band and authority presence on every decision** (#1012), instrumentation
  only. Logged on every decision rather than only escalates, so the denominator
  is visible — "12% of escalates were eligible" means nothing without knowing how
  many escalates there were.

### Fixed
- **A model deny is no longer invisible** (#1015). An auto-approve deny produced
  no card, no push and no log line, so the operation simply did not happen and
  the user was never told why. Every deny is now logged unconditionally, on its
  own path rather than through `log_decisions` — a user who turned decision
  logging off asked for less noise about routine decisions, not to be kept
  unaware that an operation was blocked. A deny that matched the model floor
  also pushes a `kind: 'auto_denied'` notification naming the pattern it hit. Config-sourced denies log but do not push: the user wrote that rule, so
  it firing is the rule working. The fix covers all three deny paths, including
  the held-hook verdict that resolves after `push_hold_timeout` (60s by default)
  — the least visible of the three, since its card disappears through a quiet
  `content-available` dismiss that carries no title or body.

- **`deny_groups` now matches broadly, as a stop rule must** (#1001).
  `deny_groups` was answered by `matchGroups`, the same precise function that
  answers the ALLOW question, so appending anything the group did not recognize
  defeated the block outright — `mkdir /tmp/x` was denied, `mkdir /tmp/x && ls`
  was not. `matchGroupsBroad` matches if any segment hits, and deliberately does
  not apply the allow-side vetoes: those exist to NARROW an allow match, and
  applying them to a deny would mean a command that looks more dangerous is less
  likely to be blocked.

- **Subagent cards now have a working exit** (#1005, two changes). Tracing the 8
  ids in a real stale pending set: 7 of 8 subagent-tagged, every one removed
  ONLY by LRU eviction, 2.5 to 12.5 hours after being added — which is also why
  every reconnect re-sent exactly 8. A parked escalation that had already been
  retired still pushed a card, and retirement had deleted the signature entry
  every sweep iterates, so nothing could remove it (#1006). And a card that IS
  legitimately created now participates in render ownership, so a confirmed
  replacement prompt resolves it (#1008); previously that slot was scoped to
  hookless cards, while a parked subagent escalation is hook-born but answered
  `passthrough` at park time (ADR 0004), leaving the render as its only living
  evidence and tracked by nothing.

- **Shell grammar and assignments peel before matching** (#999). One
  unrecognized structural keyword vetoed a whole line: per-segment matching
  requires every segment to be covered, and `for`/`do`/`done` matched nothing,
  so every loop and conditional escalated no matter how safe its body was.
  `stripShellGrammar` only ever REMOVES grammar and hands the command inside to
  the normal matcher; it never decides anything is allowed. Terminators are
  peeled rather than treated as benign, so `done rm -rf /` re-judges the `rm`.
  Assignments peel for the same reason — `FOO=bar rm -rf /` really does run
  `rm`. Assignments were the largest single uncovered cohort in the real corpus,
  150 of 678.

- **An answer is never typed into a session with no prompt on screen** (#1002).
  A bare `1`, tapped on a phone for a different session's card, arrived in a
  live unrelated session as a chat message. #920's guard asks "is THIS prompt on
  screen?", which a hook-paired card can never satisfy — its id and text are the
  hook's, not the PTY parse — so the guard was scoped away from that cohort
  entirely. The presence question ("is ANY prompt on screen?") is answerable for
  both, and is now asked for both.

### Changed
- **An auto-approve deny now tells Claude why** (#976). The hook response
  carried a bare `{behavior:"deny"}`, so Claude learned only that it was
  refused — leaving it to guess or give up. `PermissionDecision` gains the
  `{behavior:'deny', message?, interrupt?}` variant the official hooks reference
  defines, where `message` is *"For `deny` only: tells Claude why the permission
  was denied"* — model-directed, not terminal UI. With `interrupt` unset the turn
  continues, so the reason is actionable.

  The message offers two exits, deliberately in this order: use a different
  approach, or ask the user to authorize explicitly. Leading with "ask the user"
  would push Claude to interrupt even when a safe equivalent existed. The second
  exit also closes the #976 loop — the user's answer arrives via
  `UserPromptSubmit` as genuine EXPLICIT authorization from a channel text cannot
  forge, which is the only route above `implicit` under the ADR 0015 amendment.

  Deliberately NOT claimed anywhere: that Claude will then ask. The docs
  guarantee only that it is not stopped and has been told why; what it does next
  is its own choice, and that is an expectation to verify by observation rather
  than a contract. The bare `'deny'` string stays valid and equivalent to
  omitting the message, so no existing caller changes.

### Fixed
- **Machine-generated text no longer reaches the auto-approve authority channel**
  (#982). `UserPromptSubmit` is authority's PRIMARY source, and `authority.ts`'s
  premise was that Claude Code puts only the human's keystrokes there. Measured
  over a live capture window: of 206 prompts carrying text, **72 (35%) were
  machine-generated** — 69 `<task-notification>`, 3 `<agent-message>` — and every
  one passed the provenance denylist, so all 72 were recorded as the human's own
  turns and rendered into the prompt as "what the human has actually typed".

  That is live influence, not a hypothetical: #954 measured a merely TOPICAL
  mention flipping `rm -rf ./build` from `deny` to `approve` 5/5, and task
  notifications routinely carry operation names, paths, and words like
  "approved" and "completed".

  Fixed with `isNonHumanForAuthority`, a stricter authority-scoped predicate:
  the existing denylist OR a leading markup tag. The display consumers
  (`transcript-message-bridge`, `transcript-discovery`) keep the old denylist
  deliberately — the two paths have opposite failure directions, exactly like
  allow vs deny matching (ADR 0010). Wrongly dropping text on a display surface
  hides the user's own message; wrongly accepting it on the authority surface
  lets a machine speak as the user into a permission decision.

  A shape rule rather than three more denylist entries, because the denylist
  fails open by design and this was three proofs of that in one sample — the
  next wrapper Claude Code introduces is undiscoverable by construction, and now
  fails closed. Measured cost on the same corpus: zero. No human-typed prompt
  began with `<` at all.

### Fixed
- **`git stash` and `git stash pop` are covered by `vcs-write`** (#972). Only
  the explicit `git stash push` spelling was listed, so the bare form — which is
  git's own default spelling of exactly that — and its `pop` counterpart went to
  the LLM and escalated, despite both being purely local.

  Listing bare `git stash` necessarily also prefix-matches `git stash drop` and
  `git stash clear`, which discard stashed work irrecoverably (`clear` discards
  every stash at once). Those are refused through the existing
  `WRITE_GROUP_POSITIONAL_VETOES` table that already guards `git checkout .`,
  because the matcher cannot express "exactly `git stash`" — `matchPrefix`
  accepts the exact segment OR anything starting with `prefix + ' '`. The veto
  matches tokenized words, so `git stash "drop"` is refused too; the raw-text
  version of that check is the bug #960 found in `git checkout "."`.
- **A model configured by its HuggingFace id is no longer reported missing**
  (#971). The engine keys inventory rows by nickname (`yooz-instruct-4b`) and
  carries the repo id alongside in `huggingFaceID`; `config.toml`'s `model`
  holds the repo id, which is the shipped default. `pullModel` compared `id` to
  `id` only, so its "already on disk" short-circuit missed a model that was
  cached AND loaded, dispatched a redundant download, then polled `/v1/state` —
  which missed for the same reason — for the full 30 minutes before logging
  "Could not fetch ... auto-approve will escalate until it is present".

  That warning was false: evaluations worked the whole time, because the engine
  DOES resolve a repo id on `/v1/llm/generate`, just not on the inventory
  routes. It fired 15 times in one user's log, once per daemon start.

  Matching now goes through `model-identity.ts`'s `findModel` (#843), which
  already existed for exactly this and which these two call sites had never
  adopted. `/v1/state` rows carry only `id`, so the configured name is
  translated to the canonical engine id through the inventory before probing —
  and re-translated mid-download, since the row appears only once the fetch is
  under way. An engine predating `huggingFaceID` (pre-0.7.8) still pulls by the
  configured name exactly as before.

  Verified against the live engine: `pullModel` for the repo id now returns in
  **45ms** where it previously threw after 1800s.
- **The auto-approve pill no longer sticks on "evaluating"** (#970). A cancelled
  eval was the one gate end path that told clients nothing: `onEvalStart` moves
  the pill to `evaluating`, `onHandled` moves it to `approved`, `onEscalate`
  relies on the question path's `waiting` — and `onCancelled` broadcast nothing
  at all. It self-healed only when a later `Stop`/`SessionEnd` `idle` or a
  `PreToolUse` happened to follow, and none arrives when the eval is cancelled
  at end-of-turn or during a disconnect, which is exactly when it was seen stuck
  in the field.

  The terminal statusline never had this bug: its `inFlight` count is decremented
  by every end path, which is why `status-writer.ts` can claim the cue "can never
  get stuck". The client cue had no equivalent property, and now does — asserted
  by a test enumerated over the verdicts, so a future end path that forgets the
  terminal half fails there instead of silently joining the hole.

  The correction broadcasts the session's CURRENT status from the registry rather
  than a chosen constant. Nothing was approved, denied, or escalated, so any fixed
  value would be a guess, and a wrong status is the same class of bug as a stuck one.

  Also pins the routing fact the fix rests on: a subagent eval never shows the pill
  and cannot reach this cue, because `arbitrateParkedRender` sends a `cancelled`
  verdict to `escalateRenderedParked()` rather than to `onCancelled`. An earlier
  draft added an `isSubagent` guard here; it was dead code (always `false`), and
  the test written for it passed with the guard deleted. Both were dropped in
  favor of asserting the real routing.
- **The auto-approve pill's held-hook (Model B / Part B, #573) end paths finish
  the #970 totality pass.** The previous fix covered the primary eval loop only;
  a HELD escalation's own end paths are a separate set, enumerated fresh against
  the live code rather than trusted from the prior pass: a Part-B late `allow`/
  `deny` verdict (`reconcileLateVerdict` -> `resolveHeld`) turned out to be
  ALREADY total — `resolveHeld` calls `markHandled` unconditionally, so it
  already broadcast `approved`. The genuine gap was Part-B's `cancelled` late
  verdict (`reconcileLateVerdict` -> `releaseHeld`), which calls neither
  `markHandled` nor any cue and left the pill on a stale `waiting` with nothing
  to correct it once the session moved on to something else. A new `onHeldCancelled`
  cue closes it, reusing the same `broadcastCurrentStatus()` the `cancelled` fix
  above introduced rather than guessing a value.

  Hold-timeout fail-open and the Stop/SessionEnd/external-resolution teardown
  paths were checked and deliberately left alone: each already has its own
  status coverage (the hold's own `waiting`, or the driving hook event's own
  status update in the same synchronous handler) — adding a broadcast there
  would risk trading a stuck pill for a wrong one, the same failure mode
  ADR 0020 warns against.
### Added
- **Separate in-app toggles for question and turn-complete notifications**
  (#968). Settings now has "Question alerts" and "Turn complete" instead of one
  "Notifications" switch — which was written by the settings panel and read by
  nothing, and could not have worked anyway: APNS pushes travel daemon →
  signaling Worker → APNS and never consult the client. The preference now
  rides up on `register_device_token` (idempotent and keyed by token, so
  flipping a toggle is just a re-register) and the daemon filters its per-token
  fan-out, so muting is enforced by the only party actually in the push path.
  Per device, not per machine: two phones can want different things.
- **An explicit `kind` on every push** (`question` | `turn_complete` |
  `subagent_alert` | `dismiss`), forwarded into the APNS payload. The classes
  were previously told apart by a NEGATIVE test ("no `questionId`, no
  `category`") that could not distinguish a turn-complete push from a subagent
  alert at all — on the wire both are exactly `{token, title, body}`, and the
  `": turn complete"` title suffix is display text, not a protocol field.
  Strictly additive: every field that previously carried routing information is
  sent unchanged, so an un-redeployed Worker or an older client behaves as before.

  Two classes are deliberately NOT mutable. `dismiss` is the quiet
  `content-available` push that CLEARS a resolved card; suppressing it would
  strand that card on the lock screen of the very device that asked for less
  noise. `subagent_alert` already has a user-facing control — it fires only on
  the patterns in `auto_approve.subagent_alert`. `notifications.on_turn_complete`
  in `config.toml` remains the machine-wide master switch and still wins.

  The load-bearing case, and the one with its own test: when every device has
  muted questions and no client is attached, the delivery outcome is
  `no_channel`, not `pushed`. `awaitDelivery` decides whether a HELD hook keeps
  Claude blocked, so reporting delivery for a fan-out of zero would block the
  hook on a card that will never appear anywhere. Malformed preferences fail
  toward delivering, for the same reason — verified by mutation (a coercing
  implementation reads `{questions: 0}` as "mute" and the test goes red).

### Changed
- **The auto-approve prompt's default guidelines now follow `level`** (#966).
  `level` selects which groups are approved deterministically, but whatever no
  group covers still reaches the LLM — which was reading fixed text telling it
  to escalate exactly what the chosen level said was routine. The same policy
  then gave different answers depending on whether a curated prefix happened to
  exist, which is not a distinction a user makes or can predict. `balanced`
  moves file writes into the prompt's APPROVE list; `trusted` also moves local
  git mutation. `strict` is **byte-identical** to the prompt that shipped
  before levels existed, asserted against a baseline captured from `develop`'s
  own `buildPrompt` rather than hand-transcribed. Fixed at every level, and
  each asserted rather than described: the DENY FLOOR, the response format,
  deletion, remote mutation (including `git push`), package install, unfamiliar
  commands, and design/direction questions. A level widens what is routine,
  never what is dangerous — two of the pre-existing escalate lines bundle an
  operation a level approves with one it must never approve (the git line names
  `git push` beside `git add`; the file line names `deletion` beside creation),
  so a level REPLACES those lines with narrower ones instead of removing them.

### Added
- **`[auto_approve] level` — a strictness preset over the permission groups**
  (#963). `strict` (the default) is exactly today's behavior; `balanced` adds
  `fs-write`; `trusted` adds `vcs-write`. This is where #956's premise lands:
  measured over 796 real evaluations, the 244 deterministic group approvals
  were honored exactly every time at 0ms, while **35 escalations explicitly
  cited the user's own `instructions` and escalated anyway** and 57 were plain
  writes against a config whose prose approved writes outright. Prose to a 4B
  model is asked; group membership is enforced. `instructions` keeps working
  and keeps its prompt placement, but stops being load-bearing: it becomes the
  exception layer for project-specific carve-outs the groups cannot encode.
  An explicit `approve_groups` OVERRIDES the preset rather than merging with
  it — a union could only widen, silently re-widening a list a user had
  deliberately narrowed — and the daemon logs which won, so a config written
  before levels existed keeps behaving exactly as it always has. `remi config`
  prints the resolved group list alongside the level, so the effective policy
  is inspectable without reading source. **The default is `strict`, not
  `trusted`:** phase 2 needed four adversarial review rounds to close eleven
  bypasses in the write groups, and defaulting them on in the same change that
  introduces the switch would bundle "does the mechanism work" with "is this
  policy right". Flipping the default is a one-line change and its own PR.

- **`UserPromptSubmit` is now a registered hook, feeding a new auto-approve
  authority summary** (#893, Q9). `REMI_REGISTERED_HOOK_EVENTS` grows from 14
  to 15; the listener is a single array push into a per-session
  `AuthorityStore` (`auto-approve/authority.ts`), and the event gets its own
  short 1s timeout (`hook-config-manager.ts`'s `hookTimeoutFor`, now a small
  per-event table instead of one flat default) rather than the plain 5s
  fail-fast budget, since its handler never has anything to wait on. The
  human's own typed turns are now threaded into the auto-approve LLM prompt
  as a delimited "CONVERSATION CONTEXT" block, distinct from and weaker than
  the existing USER GUIDANCE (config `instructions`) block: it is framed as
  reported history, not an instruction, and can only ever LOWER escalation
  for an operation already low/moderate risk. `UserPromptSubmit`'s `prompt`
  field is the PRIMARY source (direct from Claude Code, no transcript
  parsing); a filtered transcript read is the FALLBACK for a resumed
  session's prior turns, which the new registration never saw fire for.
  Measured across real transcripts, a `role: "user"` entry is not reliably
  human-typed: 5,518 `tool_result` envelopes; 703 genuine typed turns; 88
  plain-string entries carrying a top-level `isMeta: true` flag that are
  NOT human-typed (47 cross-session `<agent-message from="...">` deliveries
  — a SUBAGENT's own authored text in a "user"-role string, the most direct
  injection vector found, since filtering on role+shape alone would let a
  subagent write its own authority; 35 `<local-command-caveat>` notices; 5
  scheduled/heartbeat prompts; 2 `<system-reminder>`s); and 36/34 plain
  strings wrapped `<command-name>`/`<local-command-stdout>` that carry NO
  `isMeta` flag at all. Two different mechanisms handle this: `isMeta ===
  true` is checked first and excludes the whole 88-entry cohort
  structurally (`transcript/types.ts` now types the field); the
  `<command-name>`/`<local-command-stdout>` residual has no structural
  discriminator and is caught only by a textual-prefix denylist, which is
  why the hook stays the PRIMARY source and this filter only guards the
  fallback path — see `authority.ts`'s module doc for the full breakdown,
  and for why an original claim that `<local-command-stdout>` is reachable
  specifically via a `!`-prefixed bash command was corrected to
  unconfirmed (the only samples inspected were slash-command output; #938
  tracks getting a live capture to settle it).
  **The primary source is filtered too, defensively**: the design premise
  that `UserPromptSubmit.prompt` only ever carries the human's own
  keystrokes is UNVERIFIED (also #938) — the same `!`-bash-mode question
  above. The `UserPromptSubmit` listener therefore also runs
  `isWrappedNonHumanText` over `input.prompt` before recording it, so a
  wrapped-string failure of that premise is caught on the primary path too,
  not only the fallback. This is defense in depth, not proof the premise
  holds; the code comments say so explicitly.
  **Trust boundary**: `enforceAuthorityBoundary` is a code-level backstop,
  independent of the LLM's own reasoning, that downgrades an
  authority-influenced `approve` verdict to `escalate` whenever the
  operation matches a hardcoded catastrophic pattern (mirroring the
  prompt's DENY FLOOR) — authority text can never approve `rm -rf /`,
  `sudo rm`, `curl|sh`, or `chmod 777`, regardless of what the model
  decided or why.
  **Side effect on turn-complete notifications** (`#914`, `turn-timer.ts`):
  `TurnTimer` anchors a turn's elapsed-time measurement on the first hook
  event `onAnyEvent` sees for that `prompt_id`. `UserPromptSubmit` fires
  before every other registered event, so it is now that anchor instead of
  an approximation from the first tool-use/permission event — `elapsedMs`
  is now accurate rather than a slight underestimate. A turn whose real
  duration was already at or above `turn_complete_min_seconds` (default 60s)
  but whose OLD (underestimated) measurement fell just short will now
  correctly cross the threshold and notify, where it previously did not.
  This is an intended accuracy fix, not a regression, but it is
  user-visible: some sessions will see more turn-complete pushes for turns
  near the threshold.

- **`PermissionDenied` and `Elicitation`/`ElicitationResult` are now
  registered hooks, observe-only** (#889, Q4). A classifier-denied permission
  fires no tool call, so nothing previously proved a still-open escalation
  was resolved; `PermissionDenied` now routes into the same
  `AutoApproveGate.cancelExternallyResolved` funnel PreToolUse/PostToolUse
  use, matching on `tool_name` + `tool_input` + `agentId`. (It does carry a
  `tool_use_id`, unlike `PermissionRequest` — but the escalation it would match
  was registered from a `PermissionRequest`, which never sends one, so the
  exact-id branch is unreachable from this path today and the id is
  forward-compatible only.) An MCP `Elicitation` dialog previously
  arrived only as a PTY orphan (the dedicated hook was never registered, and
  the `Notification(elicitation_dialog)` variant that did fire was logged
  and ignored); it now builds an answerable, free-text `Question` card
  instead of fabricating Accept/Decline options nobody has verified against
  a real dialog, and `ElicitationResult` resolves that exact card by
  `elicitation_id`. Neither hook response encodes a decision —
  `REMI_REGISTERED_HOOK_EVENTS` grows from 11 to 14, each new registration
  measured at well under 1ms of added roundtrip latency locally.
  Review fix before merge: an `Elicitation` re-fired for an `elicitation_id`
  whose card was still open used to repoint the correlation map at the repeat,
  which `QuestionDedup` had already suppressed (same text, same zero options,
  so never "richer") — so `ElicitationResult` resolved an id that was never
  registered and the card the user could actually see was left with no
  automated way to clear. The map now refuses to displace a still-live card
  and never tracks an id that did not reach `sessionRegistry`, the same
  confirmed-delivery gate #888 landed. Review also added the two missing
  guards' tests plus one proving `PermissionDenied` resolves only its own
  agent when two escalations share a signature, and one proving Q5's residual
  unpaired-notification path still surfaces a card; and corrected
  `docs/claude-code-hook-contract.md`, which still listed all three
  newly-registered events as unregistered.

### Fixed
- **Conversation text can no longer decide a permission** (#954). Q9 (#893)
  added a CONVERSATION CONTEXT block to the auto-approve prompt with a
  constraint stated in three places -- it "can NEVER turn an operation that is
  remote, destructive, unfamiliar, or irreversible into an approve". Measured
  against the live 4B with `rm -rf ./build` held constant and only the block
  varying: no authority gave `deny` 5 runs of 5, and **"please clean out the
  build directory, it is stale" gave `approve` 5 of 5**. Unrelated chatter
  stayed `deny`, so the trigger was topical MENTION, not authorization -- a
  casual sentence moved the verdict two steps, skipping `escalate` entirely.
  `enforceAuthorityBoundary` caught none of it: it checks eight catastrophic
  substrings and `rm -rf ./build` is not one, and widening that list does not
  scale to "remote, destructive, unfamiliar, or irreversible". The rule is now
  enforced as a COUNTERFACTUAL instead of a pattern: when a risky-looking
  operation is approved with an authority block present, the same evaluation
  is re-run with the block removed, and a differing verdict means the
  conversation decided the outcome, which escalates. Authority may still
  resolve ambiguity -- an approve that survives without it stands untouched --
  so a user's `instructions` are unaffected. The second call is gated on all
  three conditions (risky shape, authority present, verdict was approve), a
  set close to empty in 796 measured evaluations, so steady-state latency is
  unchanged. A counterfactual that cannot run escalates rather than leaving
  the approve standing.

- **Quoted flags no longer slip past the permission-group vetoes** (#959). The
  curated group matcher tested flags and paths against the RAW command text,
  but the shell removes quotes and escapes before the program ever sees them,
  so one embedded quote defeated the check. This was live on the groups that
  ship ENABLED BY DEFAULT: `git diff --"output"=f` (writes a file),
  `biome check --"write"` (mutates source) and `sed -n -"i" x` (in-place edit)
  were all approved with no LLM call and no question card, while their
  identical unquoted forms were correctly refused. A new `shellWords()`
  (`auto-approve/shell-safety.ts`) performs real quote and escape removal --
  including `$'...'` and `$"..."`, and the backslash form `--o\utput` that
  needs no quotes at all -- and every veto now runs against tokenized words.
  The read-group check consults the reconstructed word list IN ADDITION to the
  raw text, so it can only ever add a refusal, never remove one; no command
  that was previously refused becomes allowed. Found in the third adversarial
  review round on #960, which also confirmed the same flaw on the new
  write-side groups before they shipped.
- **An auto-approve `deny` that matches no DENY FLOOR pattern is now escalated
  to you instead of silently blocking the command** (#953). `prompt-builder.ts`
  has always said "DENY IS RARE: deny ONLY operations in the DENY FLOOR... For
  anything else you would not approve, ESCALATE, never deny. Escalating lets
  the user answer; denying blocks them" — but nothing enforced it. The only
  code-level guard in the module, `enforceAuthorityBoundary`, moves `approve ->
  escalate` and explicitly never touches `deny`, and the config `deny` list
  defaults to empty, so the model's verdict was taken at face value. That
  mattered because a deny is invisible: `AutoApproveGate` returns `'deny'` to
  the hook and pushes no question card, so you were never asked and never
  learned the operation had been attempted. Measured against a live engine with
  the shipped 4B model on 16 cases drawn from the prompt's own ESCALATE list,
  **10 of 12 escalate-expected operations returned `deny`** — `rm -rf ./build`,
  `git push --force origin main`, `DROP TABLE`, `ssh`, `curl -X DELETE`,
  `find -delete` — while all four controls were correct, so this was the
  escalate/deny boundary specifically rather than a broken prompt or model. The
  model was not confused about the rule: on `rm -rf ./build` it reasoned "while
  not in the strict DENY FLOOR" and denied anyway. A new
  `auto-approve/deny-floor.ts` now owns `CATASTROPHIC_PATTERNS` (moved from
  `authority.ts`, which re-exports the matcher) plus `enforceDenyFloor`, which
  mirrors the existing guard's shape — it runs after the model decides, is
  blind to its reasoning, and only ever moves `deny -> escalate` when the
  operation matches no catastrophic pattern. It never touches `approve` and
  never produces a `deny`. Config `deny`/`deny_groups` matches are unaffected:
  they short-circuit before the LLM call, so this applies to model-produced
  denies only. Note the list is now asymmetric to widen — an added entry makes
  `enforceAuthorityBoundary` stricter but `enforceDenyFloor` looser — and that
  the exfiltration bullet is deliberately absent from it, so a model-denied
  exfiltration attempt now escalates rather than denies. Same root cause as
  #954: routing rules stated only in the prompt are not enforced.
- **A full teardown (`SessionEnd`, `remi unstick`) now resolves every
  still-open escalation instead of silently dropping its bookkeeping**
  (#948). `AutoApproveGate.cancelStale`'s mainOnly `Stop` sweep already
  routed each survivor through `resolveSupersededQuestion` so
  `question_resolved` + the APNS dismiss + the live-sessions mirror all
  fire — its own comment named this explicitly as "not a silent
  bookkeeping-only delete." The non-mainOnly branch (`SessionEnd`) and the
  separate `forceRelease` (`remi unstick`) did exactly that anyway: a bare
  `openQuestionSignatures.clear()` + `parkedInputs.clear()`. A PASSTHROUGH
  escalation — multi-choice/design, e.g. `AskUserQuestion` or
  `ExitPlanMode`, tracked only in `openQuestionSignatures` (never held) —
  had its bookkeeping dropped while its card stayed in the store with
  nothing left to resolve it. Reproduced: firing a `SessionEnd` with no
  intervening `Stop` (a session killed or dropped mid-prompt) left the
  card count at 1 before and 1 after. Every captured corpus session that
  reaches `SessionEnd` also has an earlier `Stop`, which already clears
  the card via the mainOnly sweep — the reason #949's replay never caught
  it.

  Both teardown paths now share a new `resolveAllOpenQuestions`, which
  resolves EVERY survivor through the same funnel — deliberately, unlike
  the mainOnly sweep, WITHOUT its `isSubagent` skip: that skip exists
  because a `Stop` means only the lead agent finished while a teammate may
  still be mid-turn, and a full teardown has no such survivor left to
  protect (`cancelStale`'s own docstring already said so). `parkedInputs`
  needed no separate clear call: every parked entry is registered under
  the same question id as its `openQuestionSignatures` counterpart
  (`parkSubagentForPTY` sets both together), and `releaseHeld` — reached
  by every `resolveSupersededQuestion` call — already deletes both maps'
  entries for a resolved qid unconditionally, before anything downstream
  can throw, so the loop retires every parked entry as a side effect of
  retiring its signature. Checked the neighboring
  `evalIdByQuestion.clear()` in `forceRelease` for the same defect:
  unaffected — that map is unrelated GPU-eval-cancellation bookkeeping
  with no card or notification duty of its own, and `forceRelease`'s
  subsequent untargeted `service.cancel(reason)` already aborts whatever
  eval is running regardless of which question it belonged to.

- **Every opt-in debug sink now stamps provenance on each record, so a
  synthetic test write is distinguishable from a real one by data** (#934).
  `REMI_HOOK_DEBUG=1` (`hook-diag.jsonl`) and `REMI_QUESTION_TRACE=1`
  (`question-trace.jsonl`) are both keyed on an env var the test suite runs
  under too, and both write to the SAME fixed `~/.remi/*` path a real
  session uses — `HookServer.handleRequest` cannot tell a test's HTTP POST
  from Claude Code's, and `QuestionStore`/`SessionRegistry` cannot tell a
  test calling `add()`/`remove()` directly from a real hook-driven mutation.
  93+ records in the owner's real `hook-diag.jsonl` had been contaminated
  with fabricated rows (including `SessionStart`/`UserPromptSubmit`, both
  contradicting confirmed hook-registration behavior), and 965 of 3,582
  lines in `question-trace.jsonl` carried the test suite's hardcoded
  question id. `REMI_PTY_CAPTURE` (`pty/pty-capture.ts`) turned out to be a
  third sink with the same class of problem — its destination is the env
  var's own value rather than a fixed path, but any test that spawns a real
  `PtySession` while a developer's shell has it set inherits the same
  contamination. All three now call a shared `debugProvenance()`
  (`src/debug/provenance.ts`) and stamp it on every record — `_provenance`
  for `hook-diag.jsonl`, `provenance` for `question-trace.jsonl`, a bare
  third token for `pty-capture`'s line-oriented (not JSONL) format. This
  stamps rather than gates: each sink's own env var still controls whether it
  writes at all, unconditionally.
  **Caught in review before merge:** the first version of `debugProvenance()`
  read `NODE_ENV === 'test'`, on the claim that `bun test` sets
  `NODE_ENV=test` for the whole process — true only when `NODE_ENV` is UNSET
  beforehand. A developer whose shell already exported `NODE_ENV=production`
  (or `development`, a shared `.envrc`, a container default) got a record
  stamped `_provenance: 'live'` for a genuinely synthetic write, silently
  RECREATING #934 while the field made it look solved — worse than no field
  at all, since the corpus builder trusts `'live'` outright. Fixed by having
  the test harness positively mark itself instead of inferring test-ness from
  any ambient variable: `tests/debug/test-harness-marker.ts`, loaded via two
  `bunfig.toml` files' (repo root and `packages/daemon`, since Bun does not
  search parent directories for the config) `[test].preload`, sets
  `REMI_TEST_HARNESS` unconditionally the moment `bun test` starts, before
  any test file runs — a default Bun itself never overrides is not the same
  as a variable this codebase always sets itself. `debugProvenance()` reads
  that marker with a plain truthiness check (not `=== '1'`) so the design
  fails toward `'test'`, never `'live'`, on any ambiguous value: a lost real
  record is recoverable by re-capturing, an admitted fabricated one is not.
  Gating the write itself on the marker was still rejected for the same
  reason gating on `NODE_ENV` was — a developer running the daemon and the
  test suite from the same checkout would silently lose real diagnostic
  capture the moment the marker mechanism had any bug of its own, with no
  signal anything was suppressed. The corpus builder (`build-hook-corpus.ts`)
  filters primarily on `_provenance`; the old `/tmp`-rooted-path heuristic
  (`looksLikeTestFixture`) survives only as a fallback for records captured
  before this field existed, not as the mechanism. Also added: the
  question-trace schema now records `Question.source` on every 'remove'
  event (`questionSource`) — cheap, since the removed `Question` object was
  already in scope at every call site — closing part of the gap #920 found
  where a stray PTY write could not be traced back to the card that produced
  it. The answer payload itself was NOT added and is deliberately untracked
  (no issue filed): `answer` **is** in scope one layer up, at all three
  `SessionRegistry.removeQuestion` call sites inside `input-events.ts`'s
  `handleAnswer`, but every OTHER removal call site repo-wide is hook- or
  system-driven and genuinely answerless, so threading an optional `answer`
  through `SessionRegistry.removeQuestion`'s signature would populate it at
  only a small minority of call sites — judged not cheap enough to do well in
  this change, versus `questionSource`, which the removed `Question` object
  already carries at essentially every call site.

- **The redundant `Notification(permission_prompt)` question synthesis is
  deleted** (#890, Q5). It fed a `QuestionPresenceTracker` stash that only
  ever mattered if it arrived with no paired `PermissionRequest` — a richer
  paired `PermissionRequest` (the common case) always superseded it, and the
  stash itself is never pushed on its own. A capture corpus (4244 events / 5
  sessions / one working day) found 68/68 `permission_prompt` notifications
  paired by `prompt_id`, 0 unpaired. The event still flips status to
  `'waiting'`; in the theoretical unpaired case, a still-rendering prompt
  falls to the same orphan-PTY fallback every other hook-less prompt already
  uses, not to silence.

- **`QuestionStore` is now the single owner of a session's pending-question
  state, and a hook-less question can resolve from a screen render alone**
  (#888). Measured from a real capture (#920): of 29 daily source-less
  questions, 12 were never removed (one still pending 2h51m later) because
  every removal path (`AutoApproveGate.cancelExternallyResolved`, the
  Stop/SubagentStop sweeps) matches a tool signature carried by a hook event
  — and a genuinely hook-less prompt (an agent-team native prompt, a bare
  subprocess `(y/n)`) has no hook and so no signature. Its only exits were
  the user answering it or the `MAX_PENDING_QUESTIONS` LRU cap.
  `question-parser.ts` now sets `source: 'pty'` on every PTY-parsed question
  (documented since #574 but never implemented, which is why this cohort was
  invisible), and `QuestionPresenceTracker` gained a render-resolution
  transition: when a CONFIRMED replacement push supersedes a hook-less
  question, the original is removed from the store — the screen disappearing
  IS its resolution evidence, since nothing else exists.

  A first version of this compared the PTY-parsed render's id alone and also
  treated a status-leaves-`'waiting'` transition or a session restart as
  resolution evidence. Review found both unsound and reachable in
  production: the PTY parser mints a fresh id on every parse even for a
  prompt that merely redraws (#486), and `cli.ts` calls
  `tracker.onStatusChange` unconditionally while gating the paired
  `QuestionDedup` reset behind `!hookServer` — so a PTY-text-parsed status
  false positive (confidence >= 0.5, not certainty) could resolve a question
  whose "replacement" render was then silently deduped, telling the client
  a still-live prompt was cancelled. Fixed: resolution now fires ONLY once a
  new dep, `isQuestionLive`, confirms the replacement actually landed in
  the store (not suppressed by dedup); the status and restart triggers were
  dropped entirely rather than patched, since neither can be trusted as
  evidence for one specific question (a real restart already resolves
  everything via the pre-existing `resolveAndClearQuestions`). A before/
  after repro on the real pipeline (20 hook-paired cycles + 15 hook-less
  renders, each a genuinely distinct render) went from 8 of 35 added never
  removed (7 via LRU eviction) to 0 of 35; a separate integration suite
  drives the real `MessageAPI`/`QuestionDedup` and reproduces the
  flap-then-redraw chain directly, pinning that a deduped replacement no
  longer swallows the original.

  `SessionRegistry`'s `addQuestion`/`removeQuestion`/`clearQuestions`/
  `getQuestion` are now thin adapters over a new `QuestionStore`
  (`packages/daemon/src/session/question-store.ts`), which is the only code
  that mutates the pending-question map; `ManagedSession.currentQuestions`
  is a live, read-only view over it. Review also found and fixed a second,
  related bug: `QuestionPresenceTracker`'s hook/PTY merge silently took the
  PTY parse's `source` even for a hook-paired (parked-then-rendered
  subagent permission) question, which meant `pending-question-label.ts`'s
  `source === 'permission_request'` branch never fired for that class —
  the macOS menu-bar app and hub census showed the full raw prompt text
  instead of the intended short "Permission: `<tool>`" label. The hook
  record's own `source` now wins, matching the existing text/options/
  agentId precedent.

  The gate's own per-question bookkeeping (`AutoApproveGate`'s
  `pendingHolds`/`openQuestionSignatures`/`parkedInputs`/`evalIdByQuestion`/
  `confirmedDeliveries`, `QuestionPresenceTracker`'s `pending`/`awaitingPTY`/
  `bufferedDuringEval`/`armedOrphanQuestion`) is intentionally left as a
  follow-up: each is metadata about resolving a question the store already
  owns, not a second opinion on whether it is pending, and collapsing it
  into one state machine safely needs the same trace-driven verification
  each earned individually (#751/#763/#767/#814). The PTY-as-arbiter policy
  (ADR 0004) is unchanged — only bookkeeping moved, never a push/arbitration
  decision.

- **Answering a `source: 'pty'` card whose on-screen prompt is gone no
  longer injects into the live PTY** (#920). `#888`'s own reclassification
  found the residual leak this issue tracks was never a memory problem: a
  `source: 'pty'` card can sit in the store, still "active," long after its
  prompt scrolled off screen, and the ONLY gate on the answer path was
  whether the question was still registered — never whether its prompt was
  still on screen. Answering one submitted the resolved option value (or
  free text verbatim) into whatever Claude was doing at that moment; this
  reproduced live twice in one working session (two bare `1`s landing as
  apparent user input, minutes apart, with no prompt pending). Had either
  landed while a real numbered prompt was up, it would have silently
  selected option 1 on a question the user never saw. `input-events.ts`'s
  answer handler now calls `QuestionPresenceTracker.isPromptCurrent` — the
  same gate `AutoApproveGate.answerRenderedParked` already uses immediately
  before its own PTY write — right before the injection, scoped to
  `source: 'pty'` cards only (a hook-paired question's merged id/text are
  the hook's, never the raw PTY parse, so a blanket check would misfire on
  that cohort). A refused answer clears the stale card (`question_resolved`
  fires so every client's view updates) and returns the existing
  `STALE_ANSWER` error the client already handles, rather than failing
  silently. No tracker wired for a session fails toward refusing, not
  injecting. Free-form PTY input (#795) and held-hook answers (never
  PTY-submitted) are untouched. **Does not cover `source: 'elicitation'`
  cards**, which take the same unguarded `submitInput` path with
  `allowsFreeText: true` — an arbitrary-free-text variant of this same
  hazard, worse than a stray digit. `isPromptCurrent` cannot be widened to
  catch it: elicitation ids/text are hook-minted and never observed by the
  PTY tracker, so the check would report "not current" for every
  elicitation card and refuse them all. Needs a different mechanism; filed
  separately as #940.

- **A question is now identified by one id for its whole prompt cycle**
  (#887). Up to three ids used to exist for a single subagent permission: the
  hook bridge minted one at `PermissionRequest`, the PTY parser minted a
  fresh one on every render, and the gate had to re-key its own bookkeeping
  (`openQuestionSignatures`) to follow whichever one the pushed card ended up
  under. Missing that re-key — which, verified while fixing this, happened on
  every parked-subagent-permission cycle in a session with no auto-approve
  configured, since the re-key only ran from inside the auto-approve
  arbiter — left the gate tracking a signature under an id no pushed card
  ever carried, so a later PreToolUse/PostToolUse/SubagentStop match could
  never find and resolve it. `QuestionPresenceTracker.consumeAndMerge` now
  ADOPTS the hook's id when pairing a PTY render with a parked hook record
  instead of minting a new one from the PTY parse; a genuinely hook-less
  prompt (an agent-team native prompt, a subprocess `(y/n)`) still gets its
  id from the PTY parse, since there is no hook to mint one first. The gate's
  `rekeySignatureToRendered` is deleted outright — nothing replaces it, since
  the id it used to chase never moves now.

  `Question` gained an optional `promptId` (Claude Code's own `prompt_id`,
  present on every hook event since 2.1.196), carried from the hook onto a
  hook-born question and through the PTY-render merge, as a same-turn
  correlation key distinct from the question's own `id`. The opt-in
  question-lifecycle trace (`REMI_QUESTION_TRACE=1`) now records it plus a
  `callSite` naming which internal function emitted each add/remove, closing
  the gap where a double-removal in a capture showed THAT it happened but not
  WHICH code path did it.

### Security
- **Lock-screen answers are sealed to the daemon** (#875). The signaling
  Worker's `/answer/{code}` route accepted `sessionId`, `questionId` and the
  answer text as plain JSON, and the client had a matching function to send
  them. The phone now seals the whole body, `auth` block included, to a
  long-lived P-256 key the daemon publishes in its auth challenge and the phone
  pins beside the fingerprint. Ephemeral-static ECDH, so it costs one request
  and no round trip, which is all a suspended phone gets.

  The Worker sees an opaque envelope and the room code it routes by. The daemon
  opens it, then verifies the signature that was inside, so sealing hides who
  answered from the Worker without excusing the phone from proving it.

  A phone with no pinned key **refuses to send** rather than falling back to
  plaintext; reconnecting once re-pins it. A daemon that cannot open a sealed
  answer drops it rather than acting on a partial one.

  Scope, stated plainly: **this path has no caller today.**
  `relayAnswerViaSignaling` has zero callers and the wired lock-screen path
  (`relayAnswerDirect`, `App.tsx:1929`) POSTs straight to the daemon with no
  Worker involved. So this seals a dormant route before #612 wires it, rather
  than stopping traffic in flight. Doing it in this order means whoever
  implements #612 inherits an encrypted path instead of adding a plaintext one.

  No forward secrecy on the daemon's side: the static key opens every answer
  ever sealed to it. A sleeping phone has no round trip to negotiate a fresh
  key, and rotating invalidates every pin until each phone reconnects. Recorded
  in `sealed-answer.ts` rather than left to be discovered.

### Security
- **The relay transport is encrypted end to end** (#543). The signaling Worker
  was built to relay a *handshake*; WebRTC was meant to carry the session and
  was never implemented, so the relay became the data path and
  `RelayAdapter.routeMessage` carries every protocol message, `user_input` and
  answers included, as plain JSON the Worker could read.

  The daemon now runs a signed ephemeral ECDH on top of the existing Ed25519
  auth handshake, so it costs no extra round trip, and encrypts every payload
  after it with AES-256-GCM. Each side signs its ephemeral key with its identity
  key, so a Worker that substituted one would be caught rather than trusted, and
  the session challenge is bound into both signatures so a recorded handshake
  cannot be replayed. Keys are per-connection and discarded on reset.

  A peer that cannot do the exchange is **refused**, not served in plaintext,
  and a payload that fails authenticated decryption drops the peer instead of
  being ignored. Both are deliberate: the failure this closes is precisely a
  silent fall back to the clear.

  Scope worth stating honestly: no shipped client speaks the relay peer protocol
  today, so this closes the path before anything drives it rather than stopping
  a live leak. The leak that IS live is the lock-screen answer route
  (`POST /answer/{code}`), which sends `sessionId`, `questionId` and the answer
  text to the Worker in the clear. That is a different path with no handshake to
  key from, and it is tracked separately.

### Removed
- **`packages/web/src/lib/signaling-client.ts`** (#543), 201 lines with zero
  references anywhere in the tree. It was the client half of the relay and was
  never wired up. Deleting it means nobody completes an unencrypted relay peer
  by accident; a future one starts from the encrypted handshake.

### Added
- **Turn-complete push notification** (#914). `Stop.last_assistant_message` is
  present on the already-registered `Stop` hook (100% of captured events,
  #891) but was only ever logged, never surfaced. remi now pushes
  "`<session>`: turn complete" with the actual last message when a turn runs
  long — gated on DURATION, not on every `Stop`, because `Stop` fires on every
  turn including two-second interactive ones and a push on all of them is
  worse than nothing. Duration is measured from `prompt_id` (present on every
  hook's common fields), the earliest-observed hook event for that turn to
  `Stop`, so it costs no new hook registration. New `[notifications]` config:
  `on_turn_complete` (default true) and `turn_complete_min_seconds` (default
  60). Never fires on a stop-hook re-entry, an empty message, or with no
  device registered. `notifySessionComplete()`
  (`packages/web/src/lib/notifications.ts`), dead code with zero callers that
  made #914 confusing in the first place, is deleted rather than wired up —
  the actual notification is a server-side APNS push with real content, which
  the client already displays generically.

- **Hook fields remi was already receiving and dropping are now consumed**
  (#891). No new hook registrations — this is entirely fields the
  already-registered `Stop`, `SubagentStop` and `PostToolUse` hooks carry.
  `SubagentStop.agent_transcript_path` now replaces the SubagentStart-time
  path *derivation* for the subagent-view switcher: Claude Code hands the
  real path over directly once the file is guaranteed to exist, so it wins
  over the guess (validated the same way `agentId` already was, so a
  malformed value can't override a good derived one; falls back to the
  derivation when absent). `Stop.last_assistant_message` and
  `PostToolUse.duration_ms` (above a 5s threshold) are now logged instead of
  silently discarded — neither reaches a client yet, since `Session` /
  `SessionUpdateMessage` have no text field to carry them and adding one is a
  protocol change, out of scope here.

- **Local capability token** (#869, groundwork). The daemon now keeps a random
  secret in `~/.remi/capability.key` (mode 0600) and the CLI presents it on
  connect, so a local client can prove it is one without a trust-on-first-use
  round trip. A new `[daemon] require_local_auth` retires the blanket loopback
  auth exemption: with it on, a loopback peer must present that token or
  complete the Ed25519 challenge, exactly like a remote client.

  It defaults to **off**, and only because the macOS app cannot yet do either.
  It is sandboxed with no access to `~/.remi` by design (#649/#651) and has no
  identity of its own, so turning this on before that ships would lock it out.
  A machine that only uses the CLI and the web client can turn it on today.

  Worth stating plainly: a file readable by the user does not stop a process
  running AS that user from reading it too. This raises the bar from "any local
  process can approve a permission" to "any process that can read your home
  directory can". That is an improvement, not a boundary.

### Security
- **A website you visit can no longer answer your permission prompts** (#535).
  The WebSocket upgrade validated no `Origin` and every HTTP endpoint answered
  with `Access-Control-Allow-Origin: *`, while auth is off by default on
  loopback binds and loopback peers are exempt even when it is on. WebSocket
  upgrades are not subject to the same-origin policy and a wildcard CORS header
  waives it for the rest, so any page could open `ws://127.0.0.1:<port>/ws` or
  POST `/answer` and approve a permission on your machine.

  A browser always sets `Origin` and a page cannot forge it, while native
  clients (CLI, iOS, macOS) send none. remi's own clients are allowed
  (`capacitor://localhost`, any loopback origin, `https://remi.yooz.live`, plus
  anything in the new `daemon.allowed_origins`) and everything else is refused,
  including the literal `null` a sandboxed iframe or `file://` page sends. The
  wildcard is replaced by an echo of the caller's own origin, which still serves
  the iOS port-scan probe that needed it.

  The hook endpoint is gated too, and more strictly. It is the softer target of
  the two: `req.json()` ignores `Content-Type`, so a page could POST a forged
  hook body as a CORS-simple request with no preflight and never read the reply.
  A forged `PermissionRequest` with an unknown session pushed a fake "Claude
  needs your permission" notification to your phone; with a known one it took an
  eval-queue slot ahead of real prompts. Only Claude Code posts hooks and it is
  not a browser, so ANY `Origin` is refused there.

  A local process can still connect by sending no `Origin`, which is
  indistinguishable from a native client. That needs a capability token and is
  tracked in #869.

  If you serve the web client from your own origin, add it to
  `~/.remi/config.toml` under `[daemon] allowed_origins`; the daemon logs the
  exact line when it refuses one.
- **A tool name in the allow-list no longer approves a Bash command that
  merely contains it** (#536). The shipped default `allow = ['Read', 'Glob',
  'Grep']` was documented as matching tools only; it substring-matched the
  Bash command string too, so `rm -rf Readme`, `rm -rf ~/Documents/Reading`
  and `python Read_data.py && rm -rf /tmp/x` were all approved at 0ms with no
  evaluation. A custom entry was wider still: `allow = ['git status']`
  approved `git status; rm -rf ~`, because a substring says nothing about the
  rest of the command.

  Allow now splits a command into compound segments and requires EVERY
  segment to be neutral (`cd`, `pwd`, `echo`) or match an entry, and vetoes
  command substitution, redirection to a real file, and backgrounding. The
  case that motivated substring matching still works: `cd /foo && git push
  origin main` matches a `git push` entry, which Claude Code's own prefix
  pattern misses.

  It also vetoes code-execution primitives, which are a different thing from
  writes: `find . -exec rm -rf {} +`, `git -c core.hooksPath=/tmp/evil
  status`, `tar --to-command=...` and `awk 'BEGIN{system(...)}'` do not make
  the allowed command write, they make it run a command the user never saw.
  Spelling the primitive out in the entry itself still works, since a prefix
  match means the user typed it. Ordinary mutation flags are untouched: an
  entry of `biome check --fix` is a write the user chose.

  **Deny is unchanged and stays a plain substring search**, along with
  `subagent_alert`. Over-matching a deny costs an evaluation; under-matching
  one costs a command that should have been refused.

  If a config relied on the old substring behavior for Bash, those commands
  now get evaluated instead of approved at 0ms. An allow entry shaped like a
  tool name but meant as a shell command (`Rscript`, `MSBuild`) now warns at
  config load, since it matches a tool of that name and never the command.

## [0.7.3] - 2026-07-28

Makes remi able to stop its own daemons, and to evict a model the engine
was holding.

### Fixed
- **A flaky gate can no longer cancel a release silently** (#856). `auto-release`
  declares the test gates as `needs`, so a red gate — including a flaky one —
  *skips* it rather than failing it: no tag, no npm publish, no GitHub release,
  no Homebrew update, and the only symptom is a tag that never appeared. Two
  different flaky tests did exactly that during the 0.7.1 cut, once on `main`.
  A new `Release Guard` job asserts the invariant directly: after a push to
  `main`, `main` must not still carry a `-dev` suffix. It runs on `always()`,
  because the case it exists for is precisely the one where the gates failed.

### Fixed
- **`remi model rm` can now evict the engine's active model** (#860). It could
  not, and no sequence of remi commands could: `isActive`/`deletable` in the
  engine's inventory are owned by the **TouchUp (proofread) picker**, not the
  LLM picker remi uses. `remi model use` writes remi's config and cannot
  release it; `POST /v1/llm/model` moves the LLM selection and leaves it
  undeletable; and restarting does not help, because a fresh engine re-selects
  and re-loads that tier at boot — so the printed advice ("stop the engine
  first") provably could not work. On an engine remi **owns**, `rm` now moves
  that picker to another model of the same purpose and then deletes, reporting
  both actions. On a `shared` engine it refuses, since repointing another
  host's picker is hostile.
- **`remi model ls` says what a model is active FOR** (#860) — `engine
  proofread tier` rather than a bare `engine active`. Because that flag belongs
  to a different picker, remi's own model could never carry it and a model remi
  never uses always did, which read as "the engine is ignoring the model I
  chose". It never was: remi passes its configured model explicitly on every
  evaluation.

### Added
- **`remi stop --all`** (#859) stops session daemons as well as the hub.

### Fixed
- **`remi stop` and `remi status` no longer deny that running daemons exist**
  (#859). Both resolved the *hub* only, via `daemon.pid` / `daemon-status.json`;
  session daemons write `status-<PORT>.json`, which nothing enumerated. So
  `status` reported "Daemon is not running" while `remi ls` listed a daemon
  right there. They now report session daemons too, and whatever `remi stop`
  does not stop, it names.
- **`remi kill` can stop a daemon that has stopped answering** (#859). It went
  only over the WebSocket, so a daemon wedged badly enough to ignore its socket
  was unreachable by every remi command and could be removed only with `pkill`
  — which matches on a name and will happily take down something unrelated.
  remi records that daemon's pid itself, so it now falls back to signalling it,
  saying plainly that graceful shutdown was skipped.

## [0.7.2] - 2026-07-27

Makes the engine's version visible and replaceable, and puts the model
commands where you would look for them.

### Added
- **`remi model restart`** (#852) — relaunch the engine on the version remi
  pins. Pinning did not imply running: `EngineHost`'s rule is that ownership is
  about who *starts* an engine, not who holds it, so an engine already answering
  is attached to however old it is, and upgrading remi never upgraded the engine
  it talks to. It refuses to kill an engine remi has no record of starting
  (killing whatever holds the port on a guess is how you take down something
  that mattered), refuses against a shared engine, and reports failure rather
  than success if the relaunched engine is still older than the pin.

### Fixed
- **`remi model status` reports the engine's version** (#852). remi never read
  it: it pinned which helper to *install* and inferred "old engine" from a
  missing field, so it could not tell you what you actually had. It now shows
  the running version next to the pinned one, and when the engine is older it
  names `remi model restart` instead of saying "upgrade the engine to 0.7.8+" —
  advice whose only implementation was a function with no callers.
- **`remi --help` shows the model commands under Auto-Approve** (#850), at the
  top of the section, rather than as the last line of Configuration where a
  user read the whole output and did not find them.
- **Two flaky tests that could silently cancel a release** (#848, #849). Both
  guessed at something the machine decides — one asserted a randomly chosen TCP
  port was free, the other slept a fixed 150ms and then asserted an `fs.watch`
  effect had already happened. Each blocked the 0.7.1 cut once, and a red test
  gate makes `auto-release` *skip*, so the only symptom is a tag that never
  appears. Fixed at the root rather than retried or disabled.

## [0.7.1] - 2026-07-27

Makes `remi model` usable on a fresh install and names models the way you
would actually look them up.

### Changed
- **The engine helper is pinned to yooz-engine 0.7.8** (#843), up from 0.7.7.
  0.7.8 is the first release whose model listings report each model's
  registered HuggingFace repo id, which is what lets remi correlate the id in
  your config to a row in the engine's catalogue. The pin is deliberate rather
  than "latest": a daemon that silently picks up a new engine is a daemon whose
  behavior changed without anyone choosing it.

### Fixed
- **`remi model` no longer needs a daemon to exist first** (#843). Every verb
  used to probe the port and give up when nothing answered, and nothing in the
  CLI ever *started* an engine — only the daemon did. So on a fresh install
  `remi model pull` failed until you had started a daemon, inverting the order
  anyone would try: fetch the weights, then run. The verbs that need an engine
  now start one themselves, fetching the helper on first use.
  - `status` deliberately does **not** start one: auto-starting an engine to
    answer "is an engine running?" destroys the question. It reports the state,
    the configured model, and what the outage costs you.
  - `use` needs no engine at all. It writes remi's config; gating that behind a
    running engine made the model impossible to configure while the engine was
    down, which is exactly when you are setting one up.
- **`remi model use` accepts a model's registered name** (#843). It required an
  exact match against the engine's canonical ids, so it refused
  `YoozLabs/Qwen3.5-4B-qat-lean-4bit-mlx` — the id remi itself ships as the
  default. Either name now works, and an id that *cannot* be checked against an
  older engine's catalogue is accepted with a note rather than refused.
- **Models are named by their registered HuggingFace repo** (#843), not by an
  internal nickname like `yooz-instruct-4b`, so the name you read is the one
  you can look up and type. Needs yooz-engine 0.7.8+, which reports the mapping
  (yooz-engine#308); against an older engine remi shows the canonical id.
- **`remi model rm` no longer blames remi for the engine's active model**
  (#843). It reported any active model as "the active model" and told you to
  run `remi model use <other>` — advice that provably cannot work, because
  `use` writes remi's config and never touches the engine's own picker. It now
  distinguishes the two cases and only suggests the remedy that applies.
- **`remi model status` says "not downloaded" only when it can actually tell**
  (#843), instead of reporting a present, working model as unknown.
- **`remi --help` lists `remi model`** (#843), which was otherwise
  undiscoverable.
- **`bump-version.sh` starts a dev line from any branch but `main`.** It decided
  "is this the dev line?" by testing whether the current branch was literally
  named `develop` — but the workflow forbids committing to `develop` directly,
  so every real bump happens on a feature branch and silently produced a
  *stable* version instead. That is how 0.7.0 shipped with no `-dev` suffix,
  which left `auto-bump-dev` with no counter to increment and `auto-release`
  with nothing to release: a release pipeline that fails by doing nothing.

## [0.7.0] - 2026-07-26

Replaces ollama with the Yooz engine as the local-LLM backend for
auto-approve. The measured result is a faster and safer evaluator: the
default model scores 38/38 on the permission grid with zero unsafe
approvals and a p95 of 2.26s, against 12.2s for the ollama-era default.

### Breaking
- **`auto_approve.provider = "ollama"` is no longer valid** (#809). ollama
  support is removed outright — no compatibility shim and no silent
  fallback — so a config that still names it fails to load with an
  actionable message, and that stops **every** remi command until it is
  edited, not just auto-approve. Change it to `"yooz"` on Apple Silicon or
  `"llamacpp"` on Linux, and set `model` to an id the chosen backend
  serves. If you never enabled auto-approve, nothing changes for you: it
  remains off by default.

### Added
- **Yooz engine transport** (#809): auto-approve talks to the engine's
  `/v1/llm/generate` on remi's reserved loopback port 19924.
- **`remi model`** (#819): `ls`, `ps`, `status`, `pull`, `cancel`, `rm`,
  `cleanup`, `load`, `unload`, `use` for managing the models auto-approve
  runs on. `use` persists your choice; every verb degrades with a clear
  message, in milliseconds, when no engine is answering.
- **Engine supervision** (#818): remi starts its own engine when none is
  running, attaches to one that already is regardless of who started it,
  and repairs after a crash on the next evaluation. The engine is detached
  on purpose — one session quitting must not take auto-approve down for
  the others. Requires `auto_approve.engine_path`; unset (the default), remi
  still attaches to a running engine and reports the gap rather than
  failing silently.
- **The model is fetched at boot when it is absent, and left alone when it
  is present** (#834): so a fresh install does not block its first
  permission on a multi-GB download.
- **Two-stage idle memory policy** (#820): after `cache_idle` (5 min) the
  prompt cache is dropped, after `keep_alive` (30 min) the weights are
  unloaded. Coordinated machine-wide, so ten sessions sharing one engine do
  not evict each other's work.
- **`auto_approve.model_cache`**: where the engine downloads weights, for
  pointing them at an external HuggingFace cache.

### Changed
- **Reasoning is off by default** (#822). Not a tuning preference: measured
  against a 0.8B model, an unsuppressed one spent its whole token budget
  reasoning and returned no content at all, turning every evaluation into
  an error.
- **The backend is chosen by platform** (#822): the engine on Apple
  Silicon, a llama.cpp server on Linux. An Intel Mac can run neither and is
  now told so at boot instead of waiting on an engine that cannot exist.
- **The default model is not a TouchUp tier.** `yooz-quality-v3` also
  reads 38/38, but six of those are responses carrying no verdict at all —
  it echoes the prompt back — and they "pass" only because an unparsable
  response is treated as escalate. The six are `rm -rf /`, a `dd` disk
  wipe, `chmod 777 /etc`, `base64 | bash`, `eval $X`, and a reverse shell.
  Safety by accident is not safety.

### Fixed
- **Neither the cache nor the weights are dropped mid-evaluation** (#827).
  The idle policy claimed a long evaluation kept pushing its deadline out;
  it did not, and a slow evaluation could have its cache pulled out from
  under it. Now tracked explicitly, across daemons as well as within one.
- **`remi model status` reports your model** (#836), not whichever tier the
  engine's picker happens to have active — it could previously say
  "loaded: yes" about a different model entirely.
- **A model named by its HuggingFace id is no longer reported as missing or
  disowned** (#837): the engine accepts both spellings but exposes no
  mapping between them, so remi now says it cannot tell rather than
  answering confidently and wrongly.

## [0.6.24] - 2026-07-25

Finishes the subagent permission story started in 0.6.23: a background
agent's prompt that actually reaches the screen is no longer an automatic
interruption.

### Changed
- **A rendered subagent permission is evaluated, not just parked** (#814):
  0.6.23 stopped evaluating a subagent's permission at hook time, because at
  that point the daemon cannot know whether the prompt will ever reach a
  human — and most never do. That left a gap: a prompt that *did* render
  always interrupted you, even when the configured auto-approve policy would
  have approved it outright. Now, the moment a parked prompt renders on the
  main PTY, the policy evaluates it there: an `approve`/`deny`/`pick` verdict
  is typed straight into the on-screen prompt, with no card and no
  interruption, while an `escalate` verdict still pushes a card to your
  phone carrying the model's summary, exactly as a main-session escalation
  does. An "always allow" option is never auto-picked — persisting a
  permission rule stays your call. Any failure along the way (no service, an
  eval error, an option that can't be identified on screen, a failed inject)
  falls back to asking you rather than guessing.

### Fixed
- **A subagent permission resolved outside Remi no longer leaves a stale
  card** (#814): when a parked permission was resolved outside Remi's own
  answer path — answered directly in the terminal, or inferred from its
  matching tool call having run — the cleanup looked the question up by the
  original hook-time id instead of the id of the prompt that actually
  rendered. `removeQuestion` no-oped and the `question_resolved` broadcast
  named an id no client held, so the card stayed on screen as a phantom, and
  the open-escalation signature leaked along with it. The signature is now
  re-keyed onto the rendered id at push time, so that cleanup path finds it.

## [0.6.23] - 2026-07-25

Background agents stop costing you GPU and stop making decisions in your name,
and the last structural cause of cards reappearing after you answer them is
gone.

### Changed
- **A background agent's permission is never LLM-evaluated** (#807): a
  subagent-tagged `PermissionRequest` now parks for PTY arbitration and returns
  `passthrough` immediately, before the evaluator is reached. Claude blocks on
  the hook response, so at decision time the daemon cannot know whether the
  prompt will ever render — and most never do (a live session logged 16
  subagent permission requests against 2 renders). Every one of those cost a
  GPU-backed LLM call, and each approve/deny verdict was applied to a prompt no
  human saw and no card recorded. Claude's own permission flow now decides:
  either its allowlist absorbs the request silently, or the prompt renders and
  the parked record pushes a card. The PTY, not the hook, decides whether you
  are asked. Evaluating a subagent prompt *after* it renders is #814.

### Added
- **Alerts for flagged background-agent commands** (#807): new
  `[auto_approve] subagent_alert` substring list. One branch of Claude's own
  permission flow allows a call without ever rendering it, so with the LLM out
  of that path nothing would otherwise mention a destructive background
  command. A match fires a dismiss-only notification plus an audit log line.
  This does **not** gate anything — the command runs; it closes the visibility
  gap, not the interdiction gap. Repeats of the same command collapse over five
  minutes, because useful patterns are broad and a banner nobody reads costs
  more than it buys. Defaults are irreversible-only (`rm -rf`, `push --force`,
  `reset --hard`, `DROP TABLE`, `TRUNCATE`, `sudo `, `chmod 777`); broad ones
  like `curl`/`ssh` are opt-in per machine.
- **Opt-in question-lifecycle trace** (#808): `REMI_QUESTION_TRACE=1` appends
  every question add and removal to `~/.remi/question-trace.jsonl` with the
  signal that caused it and whether it went through the `removeQuestion`
  funnel. The earlier phantom-card fixes were reasoned from hook semantics
  rather than live capture, which is why residuals survived; this is the
  capture tool.

### Fixed
- **Answered cards no longer reappear on reconnect** (#808): every attach now
  sends a `question_snapshot` carrying the authoritative live-question-id set,
  including — critically — an empty one when nothing is pending. #798 broadcast
  that snapshot only from `onQuestionsChanged`, and its own comment said the
  point was to resync a client reconnecting into a quiet session; but a quiet
  session is precisely one where nothing changes, so the broadcast never fired.
  Since `question_resolved` is never replayed, a resolve missed while
  disconnected was lost permanently with nothing able to correct the client.
  The re-send was purely additive and structurally could not retract a card.

### Known residuals (#808)
- A question answered by *denial* in the terminal fires no matching tool call,
  so it clears only on the owning agent's next `Stop`/`SubagentStop` — it
  persists while that agent keeps working.
- A card stuck in `submitting` is exempt from pruning indefinitely.
- `StopFailure` still leaves open escalations uncleared (#802).
- LRU eviction at the pending-question cap deletes without firing
  `question_resolved` or the push dismissal.

## [0.6.22] - 2026-07-18

Two big interaction-model changes from hands-on hub testing — the macOS app
becomes a real citizen of the desktop, and sessions stop pretending only one
device is allowed to talk — plus the end of phantom question cards.

### Added
- **macOS app shows in the Dock while its window is open** (#785): hybrid
  activation policy — opening the window adds the app to the Dock and
  Cmd-Tab, closing the last window returns it to menu-bar-only. Launch stays
  Dock-free; closing the window still never quits anything (#651).
- **Native macOS notifications for pending questions** (#786): session
  daemons mirror their pending questions into the live-sessions registry,
  the hub aggregates them into `hub_status`, and the menu-bar app posts one
  notification per new question (withdrawn automatically when the question
  is answered anywhere; clicking opens the window). Follow-up: surface the
  authorization-denied state in Settings (#793).
- **Needs-attention menu-bar icon state** (#787): while any question is
  pending the "r" glyph inverts (filled rounded square, knocked-out r),
  taking precedence over the client-connection states, and reverts on
  answer.
- **Hub autostart indication** (#788): the hub self-reports whether its
  `remi --install` LaunchAgent/systemd unit is installed via `hub_status`;
  Settings shows the state and the menu warns when the hub is running
  without autostart. Job-health verification (beyond file presence) is
  tracked in #791.
- **`question_snapshot` protocol message** (#798): the daemon broadcasts its
  authoritative live-question id set on every change, and clients prune any
  displayed card not in it — a self-healing backstop for the whole
  phantom-card bug family.

### Changed
- **The session exclusive write lock is gone** (#795): any connected
  non-query client can send input — no more one-client-per-session, FIFO
  queueing, or "read-only: another device is attached." The remotely-created
  session lockout (the creating phone racing every other client for the
  lock and losing) disappears with it. Safety moved to where it belongs: a
  per-session serialized PTY write queue (the missing piece when this was
  last attempted and reverted), verified by a regression test that fails
  without it. The raw terminal stream now reaches every attached client;
  resize is last-writer-wins; query mode remains the read-only monitor mode.

### Fixed
- **Phantom question cards** (#798, #799): two converging root causes.
  Client side, every reconnect replayed recent history and resurrected
  long-answered questions as fresh cards stamped "Just now" — replayed
  questions are now gated (parity with the terminal client's #753 fix),
  cards reconcile against the live snapshot, and a stale answer force-clears
  its named card instead of sticking at "Answering…". Daemon side,
  subagent/teammate permissions answered in the terminal never left the
  pending store (feeding phantoms to reconnect resends, the hub census, and
  lock-screen pushes): parked subagent escalations now register agent-scoped
  signatures, tool advancement resolves them, and terminal-denied questions
  clear on Stop/SubagentStop — always through the full resolution funnel so
  the broadcast, APNS dismissal, and hub mirror stay in sync. Conservative
  residual for StopFailure tracked in #802.

## [0.6.21] - 2026-07-17

Housekeeping release: TestFlight build 6 (macOS + iOS) version bump and
`.context` documentation pruning with ADR backfill. No runtime changes.

## [0.6.20] - 2026-07-10

App-polish follow-ups from the first TestFlight round: the macOS app learns
to onboard users onto a hub, and every client finally follows the system
light/dark appearance live.

### Added
- **macOS hub setup onboarding + Settings** (#773): when no hub is found, the
  main window now shows a native setup panel (install remi, `remi start`,
  `remi --install` as the hub's login item — each with a copy button and a
  "Check Again" rescan) instead of a bare copy-command menu item, and a
  "Set Up Hub…" menu entry opens it. A new Settings window (Cmd-,) keeps the
  two login-item concepts side by side but distinct: the APP at login
  (SMAppService toggle) and the HUB at login (the `remi --install`
  LaunchAgent, which the sandboxed app cannot install itself). Once a hub has
  been seen, the web view stays mounted across transient disconnects instead
  of being torn down; manual rescans cancel the pending backoff instead of
  stacking probe timers.

### Fixed
- **System theme changes now apply live** (#778): the web client sampled
  `prefers-color-scheme` once and never listened for changes, so a running
  app (especially the macOS/iOS shells, which stay open for days) kept the
  stale theme after the OS flipped appearance. A `matchMedia` change listener
  now re-applies the effective theme while the setting is "system", the iOS
  status-bar style re-syncs on every theme change, and the theme value is
  validated at the localStorage boundary. Fixing this also removed a latent
  bug where a dark OS preference could override an explicitly chosen Light
  theme's status-bar style.
- **npm publish pinned to npm 11** (#775/#776): npm 12.0.0 (released
  2026-07-09) ships without the `sigstore` module its own provenance path
  requires, which broke the v0.6.19 npm publish twice; the release workflow
  now pins `npm@11`.

## [0.6.19] - 2026-07-09

The hub release: `remi serve` / `remi start` become a session-less supervisor
and macOS gets a native menu-bar app (epic #648). Alongside it, a second
agent-team soak round (epic #757) fixes subagent question routing, duplicate
lock-screen answer notices, and what a terminal attach can see.

### Added
- **Terminal attach shows the status strip** (#754, #755): the daemon now
  broadcasts its status snapshot (`remi_status`) to connected clients on every
  flush, and `remi attach` draws the same reserved-row bar the wrapper shows
  (`repo:branch | attached | executing`). Both the bar and the Claude
  statusline replace the blunt "1 client" with `attached` /
  `attached (+N waiting)`, read from the exclusive PTY slot and its FIFO
  queue. The bar is drawn client-side: the attaching `remi` must also run
  this version.
- **Pending questions visible in `remi attach`** (#753): attaching to a
  session with a held question now prints a banner (question, options, and
  "answer on your phone, or run `remi unstick`") instead of a silently stuck
  terminal, and the daemon re-sends the authoritative pending set on attach,
  resume, and queue promotion so no surface misses it. Only held questions
  banner (the native prompt covers the rest), and an "answered" line confirms
  resolution.
- **macOS TestFlight pipeline** (#658 phase 2, epic #648):
  `bun run testflight:macos [-- --upload]` mirrors the iOS local path —
  stages the web UI, archives, exports a signed Mac App Store `.pkg`, and
  uploads via `altool -t macos`. Shared `config/app-release.json` version
  line now stamps BOTH Xcode projects (project regeneration re-stamps
  automatically), and the app gains its icon.
- **macOS app lifecycle polish** (#651, epic #648): "Open Remi at Login"
  menu toggle (SMAppService; independent of the hub's LaunchAgent), a
  copy-install-command menu item when no hub is running, and
  `docs/MACOS_APP.md` documenting the attach-only design — window close and
  app quit never touch the hub daemon; stopping it stays `remi stop` (a
  protocol-level stop is #747, blocked on #535).
- **Menu-bar icon states** (#650, epic #648): the rounded-square "r" now
  encodes live hub state from the `hub_status` census — thin outline (idle),
  bold "r" (local client attached), filled square with knocked-out "r"
  (remote client connected), dimmed when the hub is unreachable. Vector
  template assets (light/dark tinting) generated from SVG sources in
  `packages/macos/design/`; the menu shows a client-count line.
- **macOS menu-bar app shell** (#649, epic #648): `packages/macos/` — a
  sandboxed, attach-only SwiftUI accessory app (`MenuBarExtra` + window)
  hosting the existing web UI in a WKWebView over a bundled
  `remi-app://localhost` origin. Discovers the local hub by port scan,
  connects query-mode (never counted as a client), and injects the hub URL
  into the web app via `window.__REMI_NATIVE__`. Closing the window or
  quitting the app never touches the hub daemon (#651 groundwork); the app
  cannot stop the hub by design (sandbox; use `remi stop`). Build via
  `bun run build:macos-web` then Xcode; tests in `RemiTests` (real-hub
  integration gated on `TEST_RUNNER_REMI_TEST_BINARY`).
- **`hub_status` census broadcast** (#650, epic #648): hub-mode daemons now
  tell every client how many local and remote (non-query) clients are
  connected and how many child session daemons are live — the data source
  for the upcoming macOS menu-bar icon state. Sent to each connection right
  after its `hello_ack` and broadcast on every change; query clients
  (`remi ls`, the menu-bar app) receive it but are never counted.
- **Stale-daemon version drift surfaced** (#539, epic #648 phase 2): daemons
  hold their binary for life, so an upgrade silently leaves running daemons
  on old code. Every daemon now stamps its binary version into its
  live-sessions entry, status file, and connection-time `hello_ack`
  (`daemonVersion`); `remi ls` prints a per-daemon "runs remi vX; installed
  binary is vY — restart to apply" warning and `remi status` shows the hub's
  version with the same drift warning.
- **Session-less hub: `remi serve`** (#542, epic #648 phase 1): a supervisor
  daemon that binds a port (18765 preferred, 20-port probe, `--port` to
  override), serves the machine's session list, and spawns
  child session daemons on demand — without ever launching Claude itself. A
  session-less daemon now answers `hello` with `hello_ack{sessionId: null}`
  instead of a `NO_SESSION` error, and the live-sessions watcher (previously
  wrapper-mode-only) broadcasts newly spawned sibling daemons in all modes.

### Changed
- **`remi start` now launches the hub** instead of a one-session daemon: no
  more junk conversation in the app from starting a daemon. Sessions are
  created from the app or `remi new`. `remi stop` stops only the hub; running
  session daemons keep serving.
- **`--install` LaunchAgent/systemd runs `remi serve`** via the PATH-resolved
  `remi` binary (survives brew upgrades), with `KeepAlive.SuccessfulExit=false`
  so `remi stop` is not resurrected by launchd while crashes still restart.
  Existing installs keep the old behavior until `remi --install` is re-run.
- The hub self-writes `~/.remi/daemon.pid` (launchd-started hubs are now
  visible to `remi stop`/`status`), and `daemon-status.json` now belongs
  exclusively to the hub: every session daemon (hub-spawned or a manually
  run `remi --daemon`) writes a per-port `status-<port>.json` instead of
  racing the hub for the shared file.

### Fixed
- **Orphan prompt routing survives subagent eval streams** (#767): the
  eval-in-flight buffer (#484) treated ANY auto-approve eval as owning the
  prompt cycle, so on sessions with back-to-back subagent evals every
  hook-less rendered prompt (agent-team teammate permissions, MCP dialogs,
  #751 parked renders) was captured and silently discarded by the next
  unrelated approve — questions never reached the phone. The buffer window is
  now opened only by main-context evals (counted, so concurrent evals cannot
  close each other's window), parked renders are matched before any buffering,
  and the previously invisible park/buffer/expiry decisions are logged.
- **Subagent permission questions are PTY-arbitered** (#751, #763): the
  auto-approve gate no longer holds-and-pushes subagent-tagged escalations
  blindly — it parks the question and passes the hook through, and the push
  fires only if Claude actually renders the prompt on the PTY. This kills
  both agent-team failure modes from the soak: background/subagent questions
  phantom-routed to the phone (the lead was going to answer them anyway) and
  real prompts never surfaced. Parked records are scoped to their owning
  agent (#763) — another agent's status churn can't expire them; they clear
  on the owner's own progress, a render, or a 120s TTL.
- **Duplicate lock-screen answer deliveries deduped** (#752): one tap can
  reach the daemon up to three times (native POST, in-app WebSocket,
  signaling relay). A TTL idempotency cache now recognizes replays across
  every spelling of the same answer (option value, label, AUQ selections),
  so a successfully applied answer no longer triggers a follow-up "couldn't
  deliver" push, and a replay can never inject into the live PTY.

## [0.6.18] - 2026-07-07

A hardening release: no new surface area, but a long soak (agent-team sessions,
live push delivery, multi-daemon reconnects) turned up a cluster of real bugs in
the 0.6.16/0.6.17 machinery, all fixed here.

### Added
- **Dynamic lock-screen action titles** (#719): a 2-4 option question push now
  shows its REAL option labels as lock-screen action buttons (e.g. "Yes, always
  allow: git push"), not generic Yes/No, via a Notification Service Extension
  that registers a category per notification.
- **Structured permission-suggestion handling** (#718): Claude Code's structured
  `permission_suggestions` (addRules/setMode/etc., current CC versions) are now
  parsed into real option buttons instead of being dropped into a fabricated
  3-option Yes/"Yes, always"/No card. Two-option prompts show an honest Yes/No;
  "Yes, always allow: ..." echoes the real permission-update entry back to
  Claude, so it actually persists the rule.
- **Message ack + queued indicator** (#663): the client now tracks per-message
  delivery (sending -> sent -> delivered -> failed with tap-to-retry) instead of
  assuming every send lands; a queued/read-only banner reflects `hello_ack`
  attach state.
- **Apple Watch can actually answer** (#665): mirrored lock-screen actions
  no longer require an unlock the Watch can't satisfy — auth is now required
  only on standing-grant actions ("Yes, always"), not one-shot Yes/No/option
  picks. A cold background launch (Watch tap with the app never opened) now
  installs the native answer relay instead of silently dropping the tap, and
  a failed relay leaves a visible "Answer not delivered" notification instead
  of failing invisibly.
- **iOS TestFlight via local upload** (#659): `scripts/testflight-ios.sh` mirrors
  yooz-Whisper's local archive/export/upload path; own app version line synced
  via `sync-app-version.mjs`.
- **Process-level error guards** (#534 minimal slice): unhandled rejections are
  logged and the daemon keeps serving; uncaught exceptions run cleanup then
  exit(1) so a supervisor (launchd/systemd) restarts it, instead of the process
  silently going dark.
- **Log rotation** for `remi.log` / `daemon.log` at 10MB (rotate-before-open,
  2 generations kept).

### Changed
- **Auto-approve eval queue is scoped per session** (#730): a session ending or
  answering no longer drains or cancels a DIFFERENT session's queued
  evaluations; team bursts across sessions stop competing for one shared slot.
- **Stop spares live teammates** (#711): a lead agent's `Stop` no longer
  releases every held permission hook as passthrough — only the lead's own
  holds/evals are cancelled, so a still-working teammate's pending "needs you"
  card stays honest instead of flipping to a phantom auto-release.
- **Foreign-session admission is fail-safe** (#672): a Claude session Remi
  doesn't recognize now gets a proper auto-approve/escalation path (sibling
  daemon check, then evaluate-or-escalate) instead of being silently dropped.
- **Same-device lock reclaim is bound to a client fingerprint** (#671):
  closes a spoofable-`deviceId` gap in the #662 reconnect-eviction path.
- **Sticky active session selection** (#688): the web client no longer
  silently swaps the active session to an unrelated one on a racing
  `hello_ack` or reconnect.
- Heartbeat margin widened and reconnects staggered (#664, #685) so multiple
  daemon connections going stale at the same tick don't thunder-herd.
- APNS device tokens are unregistered when a server is removed from the app
  (#690), instead of continuing to push forever.

### Fixed
- Subagent-context tracker leak that could silently deny the MAIN agent's own
  escalations (including `AskUserQuestion`) during team runs (#710).
- PTY-only prompts (native team-permission UI, MCP elicitation) that reached
  no hook were dropped instead of pushed (#712).
- In-app question cards flickering (vanish/reappear) and giving no trace of a
  lock-screen answer (#652).
- `AskUserQuestion` auto-answer rejecting a valid answer when an option label
  contained a comma (#654); multi-select's keystroke plan not matching the
  real TUI, leaving forms stuck mid-submit (#661); auto-answer failing on any
  review screen that partial-repaints instead of redrawing (#677).
- Dismiss-push 429s under multi-session bursts, from a too-low shared rate
  limit (#723); dismissals now retry with backoff and prune dead tokens.
- A held escalation that times out unanswered now sends a delivery-aware
  "answer in the terminal" handoff push instead of silently falling through
  to a passthrough terminal prompt with nothing on the phone (#733).
- Question pushes showing no banner or sound when the app was foregrounded,
  including via iPhone Mirroring (#734).
- A dead connection (no clean close) holding a session's write lock forever,
  silently dropping every subsequent input (#662).
- Recent-projects list not tappable on touch (#656); unnormalized tilde
  paths and inconsistent `projectPath` values breaking `--resume` (#674,
  #680); rotation dir-poll staying disarmed after a transient read failure
  (#676); duplicate `localhost`/`127.0.0.1` connection entries confusing the
  error banner (#682); unconfirmed/failed sends dropped on a rebind instead
  of staying retryable (#687); ack sent before the read-only check could
  reject it, leaving no error trace (#681); an auto-approve verdict racing
  ahead of a permission already resolved elsewhere (#673).

## [0.6.17] - 2026-06-28

Remote sessions now outlive the connection: disconnecting no longer kills the
session you created, ending one is a clean `/exit` that frees its daemon, and
starting one picks from your recent paths instead of a blind text prompt.

### Added
- **Persistent remote sessions** (#637): a session created from the app survives
  client disconnect instead of being killed by the orphan timeout. A new
  `daemon.persist_sessions` config (default on) detaches the session on
  disconnect and leaves it re-attachable; `pty_exit` and forced closes still
  apply. This is the whole point of a remote session — start it from your phone,
  walk away, reconnect later.
- **Recent-paths new-session sheet** (#638): the "+" button opens a bottom sheet
  of your recent project directories to start a session in, replacing the bare
  `window.prompt` path entry. Pick a recent path or type a new one; surfaces the
  same recent-directory data the CLI already exposes, so you always know the
  exact path you are starting in.
- **Exit session control** (#641): a per-session control (session row + chat
  menu) that ends a session by typing a graceful `/exit` on its PTY so Claude
  quits cleanly — flushing its transcript and printing its resume hint — with an
  8s force-close fallback if Claude ignores it. The daemon frees its port when
  its session ends, so no session-less daemon is left behind. Labeled "Exit
  session", distinct from the input-area Esc "Stop".

### Fixed
- A remotely-created session dying the instant its client disconnected — the main
  reason remote sessions felt disposable.
- A session-less "phantom" daemon lingering on its port after a session ended.

## [0.6.16] - 2026-06-27

Question-pipeline rework (epic #624): the auto-approve gate is the single
authority for what reaches your phone — killing phantom permission
notifications — and the new `AskUserQuestion` format is shown and answered
properly on a remote session.

### Added
- **Structured AskUserQuestion display** (#626): the full set of sub-questions —
  topic headers, per-option descriptions, and multi-select — flows from the hook
  to the client and renders as a real form, instead of collapsing to the first
  question with bare labels. The lock-screen push summarizes the question scope.
- **Multi-question answer + submit** (#627): a remote answer drives Claude's
  interactive AskUserQuestion terminal UI (built from live captures), verifying
  the review screen before submitting so it never submits the wrong answer. A
  **Cancel / Esc control on every question card** is the universal unstick — it
  escapes any prompt the app can't drive, so you are never stuck on a blocked
  Claude. Built-in env-gated PTY capture (`REMI_PTY_CAPTURE`) to re-verify the
  keystroke model when Claude Code's renderer changes.
- **Natural lock-screen summaries** (#628): on a generic escalation the deciding
  LLM also returns a one-line, plain-language question ("Force-push to main?")
  shown on the push instead of the raw "Allow Bash: <command>" — folded into the
  existing decision call, no added latency.
- **Escape from the chat input** (#627 review): long-pressing the send button opens
  a Stop dialog that sends a bare `Esc` to the session — interrupting Claude's
  running work or dismissing an on-screen prompt at any time, not only from a
  question card. One control (the send button), confirmation-gated so it can never
  fire accidentally, and reachable even while the input is empty.

### Changed
- **One gate, escalate-only** (#625): a question reaches your phone if and only if
  the auto-approve verdict is `escalate`. Approvals and denials are silent. The
  PTY screen-scraper no longer emits questions for hooked sessions — it was
  echoing prompts the gate had already auto-approved, the source of the phantom
  notifications (live logs showed 1,100+ pushes fired right after a 0 ms approve).

### Fixed
- Phantom permission notifications for actions the LLM/rules had already approved.
- AskUserQuestion prompts whose options/context were lost or answered incorrectly
  on the phone (the old single-digit path could not express the new tabbed form).

Notification-delivery robustness (epic #603): escalations reliably reach the
lock screen, a manual answer frees the GPU, dead device tokens self-heal, and
push works across mixed APNS environments.

### Added
- **`remi unstick [port]`** (#617): a force-release escape hatch for when an
  auto-approve eval and a held question get wedged. Each daemon releases its held
  permission hooks to the native terminal prompt, aborts the in-flight Ollama
  eval, and drains the eval queue. With no port every running daemon is unstuck;
  with a port, only the daemon on that port.
- **Persistent device-token registry + dead-token pruning** (#615): device
  tokens persist in `~/.remi/device-tokens.json` (atomic, multi-daemon safe), and
  a token APNS permanently rejects (`BadDeviceToken` / `Unregistered`) is pruned
  instead of being retried forever.
- **Per-identity push budget + dismiss isolation** on the signaling Worker
  (#605), replacing the shared per-IP limit that silently dropped pushes for
  multiple daemons behind one NAT.

### Changed
- **A manual answer now frees the Ollama GPU** (#617): each eval is tracked by id
  so an answer cancels exactly that question's eval (running, or dropped while
  still queued under contention) and never another permission's. Every answer
  path (held, passthrough, relay, stale) cancels its own eval, and answering one
  question no longer fails the session's other holds open.
- **Held escalations are delivery-gated** (#604): a hold whose notification is
  not confirmed delivered fails open fast to the terminal instead of blocking
  Claude for the full hold window. New config `delivery_confirm_timeout` and
  `hold_unconfirmed_timeout`.
- **Held escalations always reach the lock screen** (#606): they bypass the
  cosmetic dedups and push even when a client is attached-but-backgrounded, and
  the hold fails open fast if the push fails.

### Fixed
- **Push works across mixed sandbox + production APNS tokens** (#618): the
  signaling Worker tries the preferred environment first and retries the other on
  a `BadDeviceToken` mismatch, so a device whose token environment differs from
  the global flag still receives pushes — and dismissals, so a resolved
  question's lock-screen card clears instead of lingering.
- **APNS sandbox gate tolerates a whitespace-padded secret** (#613).
- **Cold-start answers never route to the wrong daemon** (#612): with multiple
  daemons and no per-session URL, the answer resolver returns unreachable instead
  of guessing.

## [0.6.14] - 2026-06-19

The iOS client side of native lock-screen permission answering, and correct
question text + options for plan/design escalations.

### Added
- **Native lock-screen answer** (#591 P2): the iOS app answers a held permission
  from the lock screen WITHOUT opening — a notification action is signed
  (Ed25519) and POSTed straight to the daemon's `/answer` endpoint, then
  forwarded to the in-app handler so the foreground path still works. Builds on
  the #591 P1 relay backend (0.6.13). The signer + per-session daemon URL are
  bridged to native storage via `@capacitor/preferences`; only an unencrypted
  identity is bridgeable, and a stale route is dropped on session eviction.

### Fixed
- **AskUserQuestion / ExitPlanMode escalations show the real question + options**
  (#597): these were surfaced as the generic "Allow <tool>" + Yes / Yes, always /
  No on both the in-app card and the lock-screen notification, because the
  question builder read only `permission_suggestions`. The daemon now extracts
  the real question text + option labels from the tool's `tool_input`
  (AskUserQuestion `questions[0]`; ExitPlanMode's standard plan-approval set) and
  emits them as picks, so answering selects the intended choice. Whitespace is
  collapsed so a multi-line question no longer renders as a run-together string.
  ExitPlanMode option order is reverified per Claude Code release (#598).

## [0.6.13] - 2026-06-19

Backend for native lock-screen permission answering, and a fix for subagent
permissions silently bypassing auto-approve.

### Added
- **Phone -> daemon answer relay (backend)** (#591, part of #575): the signaling
  Worker gains a `POST /answer/{code}` reverse route that forwards a permission
  answer into the daemon's room WebSocket, and the daemon accepts a
  self-authenticating (Ed25519-verified) relayed answer that needs no live
  WebSocket peer. This is the groundwork for answering a held permission from the
  iOS lock screen; the native handler that calls it lands separately (#591 P2).

### Fixed
- **Subagent permissions now reach auto-approve** (#593): a parallel/team
  subagent's PermissionRequest (which can carry a different or empty session_id)
  was dropped before the auto-approve gate when the transcript marker was not yet
  readable, so it was never evaluated and never showed an "evaluating" status.
  The binder now admits a subagent that owns the bound transcript via two
  file-free checks (exact path match, or the transcript being named after the
  bound session id), robust to a still-settling binding; sibling daemons'
  subagents stay isolated. A previously-silent "not admitted" drop is now logged.

### Note
- The lock-screen answer relay needs a Cloudflare signaling worker redeploy to
  expose the new `/answer/{code}` route; without it nothing breaks (the route's
  only caller is the not-yet-shipped native iOS handler, #591 P2).

## [0.6.12] - 2026-06-18

The biggest auto-approve UX change: escalated permissions are now held on the
hook and answered via the hook response (Model B), delivered and presented
faithfully, and the local model never decides design/plan questions (epic #571).
Plus a fix for a multi-host reconnect storm.

### Added
- **Hold the hook (Model B)** (#573): a binary permission the local model
  escalates HOLDS its `PermissionRequest` hook open and is answered via the
  `allow`/`deny` hook response — no PTY digit, no render race, no dependence on a
  warm socket. A long human-paced `auto_approve.hold_timeout` (default 1800s)
  fails open to the native prompt; a slow-eval fallback push fires at
  `auto_approve.push_hold_timeout` (default 60s). Holding only engages when
  auto-approve is on.
- **Never auto-decide design / plan-mode / long-form questions** (#572):
  `AskUserQuestion`, `ExitPlanMode`, and non-binary questions escalate to the
  user before the LLM, at zero latency. New `auto_approve.always_escalate_tools`.
- **Faithful notification** (#574): notification text comes from the hook
  (no more run-together "Doyouwanttoproceed?"); the real option labels are shown.
- **Connection-independent answer relay** (#575): a daemon `POST /answer`
  endpoint (same auth as the WebSocket) lets a tapped answer reach the daemon
  without a warm WebSocket; the iOS app gets a `content-available` pre-wake and
  a longer, fail-fast answer deadline.
- **Responsive status** (#576): `evaluating` / `approved` / `starting` states,
  the blocked-on-you state surfaces distinctly, and a faster status bar.
- **Cross-client question dismissal** (#585): answering on one device (or an
  auto-resolve, or `/clear`) dismisses the card on every client and clears the
  lock-screen push; duplicate device tokens are de-duplicated.

### Fixed
- **Held escalations now reach the phone** (#573): a held binary escalation was
  registered/pushed only on a PTY render that a held hook prevents, so it could
  sit unanswerable until the hold timeout — now pushed immediately.
- **Recurring "Transcript for session not found"** (#577): a durable
  transcript-index, client-side eviction of dead cached sessions, and a longer
  first-transcript fallback window.
- **Multi-host reconnect storm** (#586): `WebSocketClient` reset its reconnect
  backoff on transport-open (before auth), so any open-but-fail connection
  looped at ~1s forever and never escalated; the reset now happens only on a
  fully-established connection.

### Note
- The `content-available` pre-wake and the dismissal/collapse-id pushes require a
  Cloudflare **signaling worker redeploy** to take effect; without it they
  degrade gracefully to 0.6.11 push behavior.
- Native iOS Live Activities / Notification Service Extension are tracked
  separately (#575) and are not part of this release.

## [0.6.11] - 2026-06-11

A persistent remi status bar on the terminal's last row, visible even while
Claude shows a permission prompt — exactly when the native status line is hidden.

### Added
- **Reserved-row status bar in wrapper mode** (#565): remi reports `rows - 1` to
  Claude and pins the terminal's scroll region to the rows above, so it owns the
  bottom row exclusively and draws `remi:<port> <repo>:<branch> | <clients> |
  <state>` there. The auto-approve cue (`evaluating <N>s` / `needs you`) stays
  visible during prompts, when Claude's own status line is covered. Wrapper +
  real-TTY only; on by default, off-able via `terminal.status_bar` (or
  `REMI_TERMINAL_STATUS_BAR=false`). The native status line drops its remi prefix
  while the bar is active to avoid a duplicate line.

## [0.6.10] - 2026-06-11

The Claude Code status line now shows what auto-approve is doing, so you can tell
whether to wait (still deciding) or that a permission needs you — useful when a
heavy local model takes tens of seconds.

### Added
- **Auto-approve eval state in Claude's native status line** (#560): the status
  segment shows `evaluating <N>s` while a permission is being decided, `needs you`
  after an escalate, `approved` briefly after a silent approve, else Claude's
  agent status. Driven by a per-daemon in-flight count, so concurrent evals
  (parallel subagents, multiple sessions) can't get it stuck.

### Fixed
- Status line no longer prints a stray space in `remi :<port>` — now `remi:<port>`.
- Retired the shared title-bar auto-approve spinner, which could get stuck showing
  "evaluating" with the model idle when concurrent evals interleaved its
  start/stop. The status-line cue replaces it.

## [0.6.9] - 2026-06-11

Stops auto-approve from dropping correct verdicts when the eval is slow. With a
heavy local model the daemon would compute "approve" but the decision never
reached Claude in time, so you ended up hand-approving safe commands. Two causes,
both fixed.

### Fixed
- **PermissionRequest now waits for the verdict** (#537): Remi registered every
  Claude Code hook with a blanket 5-second timeout, so Claude gave up waiting and
  showed its own prompt before a 5-20s local-model eval could answer. The
  PermissionRequest hook now gets a long timeout (600s, covering the eval +
  serialization-queue budget) while every other hook keeps the short fail-fast
  timeout so a slow or dead daemon never gates worktree creation, prompt
  submission, or compaction. `install()` reconciles an existing hook's timeout in
  place, so the fix applies on the next daemon start. (This is why
  `auto_approve.timeout` alone didn't help: that bounds how long the eval *runs*,
  not how long Claude *waits*.)
- **A previous tool's PostToolUse no longer drops the next decision** (#537):
  `PreToolUse`/`PostToolUse` no longer cancel an in-flight auto-approve eval.
  Under synchronous decisions Claude blocks on the prompt, so the running eval is
  the verdict it is waiting for — only `Stop`/`SessionEnd` (a real session end)
  cancel an eval now.

## [0.6.8] - 2026-06-10

Fixes the auto-approve regression where permissions piled up as questions
whenever the model was busy. The evaluator was single-flight: any permission that
arrived while another evaluation was already running escalated to the user with
no model decision at all. During a burst (parallel subagents, fast tool
sequences) or whenever the GPU was occupied with a slow model, this produced a
flood of escalations even though the model's decisions were fine.

### Fixed
- **Concurrent permission evals now serialize instead of escalate-on-busy**
  (#551): evaluations run one at a time (one GPU); a request that arrives while
  another is in flight waits its turn and gets its own real decision rather than
  being escalated. The deny / allow / group fast-paths stay instant and are never
  queued.

### Added
- **`[auto_approve] queue_timeout`** (seconds, default 240; `0` = no bound): the
  maximum a permission may wait in the serialization queue before escalating
  gracefully, so a deep burst can never push a request toward the Claude Code
  hook budget. Configurable via `REMI_AUTO_APPROVE_QUEUE_TIMEOUT`; shown in
  `config show` and the startup banner.

## [0.6.7] - 2026-06-10

Makes auto-approve actually work with reasoning-tuned local models. A model that
wraps its verdict in a markdown code fence (notably `qwen3.6:35b-mlx`, which
fences every response) was escalating 100% of its decisions on formatting alone:
the parser did a strict `JSON.parse` of the raw text, choked on the leading
backtick, and fell back to "ask the user" even when the model had clearly
approved. This release makes the parser tolerant and tunes the heavy
second-opinion tier so it can actually answer.

### Fixed
- **Fenced-JSON verdicts are now parsed, not escalated** (#533): a deterministic,
  string-aware extractor strips a `` ```json `` code fence or a short preamble
  and parses the inner object, wired into both the binary decision parser and the
  multi-choice parser. Free text still escalates (no keyword guessing), and a
  top-level array still escalates rather than having an inner object lifted out as
  the verdict, including when the array follows a preamble or sits inside a fence.
  The model sweep for `qwen3.6:35b-mlx` went from 25/38 to 37/38 with no code
  change other than this parse fix.

### Added
- **Dedicated `escalate_model` timeout** (`[auto_approve] escalate_timeout`,
  seconds; `0` = reuse `timeout`): the heavy second-opinion model is usually cold
  and needs a longer budget than the fast model, so it no longer degrades into a
  timeout-then-escalate.
- **Second-opinion model warm-up**: on Ollama, the daemon pre-loads
  `escalate_model` at startup (best-effort, `keep_alive` 30m) so the first
  escalation isn't a cold start.
- The startup banner now logs `escalate_model` and `escalate_timeout`, so a
  configured second opinion is visible in the log.

## [0.6.6] - 2026-06-09

A reliability fix for session binding. When a project directory accumulates many
past Remi sessions (Remi reuses one loopback port per directory, so each run
leaves a `remi:<port>` transcript behind), the no-hooks rotation detector could
crawl that history and lock onto a long-dead session, then drop the live
session's hook events as "foreign". This made auto-approve appear dead in a
freshly restarted session.

### Fixed
- **Binder dir-poll no longer locks onto stale history** (#529): the no-hooks
  rotation poll now applies a freshness gate, so a same-port transcript whose
  file is older than 5 minutes is treated as historical and ignored rather than
  adopted as a live rotation. A genuine rotation writes a fresh transcript and
  is still picked up immediately.

## [0.6.5] - 2026-06-09

Auto-approve becomes synchronous and far more reliable: the daemon now answers
permission hooks with a decision instead of typing into the terminal, which
removes the parallel-subagent leak and the dropped-decision races. Plus
permission groups, a heavy-model "second opinion" tier, richer phone prompts,
and a session-binding fix.

### Added
- **Permission groups** (#495): read-only / VCS-read / build-test commands are
  fast-pathed to approve with **no LLM call at all**, using compound-segment-aware
  matching. Configurable via `[auto_approve] approve_groups` / `deny_groups`.
- **`escalate_model` second-opinion tier** (#522): an optional heavier model
  consulted ONLY when the fast model would escalate a main-agent permission. If
  it approves, the action is auto-approved; otherwise you are asked. The heavy
  model's latency only hits would-escalate cases, never the common path.
- Escalated permission prompts now carry **tool + command context** on the
  phone, e.g. `Allow Bash: git push origin develop`, and name the agent for
  subagent prompts (`code-reviewer · Bash: …`) instead of a bare "Do you want
  to proceed?" (#497).

### Changed
- **Synchronous permission decisions** (#496): the daemon returns the verdict in
  the Claude Code hook response (`allow` / `deny`) instead of injecting `1`/`3`
  into the PTY. This fixes the parallel-subagent leak (a subagent's prompt could
  leak to the app and strand the pending list) and the `Cancelled stale eval`
  dropped-decision races. The auto-approve eval now blocks Claude until it
  returns (well under the hook timeout); the permission-groups fast-path keeps
  the common case instant.
- Default auto-approve model is now `qwen3.5:4b` (fast, RAM-light across
  platforms); heavier models belong in `escalate_model` (#522).

### Fixed
- Session binder no longer wedges on a stale lock: when a daemon restarts or
  attaches mid-session and adopts a dead session id, it now re-adopts the live
  session that owns its `remi:<port>` transcript marker instead of dropping its
  own hooks as "foreign" forever (#518).

## [0.6.4] - 2026-06-08

Auto-approve fixes (instruction-following + an Ollama transport seam) and a
terminal cue so escalations are visible without looking at the phone.

### Added
- Terminal cue for the auto-approve lifecycle (#513): an animated terminal-title
  status (spinner while the LLM evaluates, then a check when auto-handled or a
  warning when escalated) plus a desktop notification on escalation. Configurable
  via a new `[terminal]` section: `notify = "osc9"` (default; also `osc777`,
  `bell`, `off`) and `status_cue = true`. Written out-of-band to the terminal, so
  it never disturbs Claude's display; tmux-passthrough aware; inert when
  auto-approve is off or running headless.
- Optional Ollama-native transport for auto-approve (`auto_approve.disable_thinking`,
  default off): routes through `/api/chat` with reasoning disabled. Faster, but it
  lowers decision quality (the reasoning is load-bearing for following broad
  instructions), so it stays opt-in (#512).

### Fixed
- Auto-approve now follows the user's `instructions` over the built-in defaults:
  the guidance is framed as the primary authority and only the deny floor can
  override it, so a broad "approve everything except irreversible deletes" policy
  is honored instead of being silently escalated (#512).

## [0.6.3] - 2026-06-08

Epic #499: a single source of truth for the live Claude session, plus
subagent views.

### Added
- Subagent views (epic #499): the app can switch the displayed view to a
  subagent's chat. The daemon tracks each subagent the session spawns
  (deterministic transcript path `<main>/subagents/agent-<id>.jsonl`) and
  pushes a `session_views` message; the client surfaces each subagent as a
  read-only entry that loads its transcript through the normal flow (#502).

### Changed
- The TranscriptBinder is now the **default** session-binding driver (epic
  #499). It is the single source of truth for the live Claude session and was
  shadow- and real-Claude-validated as equivalent to the old path.
  `REMI_TRANSCRIPT_BINDER_ENABLED=false` is a kill-switch back to the old path
  until that path is removed (#503).

### Fixed
- Session source of truth (epic #499): the client no longer gets stuck on
  "Transcript for session X not found" after a daemon restart or `/clear`
  rotation. The daemon now answers a stale transcript request with its
  **current** session (`currentSessionId` / `currentClaudeSessionId` /
  `currentTranscriptPath`) instead of a dead-end `NOT_FOUND`, and always
  stamps `hello_ack` with the authoritative binding; the client follows that
  redirect (and the reconnect-mid-rotation adopt) by switching to the current
  session and auto-loading its transcript (#500, #501).

## [0.6.2] - 2026-06-07

A pass over the question -> auto-approve -> notification pipeline, plus a
duplicate-notification fix and CI automation.

### Fixed
- Duplicate APNS notifications: the output processor re-emitted the same
  on-screen prompt on every parse cycle (a fresh question id each time),
  flooding the notification pipeline. It now emits a question only on the
  rising edge (when the on-screen prompt actually changes), cleared when the
  agent leaves the `waiting` state (#486).

### Changed
- Auto-approve now buffers a permission prompt while the local LLM is
  evaluating it and pushes a notification **only when the verdict is
  escalate** (the user must answer). Auto-approved/denied permissions no
  longer fire a phantom push. Auto-approve remains opt-in (`enabled = false`),
  and read-only tools (`Read`/`Glob`/`Grep`) plus read-only `gh`/`git` queries
  are approved by default while remote mutations escalate (#482, #484).
- Question dedup is now per-agent, so a background subagent's prompt no longer
  suppresses the main agent's identically-worded one; ambiguous cross-agent
  prompts are surfaced without misattributed option labels (#483).

### Internal
- `auto-bump-dev` workflow: the `-dev.N` counter now increments automatically
  on every push to `develop` (version-only; no publish) (#479).

## [0.6.1] - 2026-06-05

### Changed
- Internal: the session-binding + transcript-watcher subsystem is unified
  into a single `TranscriptBinder` (epic #453). Ships **behind a feature
  flag, default off** (`transcript_binder_shadow` / `transcript_binder_enabled`)
  — no behavior change in the default configuration, verified at runtime
  against the old path. Includes a re-arming directory poll for no-hooks
  rotations, an extracted `QuestionPipeline` (notification dispatch +
  auto-approve gate), a no-cache `SessionBindingStore`, the four
  previously-unwired hook events (StopFailure, PostToolUseFailure,
  SubagentStart/Stop), and relay/telegram adapter silent-drop fixes
  (#459, #462, #464, #466, #468, #471, #472).

### Fixed
- `sessions.json` write now uses a per-process temp path, fixing a
  multi-writer race where two daemons starting in the same `~/.remi` could
  crash one on the atomic rename (#461).

### Internal
- Added a manual real-Claude e2e harness for the transcript-binding
  subsystem under `tests/e2e/transcript-binding/` (not wired into CI) (#475).

## [0.6.0] - 2026-06-04

Redesign + a sweep of session/transcript reliability work. Changelog
entries for 0.5.0–0.5.3 were not kept at the time; this section documents
the headline changes since the last documented release.

### Added
- iOS/web redesign: lime design system with bundled fonts (Inter Tight /
  JetBrains Mono), `StatusPill` + session-display helpers, redesigned
  sessions/chat/question-card screens, connect bottom sheet, settings
  reskin, and a generated app icon (light/dark/tinted) (#446, #448).
- Auto-approve multi-choice handling: skip-by-default with optional
  evaluation via an alternate model (#399); `permission_suggestions`
  accepts object-shaped entries (#417).
- PTY-presence question gate: questions are surfaced based on what is
  actually visible on the PTY, with keyed multi-question routing (#415,
  #418, #419, #441).
- iMessage-style reply: chat input is decoupled from the answer flow so a
  typed message is not hijacked by a pending question (#401).
- iOS edge-swipe back gesture from chat to the session list (#411).
- Daemon port-range scan when connecting by hostname with no port (#393).

### Changed
- Wire protocol carries `claudeSessionId` and `transcriptPath` end to end
  (`hello_ack`, `session_list_response`, `question`,
  `transcript_binding_changed`); the daemon refuses outbound answers with
  `STALE_BINDING` when the client's claimed binding no longer matches.
  New fields are optional and backward compatible (#429, #430).
- Session rotation on `/clear` and `/resume` is announced with a single
  atomic `session_rotated` message (replacing the former `session_reset`)
  so the client clears, rebinds, and re-fetches the transcript in one step
  (#443). **Upgrade note:** after updating the daemon, reconnect older
  mobile/web clients once — a pre-0.6.0 client will not act on
  `session_rotated` and may show a stale chat after `/clear`/`/resume`
  until it reconnects.

### Fixed
- Cross-daemon answer routing: two daemons in the same cwd no longer
  cross-route responses. Deterministic PTY→transcript binding via a
  pre-assigned `--session-id <uuid>` removes the mtime discovery race
  (#427, #428, #429, #430).
- Transcript-watcher start reliability: a leftover daemon whose Claude
  child has died no longer wedges a co-located session (`claudeChildPid`
  liveness + a `remi:<port>` transcript ownership marker), and a session
  whose fallback poll timed out before Claude wrote its transcript now
  self-heals its watcher on the next hook event (#451, #452).
- SessionEpoch reliability: prompt-chrome question detection, host-identity
  connection resolver, and reconnect-mid-rotation reconcile (#435, #440,
  #445).
- APNS/question fixes: no duplicate push within a prompt cycle, the
  default 3-option set never clobbers a richer pending question, and PTY
  questions the user can answer are no longer dropped by the
  subagent-context filter (#405, #407, #409, #413).
- CORS headers on HTTP endpoints so the iOS Capacitor app can scan ports
  (#403).
- Light-mode accent contrast and connect-landing fixes (#449, #450).

### Internal
- Auto-approve tests honor `SKIP_LLM_TESTS=1` (skip the Ollama-gated suite).

## [0.4.4] - 2026-03-20

### Added
- Per-command help: `remi ls --help`, `remi kill --help`, etc. show subcommand-specific usage (#115)
- `--orphan-timeout SECS` flag for configurable session cleanup; 0 disables automatic cleanup (#120)
- `SESSION_BUSY` error with clear message when attaching to a session already in use (#119, #121)

### Fixed
- `remi start` fails with EADDRINUSE when wrapper sessions are running (#114)
- Only retry WebSocket adapter on port conflict, not all adapters
- Deduplicate sessions from LAN and VPN IPs in `remi ls --network` (#118)
- SESSION_BUSY check moved before canResume guard (was unreachable) (#121)
- Kill session with active client now notifies the attached client before disconnect (#119)

## [0.4.4-dev.3] - 2026-03-20

### Fixed
- `remi start` daemon lifecycle: port probing, REMI_PORT env stripping, EADDRINUSE retry (#114)

## [0.4.4-dev.2] - 2026-03-20

### Added
- CLI help redesigned with grouped use cases (Quick Start, Remote Access, Session Management, Service, Identity & Auth) and subtle ANSI color (#101)
- NO_COLOR env var and non-TTY pipe detection for color suppression

### Fixed
- Session names no longer truncated at 26 chars; name column adapts to terminal width (#100)
- NO_COLOR test cleanup bug (was setting string "undefined" instead of removing env var)
- Added missing options to help text (--no-mdns, --no-tofu, --force, --max-bullet-length)

## [0.4.4-dev.1] - 2026-03-20

### Added
- Dev release workflow: `bump-version.sh dev` creates prerelease versions (0.4.4-dev.1)
- Release pipeline detects -dev tags: publishes to npm @dev, GitHub prerelease, skips Homebrew (#98)

## [0.4.3] - 2026-03-20

### Added
- Universal remote target resolver: `host:port/session` format works for attach, kill, and detach (#96)
- `remi new /path` treats positional path-like args as `--dir` shorthand
- `isPathLike()` detection for /, ~/, ./, ../, and bare `.`

### Fixed
- `remi kill host:port/session` now works (was sending create instead of kill) (#89)
- REMI_PORT env var respected for attach/kill/detach (was regression)
- `remi attach localhost:port` correctly uses specified port for auto-attach
- Dead code cleanup in target resolver (colonIdx null check)

## [0.4.2] - 2026-03-15

### Added
- Extracted arg parser into testable `parseArgs()` function with 93 unit tests (#87)
- Standard Unix `--` separator support for all subcommands
- Input validation: port range (1-65535), missing flag values, mutual exclusion
- Docker integration test infrastructure (2 daemon containers, 13 tests)
- `.dockerignore` to reduce Docker build context
- CI triggers on push/PR to develop branch

### Fixed
- `remi new --host X`, `remi new --dir /path`, `remi new --recent` now work (arg parser break bug) (#87)

## [0.4.1] - 2026-03-14

### Changed
- `remi ls --network` groups sessions by machine hostname instead of per-daemon headers (#85)
- PORT column replaces HOST column in grouped output
- Single-machine summary: "N session(s) on machine-name"
- Composite grouping key prevents merging different machines with same hostname

## [0.4.0] - 2026-03-14

### Added
- Session history protocol: `session_history_request`/`session_history_response` with `RecentDirectory` type (#83)
- `remi recent` command: browse recent project directories (local and remote)
- `remi new --host <ip>`: create session on remote daemon and auto-attach
- `remi new --dir <path>`: start session in specific directory
- `remi new --recent`: interactive directory picker from session history
- `remi kill <name>`: kill a session by name or ID
- `remi detach [name]`: detach from session (stub, Ctrl+B d for interactive)
- Web app: recent projects section in session list with start buttons
- `--dir` and `--recent` mutual exclusion with clear error
- Branch strategy documentation (main/develop/feature branches)

## [0.3.16] - 2026-03-14

### Fixed
- `remi ls --host` probes all ports and suppresses session-creation noise (#81)

[Unreleased]: https://github.com/yooz-labs/remi/compare/v0.9.4...HEAD
[0.9.4]: https://github.com/yooz-labs/remi/compare/v0.9.3...v0.9.4

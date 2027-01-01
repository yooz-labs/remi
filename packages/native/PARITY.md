# Native app parity

Verified against production callers on 2026-10-23. This describes what ships in the
native targets now, not planned behavior.

| Capability | Capacitor client | Native iPhone | Native Mac | Remaining work |
|---|---|---|---|---|
| Direct WebSocket and reconnect | Yes | Yes | Yes | Direct transport is not encrypted by Remi; keep the pairing warning. |
| First-run machine onboarding | Yes | Yes | Yes | Each shipping client presents an explicit empty-machine action. Native routes that action through its real add-machine flow rather than a preview-only destination. |
| Ed25519 identity and local approval | Yes | Yes | Yes | Real-hub approval integration test passes. |
| `remi pair` onboarding | No | QR scan and pasted code | Pasted code | Native clients validate the shared ADR 0037 vectors, pin the full daemon key, and send the nonce in the signed challenge response. Terminal approval remains mandatory. |
| This Mac hub discovery and status | N/A | N/A | Implemented (#1805 MH1) | First run, the menu bar and Settings → Machines probe bounded loopback HTTP. TLS-only and LAN-only hubs can be added by address. Version and login setup come from the current approved direct hub. The signed sandboxed Mac check is CP-MAC. |
| This Mac menu, Dock and settings | N/A | N/A | Source and fixture coverage (#1805 MH2B) | A matched, approved direct local hub supplies observed Level 1 status and the registry. The menu item can be hidden. Save and Reset require the Terminal settings grant and a current revision. CP-MAC records VoiceOver, sandboxed runtime and visual acceptance. |
| Multiple machines and session daemons | Yes | Yes | Yes | Native apps persist machine/session scope. Machine identity remains `host:port` until protocol #1234. |
| Session list and transcript history | Yes | Yes | Yes | Native renders text and tool-only transcript entries; a run of 3 or more consecutive tool entries is one expandable row (the newest entry and search matches are never grouped), and a session named `<machine>:<name>` shows `<name>` (#1647). |
| Claude chat history images | Yes | Built | Built | On supporting WSS and relay routes. Inline previews, one-line mode, older pages and viewer. Apple apps use a protected cache up to 200 MiB. Board and notifications omit chat media. |
| Your own sent image in chat | Yes | Built, offscreen renders | Built, offscreen renders | On supporting unified-composer WSS and relay routes (`native_images` enabled). Shows the normalized image above the outgoing message while sending, queued, accepted, uncertain, or kept on a refused row, hiding `[Image]` on image-only sends; falls back to `1 image` with no viewer button on decode failure or eviction. Stays in memory only under one 64 MiB app-wide cap (encoded bytes, <= 640 px strip previews, <= 2,048 px viewer surface, and in-flight work), reuses `Images in chat` (Small previews or One line with zero display decodes before tap) and the shared full-screen/900-point side viewer, drops with its outgoing row when the transcript takes its place while history media appears independently on its exact `entryUuid`, closes and releases its display on dismissal, background or lock, and clears on sign-out, machine/session removal, lost authority or conversation change. Board, widgets, push, lock screen and logs omit local sent images. Signed-build and physical-device acceptance remain open. |
| Pending cards and cross-client dismissal | Yes | Yes | Yes | Native decodes the frozen decision object, renders unknown kinds generically, removes resolved notifications immediately, and briefly names a known resolution source. |
| Binary and standing-option answers | Yes | Yes | Yes | Answers use wire values; session grants are labeled. |
| AskUserQuestion structured selections | Yes | Yes | Yes | Native supports option and validated free-text answers for single-select subquestions. |
| Plan approval and terminal-only cards | Yes | Yes | Yes | Terminal-only cards never offer answer controls. |
| Typed chat with prompt guard | Yes | Yes | Yes | Native apps present daemon errors in dismissible banners. |
| Create session | Yes | Yes | Yes | Native apps support recent repositories, new worktrees, advertised harnesses, optional model selection, and legacy fallback. |
| Compact and handoff brief | Built | Built | Built | Live attachment capabilities gate the actions. Briefs and summaries stay in memory. Session details show independently reported context usage. Physical-device and signed acceptance are pending. |
| Session controls (model and effort, ADR 0056) | Yes | Built, iPhone & iPad simulator renders | Built, offscreen renders | Source, Swift unit, offscreen-render, headless iPhone 17 (standard and largest-text pushed pickers) and iPad Air 11-inch M4 (regular-width popover pickers) simulator renders, and direct/relay production-hub integration tests plus unsigned Xcode builds; signed-device acceptance stays separate. iPhone, iPad and Mac advertise `session_controls` in hello, show a two-group new-session form ("Where" and "Agent", with disconnect/refusal notices outside the grouped form) with a Start button, one line of profile usage, pushed (compact) or popover (regular and Mac) Folder/Profile/Model pickers, a bounded Model list with search for >8 models keeping the chosen one and Effort reachable, C-2 profile/agent/folder resets, lost-connection handling with retained profile and model/effort reconciliation on reconnect (clearing retained choice on capability downgrade and reporting actual hub/transport status when signed out or unavailable), and legacy "Model (optional)" text-field fallback on hubs without `session_controls` or agents returning `not_offered`. S4 reuses the picker for Claude Code's machine catalog and Antigravity's atomic model IDs. S4 renders cover Mac offscreen, and iPhone and iPad simulator captures for those choices are pending. Session details show reported model and effort (escaped and bounded) or "Model unreported"; lists and the Board show neither. |
| Mid-session model and effort (ADR 0056, ADR 0057) | Antigravity, Codex, and Claude Code in source | Antigravity, Codex, and Claude Code in source | Antigravity, Codex, and Claude Code in source | Shared composer chip, fixed-profile picker, and zero harness-name branching. Antigravity uses request-scoped per-message `/model` (`composerModelSelection = 'message'`). Codex (`thread/settings/update`) and Claude Code (audited session-scoped `--plugin-dir` Mod, ADR 0057) use standalone `session_controls_update_request` / `session_controls_update_result` gated on `session_controls_update` (and dual hub+session capability checks on Relay), handling empty-`efforts` models (`"effort": null`), `immediate`, `next_turn`, `uncertain`, and refusal rollback without mutating `~/.claude/settings.json` or Codex `config.toml`. iPhone and iPad simulator captures, iOS Dynamic Type scaling, and signed-device acceptance remain pending. |
| Account profiles: picker, badges, read-only list (#1788) | Yes (picker and badges) | Built, not run | Built, not run | Source and Swift tests only; no simulator or Mac window has shown it (J10 capture pending). On a machine whose current `hello_ack` lists `session_profiles`, the new-session sheet looks up the selectable profiles for the committed folder, preselects only an offered default eligible for the harness, sends the chosen id (an explicit `default` included) and stays open until the matching result; a refusal is shown verbatim (escaped) in the sheet with the draft kept, and a lost create is reported as uncertain and never sent again. Rows, Board tiles and the session header show the profile from the machine's current census, create result or attach. A machine without the capability keeps the legacy sheet and create frame. Sign-in status, Check, the profile manager, picker warnings and the filter chip are in the Profile manager row below. |
| Profile manager (#1789) | Yes (web Settings Profiles) | Built, offscreen renders | Built, offscreen renders | Source, Swift unit/integration/offscreen-render tests and unsigned builds; docs site updates, simulator largest-text capture, and signed-device acceptance remain open. On machines whose current `hello_ack` advertises `profile_status`, iPhone and iPad (`Machines` sheet, side by side at regular width >= 600 pt) and Mac (`Settings -> Machines`, `Profiles and Usage…` machine context menu, and `Go -> Show Profiles and Usage` on Option-Command-P checked against `RemiMacCommandRules`) show each visible profile's sign-in state per agent on one line with a distinct symbol, PR #2005 semantic mark colors, and check age (marking offline, restored, reconnected or failed entries as "when last checked"), inline non-blocking Check beside Sign-in (up to 130 s, following hub intervals without a fixed client lockout), up to 5 tappable sessions on the profile plus overflow count, read-only settings and Claude/Codex rules in plain words, and hub-generated command guides (Add, Sign in, Rename, Remove, List) with Copy inside the command box (suppressed on hidden, format or control scalars) and Share on iPhone/iPad. Both apps restore the last-known list at start (`restoreProfileStatus(from: .shared)` with `FileProtectionType.complete`, backup exclusion, and email-shaped label sanitization), show it with an explicit "Offline" header at >= 4.5:1 text contrast, and clear both store and open manager state on Forget or removal. The new-session sheet requests fresh status on open, shows agent-specific sign-in guidance with retry on guide failure, and disables Create only on a current `signed_out` or `not_own_login` result while leaving stale, failed or unknown results enabled. Session lists (drawer, Mac session list, and Board) gain a neutral profile filter chip with option-key reconciliation and profile-label search without changing Inbox or notifications. The app writes no configuration, runs no command and never signs in. |
| Usage per profile (#1790) | Yes | Source | Source | Profiles and the machine's Profile Usage view show the hub's observed windows with source, age and reset time. Past resets and blocked windows suppress percentages. Offline readings live in memory. |
| Usage refresh (#1790) | Yes | Source | Source | A person requests Refresh per profile. Codex uses a running session and Claude Code rereads its latest report. Outcomes preserve the readings and follow the hub's 30-second interval. |
| Usage warning (#1790) | Yes (tap opens Usage; no markers) | Source | Source | A gauge with "Weekly 91%" on tiles and rows near a limit of the session's own agent, Claude Code's own wait in rows, tiles and the header, usage from the profile badge, a quiet Inbox row dismissed per device, and the sealed `usage_warning` with its switch, on by default. The warning names its machine and no profile, so a tap opens the usage of that machine. The session daemon broadcasts its list when a wait begins, changes or ends, and the relay hub refreshes its own, so the apps ask for nothing; with an older session daemon or relay hub, a wait can stay on the screen until the next list. The host applies the switch, so a warning that is already on its way still shows. No signed device has received one. |
| Add/persist direct machines | Yes | Yes | Yes | Native apps can forget endpoints without stopping their remote sessions. Discovery is not inferred on loopback. |
| Local card notifications | Yes | Yes | Yes | Native apps notify once for new cards and remove resolved notifications. iPhone Preferences and Mac Settings request system permission from an explicit action; both explain denied access and link back to system settings. |
| Remote push / lock-screen answers | Yes | Yes — hardware verified | Implemented — acceptance open | The signed iPhone path has physical lock-screen Yes and Watch-mirrored No evidence in #1242. Mac source registration and action handling ship, but two-machine signed-Mac acceptance remains open. |
| Kill/resume session | Yes | Yes | Yes | Native apps terminate daemon-owned sessions with confirmation and offer Resume for resumable stored sessions. A child response follows the returned port and opens after its authenticated hello; same-daemon responses open immediately (#1309). |
| Subagent conversation picker | Yes | Yes | Yes | Native apps expose active and finished subagents as read-only conversations. |
| Haptics and notification preferences | Yes | Yes | N/A | iPhone preferences control local question alerts, sounds, and answer feedback. |
| Relay connection | No shipped client path | Yes — hardware verified | Implemented — acceptance open | Native relay v2 pairing, authenticated channels, secure push registration, and signed answers ship. Deployed-provider and remaining recovery/polish gates stay tracked by #1242. |
| Cross-machine Inbox | No | Yes | Built, not run | Mac sidebar Inbox entry with a count badge lists waiting cards from every machine; answers go through `MachineStore.answer(machineID:...)`; Open conversation selects the card's machine and then its session (the stored selection is a machine id plus a bare session id). |
| Conversation loading state | No | Yes | Built, not run | Mac shows the shared `RemiConversationPlaceholder` (loading, loading more, empty) and hides transcript-only toolbar items until there is something to navigate. |
| Machine problem rows and recovery notes | No | Yes | Built, not run | Mac sidebar uses `RemiMachineStripPresentation` (problem rows, unique labels for same-named machines, accessibility labels) and `RemiMachineRecoveryState` copy. The recovery actions stay in the sessions column. |
| Menu bar commands | N/A | N/A | Built, not run | Go menu (Inbox, Next and Previous Needs You, Previous and Next Session, Previous and Next Machine, Reconnect) and Find in Conversation. |
| Window state restoration | No | Partial | Partial | Mac restores column layout and per-session unsent drafts per window with scene storage; machine and session selection already persisted. The Inbox view itself is not restored. |
| Terminal view and opt-in interactive input | Web has terminal-era surfaces | Built, off by default (OG-VIS pending) | Built, off by default (OG-VIS and OG-DIRECT-TERMINAL pending) | One switch, Chat and Terminal (and Both from 900 points), for every live session, from shared views (`RemiSessionViewSwitch`, `RemiTerminalPaneView`). Terminal supports signed direct WSS, signed direct WS on Tailscale and loopback, and paired Relay. It needs `[daemon.panes].terminal_view = true` on the computer (default `false`) and, on the relay, a hub with `terminal_view_relay`. Without a picture the place says one closed reason (`TerminalReason`). Terminal defaults to read-only (`Allow terminal input` off in Preferences); when the route advertises `terminal_input`, a user can enable it globally or temporarily unlock a session (`Enable input`), showing a persistent orange caution banner, `Lock`, hardware/touch typing, and special-keys bar (`session_terminal_input`). Resize remains excluded. Supporting routes show ANSI colors and bounded history, with **Back to live** in the same pane. |
| File download by path | Web has terminal-era surfaces | Built, unreachable | Disabled | The iPhone has a download sheet driven by the strict state machine (#1639), shown only for `file_download` on a route that can carry it. Signed direct WSS transport shipped (#1862), while `file_download` remains off (`PaneTransportPolicy.current.directFileDownload == false` and daemon non-advertisement). There is no directory browsing in the protocol. Mac keeps file controls disabled. |
| Direct Claude image paste and attach (#1313) | Web direct staging and insertion | Built, gated direct WSS (OG-VIS and OG-DIRECT-IMAGE pending) | Built, gated direct WSS (OG-VIS and OG-DIRECT-IMAGE pending) | iPhone, iPad, and Mac sessions support explicit `PhotosPicker`, user-selected read-only file picker (Mac adds `com.apple.security.files.user-selected.read-only` per J11), explicit drag-and-drop (Mac), and explicit Pasteboard image input (including Command-V with supported image-only clipboard types on Mac) for signed direct WSS Claude children when startup `[daemon.panes].native_images = true` (default `false`) and the child echoes `native_image_ingress`, `image_staging` and `image_insertion`. Applies J12 normalization (HEIC to JPEG, bounded downscale to fit 10 MiB / 8,192 px / 32M pixels, location metadata removal), iOS `FileProtectionType.complete` and backup exclusion on app-managed copies, app-only Keychain witness (`WhenUnlockedThisDeviceOnly`), explicit Add to draft without Enter, visible original expiry and a once-only image-only Send claim. On iPhone/iPad, Board tiles do not own transfers and the shared `BoardTile` component can show availability or open the owning session; on Mac, Board tiles do not wire per-session image availability yet and Mac image attachment entry is through the session's Chat pane. Codex, relay (R2), `OG-VIS` and installed/device `OG-DIRECT-IMAGE` remain separate gates. |
| Diffs | Web has terminal-era surfaces | No | No | Out of scope X5 (#1245). |

The Capacitor app should not be retired yet. Native relay and background-answer source
paths ship, but #1242 still owns signed Mac, recovery, and remaining hardware acceptance;
deeper files, diffs, and terminal surfaces remain X5 work.

## X3/X4 caller evidence

- iPhone first run: `RemiPhoneApp` creates `PhoneLiveRootView`, whose `InboxScreen`
  resolves zero persisted machines to `FirstRunScreen`; its Add machine action opens
  the same `PairingScreen` sheet whose callback reaches `MachineStore.addMachine`.
- Mac first run: `RemiMacApp` creates `MacLiveRootView`, which presents
  `MacFirstRunView` for an empty `MachineStore` and opens the production add-machine
  sheet through its callback.
- Notification permission: `PhonePreferencesSheet` calls
  `PhoneNotificationCoordinator.requestAuthorization`; `MacPreferencesView` calls
  `MacNotificationPermission.request`. Neither app treats permission as machine
  authorization, and Mac no longer requests it from the invisible question monitor.
- Relay lifecycle: both app delegates forward APNs registration, secure default taps,
  secure actions, and dismissals to `NativeRelayNotifications`; both live roots expose
  relay notification enablement and present verified notification content from their
  production `MachineStore`. `NativeSecureSourceIntegrationTests` exercises native
  pairing, registration, capsule opening, and signed answer delivery against the actual
  TypeScript fixture. This source/fixture evidence is not a substitute for the remaining
  signed-Mac and deployed recovery checks in #1242.
- Recovery: both live roots pass retry actions to `MachineStore.retryApproval` and
  `MachineStore.retryConnection`; relay states that require a fresh token do not offer
  a direct retry that would imply the expired pairing can recover itself.

## Mac window parity (#1628)

No window of the Mac app was launched for this change. The Mac target builds unsigned, and
the `xcodebuild test` run could not start here (pseudo terminal setup error). What is
verified is the build and the unit tests of the shared rules in `RemiUI`
(`RemiMacCommandRulesTests`, `RemiSessionDraftsTests`, `MacWorkspaceNavigationTests`,
`InboxPresentationTests`, `RemiMachineStripPresentationTests`, `MachineRecoveryStateTests`).
The rows above for the Mac Inbox, loading state, problem rows, menu commands and restoration
describe code that is wired and compiles, not behavior seen on screen.

What the code does:

- Loading: `MacSessionDetail` resolves `RemiConversationPlaceholder` from
  `MachineStore.isLoadingTranscript(machineID:sessionID:)`, as `SessionScreen` does.
- Inbox: an Inbox row sits above the machines (badge from
  `RemiInboxPresentation.waitingCount`). Selecting it shows `MacInboxColumn` in the middle
  column and gives the columns back if the window was conversation-only. Machine and session
  selection are kept and return when a machine is chosen. Selection is stored as
  `remi.mac.selected-machine` plus a bare `remi.mac.selected-session`, not as a qualified key;
  the qualified key is used when jumping between sessions.
- Sidebar: `MacMachineProblemRows` and `MacMachineSidebarRow` take copy and labels from
  `RemiMachineStripPresentation` and `RemiMachineRecoveryState`.
- Commands: the Go menu and Find in Conversation (`MacCommands`). Enable rules are
  `RemiMacCommandAvailability` and `RemiNeedsYouJump`. Next Needs You works across machines;
  Previous and Next Session follow the filtered list the sidebar shows; Reconnect is off while
  the Inbox is shown. Find in Conversation is a focused value: it is enabled only while focus
  is inside the conversation, so the session list keeps Command-F for its own search; the
  toolbar search button works regardless.
- Restoration: `@SceneStorage` holds the column layout and unsent drafts. A restored
  conversation-only layout is checked again once the machine's session list loads and falls
  back to the expanded layout if the session is gone.

Limitations found:

- Drafts can contain secrets the person typed. Scene storage is not encrypted, so they are
  stored unencrypted on this Mac. Live drafts are exact in memory; the stored copy is bounded
  (16 drafts, 4,000 characters each), written after a one-second pause or when the window
  leaves the foreground, and drafts of ended sessions or removed machines are pruned. A draft
  longer than the bound is cut only when read back after a relaunch.
- Because Find is focus-gated, it can be disabled until the person clicks into the composer
  or conversation. This focus behavior has not been seen running.
- A search text or filter in the session list can hide the session a Next Needs You jump
  selects; the list then reselects its first visible session.
- The Inbox view itself is not restored on relaunch.
- Machine recovery actions (retry, approval commands) remain in the sessions column; the
  sidebar only names the state.
- The `remi pair` QR flow is still iPhone only.

## Terminal pane (#1641, T1b and T2)

- **The host decides.**
  Terminal needs `[daemon.panes].terminal_view = true` (default `false`, read at startup only) and the attached session's `terminal_view` capability.
  When a session shows its terminal to nobody, its own `hello_ack` says why (`terminalUnavailable`).
- **The route** is `MachineStore.terminalRoute`. It uses signed, admitted direct `wss://` for a secure profile or signed, admitted direct `ws://` on Tailscale and loopback.
  Plain LAN still requires `wss://` or Relay for Terminal.
  When an older direct child gives neither the Terminal capability nor an explicit reason, the store can try an enrolled Relay allowed by the machine's connection preference.
- **A second connection, no second owner.**
  `TerminalRelayLink` opens the relay beside a plain direct chat.
  Its connection can send only its Hello, terminal requests and pongs, so chat keeps its one connection, order and drafts.
  It closes twenty seconds after the last look, with the background, and when something else needs the device's one channel to that computer.
  Whoever needs that channel, such as an answer from a notification, has it at once: the terminal's connection gives way without a goodbye.
- **Lifetime.**
  Views count who looks (one viewer per pane and window); the last one closes the view at once.
  Styled reads require `terminal_view_styled` from the current session and, over Relay, from the hub.
  History needs `terminal_view_history` as well, and opens earlier lines on demand at the top of the pane.
  The last 120 retained rows use the same read lane as the screen and are cleared when the view loses authority.
  Every frame is checked again against the connection, the admission and the conversation that the view was opened with.
  Pictures are kept in memory only, for ten seconds at most after the last answer.
  `MachineStore.shownPicture` alone decides whether one may be shown.
  A connection carries one read at a time over all its sessions, and a Close is followed until the host has confirmed it.
- **What remains separate:** device and Mac visuals (`OG-VIS`), two-machine system-trusted WSS (`OG-TRUST`), and the installed Mac Release (`OG-DIRECT-TERMINAL`).

## Direct Claude image paste and attach (#1313)

- **Host gate and admission:** Startup-only `[daemon.panes].native_images` defaults to
  `false` (fail-closed on invalid config). Opted-in native callers declare
  `native_image_ingress` in `hello.clientCapabilities` and require positive echo alongside
  `image_staging` and `image_insertion` on the exact signed direct WSS attached Claude child.
  Disabled or missing markers keep native UI unavailable while existing web callers keep their
  current direct behavior.
- **Bounded ingress and iOS protection:** `ImageIngressPreflight` bounds native image and
  pane inbound frames (scanning text frames over UTF-8 before copying to `Data`) at 65,536
  bytes before field allocation or `JSONDecoder` while preserving large ordinary transcripts.
  On iOS (`ImageFileProtection`), the private transfer root directory sets an advisory default
  `URLFileProtection.complete` and verifies backup exclusion (`isExcludedFromBackup` + xattr,
  since APFS directories keep Class C metadata), while each regular file (marker, journal and
  snapshot copy) enforces and verifies POSIX Class A (`FileProtectionType.complete`) and backup
  exclusion across atomic rename (on iOS Simulator, where host macOS APFS can report Class C,
  regular-file verification accepts `.complete` or `.completeUntilFirstUserAuthentication` when
  Class A is unavailable). The installation witness uses the app-only default Keychain access
  group (verified against bundle/signed app identifier, distinct from the shared secure-push
  group) with `kSecAttrAccessibleWhenUnlockedThisDeviceOnly` checked on both write and read.
  Original Photos/provider files, OS caches, prior backups and bytes already handed to the host
  are outside app-managed copy exclusion.
- **Explicit workflow and remaining gates:** `PhotosPicker`, user-selected read-only
  file picker (with J11 `com.apple.security.files.user-selected.read-only` on Mac),
  explicit Mac drag-and-drop, and Pasteboard (plus Command-V with image-only clipboard
  data on Mac via `RemiImagePastePolicy`) apply J12 normalization (HEIC to JPEG,
  bounded downscale to fit 10 MiB, location metadata stripped), stage via
  `ImageTransferOwner`, require explicit Add to draft (no Enter) and reuse a once-only
  claim for separate image-only Send with held-prompt and binding checks. `OG-VIS`,
  relay (R2) and installed/physical-device `OG-DIRECT-IMAGE` (real Claude consumption
  and hardware protected-data lock behavior) remain pending.

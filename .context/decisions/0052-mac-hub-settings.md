# ADR 0052: Keep-awake and display settings through the local hub, and the observed level 1 hold

**Status:** Accepted (owner decision Q-MAC at CP0 of the 0.9.5 plan: scoped `[awake]` and `[display]` hub writes; card MH2A, #1805)
**Date:** 2026-12-16
**Owner:** Yahya
**Builds on:** ADR 0035 (capabilities), ADR 0037 (pairing and approval), ADR 0050 (keep the Mac awake), ADR 0051 (profiles in the apps), ADR 0011 (verify before you describe)
**Plan:** `.context/mac-app-hub-control-2026-11/plan.md` on `docs/issue-1805-mac-app-hub-control`, D4.1 to D4.10, 4.4, MH4, MH6a and MH6b; this ADR records what MH2A ships, which is narrower than the plan where noted.

## Context

The Mac app is a sandboxed wire client: it never reads `~/.remi`, never spawns a process, and loopback is not identity (ADR 0051 F8, #873).
The owner approved (Q-MAC) that the app may change a small set of keep-awake and display settings through this Mac's hub, and show whether this Mac is being kept awake.
Two things had to exist first: a single list of which `config.toml` keys a device may see or change, and an observation of the level 1 hold that cannot claim a hold that is no longer there.

## Decision

### 1. A registry, not a denylist

`packages/daemon/src/config/settings-registry.ts` lists exactly six keys: `awake.level1`, `awake.question_hold_minutes`, `awake.idle_grace_seconds`, `awake.stuck_busy_minutes`, `awake.ttl_minutes` and `display.max_bullet_length`.
Every entry names its access (`app` for all six), title, description, group, type, default (read from `DEFAULT_CONFIG`), bounds (the loader's own `AWAKE_MAX_*` constants; `display` accepts any nonnegative safe integer, 0 disables) and unit, and all six apply to sessions started after the change.
The loader's supported `[awake]` keys come from the registry; `[display]` keeps tolerating unknown keys and old values exactly as before.
A key outside the registry is never served or written, and a later key cannot compile without an access value, so nothing becomes device-writable by default (the #1063 lesson).
The generated template writes the `[awake]` and `[display]` tables from the registry with every key commented out at its default; it is used only when a file is created (`remi config init`, or a settings write to a missing file), never to rewrite an existing file.

### 2. The wire (ADR 0035)

`config_read_request` / `config_read_response` and `config_write_request` / `config_write_response`, under the capability `config`; `hub_status.keepAwake` under `keep_awake_status`.
Requests are decoded strictly (exact members, no duplicate names, bounded frame, a 43-character revision, one to sixteen operations of `{key, value}` or `{key, reset: true}`); responses and `keepAwake` are decoded tolerantly so a newer hub's fields and codes reach an older client as unknown.
A read returns file validity, a revision, each setting with its default, value, `setInFile`, `modified`, `appliesAt` and `writable`, the names of unknown `[display]` keys that are plain identifiers (never their values), and `canWrite`.
The display setting reports `overriddenBy: environment` only when the loader accepts `REMI_MAX_BULLET_LENGTH` (nonempty and parses as nonnegative using base-10 `parseInt`). The environment value stays private.
The revision is an HMAC of the exact bytes under a key made fresh by each hub process, with a distinct value for an absent file.
Errors are typed codes with fixed text, naming at most a registry key.
Never on the wire: a path, raw TOML, a loader message, another table or its name, a credential or profile value, a restart command or any restart semantics.
The plan's `displayPath`, `restartCommand`, `pendingRestart` and `running` are not shipped: every current key applies at the next session, and a path is not needed to change a setting.

### 3. The route

The hub lists `config` and `keep_awake_status` only on the hello of a connection that is admitted, not query mode, sessionless, direct (no relay and no hub-to-child proxy descriptor), on a public WebSocket listener (not the private control listener), with an actual TCP loopback peer, and that proved a device key in the challenge which is authorized now.
Session daemons never list them and answer `CONFIG_UNSUPPORTED`; auth-off hubs, capability-only (local CLI) connections, unsigned peers, query clients, relay peers and proxied connections are refused with `CONFIG_NOT_PERMITTED` at the request, whatever they send.
TCP loopback is route selection only; identity is the device key.
Reading needs nothing beyond approval (pairing or `remi authorize`).
Writing also needs the `settings` scope, granted only at the terminal: `remi keys grant <exact-fingerprint> settings` and `remi keys revoke <exact-fingerprint> settings`, shown by `remi keys`.
"Terminal only" means no wire message grants or revokes it; the command does not require a TTY, because a same-user process can already edit the file (threat A1 of the plan).
The grant is a fresh generation stored on the key's record in `authorized_keys.json`, beside the existing grant generation, under the same lock.
Existing records hold no scope; removing and re-approving a key starts again with none.

### 4. The transaction

A write goes through the profile transaction (`editConfigFile`) in a new strict mode, so profile edits and settings writes share one lock file and one same-directory atomic writer; the default mode is unchanged.
Strict mode refuses a symlink, a file that is not regular, owned by another user or not UTF-8, reads under the lock, checks the request's revision against the bytes read there, and immediately before the rename reads the file again and refuses if its identity or bytes changed.
A file that was absent is created with a no-clobber link at mode 0600; one that appeared meanwhile is never replaced.
The candidate is built by a table-scoped line editor that changes one assignment line per key (keeping its spacing and inline comment), inserts after the commented default or the table's last statement, appends the table when it is missing, and for a reset removes only the assignment line, keeping the comments around it.
It refuses unsupported forms that affect the target, including dotted root or inline table definitions, quoted, spaced or repeated table headers, a subtable rooted at the setting itself, and quoted, dotted, repeated or multi-line assignments of that setting.
Unrelated subtables retain their exact bytes.
The whole candidate must load through `parseConfigText`, each touched value must pass the registry's check, and the parsed candidate must equal the current file everywhere except the touched keys; otherwise nothing is written.
All operations of a request commit together or none do; a dry run, a reset without an assignment and a set to the value already there write nothing, and a missing file stays missing.
The file effect runs inside the authorized-keys lock after checking that the original connection is still the same open connection and that the device's grant generation and settings generation are those the request started with, so a write queued behind a revoke or a re-grant is refused.
Lock order is the authorized-keys lock, then the config lock; nothing takes them in the other order.

**Limit:** an editor that ignores the lock and writes between the final identity and byte check and the rename is not detected; the window is the length of one rename.
A hand edit at any other time makes the next write a `CONFIG_CONFLICT`.

### 5. The audit

Each committed write adds one JSON line to `<REMI_HOME>/config-changes.log` (0600, rotated to `.1` before it would pass 1 MiB) and one hub log line per key, `[Config] <label> <fingerprint prefix> set <key> <from> -> <to>` (or `reset`), with the device's approved label (escaped, bounded) and registry values only.
If the audit cannot be written after the commit, the write is still reported as done and the hub logs an audit fault.

### 6. The level 1 observation

Each session daemon and wrapper session publishes `awakeHold: {state, observedAt}` in its own live-sessions entry, from `AwakeSession.isHolding`: seeded at registration, rewritten on holder start, loss, retry and release, refreshed every 10 seconds while holding, and removed when the session's keep-awake ends.
A wrapper that cannot start its WebSocket listener still publishes through the same registry directory using an observation-only file that session discovery skips.
A process where level 1 does not apply publishes `off` or `unsupported`; the hub publishes nothing.
The hub reads the entries of live processes only. A holding observation older than 30 seconds or more than 5 seconds ahead of the reader's clock is `unknown`.
Missing or malformed observations are also `unknown`, so a stopped, wedged or old daemon cannot keep claiming a hold.
`hub_status.keepAwake` is `{level1: holding | idle | off | unknown | unsupported, level1Sessions?}`, with the count only when every live session's state is known.
With no live sessions, the file's current `[awake] level1` says `idle` or `off`; configuration and agent activity never establish a hold.
Only connections the hub listed `keep_awake_status` for get the field, checked again before each send; every other peer keeps the old `hub_status` shape.
While such a connection is open, the hub re-reads every 5 seconds (unref'd) besides the live-sessions watcher, and sends only changes, never refresh timestamps.
Codes and a count only: no process, session or path.
L2-HUB later reads the same observation; no level 2 key or action is part of this decision.

## Relationship to ADR 0051

ADR 0051 A1 and F8 say no app writes profile configuration and the apps never touch the machine.
This ADR is narrow: the hub, not the app, writes the file, for a device the person granted at the terminal, and only the six registry keys of `[awake]` and `[display]`.
`[profiles.*]`, `auth`, `daemon`, `network`, `telegram`, `harness` and every key that widens what devices may see or do stay outside the registry and are never on this wire.
ADR 0051 A1 stands unchanged for profile configuration and everything a profile carries.
The amended texts the plan proposes for `packages/native/AGENTS.md` and ADR 0051 (its section 3.5) belong to card MH3, not to this ADR.

## Evidence

- `packages/daemon/tests/integration/hub-config.test.ts`: a real source hub in an isolated home on a reserved loopback port; real device challenges; read-only, write, revoke on the same key through the real CLI; query, capability-only, auth-off and standalone-daemon refusals; one changed line; audit lines; no sentinel, other table or path in any frame or log; the level 1 census over real registry entries (holding, idle, dead, old, stale, none).
- `packages/daemon/tests/config/settings-*.test.ts`: registry drift against `parseConfigText`, byte identity over a corpus, refusals, conflicts and the strict transaction's identity checks.
- `packages/daemon/tests/power/awake-wiring.test.ts`: the holder transition fixture (source evidence, not a device run).
- `packages/shared/tests/hub-config.test.ts` and the golden fixtures `config_*`, `hello_ack_config`, `hub_status_keep_awake`.

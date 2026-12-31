# ADR 0047: Strict normalized terminal-view frames

**Status:** accepted wire with signed Direct WSS (#1641), signed Direct WS on eligible peers (Owner Option 2a), and enrolled Relay child routing (T1a)
**Date:** 2026-10-22
**Owner:** Yahya

## Context

The owner approved a read-only view of the existing agent terminal under #1595.
ADR0046 selects a finite qualified screen primitive; a transcript or arbitrary
ANSI tail does not establish its current viewport.
The next app phase needs exact additive messages rather than invented fields.
This phase adds structural syntax only, under protocol version 1.

## Decision

Use eight exact `session_terminal_*` shapes, validated against original bounded
raw JSON before the permissive legacy decoder (ADR0012–0014).
Every frame has exactly `type`, `id`, `timestamp`, `sessionId` and the fields
below; every response also has `requestId`, echoing the initiating request ID.
No field is optional.

| Type suffix | Direction | Additional fields |
|---|---|---|
| `open` | Client to daemon | `binding` |
| `opened` | Daemon to client | `viewId`, `expiresAt` |
| `read` | Client to daemon | `viewId`, `afterRevision` |
| `snapshot` | Daemon to client | `viewId`, `revision`, `columns`, `rows`, `lines`, `cursor` |
| `unchanged` | Daemon to client | `viewId`, `revision` |
| `close` | Client to daemon | `viewId` |
| `closed` | Daemon to client | `viewId` |
| `refused` | Daemon to client | `operation`, `code` |

### Exact encodings and bounds

- `id`/`requestId`: lowercase canonical UUID v4. `sessionId`: the existing
  lowercase canonical UUID shape, identifying the actual attached session.
- `timestamp`/`expiresAt`: real UTC instant in exact 24-character
  `YYYY-MM-DDTHH:mm:ss.sssZ` spelling. A client's clock grants no authority.
- `binding`: exactly `{harness:"claude"|"codex"|"agy", harnessSessionId:<text>}`;
  nonempty Unicode scalar text, at most 200 UTF-8 bytes, no C0/C1 controls.
  The harness ID is opaque and need not be a UUID.
- `viewId`: host-generated collision-checked 16 random bytes, canonical
  unpadded base64url (22 characters). Syntax grants no ownership or lease.
- `revision`: nonnegative safe integer. `afterRevision`: null for a first
  read, otherwise that same integer shape. Monotonicity/freshness is a host
  check, not proved by decoding a number.
- `columns`: integer 2–240; `rows`: integer 1–60. `lines`: exactly `rows`
  scalar strings, at most 32,768 aggregate UTF-8 bytes. Each row is at most
  `columns * 64` UTF-8 bytes, a storage ceiling derived from ADR0046's cell
  limit, not an assertion about Unicode or native font display width.
- Text contains no C0/C1/escape controls, row separators, bidi display controls
  or zero-width joiner. Basic wide/combining characters are preserved exactly.
  A producer screen outside this subset is unavailable, never truncated.
- `cursor`: null when hidden, otherwise exactly `{row, column}` with zero-based
  integers inside the advertised geometry.
- `operation`: exactly `session_terminal_open`, `session_terminal_read` or
  `session_terminal_close`. `code`: exactly `malformed`, `unavailable`, `busy`,
  `expired`, `binding_changed` or `unsupported_screen`. No diagnostic/path field.

The original received JSON/UTF-8 frame is at most 65,536 bytes, including
whitespace and escape expansion. Existing strict parsing rejects duplicate
members, malformed UTF-8 and escaped lone surrogates without normalizing them
through a last-member-wins legacy parse.
The dedicated runtime encoder rejects accessors, `toJSON`, cyclic/custom
objects and sparse/decorated arrays before JSON can coerce/discard values.
Its frozen dense arrays support the actual immutable screen snapshot.

### Runtime boundary

The reserved capability name is `terminal_view`; this phase adds it to no
capability registry or advertised set. The current server refuses these
requests as unavailable, and existing clients explicitly ignore the new
messages. Hub, child-proxy and web-relay guards refuse this new family until B4,
so registry recognition alone cannot enable forwarding. No component starts a
view, captures terminal output, writes input,
resizes a PTY or forwards a new relay operation in this phase.

B3 must admit launch-time capture and view leases using current original
grant/attachment/binding/runtime checks, per-home model/send reservations and
signed WSS. B4 must qualify the encrypted semantic child route and one real
caller before conditional capability advertisement. The new view exposes no input or resize operation; raw PTY remains refused.
The web relay rejects inbound legacy resize, which is a distinct client check. Device revocation, lease/rate limits, revision state, reconnect
uncertainty and no content in replay/log/push remain those runtime gates.

## Consequences and alternatives

Complete replacement snapshots allow bounded coalescing for slow viewers.
They require more bytes than deltas but avoid trusting a retained ANSI suffix
or replaying terminal operations. Raw PTY transport remains unselected.
Structural corpus tests are explicitly partial: they prove codec/registry
behavior, not authority, leases, transport or native cell/font parity.

## Receipts

[#1612](https://github.com/yooz-labs/remi/issues/1612), the owner-approved
[backend plan](../issue-1595-backend-plan.md), ADR0046, and
`packages/shared/tests/fixtures/terminal-view/vectors.json`.
The actual screen-to-codec test constructs `BoundedScreen` and uses the
shipping serializer/deserializer; it is not an end-to-end terminal caller.

## Amendment: gated direct public signed-WSS advertisement (2026-12-10, #1641)

Following owner decision J2 (2026-12-02), this amendment narrows the runtime
advertisement restriction above so an attached session daemon running over
signed public direct WSS may advertise `terminal_view` on its per-connection
`hello_ack` for a qualified harness (`claude` or `codex`) when the operator opts
in at daemon startup via `[daemon.panes].terminal_view = true` (default
`false`, read once at startup and fail closed on invalid configuration).

Every original protocol, ownership, privacy and safety bound in ADR 0046,
ADR 0047 and ADR 0048 remains unchanged:

- Eight exact wire shapes, 240 x 60 maximum geometry, 32 KiB aggregate UTF-8
  screen text, 64 KiB raw frames and parser queue, eight operations, 500 ms
  server read floor (1 s native read spacing), five-minute leases, 1/2/4/8
  view quotas, 4 MiB per model, eight models and 32 MiB per home.
- No PTY input and no remote resize (`stdinBytes = 0`, `remoteResizes = 0`).
- `terminal_view` is never added to `DAEMON_CAPABILITIES`: hub roots, query
  endpoints, plain `ws://`, unsigned/unauthenticated connections, mismatched
  child session acks, uncommitted Codex bindings and relay connections never
  advertise or admit it.
- On the native client, `MachineStore.terminalRoute` checks each session's own
  admitted child route `hello_ack` and `PaneTransportPolicy.current`, N1
  `SecureDirectAdmission` validates and revalidates root/child ownership and key
  pinning in `MachineStore`, and `RemiConnection`
  enforces outgoing frame classification at the actor boundary before any byte
  touches the socket or relay channel.
- File download UI and sends, image sends, relay pane operations, Mac pane
  wiring and the `file_fetch_*` / relay controls remain disabled.
- Terminal lines remain in bounded memory only, never persisted or logged, and
  concealed in iOS/iPadOS UIKit app-switcher snapshots when inactive or
  entering the background. Active screens are retired on leave, non-expiry
  refusal, capability withdrawal, detach/rebind, identity/binding change,
  key rotation, Forget, auth rejection/approval wait, `stop()`, or
  `suspendForegroundConnections()`; transient disconnects (`.interrupted`) and
  lease timeout after the single reopen attempt (`.expired`) retain the dimmed
  last snapshot in memory until cleared by one of those actions or a fresh
  `openTerminal`.
- Rendered UI (`OG-VIS`) and owner-provisioned system-trust hardware (`OG-TRUST`)
  verification remain separate explicit owner gates.

## Amendment: enrolled Relay child routing (T1a and fix round 1)

This replaces the Runtime boundary's B4 routing guard and real-caller prerequisite,
and the signed-WSS amendment's statement that Relay never advertises or admits terminal views.
The lead approved advertising the additive daemon routing capability before a real caller.
The Mac, iPhone and iPad apps call it (T1b), also from a second relay channel beside a plain direct chat.
That channel sends no message and no answer, so it takes no chat sequence.
A session that shows its terminal to nobody names one closed reason in `hello_ack.terminalUnavailable`
(`off`, `not_captured`, `no_terminal`, `no_place`).
The field is about the session, not about the connection's right to a picture, and grants nothing.

The eight frames and protocol version 1 stay in use.
A Relay client checks `terminal_view_relay` on the hub's machine ack and
`terminal_view` on the attached session's ack before sending an open.
The hub strictly decodes both directions, forwards original terminal frames,
and uses the direct ingress decoder for correlated `malformed` refusals.
The Worker carries the existing encrypted channel frames.

The hub verifies the local child socket and its live registration.
The child uses the loopback upgrade capability and the existing Relay authority descriptor
for the original enrolled device. The startup setting still defaults to off.
Admission and snapshot send check the original grant, enrollment, connection, attachment,
runtime, PTY, capture and binding. A local capability alone, a pairing ticket and plain
Direct WS outside the peers approved below grant no view.

The child settles its charge at the ordered native pong and local drain.
The hub has a separate snapshot lane until the matching encrypted pong.
A read that has yet to send a result expires after 15 seconds. A snapshot already sent
is the read's single result. Its missing pong keeps the lane busy until matching proof
or channel closure. Close and detach end an unanswered read immediately, while any
assigned prefix stays in the lane. Chat and approvals retain priority.
The hub spaces successful reads by at least one second on the same session attachment.
A reconnect requires a fresh open.
After 1.5 seconds without it, a read that needs the lane has the hub send one more challenge behind the same snapshot.
The pong of any of these challenges is the same proof, and no time alone ever releases the lane.

The existing refusal codes still apply. `unavailable` covers a disabled setting or a
session without usable capture, including launch with all model slots occupied.
An active view quota can return `busy`. An open immediately after a close or an
ended view can also briefly return `busy` while the old reservation is released.
The client retries the open after a brief delay. T2 owns any finer client explanation.

## Amendment: signed Direct WS on Tailscale and loopback peers (Owner Option 2a)

An attached session daemon with `[daemon.panes].terminal_view = true` may advertise
and serve read-only Terminal view over signed direct `ws://` when the actual TCP
peer is a literal loopback IP or falls in Tailscale's `100.64.0.0/10` (including
IPv4-mapped IPv6) or `fd7a:115c:a1e0::/48`.
Signed device authentication and the original grant, attachment and binding checks
remain mandatory. Other direct peers, including untrusted LAN peers, require
`wss://` or must use an enrolled Relay route.

## Amendment: optional styled reads and history (T2)

Protocol version 1 retains the original eight shapes. The secure pane codec
adds four shapes in its own strict direction registry. Legacy generic dispatch
continues handling the original eight.

| Type suffix | Direction | Additional fields |
|---|---|---|
| `read_styled` | Client to daemon | `viewId`, `afterRevision` |
| `styled_snapshot` | Daemon to client | `viewId`, `revision`, `columns`, `rows`, `lines`, `cursor`, `history` |
| `read_history` | Client to daemon | `viewId`, `position` |
| `history_page` | Daemon to client | `viewId`, `position`, `start`, `columns`, `lines`, `earlier`, `expired` |

The current attached child must list `terminal_view` and
`terminal_view_styled` for styled reads. History also requires
`terminal_view_history`. On Relay, the admitted hub supplies
`terminal_view_relay` and the same optional capabilities as a routing
advertisement. Signed Direct checks the current attached child on an eligible
signed route. A styled read can still receive the original `unchanged` reply.
Both new requests can receive a correlated `refused` naming their operation.

Each styled line has `text` and three canonical, unpadded base64url buffers.
`geometry` supplies two bytes per exceptional cell, the zero-based column and
64 times the width minus one, plus the Unicode scalar count minus one.
`palette` contains unsigned 32-bit little-endian words. Values 1 through 256
represent ANSI indexes 0 through 255, and 257 through 16,777,472 represent RGB.
In `runs`, each little-endian 32-bit word starts with an eight-bit column,
followed by nine-bit foreground and background palette indexes, then the inverse
bit. Palette index zero means the role's default color. Indexes start at one,
the remaining high bits are zero, and run starts belong to cell origins.
Omitted trailing blanks occupy one column each.

History positions contain nonnegative safe integers `generation` and `before`.
A page echoes the requested position and returns consecutive rows beginning
at `start`, in increasing order. The retained oldest position can be marked
`expired` when earlier rows were evicted. A stale generation or a position
at or below an evicted boundary returns an empty expired page. The view
checks issued positions, the original grant, attachment and binding, and
the same lease that controls viewport reads.

A current attached session hello can explain a proved reservation storage
failure or a parser refusal with `storage_unavailable` or `unsupported_screen`.
Older apps and unknown reason codes use the generic explanation.

## Amendment: pre-xterm SGR conceal redaction and bounded OSC/DCS discard (2026-12-30, OJC-1 and OJC-3)

Following owner decisions OJC-1 and OJC-3 (2026-12-30), the wire shapes, bounds,
and security invariants of protocol version 1 remain unchanged while the daemon
producer in `BoundedScreen` stops treating SGR conceal (`\x1b[8m`), valid
1-to-5 digit non-display OSC sequences (excluding `OSC 1337;File=`), and DCS
`+q`/`$q` capability queries as fatal screen refusals:

- Concealed terminal text is redacted to exact-width spaces before entering
  `@xterm/headless`, so zero concealed scalars appear in `snapshot`,
  `styled_snapshot`, or `history_page` frames.
- Valid 1-to-5 digit non-display OSC sequences (excluding `OSC 1337;File=`
  inline images) and DCS `+q`/`$q` capability queries are discarded before xterm
  under the existing 16 KiB metadata budget without generating terminal replies
  or affecting wire frames.
- Authenticated direct LAN connections that are ineligible for `terminal_view`
  may still receive `hello_ack` refreshes carrying `terminalUnavailable`
  metadata when `whyUnavailable` reports a reason, while `terminal_view` remains
  strictly excluded from their advertised capabilities.

## Amendment: three-tier producer sanitization and additive `suspended` availability (2026-12-30, OJC-2 and OJC-4)

Following owner decisions OJC-2 and OJC-4 (2026-12-30), protocol version 1,
its wire message shapes, `unsafeText` validation, and frame ceilings remain
unchanged, with two clarifications and one strictly additive `TerminalUnavailable`
reason:

- **Amendment to lines 52-54 (wire-banned Unicode controls and combining marks):**
  The wire invariant ("Text contains no C0/C1/escape controls, row separators,
  bidi display controls or zero-width joiner") stays strictly enforced by the
  shared codec. However, the earlier producer rule ("A producer screen outside
  this subset is unavailable, never truncated") is amended for Tier 2
  sanitization: `BoundedScreen` deterministically drops `U+200D`, `U+FE0E`,
  `U+FE0F`, non-bidi `\p{Cf}` format controls, `DEL`, and non-display C0
  controls outside `{0x08..0x0D, 0x1B}` (including `0x00` and `0x07` in `text`
  mode), replaces C1 controls (`0x80..0x9F`), bidi controls, and
  `U+2028..U+2029` with `U+FFFD`, drops excess combining marks when
  `currentCellBytes + charBytes > 64` or `combiningBytes + charBytes > 2048`,
  and suppresses `CSI REP` after combined cells before `@xterm/headless`, so
  arbitrary PTY output stays within the wire subset without killing terminal
  capture.
- **Additive `TerminalUnavailable` value `suspended`:** `hello_ack.terminalUnavailable`
  adds `'suspended'` alongside `'off'`, `'not_captured'`, `'no_terminal'`,
  `'no_place'`, `'storage_unavailable'`, and `'unsupported_screen'`. Because
  older clients treat unknown reason codes as generic unavailability and
  recover automatically when `terminal_view` returns on a subsequent
  `hello_ack`, this change is strictly additive under protocol version 1.
- **Recovery and LAN metadata refresh:** When a suspended capture recovers at a
  verifiable full-viewport reset (ADR 0046), the daemon mints a fresh capture
  context (retiring pre-suspension view leases and invalidating stale revisions
  and history positions) and publishes a refreshed `hello_ack`. Eligible signed
  direct and Relay routes re-advertise `terminal_view`; authenticated plain LAN
  `ws://` peers receive a metadata-only `hello_ack` with `terminalUnavailable`
  cleared and `terminal_view` strictly omitted. Permanent fail-closed faults
  continue to report `'unsupported_screen'`.

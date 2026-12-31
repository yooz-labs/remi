# ADR 0046: A bounded read-only model of the existing terminal

**Status:** accepted for the screen primitive; structural wire in ADR0047 and launch capture in #1620; secure transport/caller pending
**Date:** 2026-10-22
**Owner:** Yahya

## Context

The owner selected a read-only view of the existing agent terminal under #1595.
Input stays in chat and approval controls; this is not a general shell.
The existing ANSI/transcript parser cannot reconstruct a current viewport.
The first isolated headless candidate failed the original 256 KiB state gate.
The owner then approved qualifying 1 MiB/session and 32 models/32 MiB per home,
retaining 240×60 maximum geometry, 32 KiB text and 64 KiB frames.
The original failure is preserved in [the initial report](../../docs/terminal-screen-characterization.md).

## Decision

Use exact `@xterm/headless` 6.0.0 behind `BoundedScreen`, with no scrollback,
only its pinned Unicode-6 buffer API and no PTY/process or external-action sink.
The initial primitive used unchanged upstream JavaScript with a license-only
Bun patch. Ownership phase #1625 extends that patch with a reproducible runtime
derivative: dense content with lazy zero-default foreground/background planes.
The published 6.0.0 JavaScript and source maps remain unchanged as controls,
but the package entry selects the derived bundle.
The original 49 upstream buffer cases were committed before modification and
run against both classes; the actual published and installed engines are also
compared after writes/resizes. See the readable patch, pinned source manifest
and offline generator in `scripts/terminal-engine/`, and
[ownership qualification](../../docs/terminal-view-ownership.md).
MIT notices remain included. No parser, terminal filter, public buffer API,
input boundary or memory limit is broadened.
The proposed buffer API and exact dependency version remain explicit risks.

The primitive accepts owned output and existing local geometry, and returns one
shared immutable complete monochrome viewport with bounded rows/text/cursor.
It never writes input, submits chat, answers approvals or resizes a PTY.
Partial controls/synchronized draws expose no snapshot.
Malformed, unsupported or overloaded state retires the observer without replay,
silent truncation or a fabricated current screen.

Enforce 2–240 columns, 1–60 rows; 64 KiB/eight queued operations including active
input; 2 KiB parser slices and cumulative joining input; 128-byte controls;
16 KiB ignored known OSC metadata; 64-byte cells; 32 KiB per-buffer text; and
64 KiB snapshot JSON minus a 1 KiB future-envelope allowance.
Charge terminal work before dispatch and yield between bounded slices.
Refuse concealment/ambiguous SGR and REP after joining input rather than expose
hidden text or create uncharged combined-string maps.
See [the bounded-model report](../../docs/terminal-screen-bounded-model.md) for
the complete admission rules, preserved failures and receipts.

The 1 MiB necessary gate passed finite retained-heap controls on all six
supported compiled platform/runtime pairs from ADR0040.
It includes maximum geometry, alternate state, a full pending queue, cached
snapshot and one serialized send projection; it is not an OS/allocator ceiling.
The source held-hook No path also passed accepted output/work load and a
discriminating blocking control, without PTY input.

## Runtime boundary and consequences

This decision selects a component, not a terminal transport or client feature.
The original primitive phase added no CLI constructor/caller, registry addition,
`terminal_view` advertisement, view lease, home quota or native pane.
ADR0047 subsequently added the strict structural wire; #1617/#1618 added shared
reservations; [#1620](../../docs/terminal-capture.md) composes reserved capture
before harness start, with bounded native-fragment batching and borrowed disposal.
These additions expose no terminal transport or capability.
The secure service must still reserve send capacity and retire views on current
grant/binding/runtime/connection changes.
Predating or unsupported capture must report unavailable.

New wire fields require the strict registry, shared refusal/positive vectors
and total consumer handle-or-ignore declarations (ADR0012–0014).
Direct terminal snapshots require WSS with existing authenticated authority;
relay snapshots require the encrypted semantic child path.
Raw PTY, terminal input/resize and emulator replies stay refused on that path.
The selected component does not weaken those boundaries or advertise support
before a real secure handler and shipping caller pass.
Native cell/font parity, signed hardware and deployed acceptance remain separate.

## Amendment: styled cells and bounded normal-screen history (T2)

The same pinned emulator retains foreground, background and inverse SGR after
the scanner checks the entire sequence. The scanner drops other attributes and
continues to refuse concealment and ambiguous controls. Geometry comes from
the emulator's cell widths and scalar counts. The original text viewport is
available through its existing projection.

The emulator keeps one normal scrollback row so the capture can copy it when
it leaves the viewport. A marker distinguishes a new scroll-off row from an
alternate-screen switch or a scroll inside a partial region. Capture stores
up to 120 rows and 128 KiB, whichever fills first. The byte charge includes
packed text, cell positions, palette and runs, with an allowance for each
allocation and index. Reset, scrollback erase, resize and retirement clear
that history. Alternate-screen rows stay outside it.

Styled projections drop color globally when the complete styled frame would
exceed the existing limit. Every cell position still belongs to the complete
viewport. History reads fit a suffix of up to 30 rows into a single bounded
reply, and the borrowed projection uses the same send accounting as a snapshot.

## Amendment: pre-xterm SGR conceal redaction and bounded OSC/DCS discard (2026-12-30, OJC-1 and OJC-3)

Following owner decisions OJC-1 and OJC-3 (2026-12-30), this amendment
supersedes the earlier "Refuse concealment" (Decision) and "continues to refuse
concealment" (T2 amendment) clauses. The pre-xterm filter in `BoundedScreen`
handles two non-fatal TUI sequence classes without retiring the screen or
weakening memory or privacy bounds:

- **SGR conceal (OJC-1):** The scanner tracks `concealed` state across normal
  and alternate screen buffers (`CSI ? 47/1047/1048/1049 h/l` processed
  left-to-right, `ESC 7`/`8`, `CSI s`/`u`, active-buffer `CSI ! p` DECSTR, and
  full `ESC c` RIS) and never forwards SGR `8` to `@xterm/headless`. While
  concealed, text scalars are redacted before xterm using deterministic
  Unicode-6 cell widths (`0` dropped without charging `combiningBytes`, `1`
  replaced with one space, `2` replaced with two spaces), and `CSI Ps b` (`REP`)
  is space-substituted or suppressed so hidden bytes never enter emulator
  memory, snapshots, history, or wire frames. `projectRow()` retains its
  `cell.isInvisible()` rejection as defense-in-depth. Malformed or ambiguous
  SGR parameters (including colon-SGR expansions exceeding 32 semicolon
  parameters) still fail closed.
- **Bounded non-display OSC and DCS queries (OJC-3):** Any syntactically valid
  1-to-5 digit OSC selector (including valueless resets terminated by `BEL` or
  `ST`) and DCS capability queries (`ESC P + q ... ST` `XTGETTCAP`,
  `ESC P $ q ... ST` `DECRQSS`) are discarded in place under the existing 16 KiB
  `ignoredOscBytes` limit without forwarding to `@xterm/headless`. `OSC 1337`
  inline image draws (`File=`), unknown DCS selectors (such as Sixel), invalid
  terminators, C0/C1 payload controls, and payloads exceeding 16 KiB still fail
  closed.
- **Private modes, graphics queries, and cursor clamping:** For `CSI ? ... h/l`,
  the scanner strips `ignoredPrivateModes`, forwards `supported` modes
  (including display/layout modes and the remaining `nonDisplayPrivateModes`),
  and refuses unknown modes. `XTSMGRAPHICS` (`CSI ? Ps ; ... S`) is stripped
  because Sixel/ReGIS are refused. For `XTSAVE`/`XTRESTORE` (`CSI ? ... s/r`),
  the scanner strips non-empty lists of up to 32 `nonDisplayPrivateModes` and
  refuses display/layout modes, unknown modes, empty lists, and lists exceeding
  32 entries. Pure O(1) cursor-move CSI counts (`A`, `B`, `C`, `D`, `E`, `F`,
  `G`, `H`, `d`, `f`) up to `999999` are clamped to `SCREEN_LIMITS` bounds
  (60 rows / 240 columns) before forwarding, and `@xterm/headless` then clamps
  those moves to the active viewport; `REP` and edit/scroll operations keep
  strict `SCREEN_LIMITS.columns` refusal.

## Amendment: three-tier filter policy, Unicode control sanitization, combining budget, and bounded suspend/recovery (2026-12-30, OJC-2 and OJC-4)

Following owner decisions OJC-2 and OJC-4 (2026-12-30), this amendment
supersedes the earlier clauses that permanently retired `BoundedScreen` on
wire-banned Unicode controls, cumulative combining-mark overflow, `CSI REP`
after joining input, transient backpressure, and out-of-range viewport geometry.
All existing memory and frame bounds (240x60 max geometry, 64 KiB queue and
frames, 64-byte cells, 2048-byte combining budget, 16 KiB ignored metadata, 1
MiB primitive and 4 MiB/model stack budgets) remain unchanged.

The pre-xterm filter and `BoundedScreen` lifecycle now follow a three-tier
policy:

- **Tier 1 (Render):** Safe Unicode text, C0 cursor/line controls (`0x08..0x0D`),
  and allowlisted grid-mutating CSI/ESC sequences forwarded to `@xterm/headless`.
- **Tier 2 (Bounded Redact, Sanitize, or Discard):**
  - Pre-xterm SGR conceal redaction to exact-width spaces (OJC-1), ISO 8613-6
    colon SGR normalization, clamped O(1) cursor moves, and bounded discard of
    valid non-display OSC/DCS/APC/DEC metadata (OJC-3).
  - **Wire-banned Unicode control sanitization (OJC-2):** Before `@xterm/headless`,
    drop (`""`) Zero-Width Joiner (`U+200D`), Emoji Variation Selectors
    (`U+FE0E`, `U+FE0F`), non-bidi `\p{Cf}` format controls (`U+200B`,
    `U+200C`, `U+2060`, `U+FEFF`, `U+00AD`, and any other non-bidi `\p{Cf}`),
    `DEL` (`0x7F`), and non-display C0 controls outside `{0x08..0x0D, 0x1B}`
    (including `0x00` and `0x07` in `text` mode). Replace C1 controls
    (`0x80..0x9F`), bidi display controls (`U+061C`, `U+200E..U+200F`,
    `U+202A..U+202E`, `U+2066..U+2069`), and Unicode line/paragraph separators
    (`U+2028..U+2029`) with `U+FFFD` (width 1, redacted to space while
    concealed).
  - **Combining-mark budget and `CSI REP` (C5/M2):** Identify zero-width
    combining marks consistently with `unicodeV6Width(cp) === 0`. Track
    `normalCombiningBytes` and `altCombiningBytes` separately, resetting both
    only on `ESC c` or full `Terminal` rebuild and resetting `altCombiningBytes`
    only on fresh alternate-buffer activation (`47h`/`1047h`/`1049h`; never on
    `CSI ! p` or resize). Track `currentCellBytes` and `lastCharCombined` and
    reset them only when non-empty output is actually emitted to
    `@xterm/headless` (never on stripped controls or dropped characters). Drop
    excess combining marks when `currentCellBytes + charBytes > 64` or total
    `combiningBytes + charBytes > 2048` instead of retiring the session. Allow
    bounded `CSI Ps b` (`REP <= 240`) when `!lastCharCombined` and drop `REP`
    when `lastCharCombined` is true so `_combined` maps cannot grow uncharged.
- **Tier 3 (Recoverable Suspend vs. Permanent Fail-Closed):**
  - **Recoverable suspension (`suspended`, OJC-4):** Applies strictly to
    transient `backpressure` (`observe()`, `ingest()`, or `resize` operation
    queue overflow) and viewport geometry outside `2..240 x 1..60`. On entering
    `suspended`, `BoundedScreen` immediately disposes its `@xterm/headless`
    instance, clears queued bytes/operations, clears snapshots, increments
    `historyGeneration`, and resets decoder/filter state so retained buffer
    memory is O(1) while `pty.observeFromLaunch` remains attached and the
    single model reservation slot is retained. Any open capture views are
    retired. While geometry is out of range, output bytes are ignored in O(1)
    until `resize` returns to valid bounds. While suspended with valid geometry,
    a minimal O(1) string-aware boundary scanner (skipping at most three leading
    UTF-8 continuation bytes after dropped input, preserving OSC/DCS/APC string
    framing and staying resilient to malformed `ESC` + non-`\` terminators so
    payload bytes cannot spoof resets while still exiting string mode on `CAN`
    `0x18`, `SUB` `0x1A`, or 8-bit `ST` `0x9C`) recovers only on:
    (a) `ESC c` (RIS), (b) `CSI 2J` + cursor home (`CSI H` / `CSI 1;1H` /
    `CSI f`, in either order, allowing `CSI 3J`, `CSI 0m`/`CSI m`/`CSI 28m`, or
    `CSI ?2026h` between them) after an explicit SGR conceal-off reset outside
    any string, or (c) `CSI ?1049h` after an explicit SGR conceal-off reset
    outside any string with mandatory re-suspension (`alt_exit`) on leaving the
    alternate buffer (`?47l`/`?1047l`/`?1049l`) unless `ESC c` occurs first.
    `CSI ! p` and `CSI ?1049l` never trigger recovery. On recovery,
    `BoundedScreen` mounts a fresh `Terminal` at the latest valid size and
    `TerminalCaptureHost` mints a fresh `capture.context` object so
    pre-suspension views and history positions are invalidated.
  - **Permanent fail-closed retirement (`unsupported_screen`):** Retained
    strictly for integrity and safety faults, including invalid UTF-8 (after
    continuation-byte resync), emulator write deadline exceeded, emulator
    operation failures, unexpected Unicode version, slice work limit exceeded,
    malformed OSC/DCS/APC terminators or control-byte injection in string
    payloads, `OSC 1337;File=`, unrecognized CSI/ESC/mode/DCS/APC controls,
    `validate()` buffer/cell invariant violations, and unrecoverable frame or
    projection faults.

# ADR 0048: Versioned accounting for the complete terminal stack

**Status:** accepted budget with Direct qualification in PR #1655 and Relay receipt accounting in T1a
**Date:** 2026-10-23
**Owner:** Yahya

## Context

The primitive and its internal ownership path qualified within 1 MiB under ADR 0046.
The signed service adds original-grant, view/controller and native-send state.
Its original 1 MiB matrix failed on Linux ARM64/Bun 1.3.11 at 1,199,295 bytes.
A later twelve-profile diagnostic retained the same oracle: eleven fit, while
that Latin-1 profile retained 1,198,091 bytes. None of those failures is regraded.
After reviewing the concrete tradeoff, the owner selected 4 MB in this session;
we acknowledged 4 MiB/model with the existing 32 MiB home cap, hence eight models.

## Decision

Qualify the complete terminal model/service/view/controller/native-pending stack
at 4 MiB per model, with at most eight model reservations and 32 MiB per Remi home.
The primitive's independent 1 MiB qualification and unchanged emulator remain.
Keep 240x60 geometry, 32 KiB text, 64 KiB frames/parser queue, eight parser operations,
1/2/4/8 view quotas, 500 ms read spacing, five-minute leases and all registered
native/TLS/fixture allowances. Input stays in chat and approval controls.

Persist accounting version 2 with an exact policy (models, modelBytes, homeBytes)
in the existing private namespace and ledger. Count and aggregate-byte checks
both precede admission. The old version 1 reader must reject version 2; no parallel
ledger, phantom model or uncounted control pool may bypass old charges.

A policy transition uses the existing interprocess lock and namespace checks.
Only a strictly valid version 1 ledger that is empty, or whose every row belongs
to this host and a process proved dead by ESRCH, may transition atomically.
Live, foreign-host, unknown-signal and reused-PID rows remain unchanged.
Malformed, missing, incomplete or unknown-policy state never resets itself.

## Consequences

The maximum number of captured models falls from 32 to 8. Additional agent sessions
can continue with optional terminal capture unavailable; their output, chat and
approvals must keep working. An old live reservation can delay new terminal
admission until it releases or its owner is proved dead. Old reader/writer
compatibility is tested with the actual archived component and real processes.

The [expanded receipt](../../docs/terminal-view-service-expanded-qualification.json)
records passing source/static/real-lease controls and six compiled resource/quota
and held-No cells, including maximum ingress/refusal, parser/native state,
two-owner/eight-view accounting and causal negatives. Original failed campaigns
remain preserved, including an intermittent fixture failure whose precise cause
is unconfirmed. The fixed-delta review is complete without Critical/Important
findings. Final-head hosted checks and the relay soak were required for that merge.
Since #1900 the soak runs nightly against `develop`, on manual dispatch, and on PRs when the `relay-soak` label is applied; fast relay tests remain in CI Test worker 2.
B4 encrypted routing and a qualified
real caller precede capability advertisement. Rendered/signed/deployed/provider
acceptance remains separate. Finite retained state is not an OS/RSS ceiling.

## Alternatives considered

- Retain 1 MiB: the actual service gate failed; measurement-layout, dependency,
  view-count, initial-screen and runtime-packaging diagnostics did not fix it.
- Qualify 1.25 MiB with 25 models: proposed to preserve the home cap, not adopted;
  the owner selected 4 MiB instead.
- Raise the home cap or lower geometry/text/frame bounds: not approved.

## Receipts

- [ADR 0046](0046-bounded-read-only-terminal-screen.md), its original failed and
  accepted primitive/ownership reports.
- [Service source and recorded failure](../../docs/terminal-view-service.md),
  PR #1655 and the source/lease receipt. The old1MiB failure remains in history.
- The session decision and exact source/binary/owned artifacts are retained in
  the task's private owner-four-mib-decision.json and APPROVED-FOUR-MIB-PLAN.md.

## Amendment: snapshot ownership through Relay (T1a and fix round 1)

This replaces the Consequences requirement that a qualified real caller precede
advertisement. The lead approved the additive daemon capability before its first
caller, which T1b adds. The combined Relay qualification remains separate.

The child borrows the existing model and view for its encoded frame.
The native WebSocket pong ordered after that frame and an empty local native
queue settle the child's charge. If the local socket ends before settlement, the
child retains the existing quarantine. When the device channel ends during a
forwarded read, the hub removes the child from routing immediately and leaves its
local socket open only for the reply and its automatic native pong. The hub
discards the reply and closes the socket after the pong, after a refusal with no
pong due, after one second at most, or immediately on hub shutdown.
A missing device pong never holds that child charge.
There is no private receipt header, heartbeat, or cancellation between child and hub.

Each enrolled Relay channel has one terminal lane for one plaintext snapshot
of at most 65,536 bytes and its one encrypted frame, from arrival until the
matching encrypted device pong. This is beside the existing 64 pending Relay
sends of up to 524,288 plaintext bytes each. The hub waits for ordinary work
before assigning a snapshot counter. Its separate terminal control queue holds
at most eight control replies or reservations and retries a busy grant lock.
Once all eight positions are occupied, further requests receive no reply.
The client keeps its own request timer and sends only a few requests at a time.

These rules replace the earlier T1a amendment's two-hop child receipt,
15-second child quarantine, private cancellation, and fresh-channel recovery.
The hub discards an unsent snapshot and answers an unanswered read on close,
detach, lost child or binding change. It refuses an unanswered read after 15
seconds with `expired`. If the snapshot already supplied the result, the
hub remembers its challenge and refuses further reads with `busy` until the
matching pong or channel closure, including after the original deadline.
A challenge that fails before counter assignment is retried while its channel and authority remain current.
The 4 MiB model, 32 MiB home, eight model and 1/2/4/8 view caps are unchanged.

The recorded six compiled Direct cells do not establish combined Relay
resource qualification. Signed devices and deployment have separate gates.

## Amendment: styled view and history pages (T2)

The relay snapshot lane also carries styled pictures and history pages. A
matching native receipt settles the child's borrow and a matching ordered
device pong settles the relay lane. A pending page competes with a viewport
read for the same slot, and the existing authority, deadline and read-spacing
checks cover both. Ordinary chat and held decisions use their existing
priority. The independent primitive limit includes history, and complete-stack
qualification includes the existing native and TLS allowances.

## Amendment: interactive terminal input over Relay (2026-12-31)

Interactive terminal input (`session_terminal_input` and
`session_terminal_input_result`) uses the existing Relay terminal control lane
(`CONTROL_LIMIT = 8`) and borrows zero memory from the 4 MiB model ledger or the
single snapshot lane:

- `session_terminal_input` is classified as a control operation (not a read), so
  input results never clear an in-flight snapshot read receipt and never occupy
  the snapshot pong lane.
- Transient child-socket backpressure (`bufferedAmount !== 0`) in `ChildProxy`
  reports `busy` rather than `unavailable`, preserving the open view and letting
  the caller distinguish backpressure from lost capability or detachment.
- To prevent sustained typing (15-30 keys/s) from starving viewport snapshots or
  snapshot pong challenges, `RelayTerminalView` tracks `controlsSinceFrame` and
  yields one turn to a ready `read.frame` or pending `prefix.ping` after 4
  consecutive control emissions, resetting the counter when a frame or ping is
  emitted and advancing queued control replies immediately when a control send
  settles.
- The 4 MiB per-model, 32 MiB per-home, 8-model, and 1/2/4/8 view caps remain
  unchanged.

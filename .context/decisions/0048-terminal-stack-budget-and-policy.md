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

## Amendment: snapshot ownership through Relay (T1a)

The child borrows the existing model and view for its original encoded frame.
The send slot waits for the native WebSocket pong ordered after that frame and
for its native queue to drain. On its proven local proxy socket, the child then
signals that receipt using a protocol ping with the frame's ID and the Unix
epoch timestamp reserved on the private hop. The proxy consumes this ping even
when the matching read has already ended.
The hub queues at most one snapshot on a machine channel and keeps only its
original JSON until the send. It sends a fresh encrypted ping after emitting the
snapshot and returns the private correlated pong to the same child only after
the enrolled device echoes that challenge. The child releases on the two receipts.

The child quarantines its model and view after a 15-second deadline or uncertain
retirement. A private cancellation uses the snapshot ID as the pong correlation.
If the deadline expired, the child uses that ID for the pong's own ID as well,
so either the child or hub timer can end the same pending read with `expired`. Closing a view or losing its authority discards any waiting hub copy.
After an uncertain ciphertext prefix, chat and approvals continue on the
channel and a new terminal snapshot requires a fresh channel.
The 4 MiB model, 32 MiB home, eight model and 1/2/4/8 view caps are unchanged.

The source Worker/PTY integration test exercises the two-hop receipt and
terminal-only timeout. The recorded six compiled Direct cells do not establish
combined Relay resource qualification, and signed devices and deployed behavior
have separate acceptance gates.

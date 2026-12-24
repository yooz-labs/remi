# ADR 0007: Fully automated release train with explicit toolchain pins

**Status:** accepted
**Date:** 2026-07-10
**Owner:** Yahya

## Context

Releases were manual and error-prone; two upstream toolchain regressions
(bun 1.3.12 `--compile` silent-exit binaries; npm 12.0.0 shipping without
sigstore, breaking OIDC provenance publishing) each broke a release with no
code change on our side.

## Decision

Release = a PR develop→main plus a CHANGELOG entry; CI does everything else:
auto-bump-dev counts `-dev.N` on develop pushes, auto-release strips the
suffix and tags `vX.Y.Z` on main, release.yml builds per-platform binaries,
publishes npm + GitHub release + Homebrew, and sync-develop merges back and
opens the next dev line. Toolchain versions in release.yml are PINNED (bun
1.5.0, npm@11) and only bumped deliberately after validating a real
artifact.

## Consequences

Versions are never hand-edited (`bump-version.sh` only). A failed tag
publish cannot be fixed by rerunning — reruns use the tag's committed
workflow file; recovery is: land the workflow fix on main, then re-point the
tag (`git push origin :refs/tags/vX.Y.Z && git tag -f vX.Y.Z <sha> && git
push origin vX.Y.Z`). All publish steps are idempotent to make that safe.
Known cost: CI-gate flakes (#532/#528/#725/#772) can block auto-release on
main; watch the post-merge main run and `gh run rerun --failed`.

## Bun 1.4.2 adoption gate (#1273)

The migration moves the six executing CI and release workflow pins, the relay workflow contract and
the strict soak-runtime identity together.
`native-app.yml` stays on Bun 1.3.11 because three native fixtures (`local-discovery-fixture.ts`, `pairing-source-fixture.ts`, `recovery-probe-peer.ts`) refuse any other runtime, and #1273 stays open for it.
Old-runtime producer evidence is not
eligible for the new pin. Active close controls require the full reason and clean
transport outcome, without the former 1.3.11 exceptions; historical proof matrices
keep their original runtime identities.

Adoption requires compiled full CLI execution on all three supported host targets,
the full suite, a candidate-runtime relay producer and the issue's live phone
connection before the final merge. Headless hub checks do not replace that phone
acceptance. The preparation's Mac full suite passed; local Linux qualification
remains open after three mDNS discovery failures in an internal-network fixture.
Fresh hosted results and owner hardware evidence belong to the migration PR.

## Amendment: Bun 1.5.0 (2026-12-24)

The hosted checks, the release, the relay soak identity, both Dockerfiles and the Bun types moved to 1.5.0 together.
`native-app.yml` no longer sets up Bun at all (37500c3d), so it has no pin.
Two opt-in native fixtures still refuse any runtime but 1.3.11: `local-discovery-fixture.ts` and `recovery-probe-peer.ts` stop with `pinned Bun required`.
Their tests advertise Bonjour services on the real network, so nobody has run them on 1.5.0 yet; `pairing-source-fixture.ts` moved, because its hub starts, answers and stops on 1.5.0.
`secure-push-fixture.ts` keeps 1.4.2 on purpose: it runs a historical source checkout (`1e96c688`) with the runtime of that time, 1.3.11 or 1.4.2 for its command line.

What changed for remi, found by the hosted checks and the relay tests:

- **A WebSocket client's `close` event waits for the peer's Close frame, since 1.4.4.**
  The relay Worker answers none, so the event came 20 s late with code 1006, and a hub that had given up its Worker control reconnected that much later.
  A child that never answered stayed listed for 34 s more.
  The hub now ends such connections itself (`packages/daemon/src/remote/unanswered-close.ts`).
  1.4.5 behaves the same, so it was no way around this.
- **A Worker close from its alarm ends the TCP connection 10 s later, and the event waits for that too.**
  It reaches only sockets that were never admitted, where the hub has its own deadline; only test clients needed a change.
- **A TLS send that leaves nothing buffered no longer reports a `drain`.**
  Sends that report backpressure still do, on macOS and Linux. The terminal view releases a TLS frame on its receipt, not on the drain.
- **The program is about twice as large**: 143 MB instead of 65 MB on macOS arm64, 164 MB instead of 85 MB on Linux x64.
  The experimental `--trim` option gives 75 MB and 92 MB. It is not used, because the trimmed program cannot run Remi's Antigravity hooks:
  a compiled Remi starts its hook script through itself with `BUN_BE_BUN=1` (`agy-hook-bridge.ts`), and `--trim` removes the `bun` command line, so each hook ends with exit code 70.
  Everything else that was checked works trimmed on macOS arm64 and Linux arm64 and x64: the program check, also mixed with 1.4.2, the image worker, `bun:ffi` with its C compiler, and TLS; on macOS also the relay over TLS and signed push with a terminal session.

The decoder worker keeps its JIT off (#1417).
On macOS 27.3 the compiled worker started 250 of 250 times with the JIT on, with 1.5.0 and with 1.4.2, so the trap seen on macOS 27.0.1 did not come back; changing the setting is a separate decision (#1993).

A mixed state is normal during an update, because session daemons outlive the hub: a 1.4.2 hub with 1.5.0 sessions and the reverse passed the same program check on macOS arm64 and in Linux arm64 and x64 containers.
The deployed Worker and a physical phone were not part of this qualification.

## Alternatives considered

- **`npm install -g npm@latest` in the publish job:** what broke v0.6.19
  twice; latest is not a version.
- **Manual tag/publish:** slower and reintroduces the hand-edit class of
  errors.

## Receipts

#479, #480; PRs #775/#776 (npm pin), bun pin in release.yml comments;
v0.6.19 recovery and v0.6.20 first-try release, 2026-07-09/10.

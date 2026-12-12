# ADR 0009: Transport encryption applies to the relay only, never to direct connections

**Status:** accepted; amended 2026-10-14 for new link/download features by ADRs 0044/0045; amended 2026-12-02 for the native secure direct profile (#1641)
**Date:** 2026-07-28
**Owner:** Yahya

## 2026-10-14 amendment: new direct links and downloads

The owner requires HTTPS/WSS, with the existing signed device authentication,
before the first direct browser-link and file-download release (ADRs
[0044](0044-explicit-browser-link-forwarding.md) and
[0045](0045-direct-file-download.md)). Full relay tunneling follows.
This supersedes the direct-transport exemption below for those new features.
The daemon supports an optional `[daemon.tls]` certificate/key pair for its public
HTTPS/WSS listener; see [direct TLS setup](../../docs/DIRECT-TLS.md).
Unconfigured direct `ws://` connections remain unencrypted by Remi. A configured
TLS startup failure stops startup without a plaintext fallback. Local commands
use a separate capability-protected loopback listener. Do not advertise the new
features before the secure transport and actual shipping caller pass their own
acceptance. Native endpoint and secure pairing adoption remain separate.

## 2026-12-02 amendment: native secure direct profiles (#1641)

The native apps (source; no distributed build carries it yet) can save a
**secure direct profile**: a separate machine entry that dials only `wss://`.
Owner decisions J1 and J10 settle its shape.

- **Separate entries, no migration (J1).** A secure profile is saved in its own
  versioned, private file in the app container (`SecureDirectProfileStore`),
  which the legacy `UserDefaults` machine writer never opens. The legacy format
  has no transport field, and `MachineEndpoint` refuses to encode a secure route
  into it, so neither the current app nor an older one can save a secure entry
  back as `ws://`. Saved `ws://` profiles are not converted; they keep working
  for what they do today and never grant secure-feature authority. A secure and
  a plain entry for the same machine stay separate; two secure entries for one
  machine key are a duplicate and the later one is refused.
- **Trust: normal OS trust, no pin (J10, accepted risk for this release).** TLS
  confidentiality rests on the device's system trust store, with the OS chain
  and hostname validation of the production `URLSession`. There is no
  certificate or public-key pin. A certificate that the device trusts for the
  dialed name is accepted; a misissued but system-trusted certificate for that
  name would be accepted too. That is the accepted risk.
- **The Remi handshake is separate from TLS.** The signed Ed25519 exchange
  (challenge, `auth_response`, server signature, then `hello_ack`) authenticates
  the machine key and the device on the same socket, and a secure profile is
  admitted only after it completes; an unsigned or pre-authentication Hello is
  refused. The exchange is **not cryptographically bound to the TLS channel**:
  it proves who holds the machine key, not that no TLS terminator sits between
  the device and that key holder. Confidentiality against a party that can
  present a trusted certificate for the name therefore depends on system trust
  alone.
- **No downgrade or fallback.** A secure profile never dials `ws://`, a relay, a
  discovered address or a recovery probe. A certificate verdict (URL errors
  -1201 to -1206), the ATS refusal (-1022), a key mismatch or an unsigned Hello
  ends the attempt. An unreachable address, a dropped connection or a TLS
  handshake that did not complete (-1200) is retried by the same connection
  against the same `wss://` URL with backoff, and the machine shows as
  unavailable until a signed Hello succeeds again. Session daemons the hub names inherit
  the root's scheme, host and authenticated full machine key, and a child that
  presents a different key is refused before any signature.
- **Eligibility is evidence only.** `MachineStore.secureDirectAdmission`
  reports whether one session has a signed root and exact signed child on a
  non-loopback secure route; it enables nothing. `PaneTransportPolicy.current`
  enables opt-in direct signed-WSS terminal view (`directTerminalView: true`),
  while file download, relay panes, and image transfer stay off.

Not done here: certificate provisioning (J3/J9, `tailscale cert` for MagicDNS
names), the signed-device and system-trust positive receipt (OG-TRUST, pending),
pinning with rotation and recovery (only if the owner later requires it), and
any change to pairing QR or mDNS, which still describe only `ws://`.

The original decision and its historical source references follow.

## Context

remi reaches a daemon over two structurally different transports. A **direct**
connection (LAN, Tailscale, VPN, SSH tunnel, loopback) is point to point with no
third party in the path. A **relay** connection routes every byte through a
Cloudflare Worker that remi does not control.

#543 established that the Worker was receiving `user_input`, answers and device
tokens as plain JSON, in a product whose first principle is that session data
never reaches a server. Fixing that raised the obvious follow-on question: does
the same encryption belong on direct connections too, for consistency?

## Decision

**Encryption is scoped to the transport that has an untrusted intermediary.**
Relay traffic is end-to-end encrypted; direct connections carry no relay
encryption and never have. Where the transport already provides privacy and
authentication (Tailscale, VPN, SSH tunnel, loopback), remi adds nothing on top.

Concretely: `relay-crypto.ts` is imported only by `remote/relay-adapter.ts`.
`grep -rn "relay-crypto|encryptRelayPayload|sessionKeys" packages/daemon/src/adapters/
packages/daemon/src/server/` returns nothing, and that emptiness is the invariant
this ADR protects.

## Consequences

Easier: direct connections stay simple and fast; no key exchange, no per-message
crypto, no failure mode where a LAN session breaks because a handshake did not
complete. Users on Tailscale pay nothing for a guarantee they already have.

Harder: the honest description of remi's security is now conditional, and
conditional claims are the ones that rot. Any statement of the form "remi is
encrypted" must name the transport. This is exactly the drift `AGENTS.md`
→ "Verify before you describe" exists to catch, and the relay claim has already
produced three successive wrong descriptions (#881).

New obligation: a future transport with an intermediary (a hosted broker, a
push proxy, a third-party tunnel) inherits the relay's requirement, not the
direct path's exemption. The test is "is there a party in the middle who is not
the user", not "is it remote".

## Alternatives considered

- **Encrypt everything uniformly.** Rejected. It buys nothing over Tailscale or
  an SSH tunnel, costs a handshake on every local connection, and adds a failure
  mode to the path that must be the most reliable. Uniformity would be for the
  sake of a simpler sentence in the README, not for the user.
- **Encrypt nothing and document the relay as untrusted.** Rejected as the
  #543 bug restated: the product claim is that session data does not reach a
  server, and a documentation caveat does not make that true.
- **Let the user choose per connection.** Rejected. The correct choice is fully
  determined by whether an intermediary exists, so exposing it as a setting adds
  a way to get it wrong with no compensating benefit.

## Receipts

- `packages/shared/src/relay-crypto.ts` — the signed-ephemeral exchange and its
  own "what it does not do" section
- `packages/daemon/src/remote/relay-adapter.ts` — sole consumer
- #543 (relay encryption), #881 (the three wrong descriptions of it, and the
  finding that the client half was never implemented)
- `AGENTS.md` → "Verify before you describe"

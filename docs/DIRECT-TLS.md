# Direct HTTPS/WSS

The daemon can serve its public HTTP and WebSocket routes over TLS.
Device authorization remains required when authentication is enabled;
TLS does not replace `remi authorize` or local pairing approval.
The default listener remains `ws://` without encryption by Remi.

## Configure the host

Use a certificate valid for the hostname or IP address your client will dial,
with an issuer that the client trusts. Remi reads the PEM files; it does not
provision certificates or install trust anchors.

Add this to the host's `config.toml`, using your own paths:

```toml
[daemon]
bind = "0.0.0.0"

[daemon.tls]
certificate_file = "tls/server-cert.pem"
private_key_file = "tls/server-key.pem"
```

Relative paths resolve against the directory containing `config.toml`, including
when a session runs in another project directory. Absolute paths also work.
Both fields are required together; unknown TLS fields and invalid paths are
refused. Keep the private key readable only by its owner.

Start or restart the hub with authentication enabled:

```sh
remi serve --auth
```

Use the public port printed by Remi and a WSS-capable client, for example
`wss://your-host.example:18765/ws`. The certificate must match the actual dialed
hostname or IP. Keep normal certificate and hostname verification enabled.

Certificates are loaded once at startup. Restart after replacing either file.
Missing, unreadable, invalid or mismatched configured material stops startup;
the daemon and wrapper do not fall back to a plaintext public listener.

## Local commands

Local attach, detach, list, recent, kill, session creation and relay control
commands select the same Remi home's private loopback connection automatically.
The hub also uses it for verified local child sessions. The internal endpoint
is not a public connection address; public machine/session ports stay public.
An invalid or stale endpoint record refuses the local connection.

Remote CLI targets keep their existing WS behavior and receive no host-local
capability. Remote CLI WSS adoption is a separate phase. An SSH tunnel to the
TLS public port still requires a WSS-capable client at its other end.

## Current client and discovery limits

Legacy mDNS does not advertise a configured TLS listener. When a same-PID local
endpoint record confirms TLS, direct `remi pair` (any QR version) refuses because its QR payload
cannot describe the secure endpoint. A missing record establishes no transport
mode; it does not make the TLS listener accept plaintext. Local relay
pairing/control uses the private connection.

The web connection manager preserves an existing WSS scheme and certificate
hostname during child discovery and reconnect probing. Full rendered secure
connection acceptance, native QR adoption and operator certificate
provisioning remain separate gates. Existing clients that construct only WS URLs
need their TLS adoption before they can use a configured public TLS listener.

## Native secure profiles (source)

The native iPhone app's Add a machine sheet has a **Secure connection (WSS)**
switch for direct entries (#1641). Turning it on saves a separate machine entry
that dials only `wss://<host>:<port>/ws`; it does not convert an existing
`ws://` entry. Enter the exact name or IP address on the certificate, such as
the machine's Tailscale MagicDNS name for a `tailscale cert` certificate. An IPv6
address may be typed with or without brackets; zone IDs are refused.

- The certificate must be trusted by the device for that name. Remi uses the
  operating system's normal chain and hostname validation and does not pin a
  certificate or key (an accepted risk for this release, ADR 0009).
- The phone still needs device authorization (`remi authorize` or a pending-key
  approval). The signed Remi handshake must complete on the TLS socket; a
  daemon with authentication disabled is refused. That handshake is not bound to
  the TLS channel.
- Session daemons are reached at the same host with `wss://` and must present
  the same machine key.
- There is no fallback: a certificate, hostname or authentication failure stops
  the entry until Retry. An unreachable address, a dropped connection or a TLS
  handshake that does not complete is retried automatically on the same
  `wss://` address, with the entry shown as unavailable meanwhile. No
  discovery, recovery probe or relay is used for a secure entry.
- Secure entries are saved in their own private file in the app container, never
  in the settings older app versions read. If that file cannot be read (damaged,
  unsafe permissions, a duplicate entry or a newer format), Remi connects none of
  its entries and does not overwrite it. The app then offers **Remove saved secure
  connections**, which moves the file (or a folder with unsafe permissions) aside
  unchanged inside the app's data and starts with no secure entries; add those
  machines again. A save that fails is retried when the app becomes active.
- The same address typed differently (letter case, another IPv6 spelling, or the
  IPv4-mapped form of an IPv4 address) is one entry; adding it again is refused.

This is source only. No distributed build includes it yet, a positive
system-trust receipt is pending, and pairing QR codes and mDNS still describe
only `ws://`. `PaneTransportPolicy.current` enables Terminal view over signed
direct WSS, signed direct WS on Tailscale or loopback, and Relay.
It enables image staging over signed direct WSS and Relay, and image insertion
over signed direct WSS. `file_download` remains off.

The new browser-link and file-download capabilities remain unavailable until
their actual handlers and clients are integrated and verified. Their release
requires HTTPS/WSS; the accepted download ceiling remains 10 MiB.

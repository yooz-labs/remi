import { isIP } from 'node:net';
import type { Connection } from './connection.ts';

/** TCP peer classification. Headers and client addresses never confer local capability admission. */
/**
 * Return true if `host` is a loopback (this-machine) address.
 *
 * Recognizes:
 *   - IPv4 loopback: anything in 127.0.0.0/8 (covers 127.0.0.1, 127.0.0.2, ...)
 *   - IPv6 loopback: ::1 (with or without zone, with or without brackets)
 *   - IPv4-mapped IPv6 loopback: ::ffff:127.0.0.1 (and bracketed forms)
 *   - The hostname literal "localhost"
 *
 * Returns false for null/undefined and for any non-loopback IP.
 */
export function isLoopbackAddress(host: string | null | undefined): boolean {
  if (!host) return false;

  // Strip brackets for IPv6 addresses (e.g. "[::1]" -> "::1")
  let h = host.trim();
  if (h.startsWith('[') && h.includes(']')) {
    h = h.slice(1, h.indexOf(']'));
  }
  // Strip IPv6 zone suffix (e.g. "fe80::1%en0" -> "fe80::1")
  const zoneIdx = h.indexOf('%');
  if (zoneIdx >= 0) h = h.slice(0, zoneIdx);

  // Lowercase for hostname comparisons; IPs are case-insensitive too
  const lower = h.toLowerCase();

  if (lower === 'localhost') return true;
  if (lower === '::1') return true;

  // IPv4-mapped IPv6 loopback (e.g. "::ffff:127.0.0.1")
  if (lower.startsWith('::ffff:')) {
    const v4 = lower.slice('::ffff:'.length);
    return isIPv4Loopback(v4);
  }

  return isIPv4Loopback(lower);
}

/** Validate before URL canonicalization, which otherwise also accepts IPv4 shorthand. */
function normalizePeerIP(host: string | null | undefined): string | null {
  let ip = host?.trim().toLowerCase() ?? '';
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
    if (!ip.includes(':')) return null;
  }
  if (ip.includes('[') || ip.includes(']')) return null;
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) {
    const addr = ip.slice(0, zoneIdx);
    const zone = ip.slice(zoneIdx + 1);
    if (!addr.includes(':') || zone.length === 0 || zone.includes('%')) return null;
    ip = addr;
  }
  const family = isIP(ip);
  if (family === 0) return null;
  if (family === 4) return ip;

  const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  if (!canonical.startsWith('::ffff:')) return canonical;
  const mappedParts = canonical.slice('::ffff:'.length).split(':');
  if (mappedParts.length !== 2 || !mappedParts[0] || !mappedParts[1]) return canonical;
  const upper = Number.parseInt(mappedParts[0], 16);
  const lower = Number.parseInt(mappedParts[1], 16);
  return `${upper >> 8}.${upper & 0xff}.${lower >> 8}.${lower & 0xff}`;
}

function isTailscaleIP(ip: string): boolean {
  if (ip.startsWith('fd7a:115c:a1e0:')) return true;
  if (!ip.startsWith('100.')) return false;
  const second = Number(ip.split('.')[1]);
  return second >= 64 && second <= 127;
}

export function isTailscaleAddress(host: string | null | undefined): boolean {
  const ip = normalizePeerIP(host);
  return ip !== null && isTailscaleIP(ip);
}

export function isProtectedDirectTerminalPeer(peerAddress: string | null | undefined): boolean {
  const ip = normalizePeerIP(peerAddress);
  return ip !== null && (isLoopbackAddress(ip) || isTailscaleIP(ip));
}

/** Terminal transport eligibility only. The service separately verifies the signed device grant. */
export function isProtectedDirectTerminalTransport(
  connection: Pick<Connection, 'connectionListenerTransport' | 'connectionPeerAddress'>,
): boolean {
  return (
    connection.connectionListenerTransport === 'public-tls' ||
    (connection.connectionListenerTransport === 'public-plain' &&
      isProtectedDirectTerminalPeer(connection.connectionPeerAddress))
  );
}

/** #873: only a valid daemon capability over actual TCP loopback replaces a challenge. */
export function shouldSkipAuthForPeer(
  hasAuthenticator: boolean,
  peerAddress: string | null | undefined,
  options: { readonly hasCapability?: boolean } = {},
): boolean {
  if (!hasAuthenticator) return false;
  if (!peerAddress || isIP(peerAddress) === 0 || !isLoopbackAddress(peerAddress)) return false;
  // A valid capability token is proof in its own right, so the challenge is
  // redundant whether or not the exemption is retired.
  return options.hasCapability === true;
}

/** True for any address in 127.0.0.0/8. */
function isIPv4Loopback(addr: string): boolean {
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  const first = Number.parseInt(parts[0] ?? '', 10);
  if (Number.isNaN(first) || first !== 127) return false;
  // Validate the rest are 0-255 numerals
  for (let i = 1; i < 4; i++) {
    const part = parts[i] ?? '';
    if (!/^\d+$/.test(part)) return false;
    const n = Number.parseInt(part, 10);
    if (Number.isNaN(n) || n < 0 || n > 255) return false;
  }
  return true;
}

/**
 * TCP port availability utilities.
 *
 * Uses net.createServer bind-probe to determine whether a port is available.
 * This detects ports occupied by non-remi processes (system services, etc.) and
 * by remi daemons of other remi homes, which the registry cannot see (#1854).
 * For remi-to-remi conflicts within one home, the live-sessions file registry
 * is the primary mechanism since Bun's SO_REUSEPORT allows multiple Bun servers
 * on the same port.
 *
 * `bindHost` is REQUIRED on both functions, deliberately. It used to default to
 * `'0.0.0.0'` while every caller went on to listen on `daemon.bind`, and the two
 * agreed only because that config default was also `'0.0.0.0'` -- an invisible
 * coupling between a probe default and a config default in a different file.
 * Setting `bind = "127.0.0.1"` broke it. On BSD/darwin the failure is silent in
 * the worst direction: a wildcard probe SUCCEEDS on a port another process
 * already holds on loopback, so the probe reports "free" and the real bind then
 * fails with EADDRINUSE. On Linux `SO_REUSEADDR` does not permit overlapping
 * listen binds, so the same mismatch fails SAFE there — a false "taken" that
 * skips a usable port. remi ships on Linux under systemd, so say which is which
 * rather than let a Linux reader take the darwin row as universal. The
 * conclusion below is the same on both. Measured on darwin 25.6, for a probe of
 * one host (what `isPortAvailable` did before #1854):
 *
 *   held=127.0.0.1  probe=0.0.0.0    -> probe says FREE, loopback bind fails
 *   held=127.0.0.1  probe=127.0.0.1  -> probe says taken (correct)
 *   held=0.0.0.0    probe=127.0.0.1  -> probe says FREE, and a loopback bind
 *                                       really does succeed (BSD lets a
 *                                       specific address coexist with wildcard)
 *
 * The probe is never wrong about its OWN host; it was being asked a different
 * question than the caller needed answered. So there is no safe default here --
 * only "the host you are about to listen on". Making it required means a new
 * call site cannot silently inherit the wrong one (#880).
 *
 * The third row is also a hazard in its own right (#1854). A loopback bind that
 * succeeds beside a wildcard listener SHADOWS it: every client that connects to
 * `127.0.0.1:P` reaches the loopback daemon, not the wildcard one. Within one
 * remi home the live-sessions registry keeps remi daemons apart, but nothing
 * spans two homes: a scratch, test or agent hub under another `REMI_HOME` (or
 * another profile) bound to `127.0.0.1` handed its child the owner's wildcard
 * session port, and local clients reached the wrong daemon. So on darwin the
 * probe for `127.0.0.1` or `0.0.0.0` also probes the other address of that
 * pair, and EITHER failure marks the port taken. That makes the first row
 * correct too (a wildcard candidate held on loopback reads as taken). It is
 * deliberately conservative: it may skip a port a bind would have accepted,
 * which costs one candidate; the alternative costs a shadowed session. Other
 * bind strings (a LAN address, `::`, a hostname) and other platforms keep the
 * exact-host probe; on Linux the overlapping bind already fails, so the exact
 * probe is already the safe answer there.
 *
 * Every verdict is advisory. The probe listens, closes, and reports; the
 * caller's real bind happens later in a separate step, so another process can
 * take the port in between, and the caller's own bind error is the final word.
 * The probe narrows the window; it does not reserve the port.
 */

/** Darwin's IPv4 pair whose binds coexist; each candidate also probes the other. */
const DARWIN_IPV4_COUNTERPART: ReadonlyMap<string, string> = new Map([
  ['127.0.0.1', '0.0.0.0'],
  ['0.0.0.0', '127.0.0.1'],
]);

/**
 * One bind probe on exactly `host`. Resolves once: false on any bind error,
 * true after the listener has fully closed, so a following probe never races
 * this one's socket.
 */
function probeHost(port: number, host: string): Promise<boolean> {
  // biome-ignore lint/suspicious/noExplicitAny: dynamic require for net module
  const net = require('node:net') as any;
  return new Promise<boolean>((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => {
      // Any bind error means the port is not usable (EADDRINUSE, EACCES, etc.)
      resolve(false);
    });
    srv.listen({ port, host, exclusive: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

/**
 * Check if a TCP port is available by attempting to bind a TCP server.
 * Returns true if the port can be bound, false on any bind error.
 *
 * On darwin, a `bindHost` of `127.0.0.1` or `0.0.0.0` is probed on that host
 * and then on the other one; the port is available only if both binds succeed
 * (#1854). Other hosts and platforms probe `bindHost` alone. The answer is
 * advisory: see the module comment.
 *
 * @param bindHost the host the caller will actually listen on -- see the
 *   module comment for why this must not be guessed.
 */
export async function isPortAvailable(port: number, bindHost: string): Promise<boolean> {
  if (!(await probeHost(port, bindHost))) return false;
  const counterpart =
    process.platform === 'darwin' ? DARWIN_IPV4_COUNTERPART.get(bindHost) : undefined;
  if (counterpart === undefined) return true;
  return probeHost(port, counterpart);
}

/**
 * Find an available port in the given range.
 * Combines file-registry filtering (skip known remi sessions) with
 * TCP bind-probe (detect non-remi processes occupying ports, and on darwin a
 * listener on the other IPv4 address of the loopback/wildcard pair, including
 * a remi daemon of another remi home, #1854).
 * Returns the first available port, or null if all are occupied.
 *
 * @param bindHost the host the caller will actually listen on -- see the
 *   module comment for why this must not be guessed.
 */
export async function findAvailableTcpPort(
  basePort: number,
  range: number,
  knownUsedPorts: Set<number>,
  bindHost: string,
): Promise<number | null> {
  for (let offset = 0; offset < range; offset++) {
    const candidate = basePort + offset;
    if (knownUsedPorts.has(candidate)) continue;
    if (await isPortAvailable(candidate, bindHost)) {
      return candidate;
    }
  }
  return null;
}

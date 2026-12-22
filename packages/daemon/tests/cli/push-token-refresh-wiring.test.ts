/**
 * Source pins (#1259 review): every push path in `cli.ts` reads the shared
 * device-token store fresh, so a mute or an expired lease recorded by a sibling
 * daemon (#1258, #1254) applies to it; and the store knows which tokens have a
 * live connection here, so a connected phone never expires. The repo pins
 * `cli.ts` wiring by its source (as `claude-session.test.ts` does).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const source = (file: string) => readFileSync(join(import.meta.dir, '../../src', file), 'utf8');
const cli = source('cli.ts');
const notifications = source('cli/secure-push-runtime.ts');

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  const to = source.indexOf(end, from + start.length);
  expect(to).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('cli.ts reads the device tokens fresh on every push path (#1259 review)', () => {
  test('the entry point starts the notification runtime that owns the device tokens', () => {
    expect(cli).toMatch(/= startNotificationRuntime\(/);
  });
  test('the turn-event sink (turn_complete, turn_failed) refreshes before it reads', () => {
    const sink = between(notifications, 'createTurnEventSink({', '\n  });');
    expect(sink).toMatch(/deviceTokens: \(\) => \{\s*deviceTokenStore\.refreshFromDisk\(\);/);
  });

  test('the subagent alert refreshes before it reads', () => {
    // The relay epic keeps the alert's text out of the log (#1200), so the pin starts at the
    // function and ends at the legacy fan-out's read of the tokens.
    const alert = between(notifications, 'function deliverSubagentAlert(', 'for (const dt of ');
    expect(alert).toContain('deviceTokenStore.refreshFromDisk();');
  });

  test('the foreign-session escalator is handed the refresh', () => {
    const escalator = between(cli, 'new ForeignSessionEscalator({', '\n});');
    expect(escalator).toContain('refreshDeviceTokens: () => deviceTokenStore.refreshFromDisk()');
  });

  test('the store is told which tokens have a live connection here', () => {
    const store = between(notifications, 'const deviceTokenStore = new DeviceTokenStore(', '});');
    expect(store).toContain('isLive:');
  });
});

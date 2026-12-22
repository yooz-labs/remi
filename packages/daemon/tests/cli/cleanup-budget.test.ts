/**
 * Source pin (#1271 review): `remi stop` kills the hub 5 s after SIGTERM, and the hub's cleanup
 * stops the relay (up to ORDERLY_CLOSE_GRACE_MS, #1225) and drains its pushes in flight (up to
 * PUSH_DRAIN_TIMEOUT_MS, #1223). In sequence the two could use most of that 5 s, so the drain runs
 * beside `registry.stopAll()`, and the drain after the session shutdown gets only what is left of
 * the same budget. `cli.ts` is a script, so this reads its source, as the repo's other wiring pins
 * do.
 */
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripComments } from '../helpers/strip-comments.ts';

const source = (file: string) =>
  stripComments(readFileSync(join(import.meta.dir, '../../src', file), 'utf8'));
const cli = source('cli.ts');
const hub = source('cli/hub-runtime.ts');

function cleanupBody(): string {
  const from = hub.indexOf('async function performCleanup(): Promise<void> {');
  expect(from).toBeGreaterThan(-1);
  const to = hub.indexOf('\n  }\n', from);
  expect(to).toBeGreaterThan(from);
  return hub.slice(from, to);
}

test('the push drain runs beside the adapters stopping, within one budget', () => {
  expect(cli).toMatch(/= createCleanupRunner\(/);
  expect(cli).toContain('installProcessGuards({ logError, onFatal: cleanup });');
  const body = cleanupBody();
  const drainStarts = body.indexOf('const draining = drainPushDeliveries(PUSH_DRAIN_TIMEOUT_MS);');
  const stops = body.indexOf('() => registry.stopAll(),');
  const drained = body.indexOf('() => draining,');
  expect(drainStarts, 'the drain starts before the adapters stop').toBeGreaterThan(-1);
  expect(stops).toBeGreaterThan(drainStarts);
  expect(drained, 'and is awaited after them').toBeGreaterThan(stops);
  // The shared cleanup task awaits every callback in order, even after a prior close fails.
  expect(hub).toContain('cleanupTask ??= performCleanup();');
  expect(body).toContain('for (const close of [');
  expect(body.indexOf('await close();')).toBeGreaterThan(drained);
  // The last drain (pushes the session shutdown started) gets what is left of the same budget.
  const last = body.lastIndexOf('drainPushDeliveries(');
  expect(body.slice(last)).toMatch(
    /^drainPushDeliveries\(Math\.max\(0, drainUntil - Date\.now\(\)\)\)/,
  );
  expect(body).toContain('const drainUntil = Date.now() + PUSH_DRAIN_TIMEOUT_MS;');
});

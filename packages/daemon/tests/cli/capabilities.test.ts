/**
 * The capabilities a daemon lists on `hello_ack` (#1237, ADR 0035) are each
 * documented in the shared registry, so a client can say what a missing one does
 * and no name ships that nothing explains.
 */

import { describe, expect, test } from 'bun:test';
import {
  CONFIG_CAPABILITY,
  KEEP_AWAKE_STATUS_CAPABILITY,
  PROTOCOL_CAPABILITIES,
} from '@remi/shared';
import {
  DAEMON_CAPABILITIES,
  HUB_CAPABILITIES,
  HUB_ROUTE_CAPABILITIES,
} from '../../src/cli/capabilities.ts';

describe('the daemon advertises only documented capabilities (#1237)', () => {
  test('every capability the daemon or hub lists is in the registry', () => {
    for (const name of [...DAEMON_CAPABILITIES, ...HUB_CAPABILITIES, ...HUB_ROUTE_CAPABILITIES]) {
      expect(Object.hasOwn(PROTOCOL_CAPABILITIES, name), name).toBe(true);
    }
  });

  test('none is listed twice', () => {
    expect(new Set(DAEMON_CAPABILITIES).size).toBe(DAEMON_CAPABILITIES.length);
    expect(new Set(HUB_CAPABILITIES).size).toBe(HUB_CAPABILITIES.length);
    for (const name of HUB_CAPABILITIES) {
      expect(DAEMON_CAPABILITIES).not.toContain(name);
    }
  });
});

describe('route-scoped hub capabilities (#1805, ADR 0052)', () => {
  test('config and keep_awake_status are listed per connection, never on every hello', () => {
    expect(HUB_ROUTE_CAPABILITIES).toEqual([CONFIG_CAPABILITY, KEEP_AWAKE_STATUS_CAPABILITY]);
    for (const name of HUB_ROUTE_CAPABILITIES) {
      expect(DAEMON_CAPABILITIES).not.toContain(name);
      expect(HUB_CAPABILITIES).not.toContain(name);
    }
  });
});

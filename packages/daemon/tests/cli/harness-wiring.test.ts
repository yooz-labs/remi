/**
 * `cli.ts` hands the harness to the handlers that name it on the wire (#1179).
 * The values are only reached on paths a black-box run rarely takes (a daemon
 * whose session record cannot be read, a resume of a Codex daemon), so these are
 * source-text pins, read through `stripComments` so a commented-out line cannot
 * satisfy them. The behavior each one feeds is pinned where it is used:
 * `handlers/connection-events-identity.test.ts`, `handlers/resume-session-events-wire.test.ts`
 * and the `integration/*-wire-identity.test.ts` files.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { stripComments } from '../helpers/strip-comments.ts';

const cli = stripComments(
  readFileSync(resolve(import.meta.dir, '..', '..', 'src', 'cli.ts'), 'utf8'),
);

const source = (file: string) =>
  stripComments(readFileSync(resolve(import.meta.dir, '../../src/cli', file), 'utf8'));
const endpoints = source('session-endpoints.ts');
const hub = source('hub-runtime.ts');
const wrapper = source('wrapper-runtime.ts');

/** The text of the call that starts at `opener`, up to its closing `});`. */
function call(opener: string): string {
  const start = endpoints.indexOf(opener);
  if (start === -1) throw new Error(`cli.ts has no ${opener}`);
  return endpoints.slice(start, endpoints.indexOf('\n  });', start));
}

describe('cli.ts passes the harness to its handlers (#1179)', () => {
  test('the entry point connects the handler factories to the harness registry and adapter events', () => {
    expect(cli).toMatch(/createConnectionWiring\(\{[\s\S]*?harnessRegistry,/);
    expect(cli).toMatch(/createResumeHandlers\(\{[\s\S]*?harnessRegistry,/);
    expect(cli).toMatch(/createSessionManagement\(\{[\s\S]*?harnessRegistry,/);
    expect(cli).toMatch(/createSharedEvents\(\{[\s\S]*?createSessionHandlers_,/);
    expect(cli).toMatch(/registerNetworkAdapters\(\{[\s\S]*?eventRouting,/);
  });

  test("the connection handlers get the daemon's harness and the available harnesses", () => {
    const block = call('createConnectionHandlers({');
    expect(block).toContain('\n    harnessId,');
    expect(block).toContain('harnesses: () => harnessRegistry.available(),');
    // A hub hosts no session, so its session-less ack must not name a harness (G9).
    expect(block).toContain('hubMode: serveMode,');
  });

  test("the resume handlers get the daemon's harness and the available harnesses", () => {
    const block = call('createResumeSessionHandlers({');
    expect(block).toContain('\n    harnessId,');
    expect(block).toContain('harnesses: () => harnessRegistry.available(),');
  });

  test('the shared events name the create event; startSession is not a client-message event (#1129)', () => {
    const start = endpoints.indexOf('let sharedEvents: Partial<AdapterEvents> = {');
    expect(start, 'the shared event object exists').toBeGreaterThan(-1);
    const block = endpoints.slice(start, endpoints.indexOf('\n  };', start));
    // #1749: the handler runs inside the per-request remote-policy scope (RemotePolicyScope).
    expect(block).toContain(
      'onCreateSessionRequest: inPolicyScope(createSessionHandlers_.onCreateSessionRequest),',
    );
    expect(block).not.toContain('...createSessionHandlers_');
  });

  test('only a hub starts a child session daemon for a resume, through the create-session handler (#1129)', () => {
    const block = call('createResumeSessionHandlers({');
    expect(block).toContain('childSessions: serveMode');
    expect(block).toContain('createSessionHandlers_.startSession(');
    // The hub never runs Claude: it is handed no way to, and the old flag is gone.
    expect(block).not.toContain('hubMode');
  });

  test("the current-session resolver gets the daemon's harness", () => {
    expect(call('makeCurrentSessionResolver({')).toContain('\n    harnessId,');
  });

  test('the create-session handlers get the registry', () => {
    expect(call('createCreateSessionHandlers({')).toContain('harnesses: harnessRegistry,');
  });

  test('both live-sessions registrations name the harness', () => {
    expect(cli).toMatch(/await startHubOrDaemonRuntime\(/);
    expect(cli).toMatch(/await startWrapperRuntime\(/);
    const registrations = `${hub}\n${wrapper}`.split('liveSessionsRegistry.register({').slice(1);
    expect(registrations).toHaveLength(2);
    for (const rest of registrations) {
      expect(rest.slice(0, rest.indexOf('});'))).toContain('...liveEntryHarness(),');
    }
  });
});

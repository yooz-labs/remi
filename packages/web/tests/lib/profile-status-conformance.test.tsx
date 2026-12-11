import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  PROFILE_PATH_MARKER,
  PROTOCOL_VERSION,
  createHello,
  generateId,
  now,
} from '@remi/shared';
import type {
  HelloAckMessage,
  ProfileStatusHarness,
  ProtocolMessage,
} from '@remi/shared/protocol.ts';
import { renderToStaticMarkup } from 'react-dom/server';
import { WebSocketAdapter } from '../../../daemon/src/adapters/websocket-adapter.ts';
import { createProfileStatusHandlers } from '../../../daemon/src/cli/handlers/profile-status-events.ts';
import type { ProfileCheckScheduler } from '../../../daemon/src/profiles/check-scheduler.ts';
import { currentProfilesStrict } from '../../../daemon/src/profiles/current-profiles.ts';
import { reserveRange } from '../../../daemon/tests/session/port-test-helpers.ts';
import { ProfilesSection } from '../../src/components/settings/ProfilesSection';
import { ProfileStatusState } from '../../src/lib/profile-status';
import { WebSocketClient } from '../../src/lib/websocket-client.ts';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate() && Date.now() - start < timeoutMs) await wait(10);
  if (!predicate()) throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
}

describe('profile status conformance: daemon handler over WebSocketAdapter to web ProfilesSection', () => {
  let root: string;
  let claudeDir: string;
  let adapter: WebSocketAdapter;
  let client: WebSocketClient;
  let state: ProfileStatusState;
  let connectionId: string | null = null;
  let checkCount = 0;
  let revisions = 0;

  beforeAll(async () => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'remi-profile-status-conformance-')),
    );
    claudeDir = path.join(root, 'claude-work');
    const hiddenDir = path.join(root, 'claude-secret');
    fs.mkdirSync(claudeDir);
    fs.mkdirSync(hiddenDir);
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        permissions: {
          allow: [`Read(${path.join(root, 'private-notes.md')})`],
          ask: ['Bash(git push*)'],
          deny: [`Write(${path.join(root, 'secret-vault')})`],
        },
        hooks: {
          PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo ok' }] }],
        },
      }),
    );

    const configPath = path.join(root, 'config.toml');
    fs.writeFileSync(
      configPath,
      `[profiles.work]
label = "Work"
args = ["--add-dir", "${path.join(root, 'workspace')}"]
remote_visible = true
remote_selectable = true
[profiles.work.claude]
dir = "${claudeDir}"
expects = "subscription"

[profiles.hidden-ops]
label = "Hidden Ops"
remote_visible = false
remote_selectable = false
[profiles.hidden-ops.claude]
dir = "${hiddenDir}"
expects = "subscription"
`,
    );

    const scheduler: ProfileCheckScheduler = {
      async ensureChecked(): Promise<readonly ProfileStatusHarness[]> {
        return [
          {
            harness: 'claude',
            expects: 'subscription',
            login: 'signed_out',
            checkedAt: '2026-12-10T12:00:00.000Z',
          },
        ];
      },
      async check(): Promise<readonly ProfileStatusHarness[]> {
        checkCount += 1;
        return [
          {
            harness: 'claude',
            expects: 'subscription',
            login: 'signed_in',
            checkedAt: '2026-12-10T12:05:00.000Z',
          },
        ];
      },
    };

    const handlers = createProfileStatusHandlers({
      profiles: () => currentProfilesStrict(configPath),
      scheduler,
      send: (target, message) => adapter.sendRaw(target, message),
    });

    const port = await reserveRange(1);
    adapter = new WebSocketAdapter(
      { port },
      {
        onConnect: (id) => {
          connectionId = id;
        },
        onProfileStatusRequest: (id, requestId) => handlers.onProfileStatusRequest(id, requestId),
        onProfileCheckRequest: (id, requestId, profileId) =>
          handlers.onProfileCheckRequest(id, requestId, profileId),
        onProfileSettingsRequest: (id, requestId, profileId) =>
          handlers.onProfileSettingsRequest(id, requestId, profileId),
        onProfileGuideRequest: (id, requestId, request) =>
          handlers.onProfileGuideRequest(id, requestId, request),
      },
    );
    await adapter.start();

    state = new ProfileStatusState(
      (_id, message) => client.send(message),
      () => {
        revisions += 1;
      },
    );

    client = new WebSocketClient(
      { url: `ws://localhost:${port}/ws`, heartbeatInterval: 0, connectionTimeout: 2000 },
      {
        onMessage: (message: ProtocolMessage) => {
          if (message.type === 'profile_status_response') {
            state.receiveStatus('studio:19200', message);
          } else if (message.type === 'profile_settings_response') {
            state.receiveSettings('studio:19200', message);
          } else if (message.type === 'profile_guide_response') {
            state.receiveGuide('studio:19200', message);
          }
        },
      },
    );
    client.connect();
    await waitFor(() => client.isConnected || client.isTransportOpen);
    client.send(createHello(generateId(), '0.0.0-test'));
    await waitFor(() => connectionId !== null);

    const ack: HelloAckMessage = {
      type: 'hello_ack',
      id: generateId(),
      timestamp: now(),
      daemonVersion: '0.9.2-test',
      serverVersion: '0.9.2-test',
      protocolVersion: PROTOCOL_VERSION,
      capabilities: ['session_profiles', 'profile_status'],
      sessionId: null,
      machine: {
        id: 'studio-machine',
        name: 'Studio',
        platform: 'darwin',
        remiVersion: '0.9.2-test',
        harnesses: ['claude'],
        capabilities: ['session_profiles', 'profile_status'],
      },
    };
    state.hello('studio:19200', ack, 'Studio');
    state.setOpen(true);
    await waitFor(() => state.forConnection('studio:19200')?.loaded === true);
  });

  afterAll(async () => {
    client?.disconnect();
    await adapter?.stop();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  test('hides remote_visible = false profiles and renders initial status', () => {
    const html = renderToStaticMarkup(
      <ProfilesSection
        machines={state.views()}
        onCheck={() => {}}
        onRefreshStatus={() => {}}
        onRequestSettings={() => {}}
        onRequestGuide={() => {}}
        now={Date.parse('2026-12-10T12:06:00.000Z')}
      />,
    );
    expect(html).toContain('Default sign-in');
    expect(html).toContain('Work');
    expect(html).toContain('Not signed in');
    expect(html).not.toContain('Hidden Ops');
    expect(html).not.toContain('hidden-ops');
  });

  test('Check updates the rendered row through the real daemon handler', async () => {
    const before = revisions;
    state.check('studio:19200', 'work');
    await waitFor(
      () =>
        revisions > before &&
        state.forConnection('studio:19200')?.pendingChecks['work'] === undefined &&
        state
          .forConnection('studio:19200')
          ?.profiles.find((p) => p.id === 'work')
          ?.harnesses.some((h) => h.login === 'signed_in') === true,
    );
    expect(checkCount).toBe(1);
    const html = renderToStaticMarkup(
      <ProfilesSection
        machines={state.views()}
        onCheck={() => {}}
        onRefreshStatus={() => {}}
        onRequestSettings={() => {}}
        onRequestGuide={() => {}}
        now={Date.parse('2026-12-10T12:06:00.000Z')}
      />,
    );
    expect(html).toContain('Signed in');
    expect(html).toContain('Checked 1 min ago');
  });

  test('read-only settings substitute path markers safely without leaking local paths', async () => {
    state.requestSettings('studio:19200', 'work');
    await waitFor(() => state.forConnection('studio:19200')?.settingsByProfile['work'] !== undefined);

    const html = renderToStaticMarkup(
      <ProfilesSection
        machines={state.views()}
        onCheck={() => {}}
        onRefreshStatus={() => {}}
        onRequestSettings={() => {}}
        onRequestGuide={() => {}}
        now={Date.parse('2026-12-10T12:06:00.000Z')}
        initialExpandedProfiles={{ 'studio:19200:work': true }}
      />,
    );
    expect(html).toContain('a path on Studio');
    expect(html).toContain('Read(a path on Studio)');
    expect(html).toContain('Write(a path on Studio)');
    expect(html).not.toContain(root);
    expect(html).not.toContain(PROFILE_PATH_MARKER);
    expect(html).toContain('PermissionRequest: 1');
  });
});

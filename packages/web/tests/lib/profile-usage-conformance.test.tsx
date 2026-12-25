import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHello, createHelloAck, generateId } from '@remi/shared';
import type { ProtocolMessage } from '@remi/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { WebSocketAdapter } from '../../../daemon/src/adapters/websocket-adapter.ts';
import { createProfileUsageHandlers } from '../../../daemon/src/cli/handlers/profile-usage-events.ts';
import { parseProfiles } from '../../../daemon/src/profiles/profile-config.ts';
import { UsageStore } from '../../../daemon/src/profiles/usage-store.ts';
import { UsageRefresh } from '../../../daemon/src/profiles/usage-refresh.ts';
import { UsageRefreshMailbox } from '../../../daemon/src/profiles/usage-refresh-mailbox.ts';
import { reserveRange } from '../../../daemon/tests/session/port-test-helpers.ts';
import { UsageSection } from '../../src/components/settings/UsageSection';
import { ProfileUsageState } from '../../src/lib/profile-usage';
import { WebSocketClient } from '../../src/lib/websocket-client';

const waitFor = async (predicate: () => boolean) => {
  const end = Date.now() + 3000;
  while (!predicate() && Date.now() < end) await Bun.sleep(10);
  if (!predicate()) throw new Error('fixture timed out');
};
test('real handler replacements and reread pass through WebSocketClient into Usage', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'usage-web-')));
  const store = new UsageStore(root);
  const at = 1_700_000_000_000;
  const resetsAtSeconds = Math.floor(at / 1000) + 3660;
  store.mergeClaude('work', 0, {
    fiveHour: { capturedAt: at, usedPercentage: 20, resetsAt: resetsAtSeconds },
  });
  let profiles = parseProfiles({
    work: {
      label: 'Machine only',
      remote_visible: true,
      remote_selectable: false,
      claude: { expects: 'subscription', dir: path.join(root, 'work') },
    },
    deny: { label: 'Deny', codex: { expects: 'subscription', dir: path.join(root, 'deny') } },
    hidden: {
      label: 'Secret profile',
      remote_visible: false,
      claude: { expects: 'subscription', dir: path.join(root, 'hidden') },
    },
  });
  const refresh = new UsageRefresh(new UsageRefreshMailbox(root), store, () => []);
  let connectionId = '';
  const port = await reserveRange(1);
  const adapter = new WebSocketAdapter(
    { port },
    {
      onConnect: (id) => {
        connectionId = id;
      },
    },
  );
  const handler = createProfileUsageHandlers({
    profiles: () => profiles,
    store: () => store,
    refresh: () => refresh,
    candidates: () => new Map(),
    send: (id, message) => adapter.sendRaw(id, message),
  });
  const requests: ProtocolMessage[] = [];
  const state = new ProfileUsageState(
    (_id, message) => {
      requests.push(message);
      return true;
    },
    () => {},
  );
  const client = new WebSocketClient(
    { url: `ws://localhost:${port}/ws`, heartbeatInterval: 0, connectionTimeout: 2000 },
    {
      onMessage: (message) => {
        if (message.type === 'profile_usage_response' || message.type === 'profile_usage_update')
          state.receive('one', message);
        if (message.type === 'error' && typeof message.details?.['requestId'] === 'string') state.refuse('one', message.details['requestId'], message.code);
      },
    },
  );
  const render = () =>
    renderToStaticMarkup(
      <UsageSection machines={state.views()} now={at + 60000} onRefresh={() => {}} />,
    );
  try {
    await adapter.start();
    client.connect();
    await waitFor(() => client.isConnected || client.isTransportOpen);
    client.send(createHello(generateId(), 'test'));
    await waitFor(() => !!connectionId);
    state.hello(
      'one',
      createHelloAck('test', null, { capabilities: ['profile_usage'] }),
      'Fixture',
    );
    state.setOpen(true);
    handler.onProfileUsageRequest(connectionId, requests[0]!.id, () => true);
    await waitFor(() => render().includes('Machine only'));
    expect(render()).not.toContain('Secret profile');
    expect(render()).toContain('20% of the 5-hour limit used');
    expect(render()).toContain('1 min ago');
    expect(render()).toContain(
      `Resets ${new Date(resetsAtSeconds * 1000).toLocaleString()} (in 1 hr)`,
    );
    expect(render()).not.toContain('no reading since');
    profiles = parseProfiles({ work: { label: 'Machine only', remote_visible: true, claude: { expects: 'subscription', dir: path.join(root, 'work') } }, deny: { label: 'Deny', remote_visible: false, codex: { expects: 'subscription', dir: path.join(root, 'deny') } } });
    state.refresh('one', 'deny');
    await handler.onProfileUsageRefreshRequest(connectionId, requests[1]!.id, 'deny', () => true);
    await waitFor(() => render().includes('Refresh refused'));
    expect(state.views()[0]).toMatchObject({ supported: true, subscribed: true });
    state.refresh('one', 'work');
    const request = requests[2]!;
    await handler.onProfileUsageRefreshRequest(connectionId, request.id, 'work', () => true);
    await waitFor(() => render().includes('latest report'));
    expect(render()).toContain('1 min ago');
    profiles = parseProfiles({
      work: {
        label: 'Machine only',
        remote_visible: false,
        claude: { expects: 'subscription', dir: path.join(root, 'work') },
      },
    });
    handler.tick();
    await waitFor(() => !render().includes('Machine only'));
    expect(render()).not.toContain('Secret profile');
    const unsupported = new ProfileUsageState(
      () => {
        throw new Error('unsupported sent traffic');
      },
      () => {},
    );
    unsupported.hello('old', createHelloAck('old', null), 'Old');
    unsupported.setOpen(true);
    expect(
      renderToStaticMarkup(<UsageSection machines={unsupported.views()} onRefresh={() => {}} />),
    ).toContain('cannot show or refresh profile usage');
    adapter.sendRaw(connectionId, {
      type: 'profile_usage_update',
      id: generateId(),
      timestamp: new Date().toISOString(),
      profiles: [
        {
          id: 'future',
          label: 'Future',
          billing: 'future_billing',
          refreshSource: 'future_source',
          windows: [],
          thresholds: { warn: 90, offer: 95 },
        },
      ],
    } as unknown as ProtocolMessage);
    await waitFor(() => render().includes('Future'));
    expect(render()).toContain('Usage unknown');
    // Unknown refresh outcomes are dropped by the actual shared decoder.
    state.receive('one', { type: 'profile_usage_update', id: generateId(), timestamp: new Date().toISOString(), profiles: [{ id: 'future', label: 'Future', billing: 'unknown', refreshSource: 'codex', windows: [], thresholds: { warn: 90, offer: 95 } }] });
    state.refresh('one', 'future');
    const unknownRefresh = requests.at(-1)!;
    adapter.sendRaw(connectionId, { type: 'profile_usage_response', id: generateId(), timestamp: new Date().toISOString(), requestId: unknownRefresh.id, profiles: [{ id: 'future', label: 'Future', billing: 'unknown', refreshSource: 'codex', windows: [], thresholds: { warn: 90, offer: 95 } }], refresh: { id: 'future', outcome: 'future_outcome' } } as unknown as ProtocolMessage);
    await waitFor(() => render().includes('Could not refresh'));
  } finally {
    handler.forget(connectionId);
    client.disconnect();
    await adapter.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15000);

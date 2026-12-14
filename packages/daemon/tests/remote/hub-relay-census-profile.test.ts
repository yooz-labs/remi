import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { generateId } from '@remi/shared';
import { HubClientTracker } from '../../src/cli/hub-client-tracker.ts';
import { buildVisibleHubQuestionCensus } from '../../src/cli/hub-question-census.ts';
import { parseProfiles } from '../../src/profiles/profile-config.ts';
import { readProfileSidecar } from '../../src/profiles/session-owner.ts';
import { SessionProfilesFile } from '../../src/session/session-profiles-file.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { relayBrowserFixture } from '../helpers/browser-link-service-fixture.ts';

test('filtered tracker broadcasts a census over an encrypted relay peer', async () => {
  const f = await relayBrowserFixture();
  try {
    const root = f.files.directory;
    const store = new SessionStore(join(root, 'census-sessions.json'));
    const profiles = parseProfiles({
      secret: { label: 'Secret', remote_visible: false, claude: { expects: 'subscription' } },
    });
    const id = generateId();
    const startedAt = new Date().toISOString();
    store.save(
      {
        remiSessionId: id,
        claudeSessionId: null,
        projectPath: root,
        port: 19777,
        pid: null,
        startedAt,
        exitedAt: null,
        exitCode: null,
        profile: 'secret',
        profileSnapshot: { revision: 'r' },
      },
      { profile: 'secret', revision: 'r' },
    );
    const entries = [
      {
        sessionId: id,
        pid: process.pid,
        wsPort: 19777,
        hookPort: 0,
        projectPath: root,
        name: 'relay-secret-name',
        startedAt,
        pendingQuestions: [
          { id: 'relay-secret-question', label: 'relay-secret-label', createdAt: startedAt },
        ],
      },
    ];
    const peer = await f.connect();
    const tracker = new HubClientTracker({
      send: (connectionId, message) => {
        f.relay.sendRaw(connectionId, message);
      },
      broadcast: (message) => f.relay.broadcast(message),
      getCensus: () =>
        buildVisibleHubQuestionCensus(entries, {
          profileOfSession: (sessionId) => store.findByRemiSessionId(sessionId),
          profiles: () => profiles,
          sidecar: () => readProfileSidecar(new SessionProfilesFile(root)),
        }),
      getAutostartState: () => 'none',
      hubVersion: 'test',
    });
    tracker.onConnect(generateId(), {
      adapterType: 'relay',
      platformData: { kind: 'relay', code: 'test' },
    });
    let frame = await peer.next();
    while (frame.type !== 'hub_status') frame = await peer.next();
    expect(frame.sessions).toBe(1);
    expect(frame.questions).toEqual([]);
    for (const marker of [id, 'relay-secret-name', 'relay-secret-label', 'relay-secret-question'])
      expect(JSON.stringify(frame)).not.toContain(marker);
  } finally {
    await f.close();
  }
}, 30000);

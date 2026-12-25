import { expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type ProtocolMessage,
  type SessionListResponseMessage,
  createSessionListRequest,
  createSessionListResponse,
} from '@remi/shared';
import { parseProfiles } from '../../src/profiles/profile-config.ts';
import { readProfileSidecar } from '../../src/profiles/session-owner.ts';
import { ClaudeSessionUsage } from '../../src/profiles/session-usage.ts';
import { UsageStore } from '../../src/profiles/usage-store.ts';
import type { HubRelay } from '../../src/remote/hub-relay.ts';
import { SessionProfilesFile } from '../../src/session/session-profiles-file.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { resumedHub } from '../remote/hub-relay-fixture.ts';
import {
  cleanupHub,
  connectAndHello,
  makeIsolatedDirs,
  pollUntil,
  spawnDaemon,
} from './hub-test-utils.ts';

test('real Claude launches share sanitized readings, fence auth changes and reach the live wait observer', async () => {
  const dirs = makeIsolatedDirs();
  const remi = path.join(dirs.home, '.remi');
  const profile = path.join(remi, 'p', 'work', 'claude');
  const bin = path.join(dirs.home, 'bin');
  const secondWork = `${dirs.work}-second`;
  const first = path.join(dirs.home, 'first');
  const second = path.join(dirs.home, 'second');
  for (const dir of [profile, bin, first, second, secondWork])
    fs.mkdirSync(dir, { recursive: true });
  const fake = `#!/bin/sh
if [ "$1 $2 $3" = 'auth status --json' ]; then
  printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'
  exit 0
fi
printf '%s\n' "$@" > "$FAKE_OUTPUT/argv"
while [ ! -e "$FAKE_OUTPUT/release" ]; do
  if [ -e "$FAKE_OUTPUT/sample" ]; then
    rm "$FAKE_OUTPUT/sample"
    cat "$FAKE_OUTPUT/input" | /bin/bash "$REMI_HOME/statusline.sh" > "$FAKE_OUTPUT/status"
    touch "$FAKE_OUTPUT/done"
  fi
  if [ -e "$FAKE_OUTPUT/screen" ]; then
    rm "$FAKE_OUTPUT/screen"
    printf '\\033[35;1HUsage limit reached · limit resets 3:45pm\\r\\nContinuing automatically at 3:45pm · Esc to cancel'
    touch "$FAKE_OUTPUT/drawn"
  fi
  sleep 0.05
done
`;
  fs.writeFileSync(path.join(bin, 'claude'), fake, { mode: 0o700 });
  fs.writeFileSync(
    path.join(remi, 'config.toml'),
    '[daemon.panes]\nterminal_view = true\n[profiles.work]\nlabel="Work"\n[profiles.work.claude]\nexpects="subscription"\n',
  );
  const env = { PATH: `${bin}:/usr/bin:/bin`, REMI_HOME: remi };
  const children: Array<Awaited<ReturnType<typeof spawnDaemon>> & { home: string; work: string }> =
    [];
  const stores = new UsageStore(remi);
  const read = () => stores.read('work');
  const stops: Array<() => unknown> = [];
  const sample = async (directory: string, percent: number) => {
    fs.rmSync(path.join(directory, 'done'), { force: true });
    fs.writeFileSync(
      path.join(directory, 'input'),
      JSON.stringify({
        model: { display_name: 'fake' },
        private_field: 'private_marker_payload',
        rate_limits: {
          five_hour: { used_percentage: percent, resets_at: 1800000000 },
          spend_limit: { used_percentage: 90 },
        },
      }),
    );
    fs.writeFileSync(path.join(directory, 'sample'), '');
    await pollUntil(() => fs.existsSync(path.join(directory, 'done')), 10000, 'fake status line');
  };
  try {
    const a = await spawnDaemon(dirs.home, dirs.work, { ...env, FAKE_OUTPUT: first }, [
      '--remi-profile',
      'work',
    ]);
    children.push({ ...a, ...dirs });
    // Capture admission precedes the Claude launch. Let this daemon finish
    // initializing the shared terminal namespace before starting its sibling:
    // concurrent first opens can leave the observed session without a capture.
    await pollUntil(() => fs.existsSync(path.join(first, 'argv')), 15000, 'first fake session');
    const firstRecords = JSON.parse(
      fs.readFileSync(path.join(remi, 'sessions.json'), 'utf8'),
    ).sessions;
    const firstSession = firstRecords.find(
      (item: { projectPath: string }) => item.projectPath === dirs.work,
    );
    if (!firstSession) throw new Error('missing first session');
    const reservations = JSON.parse(
      fs.readFileSync(path.join(remi, 'terminal-view', 'reservations.json'), 'utf8'),
    ).records;
    expect(
      reservations.some(
        (item: { kind: string; session: string }) =>
          item.kind === 'model' && item.session === firstSession.remiSessionId,
      ),
    ).toBe(true);
    const b = await spawnDaemon(dirs.home, secondWork, { ...env, FAKE_OUTPUT: second }, [
      '--remi-profile',
      'work',
    ]);
    children.push({ ...b, home: dirs.home, work: secondWork });
    await pollUntil(
      () => fs.existsSync(path.join(first, 'argv')) && fs.existsSync(path.join(second, 'argv')),
      15000,
      'both fake sessions',
    );
    const records = JSON.parse(fs.readFileSync(path.join(remi, 'sessions.json'), 'utf8')).sessions;
    const main = records.find((item: { projectPath: string }) => item.projectPath === dirs.work);
    if (!main) throw new Error('missing main session');
    const sibling = records.find(
      (item: { projectPath: string }) => item.projectPath === secondWork,
    );
    if (!sibling) throw new Error('missing sibling session');
    const claudeId = main.claudeSessionId as string;
    const remiId = main.remiSessionId as string;
    const entries = fs
      .readdirSync(path.join(remi, 'live-sessions'))
      .map((name) => JSON.parse(fs.readFileSync(path.join(remi, 'live-sessions', name), 'utf8')));
    const entry = entries.find((item: { sessionId: string }) => item.sessionId === remiId);
    if (!entry || entry.hookPort <= 18790 || (entry.hookPort >= 18765 && entry.hookPort <= 18769))
      throw new Error('no safe fixture hook port');
    const project = path.join(profile, 'projects', fs.realpathSync(dirs.work).replaceAll('/', '-'));
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, `${claudeId}.jsonl`), '');
    const post = async (id: string, event: string, extra: Record<string, unknown> = {}) => {
      const response = await fetch(`http://127.0.0.1:${entry.hookPort}/hooks`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          hook_event_name: event,
          session_id: id,
          cwd: dirs.work,
          permission_mode: 'default',
          transcript_path: path.join(project, `${id}.jsonl`),
          ...extra,
        }),
      });
      expect(response.ok).toBe(true);
      await response.text();
    };
    await post(claudeId, 'UserPromptSubmit', {
      prompt_id: crypto.randomUUID(),
      prompt: 'synthetic',
    });
    await sample(first, 10);
    await sample(second, 10);
    await pollUntil(
      () => read().claude?.fiveHour?.usedPercentage === 10,
      10000,
      'shared observation',
    );
    const before = read().claude?.fiveHour;
    await post(crypto.randomUUID(), 'Notification', {
      notification_type: 'auth_success',
      message: '',
    });
    await post(claudeId, 'Notification', {
      notification_type: 'auth_success',
      message: '',
      agent_id: 'fake-subagent',
    });
    expect(read().claudeGeneration).toBe(0);
    await post(claudeId, 'StopFailure', { error: 'rate_limit' });
    const waitFile = path.join(remi, 'profile-usage', 'sessions', remiId, 'wait.json');
    expect(fs.existsSync(waitFile)).toBe(false);

    // One client on the daemon itself, one through a relay hub.
    const direct = await connectAndHello(a.port);
    stops.push(() => direct.ws.close());
    const profiles = parseProfiles({
      work: { label: 'Work', claude: { expects: 'subscription' } },
    });
    const holder: { relay?: HubRelay } = {};
    const hub = await resumedHub(
      {
        registry: new SessionRegistryFile(path.join(remi, 'live-sessions')),
        remotePolicy: {
          sessionStore: new SessionStore(path.join(remi, 'sessions.json')),
          snapshot: () => ({
            profiles,
            sidecar: readProfileSidecar(new SessionProfilesFile(remi)),
          }),
          run: (action) => action(),
        },
      },
      {
        // The daemon admits a local client by this key.
        prepareDirectory: (dir) =>
          fs.copyFileSync(path.join(remi, 'capability.key'), path.join(dir, 'capability.key')),
        events: {
          onSessionListRequest: (cid, id) => {
            holder.relay?.sendRaw(cid, createSessionListResponse([], id));
          },
        },
      },
    );
    holder.relay = hub.relay;
    stops.push(hub.cleanup);
    const relayed: ProtocolMessage[] = [];
    void (async () => {
      for (;;) {
        const message = await hub.receive();
        if (message) relayed.push(message);
      }
    })().catch(() => {});
    await hub.send(createSessionListRequest());
    const waits = (messages: ProtocolMessage[]) =>
      messages
        .filter(
          (message): message is SessionListResponseMessage =>
            message.type === 'session_list_response',
        )
        .map((list) => !!list.sessions.find((item) => item.sessionId === remiId)?.limitWait);
    await pollUntil(() => waits(relayed).length > 0, 10000, 'first relayed list');
    const listsBefore = waits(direct.received).length;
    const told = async (waiting: boolean) => {
      for (const messages of [direct.received, relayed])
        await pollUntil(
          () => waits(messages).at(-1) === waiting,
          10000,
          `a list, waiting ${waiting}`,
        );
    };

    fs.writeFileSync(path.join(first, 'screen'), '');
    await pollUntil(() => fs.existsSync(waitFile), 10000, 'live wait entry');
    await told(true);
    expect(fs.readFileSync(waitFile, 'utf8')).not.toContain('Usage limit');
    for (const event of [
      'quota_auto_resume_fired',
      'quota_auto_resume_stale',
      'quota_auto_resume_disabled',
    ]) {
      await post(claudeId, 'Notification', { notification_type: event, message: '' });
      await pollUntil(() => !fs.existsSync(waitFile), 5000, 'wait clear');
      await told(false);
      await Bun.sleep(1200);
      expect(fs.existsSync(waitFile)).toBe(false);
      fs.writeFileSync(path.join(first, 'screen'), '');
      await pollUntil(() => fs.existsSync(waitFile), 10000, 'wait re-entry on new revision');
      await told(true);
    }
    // The observer runs each second, but only a change is told. The daemon's news of its sibling is
    // another list, and can come at any time.
    const lists = waits(direct.received).slice(listsBefore);
    const changes = lists.filter((waiting, i) => waiting !== lists[i - 1]).join();
    expect(changes).toBe('true,false,true,false,true,false,true');
    expect(lists.length).toBeLessThanOrEqual(8);

    await post(claudeId, 'Notification', { notification_type: 'auth_success', message: '' });
    expect(read().claude).toBeUndefined();
    expect(read().claudeGeneration).toBe(1);
    // A restarted status-line writer can lose its local marker and stamp the
    // same stale value after the cutoff. The session's baseline still fences it.
    const siblingDirectory = path.join(remi, 'profile-usage', 'sessions', sibling.remiSessionId);
    for (const name of fs.readdirSync(siblingDirectory)) {
      if (name.startsWith('.five_')) fs.rmdirSync(path.join(siblingDirectory, name));
    }
    await sample(second, 10);
    await Bun.sleep(1300);
    expect(read().claude).toBeUndefined();
    await sample(first, 30);
    await post(claudeId, 'Stop', { stop_hook_active: false });
    await pollUntil(
      () => read().claude?.fiveHour?.usedPercentage === 30,
      10000,
      'fresh observation',
    );
    expect(read().claude?.fiveHour?.capturedAt).toBeGreaterThan(before?.capturedAt ?? 0);

    const rotatedId = crypto.randomUUID();
    fs.writeFileSync(path.join(project, `${rotatedId}.jsonl`), '');
    await post(claudeId, 'SessionEnd', { reason: 'clear' });
    await post(rotatedId, 'UserPromptSubmit', {
      prompt_id: crypto.randomUUID(),
      prompt: 'synthetic',
    });
    await pollUntil(
      () => {
        const sessions = JSON.parse(
          fs.readFileSync(path.join(remi, 'sessions.json'), 'utf8'),
        ).sessions;
        return sessions.some(
          (item: { remiSessionId: string; claudeSessionId: string }) =>
            item.remiSessionId === remiId && item.claudeSessionId === rotatedId,
        );
      },
      10000,
      'rotated binding',
    );
    await told(false);
    await sample(first, 35);
    await post(rotatedId, 'Stop', { stop_hook_active: false });
    await pollUntil(
      () => read().claude?.fiveHour?.usedPercentage === 35,
      10000,
      'usage after rotation',
    );

    const replacement = new ClaudeSessionUsage(remi, 'work', remiId, stores);
    await sample(first, 40);
    await Bun.sleep(1200);
    expect(read().claude?.fiveHour?.usedPercentage).toBe(35);
    replacement.close();
    const usageText = fs.readFileSync(
      path.join(remi, 'profile-usage', 'snapshots', 'work.json'),
      'utf8',
    );
    expect(usageText).not.toContain('private_marker');
    if (fs.existsSync(path.join(remi, 'remi.log')))
      expect(fs.readFileSync(path.join(remi, 'remi.log'), 'utf8')).not.toContain('private_marker');
  } finally {
    for (const stop of stops.reverse()) await stop();
    for (const dir of [first, second]) fs.writeFileSync(path.join(dir, 'release'), '');
    for (const child of children) {
      child.proc.kill('SIGTERM');
      await child.proc.exited;
    }
    if (children[0]) await cleanupHub(children[0]);
    fs.rmSync(secondWork, { recursive: true, force: true });
  }
}, 60000);

test('a symlinked remi-home ancestor disables recording with a specific diagnostic', async () => {
  const dirs = makeIsolatedDirs();
  const actual = path.join(dirs.home, 'actual');
  const link = path.join(dirs.home, 'link');
  const remi = path.join(actual, 'remi');
  const bin = path.join(dirs.home, 'bin');
  fs.mkdirSync(remi, { recursive: true });
  fs.mkdirSync(bin);
  fs.symlinkSync(actual, link);
  fs.writeFileSync(
    path.join(bin, 'claude'),
    '#!/bin/sh\ntouch "$HOME/started"\nwhile [ ! -e "$HOME/release" ]; do sleep 0.05; done\n',
    { mode: 0o700 },
  );
  const child = await spawnDaemon(dirs.home, dirs.work, {
    REMI_HOME: path.join(link, 'remi'),
    PATH: `${bin}:/usr/bin:/bin`,
  });
  const stderr = new Response(child.proc.stderr).text();
  try {
    await pollUntil(
      () => fs.existsSync(path.join(dirs.home, 'started')),
      15000,
      'fake Claude start',
    );
    expect(fs.existsSync(path.join(remi, 'profile-usage'))).toBe(false);
  } finally {
    fs.writeFileSync(path.join(dirs.home, 'release'), '');
    child.proc.kill('SIGTERM');
    await child.proc.exited;
    await cleanupHub({ ...child, ...dirs });
  }
  const contents = await stderr;
  expect(
    contents.match(/Usage recording disabled: remi home has a symlinked ancestor/g),
  ).toHaveLength(1);
  expect(contents).not.toContain('Usage observation unavailable');
}, 30000);

import { afterEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type HelloAckMessage,
  type ProtocolMessage,
  createProfileCheckRequest,
  createProfileGuideRequest,
  createProfileSettingsRequest,
  createProfileStatusRequest,
  serialize,
} from '@remi/shared';
import { DEFAULT_CONFIG } from '../../src/config/config.ts';
import { installFakeAgents } from '../helpers/fake-agent-clis.ts';
import { reserveRange } from '../session/port-test-helpers.ts';
import {
  CLI_TS,
  cleanupHub,
  makeIsolatedDirs,
  pollUntil,
  spawnDaemon,
  spawnHub,
} from './hub-test-utils.ts';
import { connectAndHelloRaw } from './profile-frame-helpers.ts';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn();
});

test('hub exposes profile_status without leaking markers while session daemon refuses with UNKNOWN_MESSAGE', async () => {
  const dirs = makeIsolatedDirs();
  const remi = path.join(dirs.home, '.remi');
  const markerProfileDir = path.join(dirs.home, 'P2C-MARKER-DIR', 'claude');
  fs.mkdirSync(remi, { recursive: true });
  fs.mkdirSync(markerProfileDir, { recursive: true });

  const agents = installFakeAgents(dirs.home);
  const binDir = path.dirname(agents.env['SHELL'] as string);
  fs.writeFileSync(
    path.join(binDir, 'claude'),
    `#!/bin/sh
if [ "$1 $2 $3" = 'auth status --json' ]; then
  printf '%s' '{"loggedIn":true,"authMethod":"api_key_helper","apiKeySource":"apiKeyHelper","email":"p2c-marker@example.invalid","orgName":"P2C-MARKER-ORG"}'
  exit 0
fi
d="$FAKE_CLAUDE_DIR"
printf '%s\\n' "$@" > "$d/argv"
i=0
while [ ! -e "$d/release" ] && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i + 1)); done
`,
    { mode: 0o700 },
  );

  fs.writeFileSync(
    path.join(markerProfileDir, 'settings.json'),
    JSON.stringify({
      env: { SECRET_SETTING: 'P2C-MARKER-SETENV' },
      apiKeyHelper: 'P2C-MARKER-HELPER',
      permissions: { allow: ['Read(/private/tmp/P2C-MARKER-RULE/x)'] },
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'P2C-MARKER-HOOK' }] }],
      },
    }),
  );

  fs.writeFileSync(
    path.join(remi, 'config.toml'),
    `[profiles.work]
label = "Work"
remote_selectable = true
args = ["--add-dir=/private/tmp/P2C-MARKER-DIR/arg"]
env = { WORK_ENV = "P2C-MARKER-ENV" }
[profiles.work.claude]
dir = ${JSON.stringify(markerProfileDir)}
expects = "subscription"
`,
  );

  const hubPort = await reserveRange(20, 50, DEFAULT_CONFIG.daemon.bind);
  const hub = await spawnHub(dirs, { ...agents.env, REMI_PORT: String(hubPort) }, CLI_TS, hubPort);
  let hubCleaned = false;
  cleanups.push(async () => {
    if (!hubCleaned) await cleanupHub(hub);
  });

  // (a1) Hub advertises profile_status + session_profiles
  const hubConn = await connectAndHelloRaw(hub.port);
  cleanups.push(() => hubConn.ws.close());
  const hubAck = hubConn.received.find((m): m is HelloAckMessage => m.type === 'hello_ack');
  expect(hubAck?.capabilities).toContain('profile_status');
  expect(hubAck?.capabilities).toContain('session_profiles');

  // (a2) Session daemon lists session_profiles and profile_usage without profile_status and refuses requests
  const daemonDirs = makeIsolatedDirs();
  const daemonAgents = installFakeAgents(daemonDirs.home);
  const daemon = await spawnDaemon(daemonDirs.home, daemonDirs.work, daemonAgents.env);
  cleanups.push(async () => {
    try {
      daemon.proc.kill('SIGKILL');
      await daemon.proc.exited;
    } catch {}
    fs.rmSync(daemonDirs.home, { recursive: true, force: true });
    fs.rmSync(daemonDirs.work, { recursive: true, force: true });
  });
  await pollUntil(
    () =>
      daemon.proc.exitCode !== null ||
      fs.existsSync(path.join(daemonDirs.home, '.remi', `status-${daemon.port}.json`)),
    10_000,
    'session daemon status file',
  );
  const daemonConn = await connectAndHelloRaw(daemon.port);
  cleanups.push(() => daemonConn.ws.close());
  const daemonAck = daemonConn.received.find((m): m is HelloAckMessage => m.type === 'hello_ack');
  expect(daemonAck?.capabilities).toContain('session_profiles');
  expect(daemonAck?.capabilities).toContain('profile_usage');
  expect(daemonAck?.capabilities).not.toContain('profile_status');

  const daemonRequests = [
    createProfileStatusRequest(),
    createProfileCheckRequest('work'),
    createProfileSettingsRequest('work'),
    createProfileGuideRequest({ action: 'list' }),
  ];
  for (const req of daemonRequests) {
    daemonConn.ws.send(serialize(req));
  }
  await pollUntil(
    () =>
      daemonRequests.every((req) =>
        daemonConn.received.some(
          (m) => m.type === 'error' && m.code === 'UNKNOWN_MESSAGE' && m.message.includes(req.type),
        ),
      ),
    5_000,
    'UNKNOWN_MESSAGE on session daemon',
  );

  // (b) Marker scan across status, check, settings, and guide responses on hub
  const statusReq = createProfileStatusRequest();
  hubConn.ws.send(serialize(statusReq));
  await pollUntil(
    () =>
      hubConn.received.some(
        (m) => m.type === 'profile_status_response' && m.requestId === statusReq.id,
      ),
    10_000,
    'hub profile_status_response',
  );

  const checkReq = createProfileCheckRequest('work');
  hubConn.ws.send(serialize(checkReq));
  await pollUntil(
    () =>
      hubConn.received.some(
        (m) => m.type === 'profile_status_response' && m.requestId === checkReq.id,
      ),
    10_000,
    'hub check response',
  );

  const settingsReq = createProfileSettingsRequest('work');
  hubConn.ws.send(serialize(settingsReq));
  await pollUntil(
    () =>
      hubConn.received.some(
        (m) => m.type === 'profile_settings_response' && m.requestId === settingsReq.id,
      ),
    10_000,
    'hub profile_settings_response',
  );

  const guideReq = createProfileGuideRequest({ action: 'list' });
  hubConn.ws.send(serialize(guideReq));
  await pollUntil(
    () =>
      hubConn.received.some(
        (m) => m.type === 'profile_guide_response' && m.requestId === guideReq.id,
      ),
    10_000,
    'hub profile_guide_response',
  );

  const settingsRes = hubConn.received.find(
    (m): m is Extract<ProtocolMessage, { type: 'profile_settings_response' }> =>
      m.type === 'profile_settings_response' && m.requestId === settingsReq.id,
  );
  expect(settingsRes?.args).toEqual(['--add-dir=<path>']);
  expect(settingsRes?.rules?.claude).toEqual({
    allow: ['Read(<path>)'],
    ask: [],
    deny: [],
    hookCounts: { PreToolUse: 1 },
  });

  const markers = [
    'P2C-MARKER-DIR',
    'P2C-MARKER-ENV',
    'P2C-MARKER-SETENV',
    'P2C-MARKER-HELPER',
    'P2C-MARKER-HOOK',
    'P2C-MARKER-RULE',
    'p2c-marker@example.invalid',
    'P2C-MARKER-ORG',
    remi,
    dirs.home,
  ];
  for (const frame of hubConn.raw) {
    for (const marker of markers) {
      expect(frame).not.toContain(marker);
    }
  }

  hubConn.ws.close();
  hub.proc.kill('SIGKILL');
  await hub.proc.exited;
  const [stdoutText, stderrText] = await Promise.all([
    typeof hub.proc.stdout === 'object'
      ? new Response(hub.proc.stdout).text()
      : Promise.resolve(''),
    typeof hub.proc.stderr === 'object'
      ? new Response(hub.proc.stderr).text()
      : Promise.resolve(''),
  ]);
  let logText = '';
  const logsDir = path.join(remi, 'logs');
  if (fs.existsSync(logsDir)) {
    for (const entry of fs.readdirSync(logsDir)) {
      const full = path.join(logsDir, entry);
      if (fs.statSync(full).isFile()) logText += fs.readFileSync(full, 'utf8');
    }
  }
  for (const text of [stdoutText, stderrText, logText]) {
    expect(text).not.toContain('p2c-marker@example.invalid');
    expect(text).not.toContain('P2C-MARKER-HELPER');
  }
  hubCleaned = true;
  await cleanupHub(hub);
}, 30_000);

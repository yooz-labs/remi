import { afterEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  type ProtocolMessage,
  createProfileCheckRequest,
  createProfileStatusRequest,
  generateId,
} from '@remi/shared';
import { createProfileStatusHandlers } from '../../../src/cli/handlers/profile-status-events.ts';
import { parseConfigText } from '../../../src/config/config.ts';
import { createCheckScheduler } from '../../../src/profiles/check-scheduler.ts';
import { currentProfilesStrict } from '../../../src/profiles/current-profiles.ts';

function setupFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-status-events-'));
  const bin = path.join(root, 'bin');
  const remi = path.join(root, 'remi');
  const probeLog = path.join(root, 'probes.log');
  fs.mkdirSync(bin);
  fs.mkdirSync(remi);
  const dirs = {
    signedIn: path.join(root, 'signed-in'),
    signedOut: path.join(root, 'signed-out'),
    helper: path.join(root, 'helper'),
    timeout: path.join(root, 'timeout'),
    hidden: path.join(root, 'hidden'),
    codexIn: path.join(root, 'codex-in'),
    codexOut: path.join(root, 'codex-out'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir);
  fs.writeFileSync(
    path.join(dirs.helper, 'settings.json'),
    JSON.stringify({ apiKeyHelper: 'secret-helper' }),
  );

  const claudeScript = `#!/bin/sh
printf '%s\\n' "claude:$CLAUDE_CONFIG_DIR" >> "$FAKE_PROBE_LOG"
case "$CLAUDE_CONFIG_DIR" in
  */signed-in) printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"marker@example.invalid","orgName":"MarkerOrg"}' ;;
  */signed-out) printf '%s' '{"loggedIn":false}' ;;
  */helper) printf '%s' '{"loggedIn":true,"authMethod":"api_key_helper","apiKeySource":"apiKeyHelper","email":"marker@example.invalid"}' ;;
  */timeout) sleep 3; printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}' ;;
  *) printf '%s' '{"loggedIn":false}' ;;
esac
`;
  const codexScript = `#!/bin/sh
printf '%s\\n' "codex:$CODEX_HOME" >> "$FAKE_PROBE_LOG"
case "$CODEX_HOME" in
  */codex-in) exit 0 ;;
  *) exit 1 ;;
esac
`;
  fs.writeFileSync(path.join(bin, 'claude'), claudeScript, { mode: 0o700 });
  fs.writeFileSync(path.join(bin, 'codex'), codexScript, { mode: 0o700 });

  return {
    root,
    bin,
    remi,
    probeLog,
    configPath: path.join(remi, 'config.toml'),
    dirs,
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

describe('createProfileStatusHandlers', () => {
  test('reports all login states, hides facts/noDirectory, and enforces A8 unknown expects with zero probes', async () => {
    const f = setupFixture();
    const savedPath = process.env['PATH'];
    const savedLog = process.env['FAKE_PROBE_LOG'];
    process.env['PATH'] = `${f.bin}:/usr/bin:/bin`;
    process.env['FAKE_PROBE_LOG'] = f.probeLog;
    cleanups.push(() => {
      if (savedPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
      else process.env['PATH'] = savedPath;
      if (savedLog === undefined) Reflect.deleteProperty(process.env, 'FAKE_PROBE_LOG');
      else process.env['FAKE_PROBE_LOG'] = savedLog;
      fs.rmSync(f.root, { recursive: true, force: true });
    });

    const missingCodexBin = path.join(f.root, 'bin-no-codex');
    fs.mkdirSync(missingCodexBin);
    fs.copyFileSync(path.join(f.bin, 'claude'), path.join(missingCodexBin, 'claude'));
    fs.chmodSync(path.join(missingCodexBin, 'claude'), 0o700);
    process.env['PATH'] = `${missingCodexBin}:/usr/bin:/bin`;

    fs.writeFileSync(
      f.configPath,
      `[profiles]
default = "signed"
check_timeout_seconds = 1
[profiles.signed]
label = "Signed"
remote_selectable = true
[profiles.signed.claude]
dir = ${JSON.stringify(f.dirs.signedIn)}
expects = "subscription"
[profiles.out]
label = "SignedOut"
[profiles.out.claude]
dir = ${JSON.stringify(f.dirs.signedOut)}
expects = "subscription"
[profiles.helper]
label = "Helper"
[profiles.helper.claude]
dir = ${JSON.stringify(f.dirs.helper)}
expects = "subscription"
[profiles.missing]
label = "MissingCodex"
[profiles.missing.codex]
dir = ${JSON.stringify(f.dirs.codexIn)}
expects = "subscription"
[profiles.slow]
label = "Slow"
[profiles.slow.claude]
dir = ${JSON.stringify(f.dirs.timeout)}
expects = "subscription"
[profiles.gateway]
label = "Gateway"
[profiles.gateway.claude]
dir = ${JSON.stringify(path.join(f.root, 'uncreated-gateway-dir'))}
expects = "gateway_key"
[profiles.secret]
label = "Secret"
remote_visible = false
[profiles.secret.claude]
dir = ${JSON.stringify(f.dirs.hidden)}
expects = "subscription"
`,
    );

    const replies: ProtocolMessage[] = [];
    const logs: string[] = [];
    const handlers = createProfileStatusHandlers({
      profiles: () => currentProfilesStrict(f.configPath),
      scheduler: createCheckScheduler({ log: (line) => logs.push(line) }),
      send: (_id, message) => {
        replies.push(message);
        return true;
      },
      log: (line) => logs.push(line),
    });

    const connId = generateId();
    const statusReq = createProfileStatusRequest();
    await handlers.onProfileStatusRequest(connId, statusReq.id);

    const statusRes = replies.find((m) => m.type === 'profile_status_response');
    expect(statusRes?.type).toBe('profile_status_response');
    if (statusRes?.type !== 'profile_status_response') throw new Error('expected status response');

    expect(statusRes.profiles[0]).toEqual({
      id: 'default',
      label: 'Default sign-in',
      isDefault: false,
      selectable: true,
      harnesses: [],
    });
    expect(statusRes.profiles.some((p) => p.id === 'secret')).toBe(false);

    const byId = Object.fromEntries(statusRes.profiles.map((p) => [p.id, p]));
    expect(byId['signed']).toMatchObject({ isDefault: true, selectable: true });
    expect(byId['signed']?.harnesses[0]).toMatchObject({
      harness: 'claude',
      expects: 'subscription',
      login: 'signed_in',
    });
    expect(byId['out']?.harnesses[0]).toMatchObject({
      harness: 'claude',
      expects: 'subscription',
      login: 'signed_out',
    });
    expect(byId['helper']?.harnesses[0]).toMatchObject({
      harness: 'claude',
      expects: 'subscription',
      login: 'not_own_login',
      source: 'apiKeyHelper',
    });
    expect(byId['missing']?.harnesses[0]).toMatchObject({
      harness: 'codex',
      expects: 'subscription',
      login: 'unknown',
      reason: 'harness_missing',
    });
    expect(byId['slow']?.harnesses[0]).toMatchObject({
      harness: 'claude',
      expects: 'subscription',
      login: 'unknown',
      reason: 'timeout',
    });
    expect(byId['gateway']?.harnesses[0]).toMatchObject({
      harness: 'claude',
      expects: 'gateway_key',
      login: 'unknown',
      reason: 'not_checked',
    });
    for (const entry of statusRes.profiles) {
      for (const h of entry.harnesses) {
        expect(h).not.toHaveProperty('facts');
        expect(h).not.toHaveProperty('noDirectory');
      }
    }
    const wire = JSON.stringify(statusRes);
    expect(wire).not.toContain('marker@example.invalid');
    expect(wire).not.toContain('MarkerOrg');
    expect(wire).not.toContain('Secret');

    // A8 profile check must never invoke a probe.
    const probesBefore = fs.readFileSync(f.probeLog, 'utf8');
    expect(probesBefore).not.toContain('uncreated-gateway-dir');
    expect(probesBefore).not.toContain(f.dirs.hidden);
    const a8Check = createProfileCheckRequest('gateway');
    await handlers.onProfileCheckRequest(connId, a8Check.id, a8Check.profileId);
    expect(fs.readFileSync(f.probeLog, 'utf8')).toBe(probesBefore);

    // Hidden and missing profiles refuse with unknown_profile.
    const hiddenCheck = createProfileCheckRequest('secret');
    await handlers.onProfileCheckRequest(connId, hiddenCheck.id, hiddenCheck.profileId);
    const hiddenRes = replies.find(
      (m) => m.type === 'profile_status_response' && m.requestId === hiddenCheck.id,
    );
    expect(hiddenRes).toMatchObject({ refused: 'unknown_profile', profiles: [] });

    const missingCheck = createProfileCheckRequest('absent');
    await handlers.onProfileCheckRequest(connId, missingCheck.id, missingCheck.profileId);
    expect(
      replies.find((m) => m.type === 'profile_status_response' && m.requestId === missingCheck.id),
    ).toMatchObject({ refused: 'unknown_profile', profiles: [] });
  });

  test('shares one check inside checkIntervalSeconds and reruns after the interval', async () => {
    const f = setupFixture();
    const savedPath = process.env['PATH'];
    const savedLog = process.env['FAKE_PROBE_LOG'];
    process.env['PATH'] = `${f.bin}:/usr/bin:/bin`;
    process.env['FAKE_PROBE_LOG'] = f.probeLog;
    cleanups.push(() => {
      if (savedPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
      else process.env['PATH'] = savedPath;
      if (savedLog === undefined) Reflect.deleteProperty(process.env, 'FAKE_PROBE_LOG');
      else process.env['FAKE_PROBE_LOG'] = savedLog;
      fs.rmSync(f.root, { recursive: true, force: true });
    });

    let nowMs = 1_700_000_000_000;
    fs.writeFileSync(
      f.configPath,
      `[profiles]
check_interval_seconds = 10
[profiles.work]
label = "Work"
[profiles.work.claude]
dir = ${JSON.stringify(f.dirs.signedIn)}
expects = "subscription"
[profiles.work.codex]
dir = ${JSON.stringify(f.dirs.codexIn)}
expects = "subscription"
`,
    );

    const replies: ProtocolMessage[] = [];
    const handlers = createProfileStatusHandlers({
      profiles: () => currentProfilesStrict(f.configPath),
      scheduler: createCheckScheduler({ now: () => nowMs, monotonicNow: () => nowMs }),
      send: (_id, msg) => {
        replies.push(msg);
        return true;
      },
    });
    const connId = generateId();

    const r1 = createProfileCheckRequest('work');
    const r2 = createProfileCheckRequest('work');
    await Promise.all([
      handlers.onProfileCheckRequest(connId, r1.id, 'work'),
      handlers.onProfileCheckRequest(connId, r2.id, 'work'),
    ]);
    const probes1 = fs.readFileSync(f.probeLog, 'utf8').trim().split('\n');
    expect(probes1).toHaveLength(2); // 1 claude + 1 codex from one check run

    // Inside interval: returns cached result without spawning probes.
    nowMs += 5_000;
    const r3 = createProfileCheckRequest('work');
    await handlers.onProfileCheckRequest(connId, r3.id, 'work');
    expect(fs.readFileSync(f.probeLog, 'utf8').trim().split('\n')).toHaveLength(2);

    const byReq = (id: string) =>
      replies.find((m) => m.type === 'profile_status_response' && m.requestId === id);
    const res1 = byReq(r1.id);
    const res2 = byReq(r2.id);
    const res3 = byReq(r3.id);
    if (
      res1?.type !== 'profile_status_response' ||
      res2?.type !== 'profile_status_response' ||
      res3?.type !== 'profile_status_response'
    ) {
      throw new Error('missing check responses');
    }
    expect(res1.profiles[0]?.harnesses[0]?.checkedAt).toBe(
      res3.profiles[0]?.harnesses[0]?.checkedAt,
    );
    expect(res2.profiles[0]?.harnesses[0]?.checkedAt).toBe(
      res1.profiles[0]?.harnesses[0]?.checkedAt,
    );

    // profile_status_request never rechecks a profile already checked under the same revision.
    nowMs += 20_000;
    const statusReq = createProfileStatusRequest();
    await handlers.onProfileStatusRequest(connId, statusReq.id);
    expect(fs.readFileSync(f.probeLog, 'utf8').trim().split('\n')).toHaveLength(2);

    // A third check after the interval starts a new probe.
    const r4 = createProfileCheckRequest('work');
    await handlers.onProfileCheckRequest(connId, r4.id, 'work');
    expect(fs.readFileSync(f.probeLog, 'utf8').trim().split('\n')).toHaveLength(4);
  });

  test('isDefault follows [profiles] default and hub REMI_PROFILE without marking hidden defaults', async () => {
    const f = setupFixture();
    const savedPath = process.env['PATH'];
    process.env['PATH'] = `${f.bin}:/usr/bin:/bin`;
    cleanups.push(() => {
      if (savedPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
      else process.env['PATH'] = savedPath;
      fs.rmSync(f.root, { recursive: true, force: true });
    });

    const parsed = parseConfigText(`[profiles]
default = "work"
[profiles.work]
label = "Work"
[profiles.work.claude]
dir = ${JSON.stringify(f.dirs.signedIn)}
expects = "gateway_key"
[profiles.other]
label = "Other"
[profiles.other.claude]
dir = ${JSON.stringify(f.dirs.signedOut)}
expects = "gateway_key"
[profiles.hidden]
label = "Hidden"
remote_visible = false
[profiles.hidden.claude]
dir = ${JSON.stringify(f.dirs.hidden)}
expects = "gateway_key"
`).config.profiles;

    const askStatus = async (
      profiles: ReturnType<typeof parseConfigText>['config']['profiles'],
      remiProfileEnv?: string,
    ) => {
      const replies: ProtocolMessage[] = [];
      const h = createProfileStatusHandlers({
        profiles: () => profiles,
        remiProfileEnv,
        send: (_id, m) => {
          replies.push(m);
          return true;
        },
      });
      await h.onProfileStatusRequest(generateId(), generateId());
      const res = replies[0];
      if (res?.type !== 'profile_status_response') throw new Error('expected status response');
      return res.profiles;
    };

    const machineDefaultList = await askStatus(parsed);
    expect(machineDefaultList.filter((p) => p.isDefault).map((p) => p.id)).toEqual(['work']);

    const envOverrideList = await askStatus(parsed, 'other');
    expect(envOverrideList.filter((p) => p.isDefault).map((p) => p.id)).toEqual(['other']);

    const hiddenEnvList = await askStatus(parsed, 'hidden');
    expect(hiddenEnvList.filter((p) => p.isDefault)).toEqual([]);

    const builtinDefaultProfiles = parseConfigText(`[profiles.work]
label = "Work"
[profiles.work.claude]
dir = ${JSON.stringify(f.dirs.signedIn)}
expects = "gateway_key"
`).config.profiles;
    const builtinList = await askStatus(builtinDefaultProfiles);
    expect(builtinList.filter((p) => p.isDefault).map((p) => p.id)).toEqual(['default']);

    const brokenList: ProtocolMessage[] = [];
    const brokenHandlers = createProfileStatusHandlers({
      profiles: () => ({ error: 'profiles: broken' }),
      send: (_id, m) => {
        brokenList.push(m);
        return true;
      },
    });
    await brokenHandlers.onProfileStatusRequest(generateId(), generateId());
    expect(brokenList[0]).toMatchObject({ refused: 'profiles_invalid', profiles: [] });

    // profile_check_request('default') answers with built-in default and spawns zero probes
    const defaultCheckReplies: ProtocolMessage[] = [];
    const defaultProbeLog = path.join(f.root, 'default-check-probes.log');
    process.env['FAKE_PROBE_LOG'] = defaultProbeLog;
    const defaultHandlers = createProfileStatusHandlers({
      profiles: () => builtinDefaultProfiles,
      send: (_id, m) => {
        defaultCheckReplies.push(m);
        return true;
      },
    });
    const reqDefault = createProfileCheckRequest('default');
    await defaultHandlers.onProfileCheckRequest(generateId(), reqDefault.id, 'default');
    expect(defaultCheckReplies[0]).toMatchObject({
      type: 'profile_status_response',
      requestId: reqDefault.id,
      profiles: [
        {
          id: 'default',
          label: 'Default sign-in',
          isDefault: true,
          selectable: true,
          harnesses: [],
        },
      ],
    });
    expect(fs.existsSync(defaultProbeLog)).toBe(false);

    const nonDefaultReplies: ProtocolMessage[] = [];
    const nonDefaultHandlers = createProfileStatusHandlers({
      profiles: () => parsed,
      send: (_id, m) => {
        nonDefaultReplies.push(m);
        return true;
      },
    });
    const reqNonDefault = createProfileCheckRequest('default');
    await nonDefaultHandlers.onProfileCheckRequest(generateId(), reqNonDefault.id, 'default');
    expect(nonDefaultReplies[0]).toMatchObject({
      profiles: [{ id: 'default', isDefault: false, selectable: true, harnesses: [] }],
    });
  });

  test('real filesystem error paths return unknown/error and keep paths out of scheduler logs', async () => {
    const f = setupFixture();
    const savedPath = process.env['PATH'];
    const savedLog = process.env['FAKE_PROBE_LOG'];
    process.env['PATH'] = `${f.bin}:/usr/bin:/bin`;
    process.env['FAKE_PROBE_LOG'] = f.probeLog;

    const badTomlCodex = path.join(f.root, 'bad-toml-codex');
    const unreadableCodex = path.join(f.root, 'unreadable-codex');
    const badJsonClaude = path.join(f.root, 'bad-json-claude');
    for (const dir of [badTomlCodex, unreadableCodex, badJsonClaude]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(badTomlCodex, 'config.toml'), 'invalid = [');
    const unreadableTomlPath = path.join(unreadableCodex, 'config.toml');
    fs.writeFileSync(unreadableTomlPath, 'model_provider = "openai"\n');
    fs.chmodSync(unreadableTomlPath, 0o000);

    fs.writeFileSync(
      path.join(f.bin, 'claude'),
      `#!/bin/sh
printf '%s\\n' "claude:$CLAUDE_CONFIG_DIR" >> "$FAKE_PROBE_LOG"
case "$CLAUDE_CONFIG_DIR" in
  */bad-json-claude) printf 'not-json' ;;
  *) printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}' ;;
esac
`,
      { mode: 0o700 },
    );

    cleanups.push(() => {
      try {
        fs.chmodSync(unreadableTomlPath, 0o600);
      } catch {}
      if (savedPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
      else process.env['PATH'] = savedPath;
      if (savedLog === undefined) Reflect.deleteProperty(process.env, 'FAKE_PROBE_LOG');
      else process.env['FAKE_PROBE_LOG'] = savedLog;
      fs.rmSync(f.root, { recursive: true, force: true });
    });

    fs.writeFileSync(
      f.configPath,
      `[profiles.badtoml]
label = "BadToml"
[profiles.badtoml.claude]
dir = ${JSON.stringify(f.dirs.signedIn)}
expects = "subscription"
[profiles.badtoml.codex]
dir = ${JSON.stringify(badTomlCodex)}
expects = "subscription"
[profiles.unreadable]
label = "Unreadable"
[profiles.unreadable.codex]
dir = ${JSON.stringify(unreadableCodex)}
expects = "subscription"
[profiles.badjson]
label = "BadJson"
[profiles.badjson.claude]
dir = ${JSON.stringify(badJsonClaude)}
expects = "subscription"
`,
    );

    const logs: string[] = [];
    const replies: ProtocolMessage[] = [];
    const handlers = createProfileStatusHandlers({
      profiles: () => currentProfilesStrict(f.configPath),
      scheduler: createCheckScheduler({ log: (line) => logs.push(line) }),
      send: (_id, msg) => {
        replies.push(msg);
        return true;
      },
      log: (line) => logs.push(line),
    });

    const req = createProfileStatusRequest();
    await handlers.onProfileStatusRequest(generateId(), req.id);
    const res = replies.find((m) => m.type === 'profile_status_response' && m.requestId === req.id);
    if (res?.type !== 'profile_status_response') throw new Error('expected status response');
    const byId = Object.fromEntries(res.profiles.map((p) => [p.id, p]));

    expect(byId['badtoml']?.harnesses).toEqual([
      expect.objectContaining({ harness: 'claude', login: 'unknown', reason: 'error' }),
      expect.objectContaining({ harness: 'codex', login: 'unknown', reason: 'error' }),
    ]);
    expect(byId['unreadable']?.harnesses).toEqual([
      expect.objectContaining({ harness: 'codex', login: 'unknown', reason: 'error' }),
    ]);
    expect(byId['badjson']?.harnesses).toEqual([
      expect.objectContaining({ harness: 'claude', login: 'unknown', reason: 'error' }),
    ]);

    expect(logs.some((line) => line.includes('unparsable status output'))).toBe(true);
    expect(logs.some((line) => line.includes('Could not read the Codex configuration'))).toBe(true);
    for (const line of logs) {
      expect(line).not.toContain(f.root);
      expect(line).not.toContain(badTomlCodex);
      expect(line).not.toContain(unreadableCodex);
      expect(line).not.toContain(badJsonClaude);
    }
  });

  test('revision change invalidates cache inside interval, and mid-check changes handle hide and stale results safely', async () => {
    const f = setupFixture();
    const savedPath = process.env['PATH'];
    const savedLog = process.env['FAKE_PROBE_LOG'];
    process.env['PATH'] = `${f.bin}:/usr/bin:/bin`;
    process.env['FAKE_PROBE_LOG'] = f.probeLog;
    cleanups.push(() => {
      if (savedPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
      else process.env['PATH'] = savedPath;
      if (savedLog === undefined) Reflect.deleteProperty(process.env, 'FAKE_PROBE_LOG');
      else process.env['FAKE_PROBE_LOG'] = savedLog;
      fs.rmSync(f.root, { recursive: true, force: true });
    });

    const writeConfig = (extra = '') => {
      fs.writeFileSync(
        f.configPath,
        `[profiles]
check_interval_seconds = 60
[profiles.work]
label = "Work"
${extra}[profiles.work.claude]
dir = ${JSON.stringify(f.dirs.signedIn)}
expects = "subscription"
`,
      );
    };
    writeConfig();

    const replies: ProtocolMessage[] = [];
    const handlers = createProfileStatusHandlers({
      profiles: () => currentProfilesStrict(f.configPath),
      scheduler: createCheckScheduler(),
      send: (_id, msg) => {
        replies.push(msg);
        return true;
      },
    });
    const connId = generateId();

    const r1 = createProfileCheckRequest('work');
    await handlers.onProfileCheckRequest(connId, r1.id, 'work');
    expect(fs.readFileSync(f.probeLog, 'utf8').trim().split('\n')).toHaveLength(1);

    const r2 = createProfileCheckRequest('work');
    await handlers.onProfileCheckRequest(connId, r2.id, 'work');
    expect(fs.readFileSync(f.probeLog, 'utf8').trim().split('\n')).toHaveLength(1);

    // Changing args changes revision and invalidates the interval cache.
    writeConfig('args = ["--model", "opus"]\n');
    const r3 = createProfileCheckRequest('work');
    await handlers.onProfileCheckRequest(connId, r3.id, 'work');
    expect(fs.readFileSync(f.probeLog, 'utf8').trim().split('\n')).toHaveLength(2);

    // Hiding the profile mid-check returns unknown_profile rather than leaking results.
    const startedGate = path.join(f.root, 'probe-started');
    const releaseGate = path.join(f.root, 'probe-release');
    fs.writeFileSync(
      path.join(f.bin, 'claude'),
      `#!/bin/sh
printf '%s\\n' "claude:$CLAUDE_CONFIG_DIR" >> "$FAKE_PROBE_LOG"
: > ${JSON.stringify(startedGate)}
i=0
while [ ! -e ${JSON.stringify(releaseGate)} ] && [ "$i" -lt 100 ]; do sleep 0.05; i=$((i + 1)); done
printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'
`,
      { mode: 0o700 },
    );
    writeConfig('args = ["--model", "sonnet"]\n');
    const hideReq = createProfileCheckRequest('work');
    const hidePromise = handlers.onProfileCheckRequest(connId, hideReq.id, 'work');
    const waitStart = Date.now();
    while (!fs.existsSync(startedGate) && Date.now() - waitStart < 3000) {
      await Bun.sleep(20);
    }
    expect(fs.existsSync(startedGate)).toBe(true);
    writeConfig('remote_visible = false\nargs = ["--model", "sonnet"]\n');
    fs.writeFileSync(releaseGate, '');
    await hidePromise;
    expect(
      replies.find((m) => m.type === 'profile_status_response' && m.requestId === hideReq.id),
    ).toMatchObject({ refused: 'unknown_profile', profiles: [] });

    // Changing config on both passes of onProfileCheckRequest never attaches stale harnesses.
    let readCount = 0;
    const revConfigs = [
      parseConfigText(
        `[profiles.work]\nlabel = "Rev0"\nargs = ["--r0"]\n[profiles.work.claude]\ndir = ${JSON.stringify(f.dirs.signedIn)}\nexpects = "gateway_key"\n`,
      ).config.profiles,
      parseConfigText(
        `[profiles.work]\nlabel = "Rev1"\nargs = ["--r1"]\n[profiles.work.claude]\ndir = ${JSON.stringify(f.dirs.signedIn)}\nexpects = "gateway_key"\n`,
      ).config.profiles,
      parseConfigText(
        `[profiles.work]\nlabel = "Rev2"\nargs = ["--r2"]\n[profiles.work.claude]\ndir = ${JSON.stringify(f.dirs.signedIn)}\nexpects = "gateway_key"\n`,
      ).config.profiles,
    ];
    const churnReplies: ProtocolMessage[] = [];
    const churnHandlers = createProfileStatusHandlers({
      profiles: () => {
        const idx = Math.min(readCount, revConfigs.length - 1);
        readCount++;
        return revConfigs[idx] as Exclude<(typeof revConfigs)[number], { error: string }>;
      },
      send: (_id, msg) => {
        churnReplies.push(msg);
        return true;
      },
    });
    const churnReq = createProfileCheckRequest('work');
    await churnHandlers.onProfileCheckRequest(connId, churnReq.id, 'work');
    const churnRes = churnReplies.find(
      (m) => m.type === 'profile_status_response' && m.requestId === churnReq.id,
    );
    expect(churnRes).toMatchObject({
      type: 'profile_status_response',
      requestId: churnReq.id,
      profiles: [
        {
          id: 'work',
          label: 'Rev2',
          harnesses: [],
        },
      ],
    });
  });
});

/**
 * Tests for the audited, session-scoped Claude Code controls mod (ADR 0057).
 *
 * Verifies permissions (0700/0600), manifest layout, static mod invariants, O_NOFOLLOW + fstat +
 * timingSafeEqual nonce reads, fail-closed readiness on ready.json, --bare/--safe-mode skip,
 * stale dead-PID sweep, built-in vs explicit catalog filtering, and end-to-end createClaudeSession
 * updateSessionControls (immediate vs next_turn without PTY injection or optimistic active-turn
 * overwrites).
 */

import { describe, expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type SessionControls, type SessionModelChoice, generateId } from '@remi/shared';
import { MessageAPI } from '../../src/api/message-api.ts';
import { SubagentViewRegistry } from '../../src/api/subagent-view-registry.ts';
import { DEFAULT_CLAUDE_MODELS } from '../../src/config/claude-models.ts';
import {
  buildClaudeControlsModSource,
  claudeArgsBlockControlsMod,
  createClaudeControlsMod,
  readVerifiedModJson,
  sweepStaleClaudeControlsMods,
} from '../../src/harness/claude-controls-mod.ts';
import { createClaudeSession } from '../../src/harness/claude-session.ts';
import type { HarnessSession } from '../../src/harness/types.ts';
import { ForeignSessionEscalator } from '../../src/hooks/index.ts';
import { SubagentAlerter } from '../../src/permission-relay/index.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionRegistryFile } from '../../src/session/session-registry-file.ts';
import { SessionRegistry } from '../../src/session/session-registry.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TranscriptDiscovery } from '../../src/transcript/transcript-discovery.ts';

async function until(condition: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error('Timed out waiting for condition');
    await Bun.sleep(10);
  }
}

describe('claudeArgsBlockControlsMod', () => {
  test('blocks --bare, --safe-mode, and CLAUDE_CODE_SAFE_MODE=1 before --', () => {
    expect(claudeArgsBlockControlsMod(['--bare'])).toBe(true);
    expect(claudeArgsBlockControlsMod(['--model', 'sonnet', '--safe-mode'])).toBe(true);
    expect(claudeArgsBlockControlsMod(['--bare=true'])).toBe(true);
    expect(claudeArgsBlockControlsMod(['--safe-mode=1'])).toBe(true);
    expect(claudeArgsBlockControlsMod([], { CLAUDE_CODE_SAFE_MODE: '1' })).toBe(true);
  });

  test('ignores --bare and --safe-mode after -- and preserves normal flags', () => {
    expect(claudeArgsBlockControlsMod(['--model', 'sonnet', '--', '--bare', '--safe-mode'])).toBe(
      false,
    );
    expect(claudeArgsBlockControlsMod(['--plugin-dir', '/tmp/user-plugin'])).toBe(false);
    expect(claudeArgsBlockControlsMod([], { CLAUDE_CODE_SAFE_MODE: '0' })).toBe(false);
  });
});

describe('createClaudeControlsMod security and IPC invariants', () => {
  test('creates 0700 dir and 0600 manifest/mod files, validates nonce/symlink, and disposes cleanly', () => {
    const root = mkdtempSync(join(tmpdir(), 'p2-claude-mod-'));
    const hooksDir = join(root, 'hooks');
    const sessionId = generateId();
    const readyEvents: unknown[] = [];
    const observedEvents: SessionControls[] = [];

    const mod = createClaudeControlsMod({
      hooksDir,
      sessionId,
      onReady: (info) => readyEvents.push(info),
      onObserved: (controls) => observedEvents.push(controls),
    });
    expect(mod).not.toBeNull();
    if (!mod) throw new Error('expected mod handle');

    try {
      // Directory and files have restricted permissions.
      expect(statSync(mod.pluginDir).mode & 0o777).toBe(0o700);
      const pluginJsonPath = join(mod.pluginDir, '.claude-plugin', 'plugin.json');
      const hooksJsonPath = join(mod.pluginDir, 'hooks', 'hooks.json');
      const modJsPath = join(mod.pluginDir, 'hooks', 'mod.js');
      const pidPath = join(mod.pluginDir, 'pid');
      for (const file of [pluginJsonPath, hooksJsonPath, modJsPath, pidPath]) {
        expect(lstatSync(file).isSymbolicLink()).toBe(false);
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }

      // Manifest layout matches verified Claude 2.1.358 requirement.
      expect(JSON.parse(readFileSync(hooksJsonPath, 'utf8'))).toEqual({ modules: ['./mod.js'] });
      const pluginManifest = JSON.parse(readFileSync(pluginJsonPath, 'utf8')) as Record<
        string,
        unknown
      >;
      expect(pluginManifest['name']).toBe('remi-session-controls');

      // Mod source obeys static $ syntax, handles subagents and effort clearing safely.
      const source = readFileSync(modJsPath, 'utf8');
      expect(source).not.toContain('Object.keys($)');
      expect(source).toContain('e.agentId === undefined');
      expect(source).toContain('delete nextEvent.effort');
      expect(source).toContain('yield* next(nextEvent)');

      // Fail closed until ready.json validates with the exact nonce.
      expect(mod.isReady()).toBe(false);
      expect(mod.writeControl({ model: 'opus', effort: 'high' })).toBe(false);

      // Wrong nonce is rejected.
      writeFileSync(
        join(mod.ipcDir, 'ready.json'),
        JSON.stringify({
          nonce: '0'.repeat(64),
          initialModel: 'sonnet',
          availableModels: ['sonnet'],
        }),
      );
      mod.pollNow();
      expect(mod.isReady()).toBe(false);

      // Symlink is refused via O_NOFOLLOW.
      const target = join(root, 'outside.json');
      writeFileSync(
        target,
        JSON.stringify({ nonce: mod.nonce, initialModel: 'sonnet', availableModels: ['sonnet'] }),
      );
      rmSync(join(mod.ipcDir, 'ready.json'));
      symlinkSync(target, join(mod.ipcDir, 'ready.json'));
      expect(readVerifiedModJson(join(mod.ipcDir, 'ready.json'), mod.nonce)).toBeNull();
      mod.pollNow();
      expect(mod.isReady()).toBe(false);
      rmSync(join(mod.ipcDir, 'ready.json'));

      // Valid ready.json unlocks readiness and filters built-in aliases.
      writeFileSync(
        join(mod.ipcDir, 'ready.json'),
        JSON.stringify({
          nonce: mod.nonce,
          initialModel: 'claude-sonnet-5-6',
          availableModels: ['default', 'sonnet', 'haiku'],
        }),
      );
      mod.pollNow();
      expect(mod.isReady()).toBe(true);
      expect(readyEvents).toHaveLength(1);
      expect(mod.filterBuiltinModels(DEFAULT_CLAUDE_MODELS).map((m) => m.id)).toEqual([
        'sonnet',
        'haiku',
      ]);

      // writeControl writes 0600 control.json with nonce and clearEffort support.
      expect(mod.writeControl({ model: 'haiku', effort: null })).toBe(true);
      const ctrlPath = join(mod.ipcDir, 'control.json');
      expect(statSync(ctrlPath).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(ctrlPath, 'utf8'))).toEqual({
        nonce: mod.nonce,
        model: 'haiku',
        clearEffort: true,
      });

      // Switching to a different model with effort omitted resets clearEffort and drops stale effort.
      expect(mod.writeControl({ model: 'sonnet' })).toBe(true);
      expect(JSON.parse(readFileSync(ctrlPath, 'utf8'))).toEqual({
        nonce: mod.nonce,
        model: 'sonnet',
      });
      expect(mod.writeControl({ effort: 'high' })).toBe(true);
      expect(JSON.parse(readFileSync(ctrlPath, 'utf8'))).toEqual({
        nonce: mod.nonce,
        model: 'sonnet',
        effort: 'high',
      });
      expect(mod.writeControl({ model: 'opus' })).toBe(true);
      expect(JSON.parse(readFileSync(ctrlPath, 'utf8'))).toEqual({
        nonce: mod.nonce,
        model: 'opus',
      });

      // observed.json with valid nonce triggers onObserved; bad nonce ignored.
      writeFileSync(
        join(mod.ipcDir, 'observed.json'),
        JSON.stringify({ nonce: 'bad', turnId: 't1', model: 'claude-opus-5-6', effort: 'max' }),
      );
      mod.pollNow();
      expect(observedEvents).toEqual([]);

      writeFileSync(
        join(mod.ipcDir, 'observed.json'),
        JSON.stringify({
          nonce: mod.nonce,
          turnId: 't2',
          model: 'claude-haiku-5-5',
          effort: 'low',
        }),
      );
      mod.pollNow();
      expect(observedEvents).toEqual([{ model: { id: 'claude-haiku-5-5' }, effort: 'low' }]);

      const dirPath = mod.pluginDir;
      mod.dispose();
      expect(mod.isReady()).toBe(false);
      expect(existsSync(dirPath)).toBe(false);
    } finally {
      mod.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('sweepStaleClaudeControlsMods removes dead-PID dirs and preserves live-PID dirs', () => {
    const root = mkdtempSync(join(tmpdir(), 'p2-claude-sweep-'));
    const hooksDir = join(root, 'hooks');
    mkdirSync(hooksDir, { mode: 0o700 });
    const deadDir = join(hooksDir, 'claude-mod-dead-session');
    const liveDir = join(hooksDir, 'claude-mod-live-session');
    mkdirSync(deadDir, { mode: 0o700 });
    mkdirSync(liveDir, { mode: 0o700 });
    writeFileSync(join(deadDir, 'pid'), '999999999\n', { mode: 0o600 });
    writeFileSync(join(liveDir, 'pid'), `${process.pid}\n`, { mode: 0o600 });

    try {
      sweepStaleClaudeControlsMods(hooksDir);
      expect(existsSync(deadDir)).toBe(false);
      expect(existsSync(liveDir)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('createClaudeControlsMod refuses symlinked sessionDir without deleting target and tightens hooksDir to 0700', () => {
    const root = mkdtempSync(join(tmpdir(), 'p2-claude-symlink-'));
    const hooksDir = join(root, 'hooks');
    const victimDir = join(root, 'victim');
    mkdirSync(hooksDir, { mode: 0o755 });
    mkdirSync(victimDir, { mode: 0o700 });
    writeFileSync(join(victimDir, 'keep.txt'), 'safe');
    const sid = generateId();
    symlinkSync(victimDir, join(hooksDir, `claude-mod-${sid}`));
    try {
      const mod = createClaudeControlsMod({ hooksDir, sessionId: sid });
      expect(mod).toBeNull();
      expect(statSync(hooksDir).mode & 0o777).toBe(0o700);
      expect(existsSync(join(victimDir, 'keep.txt'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('mod register() runs session.start, turn.start, turn.step with subagent isolation and effort clearing', () => {
    const root = mkdtempSync(join(tmpdir(), 'p2-claude-mod-exec-'));
    const nonce = 'a'.repeat(64);
    const modPath = join(root, 'mod.mjs');
    writeFileSync(modPath, buildClaudeControlsModSource(root, nonce));
    try {
      // Execute the generated mod.mjs inside a child Bun process so bun test --coverage
      // never records a /tmp SF: path outside the repository root in LCOV output.
      const runner = `
        import { pathToFileURL } from 'node:url';
        import { join } from 'node:path';
        const [modPath, root, nonce] = process.argv.slice(1);
        const imported = await import(pathToFileURL(modPath).href);
        const hooks = new Map();
        imported.register((event, fn) => hooks.set(event, fn));
        const files = new Map();
        const statuses = [];
        const $ = {
          session: { model: async () => 'claude-sonnet-5-6' },
          config: { list: async () => [{ key: 'model', options: ['default', 'sonnet', 'opus', 'haiku'] }] },
          fs: {
            write: async (p, data) => { files.set(p, data); },
            rename: async (from, to) => {
              const val = files.get(from);
              if (val !== undefined) { files.set(to, val); files.delete(from); }
            },
            read: async (p) => {
              const val = files.get(p);
              if (val === undefined) throw new Error('ENOENT');
              return val;
            },
          },
          ui: { status: async (text) => { statuses.push(text); } },
        };
        await hooks.get('session.start')($, {}, (e) => e);
        const ready = JSON.parse(files.get(join(root, 'ready.json')) ?? '{}');
        files.set(join(root, 'control.json'), JSON.stringify({ nonce, model: 'haiku', clearEffort: true }));
        await hooks.get('turn.start')($, { turnId: 'turn-1' }, (e) => e);
        let subagentPassed;
        const subGen = hooks.get('turn.step')(
          $,
          { turnId: 'turn-1', agentId: 'sub-1', model: 'claude-sonnet-5-6', effort: 'high' },
          async function* (passed) {
            subagentPassed = passed;
            yield { type: 'chunk' };
            return { usage: { model: passed.model } };
          },
        );
        while (!(await subGen.next()).done) {}
        let mainPassed;
        const mainGen = hooks.get('turn.step')(
          $,
          { turnId: 'turn-1', model: 'claude-sonnet-5-6', effort: 'high' },
          async function* (passed) {
            mainPassed = passed;
            yield { type: 'chunk' };
            return { usage: { model: 'claude-haiku-4-5-20251001' } };
          },
        );
        while (!(await mainGen.next()).done) {}
        const observed = JSON.parse(files.get(join(root, 'observed.json')) ?? '{}');
        console.log(JSON.stringify({
          hookNames: [...hooks.keys()].sort(),
          ready,
          subagentPassed,
          mainPassed,
          mainHasEffort: 'effort' in (mainPassed ?? {}),
          observed,
          statuses,
        }));
      `;
      const proc = Bun.spawnSync([process.execPath, '-e', runner, modPath, root, nonce], {
        stdout: 'pipe',
        stderr: 'pipe',
      });
      expect(proc.exitCode, proc.stderr.toString()).toBe(0);
      const out = JSON.parse(proc.stdout.toString()) as {
        hookNames: string[];
        ready: Record<string, unknown>;
        subagentPassed: Record<string, unknown>;
        mainPassed: Record<string, unknown>;
        mainHasEffort: boolean;
        observed: Record<string, unknown>;
        statuses: string[];
      };
      expect(out.hookNames).toEqual(['session.start', 'turn.start', 'turn.step']);
      expect(out.ready).toEqual({
        nonce,
        initialModel: 'claude-sonnet-5-6',
        availableModels: ['default', 'sonnet', 'opus', 'haiku'],
      });
      expect(out.subagentPassed).toEqual({
        turnId: 'turn-1',
        agentId: 'sub-1',
        model: 'claude-sonnet-5-6',
        effort: 'high',
      });
      expect(out.mainPassed['model']).toBe('haiku');
      expect(out.mainHasEffort).toBe(false);
      expect(out.observed).toEqual({
        nonce,
        turnId: 'turn-1',
        model: 'claude-haiku-4-5-20251001',
        effort: null,
      });
      expect(out.statuses).toEqual(['haiku']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('createClaudeSession controls mod integration', () => {
  async function launchFakeClaude(options: {
    extraArgs?: string[];
    isBuiltinModelCatalog?: boolean;
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'p2-claude-sess-'));
    const hooksDir = join(dir, 'hooks');
    const ledger = join(dir, 'argv');
    const stdinLog = join(dir, 'stdin');
    writeFileSync(
      join(dir, 'claude'),
      [
        '#!/bin/sh',
        'printf "%s\\n" "$@" > "$P2_LEDGER.new"',
        '/bin/mv "$P2_LEDGER.new" "$P2_LEDGER"',
        'exec /bin/cat > "$P2_STDIN"',
        '',
      ].join('\n'),
      { mode: 0o700 },
    );
    const id = generateId();
    const registry = new SessionRegistry();
    const store = new SessionStore(join(dir, 'sessions.json'));
    const bindings = new SessionBindingStore(store);
    const live = new SessionRegistryFile(join(dir, 'live'));
    const messageApi = new MessageAPI({ sessionId: id });
    const controlReports: Array<SessionControls | undefined> = [];
    let capabilityRefreshes = 0;

    const originalPath = process.env['PATH'];
    process.env['PATH'] = dir;
    let session: HarnessSession | undefined;
    try {
      session = await createClaudeSession(
        {
          sessionRegistry: registry,
          sessionStore: store,
          bindingStore: bindings,
          liveSessionsRegistry: live,
          transcriptDiscovery: new TranscriptDiscovery({ projectsDir: dir }),
          transcriptWatchers: new Map(),
          transcriptFallbackTimers: new Map(),
          subagentViews: new SubagentViewRegistry(),
          foreignSessionEscalator: new ForeignSessionEscalator({
            liveSessionsRegistry: live,
            bindingStore: bindings,
            deviceTokens: new Map(),
            pushConfig: () => ({ enabled: false, signalingUrl: '' }),
            currentPort: () => 19822,
          }),
          subagentAlerts: { alerter: new SubagentAlerter([]), deliver: () => {} },
          onQuestionResolved: () => {},
          onHarnessDenied: () => {},
          pushTurnFailed: () => {},
          dismissTurnFailed: () => {},
          prompts: () => ({ hold_seconds: 90, daemon_hold_seconds: 600 }),
          hookServer: () => null,
          currentPort: () => 19822,
          wsPort: () => 19822,
          cleanup: () => new Promise<void>(() => {}),
          observeLocalPtyOutput: () => {},
          sessionNotifiers: new Map(),
          controlsModHooksDir: hooksDir,
          isBuiltinModelCatalog: options.isBuiltinModelCatalog ?? true,
          onControlsChanged: (_sid, controls) => {
            const managed = registry.getSession(id);
            if (managed) managed.controls = controls;
            controlReports.push(controls);
          },
          onControlsCapabilityChanged: () => {
            capabilityRefreshes += 1;
          },
          profileEnv: { ...process.env, P2_LEDGER: ledger, P2_STDIN: stdinLog },
        },
        {
          sessionId: id,
          workingDirectory: dir,
          extraArgs: options.extraArgs ?? [],
          passThrough: false,
          reservedRows: 0,
          messageApi,
          sendMessage: () => {},
          sendAndRecord: () => {},
        },
        new Map(),
      );
      registry.registerSession(id, dir, session.pty, messageApi);
      await session.start();
      await until(() => existsSync(ledger));
      const argv = readFileSync(ledger, 'utf8').trimEnd().split('\n');
      return {
        dir,
        hooksDir,
        id,
        registry,
        session,
        argv,
        stdinLog,
        controlReports,
        getCapabilityRefreshes: () => capabilityRefreshes,
        cleanup: async () => {
          if (originalPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
          else process.env['PATH'] = originalPath;
          if (session?.pty.isRunning) session.pty.signal('SIGKILL');
          session?.dispose();
          await registry.shutdown();
          rmSync(dir, { recursive: true, force: true });
        },
      };
    } catch (error) {
      if (originalPath === undefined) Reflect.deleteProperty(process.env, 'PATH');
      else process.env['PATH'] = originalPath;
      session?.dispose();
      await registry.shutdown();
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  test('preserves user --plugin-dir, fails closed until ready.json, and writes control.json without PTY injection', async () => {
    const f = await launchFakeClaude({
      extraArgs: ['--plugin-dir', '/tmp/user-plugin'],
      isBuiltinModelCatalog: true,
    });
    try {
      // User --plugin-dir is preserved alongside Remi's --plugin-dir.
      const pluginFlagIndices = f.argv.flatMap((v, idx) => (v === '--plugin-dir' ? [idx] : []));
      expect(pluginFlagIndices).toHaveLength(2);
      expect(f.argv[(pluginFlagIndices[0] ?? 0) + 1]).toBe('/tmp/user-plugin');
      const modDir = f.argv[(pluginFlagIndices[1] ?? 0) + 1] ?? '';
      expect(modDir).toContain(`claude-mod-${f.id}`);

      // Not ready until ready.json with matching nonce arrives.
      expect(f.session.canUpdateSessionControls?.()).toBe(false);
      const unready = await f.session.updateSessionControls?.({ model: 'opus' }, () => true);
      expect(unready).toMatchObject({ outcome: 'unavailable', code: 'unsupported' });

      // Extract nonce from generated mod.js (simulating Claude's mod writing ready.json).
      const modSrc = readFileSync(join(modDir, 'hooks', 'mod.js'), 'utf8');
      const nonceMatch = /const NONCE = "([0-9a-f]+)";/.exec(modSrc);
      if (!nonceMatch?.[1]) throw new Error('expected nonce in mod.js');
      const nonce = nonceMatch[1];

      writeFileSync(
        join(modDir, 'ready.json'),
        JSON.stringify({
          nonce,
          initialModel: 'claude-sonnet-5-6',
          availableModels: ['default', 'sonnet', 'opus'],
        }),
      );
      await until(() => f.session.canUpdateSessionControls?.() === true);
      expect(f.getCapabilityRefreshes()).toBeGreaterThanOrEqual(1);

      // Built-in catalog is filtered by ready.json availableModels.
      const filtered = f.session.filterSessionControlsChoices?.(DEFAULT_CLAUDE_MODELS);
      expect(filtered?.map((m) => m.id)).toEqual(['sonnet', 'opus']);

      // Idle update -> appliedOn: 'immediate' and publishes controls, zero PTY stdin writes.
      const managed = f.registry.getSession(f.id);
      if (managed) managed.currentStatus = 'idle';
      const idleRes = await f.session.updateSessionControls?.(
        { model: 'opus', effort: 'high' },
        () => true,
      );
      expect(idleRes).toEqual({
        outcome: 'accepted',
        appliedOn: 'immediate',
        controls: { model: { id: 'opus' }, effort: 'high' },
      });
      expect(f.controlReports.at(-1)).toEqual({ model: { id: 'opus' }, effort: 'high' });

      // Active turn update -> appliedOn: 'next_turn' and does NOT optimistically overwrite session.controls!
      if (managed) managed.currentStatus = 'thinking';
      const reportsBeforeActive = f.controlReports.length;
      const activeRes = await f.session.updateSessionControls?.(
        { model: 'sonnet', effort: 'low' },
        () => true,
      );
      expect(activeRes).toEqual({
        outcome: 'accepted',
        appliedOn: 'next_turn',
        controls: { model: { id: 'sonnet' }, effort: 'low' },
      });
      expect(f.controlReports.length).toBe(reportsBeforeActive);
      expect(managed?.controls).toEqual({ model: { id: 'opus' }, effort: 'high' });

      // Turn 2 observed.json confirms the switch and updates session.controls.
      writeFileSync(
        join(modDir, 'observed.json'),
        JSON.stringify({ nonce, turnId: 'turn-2', model: 'claude-sonnet-5-6', effort: 'low' }),
      );
      await until(() => f.controlReports.at(-1)?.model.id === 'claude-sonnet-5-6');
      expect(f.controlReports.at(-1)).toEqual({
        model: { id: 'claude-sonnet-5-6' },
        effort: 'low',
      });

      // Zero /model or /effort injected into PTY stdin.
      const stdinWritten = existsSync(f.stdinLog) ? readFileSync(f.stdinLog, 'utf8') : '';
      expect(stdinWritten).toBe('');
    } finally {
      await f.cleanup();
    }
  });

  test('explicit [[claude.models]] full IDs are never filtered against ready.json aliases', async () => {
    const f = await launchFakeClaude({ isBuiltinModelCatalog: false });
    try {
      expect(f.session.filterSessionControlsChoices).toBeUndefined();
      const explicit: readonly SessionModelChoice[] = [
        {
          id: 'claude-sonnet-5-6',
          label: 'Sonnet 5.6',
          efforts: ['low', 'high'],
          defaultEffort: 'low',
          isDefault: false,
        },
      ];
      expect(f.session.filterSessionControlsChoices?.(explicit) ?? explicit).toEqual(explicit);
    } finally {
      await f.cleanup();
    }
  });

  test('skips mod and fails closed under --bare or --safe-mode', async () => {
    for (const flag of ['--bare', '--safe-mode']) {
      const f = await launchFakeClaude({ extraArgs: [flag] });
      try {
        expect(f.argv).not.toContain('--plugin-dir');
        expect(f.session.canUpdateSessionControls).toBeUndefined();
        expect(f.session.updateSessionControls).toBeUndefined();
      } finally {
        await f.cleanup();
      }
    }
  });

  test('effort-only update on initial model followed by same-model and cross-model switches keeps control.json and controls aligned', async () => {
    const f = await launchFakeClaude({ isBuiltinModelCatalog: true });
    try {
      const pluginIdx = f.argv.indexOf('--plugin-dir');
      expect(pluginIdx).toBeGreaterThanOrEqual(0);
      const modDir = f.argv[pluginIdx + 1] as string;
      const modSrc = readFileSync(join(modDir, 'hooks', 'mod.js'), 'utf8');
      const nonceMatch = /const NONCE = "([0-9a-f]{64})";/.exec(modSrc);
      const nonce = nonceMatch?.[1] as string;

      writeFileSync(
        join(modDir, 'ready.json'),
        JSON.stringify({
          nonce,
          initialModel: 'sonnet',
          availableModels: ['sonnet', 'opus', 'haiku'],
        }),
      );
      await until(() => f.session.canUpdateSessionControls?.() === true);
      const managed = f.registry.getSession(f.id);
      if (managed) managed.currentStatus = 'idle';

      // Step 1: effort-only update while on initial model 'sonnet'.
      const step1 = await f.session.updateSessionControls?.({ effort: 'high' }, () => true);
      expect(step1).toEqual({
        outcome: 'accepted',
        appliedOn: 'immediate',
        controls: { model: { id: 'sonnet' }, effort: 'high' },
      });
      expect(JSON.parse(readFileSync(join(modDir, 'control.json'), 'utf8'))).toEqual({
        nonce,
        effort: 'high',
      });
      expect(managed?.controls).toEqual({ model: { id: 'sonnet' }, effort: 'high' });

      // Step 2: same-model update ({ model: 'sonnet' }, effort omitted) keeps effort in BOTH control.json and controls.
      const step2 = await f.session.updateSessionControls?.({ model: 'sonnet' }, () => true);
      expect(step2).toEqual({
        outcome: 'accepted',
        appliedOn: 'immediate',
        controls: { model: { id: 'sonnet' }, effort: 'high' },
      });
      expect(JSON.parse(readFileSync(join(modDir, 'control.json'), 'utf8'))).toEqual({
        nonce,
        model: 'sonnet',
        effort: 'high',
      });
      expect(managed?.controls).toEqual({ model: { id: 'sonnet' }, effort: 'high' });

      // Step 3: switching to a different model ({ model: 'opus' }, effort omitted) drops effort in BOTH control.json and controls.
      const step3 = await f.session.updateSessionControls?.({ model: 'opus' }, () => true);
      expect(step3).toEqual({
        outcome: 'accepted',
        appliedOn: 'immediate',
        controls: { model: { id: 'opus' } },
      });
      expect(JSON.parse(readFileSync(join(modDir, 'control.json'), 'utf8'))).toEqual({
        nonce,
        model: 'opus',
      });
      expect(managed?.controls).toEqual({ model: { id: 'opus' } });
    } finally {
      await f.cleanup();
    }
  });
});

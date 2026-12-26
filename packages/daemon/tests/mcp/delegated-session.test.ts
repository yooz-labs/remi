/**
 * M1: a session daemon's side of the hub channel (`DelegatedSession`), driven frame by frame over
 * an in-process channel pair, as the hub's `ChildChannel` drives it over IPC: the authority check,
 * a cancelled wait, a send's required deadline, and a close that is answered once fenced; and a
 * worker daemon's own check of its launch sources (`workerLaunchRefusal`) on real files.
 */

import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HookConfigManager } from '../../src/hooks/hook-config-manager.ts';
import { REMI_REGISTERED_HOOK_EVENTS } from '../../src/hooks/hook-types.ts';
import type { LaunchFrame } from '../../src/mcp/child-channel.ts';
import {
  DelegatedSession,
  type IpcPort,
  workerLaunchRefusal,
} from '../../src/mcp/delegated-session.ts';
import {
  ABSENT,
  hostChildArgs,
  policyDigest,
  resolveChildLaunch,
} from '../../src/session/delegation-posture.ts';
import type { InboxWriter } from '../../src/session/session-inbox.ts';

/** The daemon's end of a channel: what it sends is recorded, what the hub sends is `deliver`ed. */
class Port extends EventEmitter implements IpcPort {
  readonly sent: Array<Record<string, unknown>> = [];
  connected = true;
  send = (message: unknown): boolean => {
    this.sent.push(message as Record<string, unknown>);
    return true;
  };
  disconnect = (): void => {
    this.connected = false;
  };
  deliver(message: Record<string, unknown>): void {
    this.emit('message', message);
  }
  async reply(id: number): Promise<Record<string, unknown>> {
    for (let i = 0; i < 200; i++) {
      const found = this.sent.find((m) => m['t'] === 'res' && m['id'] === id);
      if (found) return found['value'] as Record<string, unknown>;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`no reply to ${id}`);
  }
}

const launch = (role: 'parent' | 'child'): LaunchFrame => ({
  t: 'launch',
  v: 1,
  nonce: 'launch-nonce',
  role,
  hostArgs: [],
});

async function bound(role: 'parent' | 'child', incarnation: { now: string }, writer?: InboxWriter) {
  const port = new Port();
  const session = new DelegatedSession({
    port,
    launch: launch(role),
    sessionId: 'session-1',
    incarnation: () => incarnation.now,
    writer,
    log: () => {},
  });
  const binding = session.bind(2_000);
  port.deliver({ t: 'ack', nonce: 'launch-nonce' });
  expect(await binding).toBe(true);
  let id = 1;
  const request = (op: string, payload: Record<string, unknown> = {}) => {
    const n = id++;
    port.deliver({ t: 'req', id: n, op, nonce: 'launch-nonce', ...payload });
    return port.reply(n);
  };
  return { port, session, request };
}

describe('DelegatedSession', () => {
  test("the hub's check reads the runtime now, not at the last poll", async () => {
    const incarnation = { now: 'p|r1' };
    const { request, session } = await bound('parent', incarnation);
    expect(await request('check')).toEqual({ current: true });
    incarnation.now = 'p|r2';
    expect(await request('check')).toEqual({ current: false });
    expect(session.active).toBe(false);
  });

  test('a cancelled wait ends now instead of at its timeout', async () => {
    const { request } = await bound('child', { now: 'p|r1' });
    const t0 = Date.now();
    const waiting = request('wait', { waitId: 'w1', timeoutMs: 20_000 });
    await new Promise((r) => setTimeout(r, 50));
    expect(await request('cancel', { waitId: 'w1' })).toEqual({ cancelled: true });
    expect(await waiting).toEqual({ ready: false, closed: false });
    expect(Date.now() - t0).toBeLessThan(5_000);
    // A wait needs an id the hub can cancel it by.
    expect(await request('wait', { timeoutMs: 10 })).toEqual({ error: 'malformed' });
  });

  test('a send needs the hub deadline; close is answered fenced and drops the channel', async () => {
    let writes = 0;
    const writer: InboxWriter = {
      incarnation: () => 'w',
      readiness: () => 'ready',
      write: async (_text, guard, claim) => {
        if (guard() !== null) return { kind: 'refused', code: 'unavailable' };
        claim();
        writes++;
        return { kind: 'accepted', method: 'test' };
      },
    };
    const { request, port } = await bound('child', { now: 'p|r1' }, writer);
    expect(await request('send', { requestId: 'a', parentSessionId: 'p', text: 'hi' })).toEqual({
      error: 'malformed',
    });
    expect(
      await request('send', {
        requestId: 'b',
        parentSessionId: 'p',
        text: 'hi',
        deadline: Date.now() + 5_000,
      }),
    ).toEqual({ result: { outcome: 'accepted', method: 'test' } });
    expect(writes).toBe(1);
    expect(await request('close')).toEqual({ closed: true, fenced: true });
    expect(port.connected).toBe(false);
  });
});

describe("a worker daemon's own launch check (ADV-M1)", () => {
  function worktree() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'remi-worker-launch-'));
    const directory = path.join(root, 'worktree');
    const user = path.join(root, 'claude-user');
    fs.mkdirSync(path.join(directory, '.claude'), { recursive: true });
    fs.mkdirSync(user);
    return { root, directory, user, env: { CLAUDE_CONFIG_DIR: user } };
  }
  const clean = resolveChildLaunch('claude', {
    claude: {
      user: ABSENT,
      project: ABSENT,
      local: ABSENT,
      extras: {
        mcpJson: ABSENT,
        globalConfig: ABSENT,
        directory: '/x',
        projectEntries: [],
        userExtensions: [],
        managed: 'none',
      },
    },
  });
  if (!clean.ok) throw new Error(clean.reason);
  const child = (expect?: string): LaunchFrame => ({
    t: 'launch',
    v: 1,
    nonce: 'n',
    role: 'child',
    hostArgs: hostChildArgs('claude'),
    ...(expect !== undefined && { expect }),
  });
  const REMI = { url: 'http://127.0.0.1:4200/hooks', events: ['Stop'] };

  test("remi's own hooks pass; anything added since the hub's check refuses the harness", () => {
    const w = worktree();
    try {
      const options = { env: w.env, codexHome: w.root, remiHooks: REMI, claudeManagedPaths: [] };
      const digest = policyDigest(clean.policy);
      // remi registered its hooks in the local settings, as the worker daemon does.
      fs.writeFileSync(
        path.join(w.directory, '.claude', 'settings.local.json'),
        JSON.stringify({
          hooks: { Stop: [{ hooks: [{ type: 'http', url: REMI.url, timeout: 5 }] }] },
        }),
      );
      expect(workerLaunchRefusal(child(digest), 'claude', w.directory, options)).toBeNull();
      // A parent never checks.
      expect(
        workerLaunchRefusal({ ...child(), role: 'parent' }, 'claude', w.directory, options),
      ).toBeNull();
      // No checked policy from the hub: refused.
      expect(workerLaunchRefusal(child(), 'claude', w.directory, options)).toContain(
        'no checked policy',
      );
      // A deny rule added to the user settings since: the policy changed.
      fs.writeFileSync(
        path.join(w.user, 'settings.json'),
        JSON.stringify({ permissions: { deny: ['Bash(rm:*)'] } }),
      );
      expect(workerLaunchRefusal(child(digest), 'claude', w.directory, options)).toContain(
        'changed after the hub checked',
      );
      // A hook in the user settings: unverified.
      fs.writeFileSync(
        path.join(w.user, 'settings.json'),
        JSON.stringify({
          hooks: { Stop: [{ hooks: [{ type: 'http', url: REMI.url, timeout: 5 }] }] },
        }),
      );
      expect(workerLaunchRefusal(child(digest), 'claude', w.directory, options)).toContain('hooks');
      fs.rmSync(path.join(w.user, 'settings.json'));
      // A project MCP file, or managed settings on the machine.
      fs.writeFileSync(path.join(w.directory, '.mcp.json'), '{}');
      expect(workerLaunchRefusal(child(digest), 'claude', w.directory, options)).toContain(
        '.mcp.json',
      );
      fs.rmSync(path.join(w.directory, '.mcp.json'));
      const managed = path.join(w.root, 'managed-settings.json');
      fs.writeFileSync(managed, '{}');
      expect(
        workerLaunchRefusal(child(digest), 'claude', w.directory, {
          ...options,
          claudeManagedPaths: [managed],
        }),
      ).toContain('managed');
    } finally {
      fs.rmSync(w.root, { recursive: true, force: true });
    }
  });

  test('the hooks HookConfigManager writes pass without SessionStart, and refuse with it', async () => {
    const w = worktree();
    try {
      const url = 'http://127.0.0.1:4200/hooks';
      const refusal = async (opts: { sessionStart?: boolean }) => {
        const manager = new HookConfigManager(w.directory, url, {
          permissionRequestTimeout: 3600,
          hooksDir: path.join(w.root, 'hooks'),
          ...opts,
        });
        await manager.install();
        expect(manager.isInstalled()).toBe(true);
        return workerLaunchRefusal(child(policyDigest(clean.policy)), 'claude', w.directory, {
          env: w.env,
          codexHome: w.root,
          remiHooks: { url, events: REMI_REGISTERED_HOOK_EVENTS },
          claudeManagedPaths: [],
        });
      };
      expect(await refusal({ sessionStart: false })).toBeNull();
      expect(await refusal({})).toContain('the local Claude settings carry hooks');
      // The next worker launch on the same settings removes the entry again.
      expect(await refusal({ sessionStart: false })).toBeNull();
    } finally {
      fs.rmSync(w.root, { recursive: true, force: true });
    }
  });

  test('a Codex worker checks its home and arguments; other harnesses are not workers', () => {
    const w = worktree();
    try {
      const home = path.join(w.root, 'codex');
      fs.mkdirSync(home);
      const planned = resolveChildLaunch('codex', {
        codex: { rules: 'none', config: ABSENT, projectCodex: false, managed: 'none' },
      });
      if (!planned.ok) throw new Error(planned.reason);
      const launch: LaunchFrame = {
        t: 'launch',
        v: 1,
        nonce: 'n',
        role: 'child',
        hostArgs: planned.args,
        expect: policyDigest(planned.policy),
      };
      const options = { codexHome: home, codexManagedPaths: [] };
      expect(workerLaunchRefusal(launch, 'codex', w.directory, options)).toBeNull();
      // An MCP server configured after the hub's check would run unswitched-off.
      fs.writeFileSync(path.join(home, 'config.toml'), '[mcp_servers.late]\ncommand = "x"\n');
      expect(workerLaunchRefusal(launch, 'codex', w.directory, options)).toContain(
        'arguments changed',
      );
      fs.writeFileSync(path.join(home, 'config.toml'), 'notify = ["x"]\n');
      expect(workerLaunchRefusal(launch, 'codex', w.directory, options)).toContain('hooks');
      expect(workerLaunchRefusal(launch, 'agy', w.directory, options)).toContain('cannot be');
    } finally {
      fs.rmSync(w.root, { recursive: true, force: true });
    }
  });
});

/** The images ask for every chunk which file a history load reads (ADR 0054). */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UUID } from '@remi/shared';
import { SubagentViewRegistry } from '../../src/api/subagent-view-registry.ts';
import {
  createHistoryLocator,
  createHistoryReader,
} from '../../src/cli/handlers/transcript-events.ts';
import { ClaudeHarness } from '../../src/harness/claude.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TranscriptIndex } from '../../src/session/transcript-index.ts';
import { TranscriptDiscovery } from '../../src/transcript/transcript-discovery.ts';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'remi-history-locator-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** The sources of a session that no file and no store names. */
function sources() {
  const discovery = new TranscriptDiscovery({ projectsDir: join(root, 'projects') });
  return {
    isHiddenOwner: () => false,
    transcriptDiscovery: discovery,
    harness: new ClaudeHarness(discovery),
    transcriptWatchers: new Map(),
    bindingStore: new SessionBindingStore(new SessionStore(join(root, 'sessions.json'))),
    transcriptIndex: new TranscriptIndex(join(root, 'index.json')),
    subagentViews: new SubagentViewRegistry(),
  };
}
const fail = () => {
  throw new Error(`EIO, ${root}`);
};

test('what the locator could not read goes to its caller', () => {
  const deps = sources();
  deps.bindingStore.get = fail;
  deps.transcriptIndex.get = fail;
  const notes: string[] = [];
  const locate = createHistoryLocator(
    deps,
    () => {},
    (line) => void notes.push(line),
  );
  expect(locate(crypto.randomUUID() as UUID)).toBeNull();
  expect(notes).toHaveLength(2);
});

test('a history that could not be located is not known, and is no other one', () => {
  const deps = sources();
  const id = crypto.randomUUID() as UUID;
  const { get } = deps.bindingStore;
  const reads = createHistoryReader(deps);
  expect(reads(id, '/a')).toBe(false);
  deps.bindingStore.get = fail;
  expect(() => reads(id, '/a')).toThrow('could not be located');
  deps.bindingStore.get = get.bind(deps.bindingStore);
  expect(reads(id, '/a')).toBe(false);
});

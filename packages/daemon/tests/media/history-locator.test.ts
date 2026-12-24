/** The images ask for every chunk which file a history load reads (ADR 0054). */
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UUID } from '@remi/shared';
import { SubagentViewRegistry } from '../../src/api/subagent-view-registry.ts';
import { createHistoryLocator } from '../../src/cli/handlers/transcript-events.ts';
import { ClaudeHarness } from '../../src/harness/claude.ts';
import { SessionBindingStore } from '../../src/session/session-binding-store.ts';
import { SessionStore } from '../../src/session/session-store.ts';
import { TranscriptIndex } from '../../src/session/transcript-index.ts';
import { TranscriptDiscovery } from '../../src/transcript/transcript-discovery.ts';

test('what the locator could not read goes to its caller', () => {
  const root = mkdtempSync(join(tmpdir(), 'remi-history-locator-'));
  try {
    const discovery = new TranscriptDiscovery({ projectsDir: join(root, 'projects') });
    const bindingStore = new SessionBindingStore(new SessionStore(join(root, 'sessions.json')));
    const transcriptIndex = new TranscriptIndex(join(root, 'index.json'));
    const fail = () => {
      throw new Error(`EIO, ${root}`);
    };
    bindingStore.get = fail;
    transcriptIndex.get = fail;
    const notes: string[] = [];
    const locate = createHistoryLocator(
      {
        isHiddenOwner: () => false,
        transcriptDiscovery: discovery,
        harness: new ClaudeHarness(discovery),
        transcriptWatchers: new Map(),
        bindingStore,
        transcriptIndex,
        subagentViews: new SubagentViewRegistry(),
      },
      () => {},
      (line) => void notes.push(line),
    );
    expect(locate(crypto.randomUUID() as UUID)).toBeNull();
    expect(notes).toHaveLength(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

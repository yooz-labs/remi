import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ErrorMessage, ProtocolMessage, UUID } from '@remi/shared';
import { createHello, createTranscriptLoadRequest, generateId } from '@remi/shared';
import { WebSocketAdapter } from '../../../daemon/src/adapters/websocket-adapter.ts';
import { SubagentViewRegistry } from '../../../daemon/src/api/subagent-view-registry.ts';
import { createTranscriptHandlers } from '../../../daemon/src/cli/handlers/transcript-events.ts';
import { __resetLoggerForTests, configureLogger } from '../../../daemon/src/cli/logger.ts';
import { ClaudeHarness } from '../../../daemon/src/harness/index.ts';
import { SessionBindingStore } from '../../../daemon/src/session/session-binding-store.ts';
import { SessionStore } from '../../../daemon/src/session/session-store.ts';
import { TranscriptIndex } from '../../../daemon/src/session/transcript-index.ts';
import { TranscriptDiscovery } from '../../../daemon/src/transcript/transcript-discovery.ts';
import { noHiddenOwner } from '../../../daemon/tests/helpers/no-profiles-policy.ts';
import { reserveRange } from '../../../daemon/tests/session/port-test-helpers.ts';
import {
  TRANSCRIPT_NOT_FOUND_COPY,
  failedTranscriptSessionId,
  formatDaemonErrorText,
} from '../../src/lib/transcript-error.ts';
import { WebSocketClient } from '../../src/lib/websocket-client.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const DISPATCH_SOURCE = readFileSync(new URL('../../src/hooks/useProtocolMessageHandler.ts', import.meta.url), 'utf8');
const APP_TSX_SOURCE = readFileSync(join(HERE, '../../src/App.tsx'), 'utf-8');

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate() && Date.now() - start < timeoutMs) {
    await wait(10);
  }
  if (!predicate()) {
    throw new Error(`waitFor: condition not met within ${timeoutMs}ms`);
  }
}

describe('transcript NOT_FOUND error display (#1868)', () => {
  let tmpDir: string;
  let adapter: WebSocketAdapter;
  let client: WebSocketClient;
  let connectedId: UUID | null = null;
  const received: ProtocolMessage[] = [];

  beforeAll(async () => {
    configureLogger({ writeLog: () => {} });
    tmpDir = fs.mkdtempSync(join(os.tmpdir(), 'remi-web-transcript-not-found-'));
    const projectsDir = join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const discovery = new TranscriptDiscovery({ projectsDir });
    const sessionStore = new SessionStore(join(tmpDir, 'sessions.json'));
    const transcriptIndex = new TranscriptIndex(join(tmpDir, 'transcript-index.json'));
    const bindingStore = new SessionBindingStore(sessionStore, transcriptIndex);

    const port = await reserveRange(1);
    const reply: { adapter?: WebSocketAdapter } = {};
    const handlers = createTranscriptHandlers({
      isHiddenOwner: noHiddenOwner,
      transcriptDiscovery: discovery,
      harness: new ClaudeHarness(discovery),
      transcriptWatchers: new Map(),
      bindingStore,
      transcriptIndex,
      currentOwnedSession: () => null,
      subagentViews: new SubagentViewRegistry(),
      send: (connectionId, message) => reply.adapter?.sendRaw(connectionId, message) ?? false,
    });
    adapter = new WebSocketAdapter(
      { port },
      {
        onConnect: (connectionId) => {
          connectedId = connectionId;
        },
        onTranscriptLoadRequest: handlers.onTranscriptLoadRequest,
      },
    );
    reply.adapter = adapter;
    await adapter.start();

    client = new WebSocketClient(
      { url: `ws://localhost:${port}/ws`, heartbeatInterval: 0, connectionTimeout: 2000 },
      { onMessage: (msg) => received.push(msg) },
    );
    client.connect();
    await waitFor(() => client.isConnected || client.isTransportOpen);
    client.send(createHello(generateId(), '0.0.0-test'));
    await waitFor(() => connectedId !== null);
  });

  afterAll(async () => {
    client.disconnect();
    await adapter.stop();
    __resetLoggerForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('maps NOT_FOUND from real daemon handler to human copy while preserving sessionId in details', async () => {
    const missingId = generateId();
    const before = received.length;
    client.send(createTranscriptLoadRequest(missingId));
    await waitFor(() =>
      received.slice(before).some((m) => m.type === 'error' && m.code === 'NOT_FOUND'),
    );
    const err = received
      .slice(before)
      .find((m): m is ErrorMessage => m.type === 'error' && m.code === 'NOT_FOUND');
    expect(err).toBeDefined();
    if (!err) return;
    expect(err.message).not.toContain(missingId);
    expect(err.details).toEqual({ sessionId: missingId });
    expect(formatDaemonErrorText(err)).toBe(TRANSCRIPT_NOT_FOUND_COPY);
  });

  test('maps legacy UUID-bearing and detail-carrying transcript NOT_FOUND to human copy', () => {
    const rawId = '11111111-1111-1111-1111-111111111111';
    expect(
      formatDaemonErrorText({
        code: 'NOT_FOUND',
        message: `Transcript for session ${rawId} not found`,
      }),
    ).toBe("This session's history is not available yet.");
    expect(
      formatDaemonErrorText({
        code: 'NOT_FOUND',
        message: `Subagent transcript not ready: ${rawId}`,
      }),
    ).toBe("This session's history is not available yet.");
    expect(
      formatDaemonErrorText({
        code: 'NOT_FOUND',
        message: 'Any text',
        details: { sessionId: rawId },
      }),
    ).toBe("This session's history is not available yet.");
    expect(
      formatDaemonErrorText({
        code: 'NOT_FOUND',
        message: 'Any text',
        details: { currentSessionId: rawId },
      }),
    ).toBe("This session's history is not available yet.");
  });

  test('does not rewrite non-transcript NOT_FOUND errors such as bullet expand refusals', () => {
    const rawId = '11111111-1111-1111-1111-111111111111';
    expect(
      formatDaemonErrorText({
        code: 'NOT_FOUND',
        message: `Session ${rawId} not found`,
      }),
    ).toBe(`Session ${rawId} not found`);
    expect(formatDaemonErrorText({ code: 'NOT_FOUND', message: undefined })).toBe('unknown');
  });

  test('preserves non-NOT_FOUND error text and defaults missing messages to unknown', () => {
    expect(
      formatDaemonErrorText({
        code: 'LOAD_FAILED',
        message: 'Failed to load transcript: EACCES',
      }),
    ).toBe('Failed to load transcript: EACCES');
    expect(formatDaemonErrorText({ code: 'INTERNAL' })).toBe('unknown');
  });

  test('failedTranscriptSessionId clears loaded marker only for NOT_FOUND and LOAD_FAILED with details.sessionId', () => {
    const sid = '11111111-1111-1111-1111-111111111111';
    expect(failedTranscriptSessionId({ code: 'NOT_FOUND', details: { sessionId: sid } })).toBe(sid);
    expect(failedTranscriptSessionId({ code: 'LOAD_FAILED', details: { sessionId: sid } })).toBe(
      sid,
    );
    expect(failedTranscriptSessionId({ code: 'NOT_FOUND' })).toBeUndefined();
    expect(failedTranscriptSessionId({ code: 'LOAD_FAILED', details: {} })).toBeUndefined();
    expect(
      failedTranscriptSessionId({ code: 'NOT_FOUND', details: { sessionId: '' } }),
    ).toBeUndefined();
    expect(
      failedTranscriptSessionId({ code: 'PROMPT_WAITING', details: { sessionId: sid } }),
    ).toBeUndefined();
  });

  test('App.tsx routes daemon errors and retry unblocking through transcript-error helpers', () => {
    expect(APP_TSX_SOURCE).toContain('useProtocolMessageHandler(');
    expect(DISPATCH_SOURCE).toContain('formatDaemonErrorText(message)');
    expect(DISPATCH_SOURCE).toContain('failedTranscriptSessionId(message)');
  });
});

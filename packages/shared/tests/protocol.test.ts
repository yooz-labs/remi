/**
 * Tests for messaging protocol.
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { SESSION_CHAT_MODES, isSessionChatMode, legacySessionChatMode } from '../src/harness.ts';
import {
  INPUT_NOT_DELIVERED_ERROR_CODE,
  INPUT_NOT_DELIVERED_MESSAGE,
  MessageIdTracker,
  PROMPT_WAITING_ERROR_CODE,
  PROMPT_WAITING_HELD_MESSAGE,
  PROMPT_WAITING_MESSAGE,
  createAck,
  createAgentOutput,
  createAuqAnswer,
  createBulletExpandRequest,
  createBulletExpandResponse,
  createCancelQuestion,
  createDetachSession,
  createDetachSessionAck,
  createEdit,
  createError,
  createHello,
  createHelloAck,
  createHubStatus,
  createInputNotDeliveredError,
  createPing,
  createPong,
  createPromptWaitingError,
  createQuestion,
  createQuestionResolved,
  createQuestionSnapshot,
  createRemiStatus,
  createReplayBatch,
  createResumeSessionRequest,
  createResumeSessionResponse,
  createSessionHistoryRequest,
  createSessionHistoryResponse,
  createSessionListRequest,
  createSessionListResponse,
  createSessionUpdate,
  createStructuredAgentOutput,
  createTranscriptContent,
  createUnregisterDeviceToken,
  createUserInput,
  deserialize,
  generateId,
  isValidMessage,
  now,
  serialize,
} from '../src/protocol.ts';
import type { AgentOutputMessage, HelloMessage, HubStatusMessage } from '../src/protocol.ts';
import type {
  Acknowledgment,
  DiscoverableSession,
  Message,
  Question,
  StructuredMessage,
} from '../src/types.ts';

describe('generateId()', () => {
  test('generates valid UUID v4 format', () => {
    const id = generateId();
    // UUID v4 format: xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    expect(id).toMatch(uuidRegex);
  });

  test('generates unique IDs', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      ids.add(generateId());
    }
    expect(ids.size).toBe(1000);
  });

  test('is cryptographically random', () => {
    // Generate many IDs and check for basic randomness
    const ids = Array.from({ length: 100 }, () => generateId());

    // All should be different
    const uniqueIds = new Set(ids);
    expect(uniqueIds.size).toBe(100);

    // Check that IDs don't have predictable patterns
    const firstChars = ids.map((id) => id[0]);
    const uniqueFirstChars = new Set(firstChars);
    // Should have variety in first character (statistically likely to have > 5 different)
    expect(uniqueFirstChars.size).toBeGreaterThan(5);
  });
});

describe('now()', () => {
  test('returns ISO 8601 timestamp', () => {
    const timestamp = now();
    // ISO 8601 format
    expect(timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  test('returns current time', () => {
    const before = Date.now();
    const timestamp = now();
    const after = Date.now();

    const parsed = new Date(timestamp).getTime();
    expect(parsed).toBeGreaterThanOrEqual(before);
    expect(parsed).toBeLessThanOrEqual(after);
  });

  test('timestamps are monotonically increasing', () => {
    const timestamps: string[] = [];
    for (let i = 0; i < 10; i++) {
      timestamps.push(now());
    }

    for (let i = 1; i < timestamps.length; i++) {
      // biome-ignore lint/style/noNonNullAssertion: index bounded by loop condition
      const prev = timestamps[i - 1]!;
      // biome-ignore lint/style/noNonNullAssertion: index bounded by loop condition
      const curr = timestamps[i]!;
      expect(prev <= curr).toBe(true);
    }
  });
});

describe('serialize()', () => {
  test('serializes hello message', () => {
    const msg = createHello('client-123', '1.0.0');
    const json = serialize(msg);
    const parsed = JSON.parse(json);

    expect(parsed.type).toBe('hello');
    expect(parsed.clientId).toBe('client-123');
    expect(parsed.clientVersion).toBe('1.0.0');
  });

  test('serializes ping message', () => {
    const msg = createPing();
    const json = serialize(msg);
    const parsed = JSON.parse(json);

    expect(parsed.type).toBe('ping');
    expect(typeof parsed.id).toBe('string');
    expect(typeof parsed.timestamp).toBe('string');
  });

  test('preserves all message fields', () => {
    const message: Message = {
      id: 'msg-123',
      sessionId: 'session-456',
      sender: 'agent',
      content: 'Hello, world!',
      createdAt: '2026-01-10T00:00:00.000Z',
      state: 'sent',
      stateChangedAt: '2026-01-10T00:00:01.000Z',
      isEditing: false,
      tool: 'Reading file',
    };
    const msg = createAgentOutput(message);
    const json = serialize(msg);
    const parsed = JSON.parse(json);

    expect(parsed.message.id).toBe('msg-123');
    expect(parsed.message.tool).toBe('Reading file');
  });

  test('handles special characters in content', () => {
    const message: Message = {
      id: 'msg-123',
      sessionId: 'session-456',
      sender: 'agent',
      content: 'Line1\nLine2\tTabbed\r\nWindows line',
      createdAt: '2026-01-10T00:00:00.000Z',
      state: 'sent',
      stateChangedAt: '2026-01-10T00:00:01.000Z',
      isEditing: false,
    };
    const msg = createAgentOutput(message);
    const json = serialize(msg);
    const parsed = JSON.parse(json);

    expect(parsed.message.content).toBe('Line1\nLine2\tTabbed\r\nWindows line');
  });

  test('handles unicode in content', () => {
    const message: Message = {
      id: 'msg-123',
      sessionId: 'session-456',
      sender: 'user',
      content: '你好世界 🌍 مرحبا',
      createdAt: '2026-01-10T00:00:00.000Z',
      state: 'sent',
      stateChangedAt: '2026-01-10T00:00:01.000Z',
      isEditing: false,
    };
    const msg = createAgentOutput(message);
    const json = serialize(msg);
    const parsed = JSON.parse(json);

    expect(parsed.message.content).toBe('你好世界 🌍 مرحبا');
  });
});

describe('deserialize()', () => {
  test('deserializes valid hello message', () => {
    const original = createHello('client-123', '1.0.0');
    const json = serialize(original);
    const parsed = deserialize(json);

    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe('hello');
    expect((parsed as HelloMessage).clientId).toBe('client-123');
  });

  test('deserializes valid ping message', () => {
    const original = createPing();
    const json = serialize(original);
    const parsed = deserialize(json);

    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe('ping');
  });

  test('accepts a raw unregister_device_token payload (#690)', () => {
    const json = JSON.stringify({
      type: 'unregister_device_token',
      id: generateId(),
      timestamp: now(),
      token: 'ios-device-token-abc',
    });
    const parsed = deserialize(json);

    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe('unregister_device_token');
  });

  test('returns null for invalid JSON', () => {
    const result = deserialize('not valid json');
    expect(result).toBeNull();
  });

  test('returns null for empty string', () => {
    const result = deserialize('');
    expect(result).toBeNull();
  });

  test('returns null for null value', () => {
    const result = deserialize('null');
    expect(result).toBeNull();
  });

  test('returns null for array', () => {
    const result = deserialize('[1, 2, 3]');
    expect(result).toBeNull();
  });

  test('returns null for missing type field', () => {
    const result = deserialize('{"id": "123", "timestamp": "2026-01-10T00:00:00.000Z"}');
    expect(result).toBeNull();
  });

  test('returns null for missing id field', () => {
    const result = deserialize('{"type": "ping", "timestamp": "2026-01-10T00:00:00.000Z"}');
    expect(result).toBeNull();
  });

  test('returns null for missing timestamp field', () => {
    const result = deserialize('{"type": "ping", "id": "123"}');
    expect(result).toBeNull();
  });

  test('returns null for invalid type', () => {
    const result = deserialize(
      '{"type": "invalid_type", "id": "123", "timestamp": "2026-01-10T00:00:00.000Z"}',
    );
    expect(result).toBeNull();
  });

  test('returns null for non-string type', () => {
    const result = deserialize(
      '{"type": 123, "id": "123", "timestamp": "2026-01-10T00:00:00.000Z"}',
    );
    expect(result).toBeNull();
  });

  test('deserializes all valid message types', () => {
    const validTypes = [
      'hello',
      'hello_ack',
      'agent_output',
      'structured_agent_output',
      'user_input',
      'ack',
      'edit',
      'question',
      'answer',
      'session_update',
      'ping',
      'pong',
      'error',
      'replay_batch',
      'bullet_expand_request',
      'bullet_expand_response',
      'session_list_request',
      'session_list_response',
      'transcript_content',
      'question_resolved',
    ] as const;

    for (const type of validTypes) {
      const json = JSON.stringify({
        type,
        id: generateId(),
        timestamp: now(),
      });
      const result = deserialize(json);
      expect(result).not.toBeNull();
      expect(result?.type).toBe(type);
    }
  });

  test('roundtrip preserves message integrity', () => {
    const message: Message = {
      id: 'msg-123',
      sessionId: 'session-456',
      sender: 'agent',
      content: 'Test content with special chars: \n\t"quotes"',
      createdAt: '2026-01-10T00:00:00.000Z',
      state: 'delivered',
      stateChangedAt: '2026-01-10T00:00:01.000Z',
      isEditing: true,
      editedAt: '2026-01-10T00:00:02.000Z',
      tool: 'bash',
    };

    const original = createAgentOutput(message);
    const json = serialize(original);
    const parsed = deserialize(json) as AgentOutputMessage;

    expect(parsed.type).toBe('agent_output');
    expect(parsed.message.id).toBe(message.id);
    expect(parsed.message.content).toBe(message.content);
    expect(parsed.message.tool).toBe(message.tool);
    expect(parsed.message.isEditing).toBe(message.isEditing);
  });
});

describe('createAuqAnswer() / createCancelQuestion() (#627)', () => {
  test('createAuqAnswer carries selections, empty answer, no cancel', () => {
    const sessionId = generateId();
    const questionId = generateId();
    const selections = [
      { questionIndex: 0, optionIndices: [1] },
      { questionIndex: 1, optionIndices: [0, 2] },
    ];
    const msg = createAuqAnswer(sessionId, questionId, selections);
    expect(msg.type).toBe('answer');
    expect(msg.sessionId).toBe(sessionId);
    expect(msg.questionId).toBe(questionId);
    expect(msg.answer).toBe('');
    expect(msg.selections).toEqual(selections);
    expect(msg.cancel).toBeUndefined();
  });

  test('createAuqAnswer includes claudeSessionId when provided + round-trips', () => {
    const sessionId = generateId();
    const questionId = generateId();
    const claude = generateId();
    const msg = createAuqAnswer(
      sessionId,
      questionId,
      [{ questionIndex: 0, optionIndices: [0] }],
      claude,
    );
    expect(msg.claudeSessionId).toBe(claude);
    const parsed = deserialize(serialize(msg));
    expect(parsed?.type).toBe('answer');
    if (parsed?.type === 'answer') {
      expect(parsed.selections).toEqual([{ questionIndex: 0, optionIndices: [0] }]);
    }
  });

  test('createCancelQuestion sets cancel:true, empty answer, no selections', () => {
    const sessionId = generateId();
    const questionId = generateId();
    const msg = createCancelQuestion(sessionId, questionId);
    expect(msg.type).toBe('answer');
    expect(msg.answer).toBe('');
    expect(msg.cancel).toBe(true);
    expect(msg.selections).toBeUndefined();
    // Survives the wire.
    const parsed = deserialize(serialize(msg));
    expect(parsed?.type).toBe('answer');
    if (parsed?.type === 'answer') expect(parsed.cancel).toBe(true);
  });
});

describe('createQuestionResolved() (#585 P7)', () => {
  test('builds a well-formed question_resolved message', () => {
    const sessionId = generateId();
    const questionId = generateId();
    const msg = createQuestionResolved(sessionId, questionId, 'answered');
    expect(msg.type).toBe('question_resolved');
    expect(msg.sessionId).toBe(sessionId);
    expect(msg.questionId).toBe(questionId);
    expect(msg.reason).toBe('answered');
    expect(typeof msg.id).toBe('string');
    expect(typeof msg.timestamp).toBe('string');
  });

  test('round-trips through serialize/deserialize for every reason', () => {
    const reasons = ['answered', 'auto_approved', 'auto_denied', 'cancelled'] as const;
    for (const reason of reasons) {
      const sessionId = generateId();
      const questionId = generateId();
      const original = createQuestionResolved(sessionId, questionId, reason);
      const parsed = deserialize(serialize(original));
      expect(parsed).not.toBeNull();
      expect(parsed?.type).toBe('question_resolved');
      if (parsed?.type === 'question_resolved') {
        expect(parsed.sessionId).toBe(sessionId);
        expect(parsed.questionId).toBe(questionId);
        expect(parsed.reason).toBe(reason);
      }
    }
  });
});

describe('createQuestionSnapshot() (#798)', () => {
  test('builds a well-formed question_snapshot message', () => {
    const sessionId = generateId();
    const q1 = generateId();
    const q2 = generateId();
    const msg = createQuestionSnapshot(sessionId, [q1, q2]);
    expect(msg.type).toBe('question_snapshot');
    expect(msg.sessionId).toBe(sessionId);
    expect(msg.questionIds).toEqual([q1, q2]);
    expect(typeof msg.id).toBe('string');
    expect(typeof msg.timestamp).toBe('string');
  });

  test('round-trips through serialize/deserialize, including an empty set', () => {
    const sessionId = generateId();
    const original = createQuestionSnapshot(sessionId, []);
    const parsed = deserialize(serialize(original));
    expect(parsed).not.toBeNull();
    expect(parsed?.type).toBe('question_snapshot');
    if (parsed?.type === 'question_snapshot') {
      expect(parsed.sessionId).toBe(sessionId);
      expect(parsed.questionIds).toEqual([]);
    }
  });

  test('copies questionIds: later mutation of the source array does not leak into the message', () => {
    const ids = [generateId(), generateId()];
    const msg = createQuestionSnapshot(generateId(), ids);
    ids.push(generateId());
    expect(msg.questionIds).toHaveLength(2);
  });
});

describe('createRemiStatus() (#754)', () => {
  function mkRemiStatus() {
    return {
      pid: 1,
      connections: 2,
      sessionStatus: 'thinking' as const,
      adapters: ['ws'],
      wsPort: 19924,
      sessionId: null,
      repo: 'remi',
      branch: 'develop',
      attached: true,
      queuedCount: 1,
    };
  }

  test('builds a well-formed remi_status message that round-trips', () => {
    const sessionId = generateId();
    const msg = createRemiStatus(sessionId, mkRemiStatus());
    expect(msg.type).toBe('remi_status');
    expect(msg.sessionId).toBe(sessionId);
    const parsed = deserialize(serialize(msg));
    expect(parsed?.type).toBe('remi_status');
    if (parsed?.type === 'remi_status') {
      expect(parsed.status.attached).toBe(true);
      expect(parsed.status.queuedCount).toBe(1);
      // #1125: a current daemon no longer emits the deprecated field.
      expect('autoApprove' in parsed.status).toBe(false);
    }
  });

  test('snapshots the status: later mutation of the source does not leak into the message', () => {
    const status = mkRemiStatus();
    const msg = createRemiStatus(generateId(), status);
    status.attached = false;
    expect(msg.status.attached).toBe(true);
  });

  test('an older status that still carries autoApprove is copied one level deep', () => {
    const status = {
      ...mkRemiStatus(),
      autoApprove: { inFlight: 0, sinceS: 0, lastVerdict: 'none' as const, lastVerdictAtS: 0 },
    };
    const msg = createRemiStatus(generateId(), status);
    status.autoApprove.inFlight = 5;
    expect(msg.status.autoApprove?.inFlight).toBe(0);
  });
});

describe('createHubStatus() (#650, #786/#787)', () => {
  test('builds a well-formed hub_status message with the base counts only', () => {
    const msg = createHubStatus({
      localClients: 1,
      remoteClients: 2,
      sessions: 3,
      hubVersion: '9.9.9-test',
    });
    expect(msg.type).toBe('hub_status');
    expect(msg.localClients).toBe(1);
    expect(msg.remoteClients).toBe(2);
    expect(msg.sessions).toBe(3);
    expect(msg.hubVersion).toBe('9.9.9-test');
    // Optional fields are genuinely absent, not present-but-undefined, so a
    // pre-#786 client's isValidMessage (type-only check) sees a frame that
    // looks exactly like it always has.
    expect('pendingQuestions' in msg).toBe(false);
    expect('questions' in msg).toBe(false);
  });

  test('carries pendingQuestions + questions when provided, and round-trips', () => {
    const questions = [
      {
        id: generateId(),
        sessionId: generateId(),
        sessionName: 'host:project/main',
        label: 'Permission: Bash',
        createdAt: now(),
      },
    ];
    const msg = createHubStatus({
      localClients: 0,
      remoteClients: 0,
      sessions: 1,
      hubVersion: '9.9.9-test',
      pendingQuestions: 1,
      questions,
    });
    expect(msg.pendingQuestions).toBe(1);
    expect(msg.questions).toEqual(questions);

    const parsed = deserialize(serialize(msg));
    expect(parsed?.type).toBe('hub_status');
    const status = parsed as HubStatusMessage;
    expect(status.pendingQuestions).toBe(1);
    expect(status.questions).toEqual(questions);
  });

  test('pendingQuestions: 0 is preserved, not dropped as falsy', () => {
    const msg = createHubStatus({
      localClients: 0,
      remoteClients: 0,
      sessions: 0,
      hubVersion: '9.9.9-test',
      pendingQuestions: 0,
      questions: [],
    });
    expect(msg.pendingQuestions).toBe(0);
    expect(msg.questions).toEqual([]);
  });
});

describe('Message factory functions', () => {
  describe('createHello()', () => {
    test('creates hello message with required fields', () => {
      const msg = createHello('client-123', '1.0.0');

      expect(msg.type).toBe('hello');
      expect(msg.clientId).toBe('client-123');
      expect(msg.clientVersion).toBe('1.0.0');
      expect(typeof msg.id).toBe('string');
      expect(typeof msg.timestamp).toBe('string');
    });

    test('generates unique ID each time', () => {
      const msg1 = createHello('client-123', '1.0.0');
      const msg2 = createHello('client-123', '1.0.0');

      expect(msg1.id).not.toBe(msg2.id);
    });
  });

  describe('createHelloAck()', () => {
    test('creates hello ack with required fields', () => {
      const msg = createHelloAck('1.0.0', 'session-456');

      expect(msg.type).toBe('hello_ack');
      expect(msg.serverVersion).toBe('1.0.0');
      expect(msg.sessionId).toBe('session-456');
    });

    test('creates a session-less hello ack (null sessionId, #542 hub)', () => {
      const msg = createHelloAck('1.0.0', null);

      expect(msg.type).toBe('hello_ack');
      expect(msg.sessionId).toBeNull();
    });

    test('a session-less hello ack round-trips through serialize/deserialize', () => {
      const msg = createHelloAck('1.0.0', null);
      const parsed = deserialize(serialize(msg));

      expect(parsed).not.toBeNull();
      expect(parsed?.type).toBe('hello_ack');
      expect((parsed as { sessionId?: unknown } | null)?.sessionId).toBeNull();
    });
  });

  describe('createAgentOutput()', () => {
    test('creates agent output with message', () => {
      const message: Message = {
        id: 'msg-123',
        sessionId: 'session-456',
        sender: 'agent',
        content: 'Hello',
        createdAt: '2026-01-10T00:00:00.000Z',
        state: 'sent',
        stateChangedAt: '2026-01-10T00:00:00.000Z',
        isEditing: false,
      };

      const msg = createAgentOutput(message);

      expect(msg.type).toBe('agent_output');
      expect(msg.message).toBe(message);
    });
  });

  describe('createUserInput()', () => {
    test('creates user input with content', () => {
      const msg = createUserInput('session-456', 'User message');

      expect(msg.type).toBe('user_input');
      expect(msg.sessionId).toBe('session-456');
      expect(msg.content).toBe('User message');
    });
  });

  describe('createAck()', () => {
    test('creates ack with acknowledgment', () => {
      const ack: Acknowledgment = {
        messageId: 'msg-123',
        state: 'delivered',
        timestamp: now(),
      };

      const msg = createAck(ack);

      expect(msg.type).toBe('ack');
      expect(msg.ack.messageId).toBe('msg-123');
      expect(msg.ack.state).toBe('delivered');
    });
  });

  describe('createEdit()', () => {
    test('creates edit message', () => {
      const msg = createEdit('msg-123', 'Updated content', true, 'bash');

      expect(msg.type).toBe('edit');
      expect(msg.messageId).toBe('msg-123');
      expect(msg.newContent).toBe('Updated content');
      expect(msg.isEditing).toBe(true);
      expect(msg.tool).toBe('bash');
    });

    test('tool is optional', () => {
      const msg = createEdit('msg-123', 'Updated content', false);

      expect(msg.tool).toBeUndefined();
    });
  });

  describe('createPing()', () => {
    test('creates ping message', () => {
      const msg = createPing();

      expect(msg.type).toBe('ping');
      expect(typeof msg.id).toBe('string');
    });
  });

  describe('createPong()', () => {
    test('creates pong message with ping ID', () => {
      const ping = createPing();
      const pong = createPong(ping.id);

      expect(pong.type).toBe('pong');
      expect(pong.pingId).toBe(ping.id);
    });
  });

  describe('createError()', () => {
    test('creates error message', () => {
      const msg = createError('E001', 'Something went wrong');

      expect(msg.type).toBe('error');
      expect(msg.code).toBe('E001');
      expect(msg.message).toBe('Something went wrong');
      expect(msg.details).toBeUndefined();
    });

    test('includes optional details', () => {
      const msg = createError('E002', 'Validation failed', {
        field: 'email',
        reason: 'invalid format',
      });

      expect(msg.details).toEqual({
        field: 'email',
        reason: 'invalid format',
      });
    });
  });

  describe('createPromptWaitingError() (#1140)', () => {
    test('is an error message with the PROMPT_WAITING code and the user-facing text', () => {
      const msg = createPromptWaitingError('session-1');

      expect(msg.type).toBe('error');
      expect(msg.code).toBe('PROMPT_WAITING');
      expect(msg.code).toBe(PROMPT_WAITING_ERROR_CODE);
      expect(msg.message).toBe(
        'Claude is waiting on a prompt. Answer it from its card or in the terminal (Esc dismisses it).',
      );
      expect(msg.message).toBe(PROMPT_WAITING_MESSAGE);
      expect(msg.details).toEqual({ sessionId: 'session-1' });
    });

    test('while a hook is held it says the prompt may be finishing, never that a dialog is up (#1126)', () => {
      const msg = createPromptWaitingError('session-1', 'message-1', PROMPT_WAITING_HELD_MESSAGE);

      expect(msg.code).toBe(PROMPT_WAITING_ERROR_CODE);
      expect(msg.message).toBe(
        'Claude is waiting on a prompt or finishing an approved step; answer the card or use the terminal.',
      );
      expect(msg.details).toEqual({ sessionId: 'session-1', messageId: 'message-1' });
    });

    test('names the refused input message when the client sent an id', () => {
      const msg = createPromptWaitingError('session-1', 'message-1');

      expect(msg.details).toEqual({ sessionId: 'session-1', messageId: 'message-1' });
    });

    test('survives the wire: serialize, deserialize and validate', () => {
      const msg = createPromptWaitingError('session-1', 'message-1');
      const wire = serialize(msg);
      const back = deserialize(wire);

      expect(back).toEqual(msg);
      expect(isValidMessage(JSON.parse(wire))).toBe(true);
    });
  });

  describe('createInputNotDeliveredError() (#1140)', () => {
    test('is an error message with the INPUT_NOT_DELIVERED code and the user-facing text', () => {
      const msg = createInputNotDeliveredError('session-1', 'message-1');

      expect(msg.type).toBe('error');
      expect(msg.code).toBe('INPUT_NOT_DELIVERED');
      expect(msg.code).toBe(INPUT_NOT_DELIVERED_ERROR_CODE);
      expect(msg.message).toBe('Input was not delivered: the terminal is not accepting input.');
      expect(msg.message).toBe(INPUT_NOT_DELIVERED_MESSAGE);
      expect(msg.details).toEqual({ sessionId: 'session-1', messageId: 'message-1' });
    });

    test('details carry no message id when the client sent none, and the error survives the wire', () => {
      const msg = createInputNotDeliveredError('session-1');

      expect(msg.details).toEqual({ sessionId: 'session-1' });
      expect(deserialize(serialize(msg))).toEqual(msg);
    });
  });

  describe('createStructuredAgentOutput()', () => {
    test('creates structured output with message and update flag', () => {
      const structured: StructuredMessage = {
        id: 'msg-1',
        sessionId: 'session-1',
        sender: 'agent',
        content: 'Hello world',
        createdAt: now(),
        state: 'sent',
        stateChangedAt: now(),
        isEditing: false,
        bullets: [
          {
            bulletId: 1,
            content: 'Hello world',
            type: 'dash',
            startLine: 0,
            endLine: 0,
            hasCodeBlock: false,
          },
        ],
      };

      const msg = createStructuredAgentOutput(structured, false);
      expect(msg.type).toBe('structured_agent_output');
      expect(msg.message).toBe(structured);
      expect(msg.isUpdate).toBe(false);
      expect(msg.changedBulletIds).toBeUndefined();
    });

    test('includes changed bullet IDs for updates', () => {
      const structured: StructuredMessage = {
        id: 'msg-1',
        sessionId: 'session-1',
        sender: 'agent',
        content: 'Updated',
        createdAt: now(),
        state: 'sent',
        stateChangedAt: now(),
        isEditing: true,
        bullets: [
          {
            bulletId: 1,
            content: 'First',
            type: 'dash',
            startLine: 0,
            endLine: 0,
            hasCodeBlock: false,
          },
          {
            bulletId: 2,
            content: 'Second',
            type: 'dash',
            startLine: 1,
            endLine: 1,
            hasCodeBlock: false,
          },
        ],
      };

      const msg = createStructuredAgentOutput(structured, true, [2]);
      expect(msg.isUpdate).toBe(true);
      expect(msg.changedBulletIds).toEqual([2]);
    });
  });

  describe('createQuestion()', () => {
    test('creates question message', () => {
      const question: Question = {
        id: generateId(),
        text: 'Do you want to continue?',
        allowsFreeText: false,
        isAnswered: false,
        options: [
          { label: 'Yes', value: 'y', isRecommended: true, isYes: true, isNo: false },
          { label: 'No', value: 'n', isRecommended: false, isYes: false, isNo: true },
        ],
      };

      const msg = createQuestion(question, generateId());
      expect(msg.type).toBe('question');
      expect(msg.question).toBe(question);
      expect(msg.question.text).toBe('Do you want to continue?');
      expect(msg.question.options.length).toBe(2);
    });

    test('creates question message with sessionId', () => {
      const question: Question = {
        id: generateId(),
        text: 'Allow this action?',
        allowsFreeText: false,
        isAnswered: false,
        options: [],
      };
      const sid = generateId();

      const msg = createQuestion(question, sid);
      expect(msg.type).toBe('question');
      expect(msg.question).toBe(question);
      expect(msg.sessionId).toBe(sid);
    });

    test('carries the agentId from the question payload', () => {
      const question: Question = {
        id: generateId(),
        text: 'Continue?',
        allowsFreeText: false,
        isAnswered: false,
        options: [],
        agentId: 'subagent-7',
      };

      const msg = createQuestion(question, generateId());
      expect(msg.type).toBe('question');
      expect(msg.question.agentId).toBe('subagent-7');
    });
  });

  describe('createSessionUpdate()', () => {
    test('creates session update with thinking status', () => {
      const msg = createSessionUpdate('session-1', 'thinking');
      expect(msg.type).toBe('session_update');
      expect(msg.session.id).toBe('session-1');
      expect(msg.session.status).toBe('thinking');
      expect(msg.session.isActive).toBe(true);
    });

    test('creates session update with idle status (inactive)', () => {
      const msg = createSessionUpdate('session-1', 'idle');
      expect(msg.session.status).toBe('idle');
      expect(msg.session.isActive).toBe(false);
    });

    test('creates session update with executing status', () => {
      const msg = createSessionUpdate('session-1', 'executing', 'Bash');
      expect(msg.session.status).toBe('executing');
      expect(msg.session.isActive).toBe(true);
    });
  });

  describe('createReplayBatch()', () => {
    test('creates replay batch with messages', () => {
      const messages = [createPing(), createPong(generateId())];
      const msg = createReplayBatch('session-1', messages, true);

      expect(msg.type).toBe('replay_batch');
      expect(msg.sessionId).toBe('session-1');
      expect(msg.messages.length).toBe(2);
      expect(msg.isComplete).toBe(true);
    });

    test('creates incomplete replay batch', () => {
      const msg = createReplayBatch('session-1', [createPing()], false);
      expect(msg.isComplete).toBe(false);
    });

    test('creates empty replay batch', () => {
      const msg = createReplayBatch('session-1', [], true);
      expect(msg.messages.length).toBe(0);
      expect(msg.isComplete).toBe(true);
    });
  });

  describe('createBulletExpandRequest()', () => {
    test('creates bullet expand request', () => {
      const msg = createBulletExpandRequest('session-1', 42);
      expect(msg.type).toBe('bullet_expand_request');
      expect(msg.sessionId).toBe('session-1');
      expect(msg.bulletId).toBe(42);
    });
  });

  describe('createBulletExpandResponse()', () => {
    test('creates bullet expand response', () => {
      const requestId = generateId();
      const msg = createBulletExpandResponse(42, 'Full bullet content here', requestId);

      expect(msg.type).toBe('bullet_expand_response');
      expect(msg.bulletId).toBe(42);
      expect(msg.fullContent).toBe('Full bullet content here');
      expect(msg.requestId).toBe(requestId);
    });
  });

  describe('createSessionListRequest()', () => {
    test('creates session list request without includeExternal', () => {
      const msg = createSessionListRequest();
      expect(msg.type).toBe('session_list_request');
      expect(msg.includeExternal).toBeUndefined();
    });

    test('creates session list request with includeExternal true', () => {
      const msg = createSessionListRequest(true);
      expect(msg.includeExternal).toBe(true);
    });

    test('creates session list request with includeExternal false', () => {
      const msg = createSessionListRequest(false);
      expect(msg.includeExternal).toBe(false);
    });
  });

  describe('createSessionListResponse()', () => {
    test('creates session list response with sessions', () => {
      const requestId = generateId();
      const sessions = [
        {
          sessionId: 'session-1',
          projectPath: '/home/user/project',
          status: 'active' as const,
          lastActivity: now(),
          messageCount: 5,
          canAttach: true,
          canResume: false,
          source: 'daemon' as const,
        },
      ];

      const msg = createSessionListResponse(sessions, requestId);
      expect(msg.type).toBe('session_list_response');
      expect(msg.sessions.length).toBe(1);
      expect(msg.sessions[0]?.sessionId).toBe('session-1');
      expect(msg.requestId).toBe(requestId);
    });

    test('creates session list response with empty sessions', () => {
      const requestId = generateId();
      const msg = createSessionListResponse([], requestId);
      expect(msg.sessions.length).toBe(0);
    });
  });

  describe('createSessionHistoryRequest()', () => {
    test('creates request without limit', () => {
      const msg = createSessionHistoryRequest();
      expect(msg.type).toBe('session_history_request');
      expect(msg.limit).toBeUndefined();
    });

    test('creates request with limit', () => {
      const msg = createSessionHistoryRequest(10);
      expect(msg.type).toBe('session_history_request');
      expect(msg.limit).toBe(10);
    });

    test('serializes and deserializes', () => {
      const msg = createSessionHistoryRequest(5);
      const serialized = serialize(msg);
      const deserialized = deserialize(serialized);
      expect(deserialized).not.toBeNull();
      expect(deserialized?.type).toBe('session_history_request');
    });
  });

  describe('createSessionHistoryResponse()', () => {
    test('creates response with directories', () => {
      const requestId = generateId();
      const directories = [
        {
          directory: '/home/user/project',
          lastUsed: now(),
          sessionCount: 3,
          displayName: 'project',
        },
      ];

      const msg = createSessionHistoryResponse(directories, requestId);
      expect(msg.type).toBe('session_history_response');
      expect(msg.directories.length).toBe(1);
      expect(msg.directories[0]?.directory).toBe('/home/user/project');
      expect(msg.directories[0]?.sessionCount).toBe(3);
      expect(msg.requestId).toBe(requestId);
    });

    test('creates response with empty directories', () => {
      const requestId = generateId();
      const msg = createSessionHistoryResponse([], requestId);
      expect(msg.directories.length).toBe(0);
    });

    test('serializes and deserializes', () => {
      const requestId = generateId();
      const msg = createSessionHistoryResponse(
        [
          {
            directory: '/tmp/test',
            lastUsed: now(),
            sessionCount: 1,
            displayName: 'test',
          },
        ],
        requestId,
      );
      const serialized = serialize(msg);
      const deserialized = deserialize(serialized);
      expect(deserialized).not.toBeNull();
      expect(deserialized?.type).toBe('session_history_response');
    });
  });

  describe('createResumeSessionRequest()', () => {
    test('creates request with session ID', () => {
      const msg = createResumeSessionRequest('session-abc-123');
      expect(msg.type).toBe('resume_session_request');
      expect(msg.sessionId).toBe('session-abc-123');
      expect(msg.id).toBeDefined();
      expect(msg.timestamp).toBeDefined();
    });

    test('serializes and deserializes', () => {
      const msg = createResumeSessionRequest('session-abc-123');
      const serialized = serialize(msg);
      const deserialized = deserialize(serialized);
      expect(deserialized).not.toBeNull();
      expect(deserialized?.type).toBe('resume_session_request');
    });
  });

  describe('createResumeSessionResponse()', () => {
    test('creates successful response with new session ID', () => {
      const requestId = generateId();
      const newSessionId = generateId();
      const msg = createResumeSessionResponse(true, requestId, newSessionId);
      expect(msg.type).toBe('resume_session_response');
      expect(msg.success).toBe(true);
      expect(msg.sessionId).toBe(newSessionId);
      expect(msg.requestId).toBe(requestId);
      expect(msg.error).toBeUndefined();
    });

    test('creates failed response with error', () => {
      const requestId = generateId();
      const msg = createResumeSessionResponse(false, requestId, undefined, 'Session not found');
      expect(msg.type).toBe('resume_session_response');
      expect(msg.success).toBe(false);
      expect(msg.sessionId).toBeUndefined();
      expect(msg.error).toBe('Session not found');
      expect(msg.requestId).toBe(requestId);
    });

    test('serializes and deserializes', () => {
      const requestId = generateId();
      const msg = createResumeSessionResponse(true, requestId, generateId());
      const serialized = serialize(msg);
      const deserialized = deserialize(serialized);
      expect(deserialized).not.toBeNull();
      expect(deserialized?.type).toBe('resume_session_response');
    });

    test('carries the port of the child daemon a hub started for the resume (#1129)', () => {
      const requestId = generateId();
      const sessionId = generateId();
      const msg = createResumeSessionResponse(
        true,
        requestId,
        sessionId,
        undefined,
        undefined,
        19931,
      );
      expect(msg.port).toBe(19931);
      expect(deserialize(serialize(msg))).toMatchObject({ success: true, sessionId, port: 19931 });
    });

    test("leaves port off when there is none, so a session daemon's response is unchanged (#1129)", () => {
      const msg = createResumeSessionResponse(true, generateId(), generateId());
      expect('port' in msg).toBe(false);
      const failed = createResumeSessionResponse(false, generateId(), undefined, 'no');
      expect('port' in failed).toBe(false);
    });

    test('carries an optional machine-readable errorCode on failure (#1124)', () => {
      const requestId = generateId();
      const msg = createResumeSessionResponse(
        false,
        requestId,
        undefined,
        'Hub cannot resume',
        'UNSUPPORTED',
      );
      expect(msg.success).toBe(false);
      expect(msg.error).toBe('Hub cannot resume');
      expect(msg.errorCode).toBe('UNSUPPORTED');
      const roundTrip = deserialize(serialize(msg));
      expect((roundTrip as { errorCode?: string } | null)?.errorCode).toBe('UNSUPPORTED');
    });

    test('omits errorCode when none is given, so existing failures are unchanged (#1124)', () => {
      const msg = createResumeSessionResponse(false, generateId(), undefined, 'Session not found');
      expect('errorCode' in msg).toBe(false);
      const ok = createResumeSessionResponse(true, generateId(), generateId());
      expect('errorCode' in ok).toBe(false);
    });
  });

  describe('createDetachSession()', () => {
    test('creates detach request with session ID', () => {
      const sessionId = generateId();
      const msg = createDetachSession(sessionId);
      expect(msg.type).toBe('detach_session');
      expect(msg.sessionId).toBe(sessionId);
      expect(msg.id).toBeDefined();
      expect(msg.timestamp).toBeDefined();
    });

    test('serializes and deserializes', () => {
      const msg = createDetachSession(generateId());
      const serialized = serialize(msg);
      const deserialized = deserialize(serialized);
      expect(deserialized).not.toBeNull();
      expect(deserialized?.type).toBe('detach_session');
    });
  });

  describe('createDetachSessionAck()', () => {
    test('creates successful ack', () => {
      const sessionId = generateId();
      const msg = createDetachSessionAck(sessionId, true);
      expect(msg.type).toBe('detach_session_ack');
      expect(msg.sessionId).toBe(sessionId);
      expect(msg.success).toBe(true);
      expect(msg.error).toBeUndefined();
    });

    test('creates failed ack with error', () => {
      const sessionId = generateId();
      const msg = createDetachSessionAck(sessionId, false, 'Session not found');
      expect(msg.type).toBe('detach_session_ack');
      expect(msg.sessionId).toBe(sessionId);
      expect(msg.success).toBe(false);
      expect(msg.error).toBe('Session not found');
    });

    test('serializes and deserializes', () => {
      const msg = createDetachSessionAck(generateId(), true);
      const serialized = serialize(msg);
      const deserialized = deserialize(serialized);
      expect(deserialized).not.toBeNull();
      expect(deserialized?.type).toBe('detach_session_ack');
    });
  });

  describe('createUnregisterDeviceToken() (#690)', () => {
    test('creates unregister request carrying the token', () => {
      const msg = createUnregisterDeviceToken('ios-device-token-abc');
      expect(msg.type).toBe('unregister_device_token');
      expect(msg.token).toBe('ios-device-token-abc');
      expect(msg.id).toBeDefined();
      expect(msg.timestamp).toBeDefined();
    });

    test('serializes and deserializes', () => {
      const msg = createUnregisterDeviceToken('ios-device-token-abc');
      const serialized = serialize(msg);
      const deserialized = deserialize(serialized);
      expect(deserialized).not.toBeNull();
      expect(deserialized?.type).toBe('unregister_device_token');
      expect((deserialized as { token: string }).token).toBe('ios-device-token-abc');
    });
  });

  describe('createTranscriptContent()', () => {
    test('creates transcript content for assistant', () => {
      const structured: StructuredMessage = {
        id: 'msg-1',
        sessionId: 'session-1',
        sender: 'agent',
        content: 'Hello',
        createdAt: now(),
        state: 'delivered',
        stateChangedAt: now(),
        isEditing: false,
        bullets: [
          {
            bulletId: 1,
            content: 'Hello',
            type: 'dash',
            startLine: 0,
            endLine: 0,
            hasCodeBlock: false,
          },
        ],
      };

      const msg = createTranscriptContent(
        'session-1',
        'entry-uuid-123',
        'assistant',
        'Hello',
        structured,
        false,
        { tools: ['Bash', 'Read'], model: 'claude-opus-4-5-20251101', hadThinking: true },
      );

      expect(msg.type).toBe('transcript_content');
      expect(msg.sessionId).toBe('session-1');
      expect(msg.entryUuid).toBe('entry-uuid-123');
      expect(msg.role).toBe('assistant');
      expect(msg.content).toBe('Hello');
      expect(msg.isUpdate).toBe(false);
      expect(msg.tools).toEqual(['Bash', 'Read']);
      expect(msg.model).toBe('claude-opus-4-5-20251101');
      expect(msg.hadThinking).toBe(true);
    });

    test('creates transcript content for user', () => {
      const structured: StructuredMessage = {
        id: 'msg-2',
        sessionId: 'session-1',
        sender: 'user',
        content: 'User input',
        createdAt: now(),
        state: 'delivered',
        stateChangedAt: now(),
        isEditing: false,
        bullets: [
          {
            bulletId: 1,
            content: 'User input',
            type: 'dash',
            startLine: 0,
            endLine: 0,
            hasCodeBlock: false,
          },
        ],
      };

      const msg = createTranscriptContent(
        'session-1',
        'entry-uuid-456',
        'user',
        'User input',
        structured,
        false,
      );

      expect(msg.type).toBe('transcript_content');
      expect(msg.role).toBe('user');
      expect(msg.tools).toBeUndefined();
      expect(msg.model).toBeUndefined();
      expect(msg.hadThinking).toBeUndefined();
    });

    test('omits empty tools array', () => {
      const structured: StructuredMessage = {
        id: 'msg-3',
        sessionId: 'session-1',
        sender: 'agent',
        content: 'No tools',
        createdAt: now(),
        state: 'delivered',
        stateChangedAt: now(),
        isEditing: false,
        bullets: [
          {
            bulletId: 1,
            content: 'No tools',
            type: 'dash',
            startLine: 0,
            endLine: 0,
            hasCodeBlock: false,
          },
        ],
      };

      const msg = createTranscriptContent(
        'session-1',
        'entry-uuid-789',
        'assistant',
        'No tools',
        structured,
        false,
        { tools: [] },
      );

      expect(msg.tools).toBeUndefined();
    });

    test('omits empty model string', () => {
      const structured: StructuredMessage = {
        id: 'msg-4',
        sessionId: 'session-1',
        sender: 'agent',
        content: 'test',
        createdAt: now(),
        state: 'delivered',
        stateChangedAt: now(),
        isEditing: false,
        bullets: [
          {
            bulletId: 1,
            content: 'test',
            type: 'dash',
            startLine: 0,
            endLine: 0,
            hasCodeBlock: false,
          },
        ],
      };

      const msg = createTranscriptContent(
        'session-1',
        'entry-uuid',
        'assistant',
        'test',
        structured,
        false,
        { model: '' },
      );

      expect(msg.model).toBeUndefined();
    });

    test('includes usage information', () => {
      const structured: StructuredMessage = {
        id: 'msg-5',
        sessionId: 'session-1',
        sender: 'agent',
        content: 'with usage',
        createdAt: now(),
        state: 'delivered',
        stateChangedAt: now(),
        isEditing: false,
        bullets: [
          {
            bulletId: 1,
            content: 'with usage',
            type: 'dash',
            startLine: 0,
            endLine: 0,
            hasCodeBlock: false,
          },
        ],
      };

      const msg = createTranscriptContent(
        'session-1',
        'entry-uuid',
        'assistant',
        'with usage',
        structured,
        false,
        { usage: { input_tokens: 100, output_tokens: 50 } },
      );

      expect(msg.usage).toEqual({ input_tokens: 100, output_tokens: 50 });
    });

    test('marks as update when isUpdate is true', () => {
      const structured: StructuredMessage = {
        id: 'msg-6',
        sessionId: 'session-1',
        sender: 'agent',
        content: 'updated',
        createdAt: now(),
        state: 'delivered',
        stateChangedAt: now(),
        isEditing: false,
        bullets: [
          {
            bulletId: 1,
            content: 'updated',
            type: 'dash',
            startLine: 0,
            endLine: 0,
            hasCodeBlock: false,
          },
        ],
      };

      const msg = createTranscriptContent(
        'session-1',
        'entry-uuid',
        'assistant',
        'updated',
        structured,
        true,
      );

      expect(msg.isUpdate).toBe(true);
    });
  });

  describe('createHello() with optional params', () => {
    test('includes directory when provided', () => {
      const msg = createHello('client-1', '1.0.0', { directory: '/home/user/project' });
      expect(msg.directory).toBe('/home/user/project');
    });

    test('includes resumeSessionId when provided', () => {
      const sessionId = generateId();
      const msg = createHello('client-1', '1.0.0', { resumeSessionId: sessionId });
      expect(msg.resumeSessionId).toBe(sessionId);
    });

    test('includes lastReceivedIndex when provided', () => {
      const msg = createHello('client-1', '1.0.0', { lastReceivedIndex: 42 });
      expect(msg.lastReceivedIndex).toBe(42);
    });

    test('includes all optional params together', () => {
      const sessionId = generateId();
      const msg = createHello('client-1', '1.0.0', {
        directory: '/path',
        resumeSessionId: sessionId,
        lastReceivedIndex: 10,
      });
      expect(msg.directory).toBe('/path');
      expect(msg.resumeSessionId).toBe(sessionId);
      expect(msg.lastReceivedIndex).toBe(10);
    });

    test('includes mode when provided', () => {
      const msg = createHello('client-1', '1.0.0', { mode: 'query' });
      expect(msg.mode).toBe('query');
    });

    test('omits mode when not provided', () => {
      const msg = createHello('client-1', '1.0.0');
      expect(msg.mode).toBeUndefined();
      expect('mode' in msg).toBe(false);
    });

    test('mode survives serialize/deserialize round-trip', () => {
      const msg = createHello('client-1', '1.0.0', { mode: 'query' });
      const serialized = serialize(msg);
      const deserialized = deserialize(serialized);
      expect(deserialized).not.toBeNull();
      expect(deserialized?.type).toBe('hello');
      expect((deserialized as typeof msg).mode).toBe('query');
    });

    test('explicit undefined options field is treated like missing', () => {
      const msg = createHello('client-1', '1.0.0', {
        directory: undefined,
        resumeSessionId: undefined,
        lastReceivedIndex: undefined,
        mode: undefined,
        deviceId: undefined,
      });
      expect('directory' in msg).toBe(false);
      expect('resumeSessionId' in msg).toBe(false);
      expect('lastReceivedIndex' in msg).toBe(false);
      expect('mode' in msg).toBe(false);
      expect('deviceId' in msg).toBe(false);
    });

    test('includes deviceId when provided (#662)', () => {
      const msg = createHello('client-1', '1.0.0', { deviceId: 'device-abc' });
      expect(msg.deviceId).toBe('device-abc');
    });

    test('omits deviceId when not provided (#662)', () => {
      const msg = createHello('client-1', '1.0.0');
      expect(msg.deviceId).toBeUndefined();
      expect('deviceId' in msg).toBe(false);
    });

    test('deviceId survives serialize/deserialize round-trip (#662)', () => {
      const msg = createHello('client-1', '1.0.0', { deviceId: 'device-abc' });
      const serialized = serialize(msg);
      const deserialized = deserialize(serialized);
      expect(deserialized).not.toBeNull();
      expect(deserialized?.type).toBe('hello');
      expect((deserialized as typeof msg).deviceId).toBe('device-abc');
    });
  });

  describe('createHelloAck() with resume info', () => {
    test('includes resume info when provided', () => {
      const msg = createHelloAck('1.0.0', 'session-1', {
        resumeInfo: { isResume: true, replayCount: 5, nextBulletId: 10 },
      });

      expect(msg.isResume).toBe(true);
      expect(msg.replayCount).toBe(5);
      expect(msg.nextBulletId).toBe(10);
    });

    test('omits resume info when not provided', () => {
      const msg = createHelloAck('1.0.0', 'session-1');
      expect(msg.isResume).toBeUndefined();
      expect(msg.replayCount).toBeUndefined();
      expect(msg.nextBulletId).toBeUndefined();
    });
  });

  describe('createHelloAck() with daemonVersion (#539)', () => {
    test('includes daemonVersion and round-trips', () => {
      const msg = createHelloAck('1.0.0', 'session-1', { daemonVersion: '0.6.19-dev.2' });
      expect(msg.daemonVersion).toBe('0.6.19-dev.2');
      const round = deserialize(serialize(msg));
      expect((round as typeof msg).daemonVersion).toBe('0.6.19-dev.2');
    });

    test('omits daemonVersion when not provided (pre-#539 wire shape)', () => {
      const msg = createHelloAck('1.0.0', 'session-1');
      expect('daemonVersion' in msg).toBe(false);
    });
  });

  describe('createHelloAck() with attachState (#662)', () => {
    test('includes attachState when provided', () => {
      const attached = createHelloAck('1.0.0', 'session-1', { attachState: 'attached' });
      expect(attached.attachState).toBe('attached');

      const queued = createHelloAck('1.0.0', 'session-1', { attachState: 'queued' });
      expect(queued.attachState).toBe('queued');
    });

    test('omits attachState when not provided', () => {
      const msg = createHelloAck('1.0.0', 'session-1');
      expect(msg.attachState).toBeUndefined();
      expect('attachState' in msg).toBe(false);
    });

    test('attachState survives serialize/deserialize round-trip', () => {
      const msg = createHelloAck('1.0.0', 'session-1', { attachState: 'queued' });
      const serialized = serialize(msg);
      const deserialized = deserialize(serialized);
      expect(deserialized).not.toBeNull();
      expect(deserialized?.type).toBe('hello_ack');
      expect((deserialized as typeof msg).attachState).toBe('queued');
    });
  });
});

describe('MessageIdTracker', () => {
  let tracker: MessageIdTracker;

  beforeEach(() => {
    tracker = new MessageIdTracker(100);
  });

  describe('checkAndMark()', () => {
    test('returns false for new ID (not duplicate)', () => {
      const id = generateId();
      expect(tracker.checkAndMark(id)).toBe(false);
    });

    test('returns true for seen ID (duplicate)', () => {
      const id = generateId();
      tracker.checkAndMark(id);
      expect(tracker.checkAndMark(id)).toBe(true);
    });

    test('tracks multiple different IDs', () => {
      const id1 = generateId();
      const id2 = generateId();
      const id3 = generateId();

      expect(tracker.checkAndMark(id1)).toBe(false);
      expect(tracker.checkAndMark(id2)).toBe(false);
      expect(tracker.checkAndMark(id3)).toBe(false);

      expect(tracker.checkAndMark(id1)).toBe(true);
      expect(tracker.checkAndMark(id2)).toBe(true);
      expect(tracker.checkAndMark(id3)).toBe(true);
    });

    test('recognizes duplicates regardless of order', () => {
      const ids = [generateId(), generateId(), generateId()];

      // Mark all
      for (const id of ids) {
        tracker.checkAndMark(id);
      }

      // Check in reverse order
      for (const id of ids.reverse()) {
        expect(tracker.checkAndMark(id)).toBe(true);
      }
    });
  });

  describe('size', () => {
    test('starts at zero', () => {
      expect(tracker.size).toBe(0);
    });

    test('increases with unique IDs', () => {
      tracker.checkAndMark(generateId());
      expect(tracker.size).toBe(1);

      tracker.checkAndMark(generateId());
      expect(tracker.size).toBe(2);
    });

    test('does not increase for duplicates', () => {
      const id = generateId();
      tracker.checkAndMark(id);
      expect(tracker.size).toBe(1);

      tracker.checkAndMark(id);
      expect(tracker.size).toBe(1);
    });
  });

  describe('LRU eviction', () => {
    test('evicts oldest when over capacity', () => {
      const smallTracker = new MessageIdTracker(5);
      const ids: string[] = [];

      // Add 5 IDs (at capacity)
      for (let i = 0; i < 5; i++) {
        const id = generateId();
        ids.push(id);
        smallTracker.checkAndMark(id);
      }

      expect(smallTracker.size).toBe(5);

      // Add one more, pushing oldest out
      const newId = generateId();
      smallTracker.checkAndMark(newId);

      // Size should still be 5 (capped)
      expect(smallTracker.size).toBe(5);

      // Oldest (ids[0]) should be evicted (no longer recognized as duplicate)
      // Note: checkAndMark will re-add it, so we can only check once
      // biome-ignore lint/style/noNonNullAssertion: ids array has known elements
      expect(smallTracker.checkAndMark(ids[0]!)).toBe(false);

      // After re-adding ids[0], ids[1] should now be evicted
      // The newest ID is still tracked
      expect(smallTracker.checkAndMark(newId)).toBe(true);
    });

    test('uses default size of 1000', () => {
      const defaultTracker = new MessageIdTracker();

      // Add 1000 IDs
      for (let i = 0; i < 1000; i++) {
        defaultTracker.checkAndMark(generateId());
      }

      expect(defaultTracker.size).toBe(1000);

      // Add one more
      defaultTracker.checkAndMark(generateId());
      expect(defaultTracker.size).toBe(1000);
    });

    test('evicts in FIFO order', () => {
      const smallTracker = new MessageIdTracker(3);
      const id1 = generateId();
      const id2 = generateId();
      const id3 = generateId();

      smallTracker.checkAndMark(id1);
      smallTracker.checkAndMark(id2);
      smallTracker.checkAndMark(id3);

      expect(smallTracker.size).toBe(3);

      // Add one more - id1 (oldest) should be evicted
      const id4 = generateId();
      smallTracker.checkAndMark(id4);

      // id1 should be evicted (first in, first out)
      expect(smallTracker.checkAndMark(id1)).toBe(false);

      // id4 should still be tracked (was added before id1 was re-added)
      expect(smallTracker.checkAndMark(id4)).toBe(true);

      // Size should still be capped at 3
      expect(smallTracker.size).toBe(3);
    });
  });

  describe('clear()', () => {
    test('removes all tracked IDs', () => {
      const id1 = generateId();
      const id2 = generateId();

      tracker.checkAndMark(id1);
      tracker.checkAndMark(id2);
      expect(tracker.size).toBe(2);

      tracker.clear();

      expect(tracker.size).toBe(0);
      expect(tracker.checkAndMark(id1)).toBe(false);
      expect(tracker.checkAndMark(id2)).toBe(false);
    });

    test('can track IDs after clear', () => {
      const id = generateId();
      tracker.checkAndMark(id);
      tracker.clear();

      expect(tracker.checkAndMark(id)).toBe(false);
      expect(tracker.checkAndMark(id)).toBe(true);
    });
  });

  describe('stress test', () => {
    test('handles many IDs efficiently', () => {
      const largeTracker = new MessageIdTracker(10000);
      const start = performance.now();

      // Add 10000 IDs
      for (let i = 0; i < 10000; i++) {
        largeTracker.checkAndMark(generateId());
      }

      const duration = performance.now() - start;
      expect(largeTracker.size).toBe(10000);
      // Should complete in reasonable time (less than 1 second)
      expect(duration).toBeLessThan(1000);
    });

    test('duplicate checking is fast', () => {
      const largeTracker = new MessageIdTracker(10000);
      const ids: string[] = [];

      // Add 10000 IDs
      for (let i = 0; i < 10000; i++) {
        const id = generateId();
        ids.push(id);
        largeTracker.checkAndMark(id);
      }

      const start = performance.now();

      // Check all as duplicates
      for (const id of ids) {
        expect(largeTracker.checkAndMark(id)).toBe(true);
      }

      const duration = performance.now() - start;
      // Should complete in reasonable time
      expect(duration).toBeLessThan(1000);
    });
  });
});

describe('SessionChatMode protocol compatibility', () => {
  test('isSessionChatMode accepts all three known modes and rejects unknown or non-string values', () => {
    expect(SESSION_CHAT_MODES).toEqual(['pty_guarded', 'structured', 'read_only']);
    for (const mode of SESSION_CHAT_MODES) {
      expect(isSessionChatMode(mode)).toBe(true);
    }
    for (const invalid of [
      'acp_prompt',
      'unknown_mode',
      'PTY_GUARDED',
      '',
      null,
      undefined,
      42,
      true,
      {},
    ]) {
      expect(isSessionChatMode(invalid)).toBe(false);
    }
  });

  test('legacySessionChatMode resolves older daemons across harnesses and acceptsTypedChat flags', () => {
    expect(legacySessionChatMode(undefined, undefined)).toBe('pty_guarded');
    expect(legacySessionChatMode(undefined, true)).toBe('pty_guarded');
    expect(legacySessionChatMode(undefined, false)).toBe('read_only');
    expect(legacySessionChatMode('claude', undefined)).toBe('pty_guarded');
    expect(legacySessionChatMode('claude', true)).toBe('pty_guarded');
    expect(legacySessionChatMode('claude', false)).toBe('read_only');
    expect(legacySessionChatMode('codex', undefined)).toBe('structured');
    expect(legacySessionChatMode('codex', true)).toBe('structured');
    expect(legacySessionChatMode('codex', false)).toBe('read_only');
    expect(legacySessionChatMode('agy', undefined)).toBe('read_only');
    expect(legacySessionChatMode('agy', false)).toBe('read_only');
    expect(legacySessionChatMode('agy', true)).toBe('read_only');
    expect(legacySessionChatMode('opencode', true)).toBe('pty_guarded');
    expect(legacySessionChatMode('opencode', false)).toBe('read_only');
    expect(legacySessionChatMode('opencode', undefined)).toBe('read_only');
  });

  test('hello_ack round-trips all three chatMode values and omits chatMode on session-less or legacy acks', () => {
    const sid = generateId();
    for (const mode of SESSION_CHAT_MODES) {
      const ack = createHelloAck('1.0.0', sid, {
        chatMode: mode,
        acceptsTypedChat: mode !== 'read_only',
      });
      expect(ack.protocolVersion).toBe(1);
      expect(ack.chatMode).toBe(mode);
      const decoded = deserialize(serialize(ack));
      expect(decoded?.type).toBe('hello_ack');
      if (decoded?.type === 'hello_ack') {
        expect(decoded.chatMode).toBe(mode);
        expect(decoded.protocolVersion).toBe(1);
      }
    }

    const sessionless = createHelloAck('1.0.0', null, { chatMode: 'pty_guarded' });
    expect('chatMode' in sessionless).toBe(false);
    const legacy = createHelloAck('1.0.0', sid);
    expect('chatMode' in legacy).toBe(false);
    const decodedLegacy = deserialize(serialize(legacy));
    expect(decodedLegacy?.type).toBe('hello_ack');
    if (decodedLegacy?.type === 'hello_ack') {
      expect(decodedLegacy.chatMode).toBeUndefined();
    }
  });

  test('session_list_response round-trips chatMode on DiscoverableSession and preserves legacy omission', () => {
    const base: DiscoverableSession = {
      sessionId: generateId(),
      projectPath: '/tmp/project',
      status: 'active',
      lastActivity: now(),
      messageCount: 1,
      source: 'daemon',
      canAttach: true,
      canResume: false,
    };
    const sessions: DiscoverableSession[] = [
      ...SESSION_CHAT_MODES.map((chatMode) => ({
        ...base,
        sessionId: generateId(),
        chatMode,
      })),
      { ...base, sessionId: generateId() },
    ];
    const response = createSessionListResponse(sessions, generateId());
    const decoded = deserialize(serialize(response));
    expect(decoded?.type).toBe('session_list_response');
    if (decoded?.type === 'session_list_response') {
      expect(decoded.sessions.map((s) => s.chatMode)).toEqual([...SESSION_CHAT_MODES, undefined]);
    }
  });
});

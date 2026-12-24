/** Preload for the source-child hello tests. Perturb real state at the attachment boundary. */
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Question, createQuestionResolved, createSessionUpdate } from '@remi/shared';
import { WebSocketAdapter } from '../../src/adapters/websocket-adapter';
import { IdentityStore } from '../../src/auth/identity-store';
import { SessionRegistry } from '../../src/session/session-registry';

const home = process.env['REMI_HOME'];
if (!home) throw new Error('Owned hello fixture home missing');
const marker = join(home, 'download-hello-probe');
const statusId = '00000000-0000-4000-8000-000000000011';
const question: Question = {
  id: '00000000-0000-4000-8000-000000000012',
  text: 'Allow the owned fixture action?',
  source: 'permission_request',
  answerPath: 'structured',
  allowsFreeText: false,
  isAnswered: false,
  options: [{ label: 'Yes', value: '1', isRecommended: true, isYes: true, isNo: false }],
};

let adapter: WebSocketAdapter | undefined;
const start = WebSocketAdapter.prototype.start;
WebSocketAdapter.prototype.start = function () {
  adapter = this;
  return start.call(this);
};

let damageNextGrantRead = false;
const attach = SessionRegistry.prototype.attachConnection;
SessionRegistry.prototype.attachConnection = function (sessionId, connectionId) {
  if (!existsSync(marker)) return attach.call(this, sessionId, connectionId);
  const probe = readFileSync(marker, 'utf8');
  unlinkSync(marker);
  if (probe === 'question') this.addQuestion(sessionId, question);
  const result = attach.call(this, sessionId, connectionId);
  if (probe === 'unreadable') damageNextGrantRead = true;
  if (probe === 'busy' || probe === 'question') {
    queueMicrotask(() => {
      if (probe === 'question') {
        this.removeQuestion(sessionId, question.id, 'owned resolution after attach');
        adapter?.sendRaw(connectionId, createQuestionResolved(sessionId, question.id, 'answered'));
      } else {
        this.updateStatus(sessionId, 'idle');
        adapter?.sendRaw(connectionId, { ...createSessionUpdate(sessionId, 'idle'), id: statusId });
      }
    });
  }
  return result;
};

// Corrupt the owned grant file after capability capture, just as its lock is acquired.
// The client has already authenticated, and the real store observes the parse error.
for (const method of [
  'withAuthorizationEpochAsync',
  'withAuthorizationEpochNonblocking',
] as const) {
  const acquire = IdentityStore.prototype[method];
  Object.defineProperty(IdentityStore.prototype, method, {
    configurable: true,
    value(this: IdentityStore, ...args: unknown[]) {
      if (!damageNextGrantRead) return Reflect.apply(acquire, this, args);
      damageNextGrantRead = false;
      const file = join(home, 'authorized_keys.json');
      const original = readFileSync(file);
      writeFileSync(file, '{');
      try {
        return Reflect.apply(acquire, this, args);
      } finally {
        writeFileSync(file, original);
        writeFileSync(`${marker}.damaged`, 'observed');
      }
    },
  });
}
